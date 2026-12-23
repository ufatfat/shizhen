// 真实样例集成测试：用本地 HTTP 服务器 + ffmpeg 生成的 HLS，验证下载、解密、合并与转封装结果可解码。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { downloadHls, probeHls } from '../../lib/hls.js';
import { transmuxTsToMp4 } from '../../lib/transmux.js';
import { startServer } from '../local-server.mjs';

const require = createRequire(import.meta.url);
const ffmpeg = process.env.FFMPEG_PATH || require('ffmpeg-static');
const muxjs = require('mux.js');

let site;
let workDir;

/** 与 offscreen.js 一样调用 lib/transmux.js 的生产转封装函数；只额外注入 Node 环境下的 mux.js。 */
function transmuxWithMuxJs(tsChunks, timeline) {
  return transmuxTsToMp4(tsChunks, timeline, { muxjs });
}

function checkWithFfmpeg(file, { requireAudio = true } = {}) {
  const mapArgs = requireAudio ? ['-map', '0:v:0', '-map', '0:a:0?'] : ['-map', '0:v:0?', '-map', '0:a:0?'];
  const demuxerArgs = file.toLowerCase().endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : [];
  const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', ...demuxerArgs, '-i', file, ...mapArgs, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(result.status, 0, `ffmpeg 应能解码 ${path.basename(file)}（signal=${result.signal || 'none'}, error=${result.error?.message || ''}）：${result.stderr}`);
  assert.equal(String(result.stderr || '').trim(), '', `ffmpeg 不应报告解码错误：${result.stderr}`);
}

function parseClock(text) {
  const parts = String(text).split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(parts[0]) || 0;
}

/** 读取容器时长、视频帧数/最终时间戳与音频最终时间，用于发现“只保留前几段 / 时长数百小时”的回归。 */
function inspectTimeline(file) {
  const info = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  const durationMatch = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(info.stderr);
  const videoRun = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:v:0', '-f', 'null', '-'], { encoding: 'utf8' });
  const vClean = videoRun.stderr.replace(/\r/g, '\n');
  const vLines = [...vClean.matchAll(/frame=\s*(\d+)[^\n]*?time=([0-9:.]+)/g)];
  const lastVideo = vLines.at(-1);
  const audioRun = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:a:0', '-f', 'null', '-'], { encoding: 'utf8' });
  const aClean = audioRun.stderr.replace(/\r/g, '\n');
  const aTimes = [...aClean.matchAll(/(?:size=\S+|size=N\/A)\s+time=([0-9:.]+)/g)];
  return {
    durationSeconds: durationMatch ? parseClock(durationMatch[1]) : null,
    videoFrames: lastVideo ? Number(lastVideo[1]) : 0,
    videoTimeSeconds: lastVideo ? parseClock(lastVideo[2]) : null,
    audioTimeSeconds: aTimes.length ? parseClock(aTimes.at(-1)[1]) : null,
  };
}

/** 模拟播放器进度条预览/快速定位：从关键帧快速 seek 后取一帧，必须能解码且不是整体偏绿的损坏帧。 */
function checkFastSeekFrames(file, { width = 480, height = 270, times = [1.3, 3.7, 6.1] } = {}) {
  const frameBytes = width * height * 3 / 2;
  for (const time of times) {
    const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-ss', String(time), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 20 * 1024 * 1024 });
    assert.equal(result.status, 0, `快速定位到 ${time}s 应成功：${result.stderr}`);
    assert.equal(String(result.stderr || '').trim(), '', `快速定位到 ${time}s 不应有解码错误：${result.stderr}`);
    assert.equal(result.stdout.length, frameBytes, `快速定位到 ${time}s 应返回完整一帧`);
    const ySize = width * height;
    let uSum = 0;
    let vSum = 0;
    for (let i = 0; i < ySize / 4; i += 1) {
      uSum += result.stdout[ySize + i];
      vSum += result.stdout[ySize + ySize / 4 + i];
    }
    const uMean = uSum / (ySize / 4);
    const vMean = vSum / (ySize / 4);
    assert.ok(!(uMean < 100 && vMean < 105), `定位到 ${time}s 的预览帧不应是整体偏绿的损坏帧（U=${uMean.toFixed(1)}, V=${vMean.toFixed(1)}）`);
  }
}

/** 检查重封装后的标准 MP4 顶层结构、关键帧索引（stss）与音视频 chunk 交织。 */
function assertStandardInterleavedMp4(file) {
  const buf = fs.readFileSync(file);
  const readBoxes = (b, start, end) => {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = b.readUInt32BE(p);
      const type = b.toString('ascii', p + 4, p + 8);
      let hs = 8;
      if (size === 1) {
        size = Number(b.readBigUInt64BE(p + 8));
        hs = 16;
      } else if (size === 0) {
        size = end - p;
      }
      out.push({ type, offset: p, size, dataStart: p + hs, end: p + size });
      if (size < hs) break;
      p += size;
    }
    return out;
  };
  const top = readBoxes(buf, 0, buf.length);
  assert.deepEqual(top.map((b) => b.type), ['ftyp', 'moov', 'mdat'], `${path.basename(file)} 应为标准 fast-start MP4（不含 moof）`);
  const moov = top[1];
  const mc = readBoxes(buf, moov.dataStart, moov.end);
  const traks = mc.filter((b) => b.type === 'trak');
  let videoStco = null;
  let audioStco = null;
  for (const trak of traks) {
    const mdia = readBoxes(buf, trak.dataStart, trak.end).find((b) => b.type === 'mdia');
    const mdc = readBoxes(buf, mdia.dataStart, mdia.end);
    const hdlr = mdc.find((b) => b.type === 'hdlr');
    const handler = buf.toString('ascii', hdlr.dataStart + 8, hdlr.dataStart + 12);
    const minf = mdc.find((b) => b.type === 'minf');
    const stbl = readBoxes(buf, minf.dataStart, minf.end).find((b) => b.type === 'stbl');
    const sc = readBoxes(buf, stbl.dataStart, stbl.end);
    const stco = sc.find((b) => b.type === 'stco');
    const offsets = [];
    if (stco) {
      const count = buf.readUInt32BE(stco.dataStart + 4);
      for (let i = 0; i < count; i += 1) offsets.push(buf.readUInt32BE(stco.dataStart + 8 + i * 4));
    }
    if (handler === 'vide') {
      const stss = sc.find((b) => b.type === 'stss');
      assert.ok(stss && buf.readUInt32BE(stss.dataStart + 4) > 0, `${path.basename(file)} 视频轨应包含非空 stss 关键帧索引`);
      videoStco = offsets;
    } else if (handler === 'soun') {
      audioStco = offsets;
    }
  }
  if (videoStco && audioStco) {
    const merged = [...videoStco.map((o) => ({ o, t: 'v' })), ...audioStco.map((o) => ({ o, t: 'a' }))].sort((a, b) => a.o - b.o);
    let switches = 0;
    for (let i = 1; i < merged.length; i += 1) if (merged[i].t !== merged[i - 1].t) switches += 1;
    assert.ok(switches >= 2, `${path.basename(file)} 音视频 chunk 应交织排列（实际切换 ${switches} 次）`);
  }
}

async function saveResult(result, name) {
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, name);
  fs.writeFileSync(file, Buffer.from(await result.blob.arrayBuffer()));
  return file;
}

before(async () => {
  site = await startServer();
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shijian-hls-'));
});

after(async () => {
  await site?.close();
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

test('真实 TS：mux.js 转封装为可解码的 MP4（含视频与音频）', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/ts-high/index.m3u8`, transmux: transmuxWithMuxJs });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.mime, 'video/mp4');
  assert.equal(result.transmuxed, true);
  assert.equal(result.remuxFallback, false);
  const file = await saveResult(result, 'ts-high.mp4');
  assertStandardInterleavedMp4(file);
  checkWithFfmpeg(file);
  checkFastSeekFrames(file, { width: 640, height: 360, times: [0.4, 1.7, 3.3, 4.5] });
  const timeline = inspectTimeline(file);
  assert.ok(Math.abs(timeline.videoTimeSeconds - timeline.audioTimeSeconds) < 0.25, `音视频时长应对齐：${JSON.stringify(timeline)}`);
  assert.ok(result.size > 100_000, '输出应包含完整视频数据');
});

test('真实 TS：无转封装器或转封装失败时仍保存可解码的 .ts', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/ts-low/index.m3u8` });
  assert.equal(result.extension, 'ts');
  assert.equal(result.remuxFallback, true);
  const file = await saveResult(result, 'ts-low.ts');
  checkWithFfmpeg(file);
});

test('真实 HEVC/H.265 TS：mux.js 无法处理该视频编码时回退原始 .ts，不静默产出仅音频的 MP4', async () => {
  const url = `${site.baseUrl}/hls/hevc/index.m3u8`;
  const result = await downloadHls({ url, transmux: transmuxWithMuxJs });
  assert.equal(result.extension, 'ts', 'HEVC 无法由 mux.js 转封装，应回退原始 TS');
  assert.equal(result.transmuxed, false);
  assert.equal(result.remuxFallback, true);
  assert.match(result.remuxError, /视频轨|H\.265|HEVC/);
  const file = await saveResult(result, 'hevc-fallback.ts');
  checkWithFfmpeg(file); // 必须同时包含 HEVC 视频与 AAC 音频，而不是只有音频的 MP4
  const timeline = inspectTimeline(file);
  assert.ok(timeline.videoFrames >= 70 && timeline.videoFrames <= 80, `原始 TS 应保留约 75 帧 HEVC 视频，实际 ${timeline.videoFrames}`);
});

test('真实 AES-128 TS：解密后得到可解码的视频（经 MP4 转封装）', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/aes-ts/index.m3u8`, transmux: transmuxWithMuxJs });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.transmuxed, true, `应转封装成功；remuxError=${result.remuxError}`);
  const file = await saveResult(result, 'aes-ts.mp4');
  assertStandardInterleavedMp4(file);
  checkWithFfmpeg(file);
});

test('真实 AES-128 TS：解密后的原始 TS 直接校验（不依赖转封装）', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/aes-ts/index.m3u8` });
  assert.equal(result.extension, 'ts');
  const file = await saveResult(result, 'aes-ts-raw.ts');
  checkWithFfmpeg(file);
});

test('真实 fMP4：EXT-X-MAP + 分片合并为可解码的 MP4', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/fmp4/index.m3u8` });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.transmuxed, false);
  assert.equal(result.container, 'fmp4');
  const file = await saveResult(result, 'fmp4.mp4');
  checkWithFfmpeg(file);
});

test('真实 fMP4 + AES-128：init 明文，媒体分片解密合并后仍可解码', async () => {
  const result = await downloadHls({ url: `${site.baseUrl}/hls/fmp4-aes/index.m3u8` });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.transmuxed, false);
  const file = await saveResult(result, 'fmp4-aes.mp4');
  checkWithFfmpeg(file);
});

test('真实 master：探测返回两个可下载画质并推荐高清；自动选择高清下载', async () => {
  const masterUrl = `${site.baseUrl}/hls/master.m3u8`;
  const probe = await probeHls(masterUrl);
  assert.equal(probe.isMaster, true);
  const supported = probe.variants.filter((v) => v.supported);
  assert.equal(supported.length, 2);
  assert.equal(probe.variants[0].recommended, true);
  assert.equal(probe.variants[0].label, '360p');
  assert.equal(probe.variants[0].duration, 5);
  assert.equal(probe.variants[0].segmentCount, 5);
  const unsupported = probe.variants.find((v) => !v.supported);
  assert.ok(unsupported);
  assert.match(unsupported.reason, /独立音频轨/);

  const low = probe.variants.find((v) => v.label === '240p');
  assert.ok(low?.supported);
  const highResult = await downloadHls({ url: supported[0].url, transmux: transmuxWithMuxJs });
  const lowResult = await downloadHls({ url: low.url, transmux: transmuxWithMuxJs });
  assert.equal(highResult.extension, 'mp4');
  assert.equal(lowResult.extension, 'mp4');
  assert.ok(highResult.size > lowResult.size, '高清版本应明显更大');
  const highFile = await saveResult(highResult, 'master-high.mp4');
  checkWithFfmpeg(highFile);

  const auto = await downloadHls({ url: masterUrl, transmux: transmuxWithMuxJs });
  assert.equal(auto.extension, 'mp4');
  assert.ok(auto.size > 100_000);
});

test('真实直播与独立音频 master 在探测中被明确标记为不可下载', async () => {
  const live = await probeHls(`${site.baseUrl}/hls/live/live.m3u8`);
  assert.equal(live.variants[0].supported, false);
  assert.equal(live.variants[0].live, true);
  await assert.rejects(() => downloadHls({ url: `${site.baseUrl}/hls/live/live.m3u8` }), (error) => error.code === 'LIVE_NOT_SUPPORTED');

  const separate = await probeHls(`${site.baseUrl}/hls/separate-audio/master.m3u8`);
  assert.equal(separate.variants.length, 1);
  assert.equal(separate.variants[0].supported, false);
  assert.match(separate.variants[0].reason, /独立音频轨/);
});

test('真实 TS 时间戳重置：各分片 PTS 从 ~1.4s 重启时仍完整覆盖全部 8 个分片且时长正常', async () => {
  const url = `${site.baseUrl}/hls/ts-reset/index.m3u8`;
  const probe = await probeHls(url);
  assert.equal(probe.isMaster, false);
  assert.equal(probe.variants[0].supported, true);
  assert.equal(probe.variants[0].segmentCount, 8);
  assert.ok(probe.variants[0].duration > 8 && probe.variants[0].duration < 8.2, `播放列表时长应约 8.08s：${probe.variants[0].duration}`);

  const result = await downloadHls({ url, transmux: transmuxWithMuxJs });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.transmuxed, true, `转封装应成功：${result.remuxError || ''}`);
  assert.equal(result.segmentCount, 8);
  const file = await saveResult(result, 'ts-reset.mp4');
  assertStandardInterleavedMp4(file);
  checkWithFfmpeg(file);
  checkFastSeekFrames(file, { width: 320, height: 180, times: [0.5, 2.2, 4.2, 6.3, 7.4] });
  const timeline = inspectTimeline(file);
  console.log('   时间戳重置样例输出：', timeline);
  assert.ok(timeline.durationSeconds > 7.5 && timeline.durationSeconds < 9.5, `容器总时长应接近 8 秒，实际 ${timeline.durationSeconds}`);
  assert.ok(timeline.videoFrames >= 195 && timeline.videoFrames <= 205, `应保留 8 秒 × 25fps ≈ 200 帧，实际 ${timeline.videoFrames}`);
  assert.ok(timeline.videoTimeSeconds > 7.5 && timeline.videoTimeSeconds < 9.5, `视频最后帧时间应接近 8 秒，实际 ${timeline.videoTimeSeconds}`);
  assert.ok(timeline.audioTimeSeconds > 7.5 && timeline.audioTimeSeconds < 9.5, `音频应覆盖约 8 秒，实际 ${timeline.audioTimeSeconds}`);
  assert.ok(Math.abs(timeline.videoTimeSeconds - timeline.audioTimeSeconds) < 0.25, `音视频时长应对齐：${JSON.stringify(timeline)}`);
});

test('真实 TS 重置时间轴 + 偏短的 EXTINF：重锚定不会重叠上一片 DTS，时长与定位点保持正确', async () => {
  const url = `${site.baseUrl}/hls/ts-reset/short-extinf.m3u8`;
  const probe = await probeHls(url);
  assert.equal(probe.variants[0].supported, true);
  assert.equal(probe.variants[0].segmentCount, 8);
  assert.ok(Math.abs(probe.variants[0].duration - 7.2) < 0.01, `该回归播放列表的 EXTINF 总计应为 7.2s：${probe.variants[0].duration}`);

  const result = await downloadHls({ url, transmux: transmuxWithMuxJs });
  assert.equal(result.extension, 'mp4');
  assert.equal(result.transmuxed, true, `转封装应成功：${result.remuxError || ''}`);
  assert.equal(result.segmentCount, 8);
  const file = await saveResult(result, 'ts-reset-short-extinf.mp4');
  assertStandardInterleavedMp4(file);
  // ffmpeg 在解码/重新封装到 null 时会对任何非单调 DTS 或损坏帧报错；这里 stderr 必须为空。
  checkWithFfmpeg(file);
  checkFastSeekFrames(file, { width: 320, height: 180, times: [0.5, 2.2, 4.2, 6.3, 7.4] });
  const timeline = inspectTimeline(file);
  console.log('   EXTINF 偏短样例输出：', timeline);
  assert.ok(timeline.durationSeconds > 7.5 && timeline.durationSeconds < 9.5, `即使 EXTINF 总计仅 7.2s，也不能出现回落或数百小时：实际 ${timeline.durationSeconds}`);
  assert.ok(timeline.videoFrames >= 195 && timeline.videoFrames <= 205, `应保留 8 秒 × 25fps ≈ 200 帧，实际 ${timeline.videoFrames}`);
  assert.ok(timeline.videoTimeSeconds > 7.5 && timeline.videoTimeSeconds < 9.5, `视频最后帧时间应保持约 8 秒，实际 ${timeline.videoTimeSeconds}`);
  assert.ok(timeline.audioTimeSeconds > 7.5 && timeline.audioTimeSeconds < 9.5, `音频应覆盖约 8 秒，实际 ${timeline.audioTimeSeconds}`);
});
