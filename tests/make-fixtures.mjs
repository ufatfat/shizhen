// 生成端到端测试与 README 演示用的真实媒体样例。
// 运行时只依赖开发依赖 ffmpeg-static；生成的样例均已随仓库放入 tests/fixtures/。
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(__dirname, 'fixtures');
const FFPROBE = ffmpeg; // ffmpeg-static 只带 ffmpeg；用 `ffmpeg -i` 验证可解码性。

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function cleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function run(args, { allowFailure = false, cwd } = {}) {
  console.log('  ffmpeg', args.filter((a) => !String(a).startsWith('-y')).slice(0, 6).join(' '), '…');
  const result = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', cwd });
  if (result.status !== 0) {
    const message = `ffmpeg 失败 (exit ${result.status}): ${result.stderr || result.stdout || ''}`;
    if (allowFailure) {
      console.warn(message);
      return false;
    }
    throw new Error(message);
  }
  return true;
}

function makeVideoSource(args, output, seconds = 2) {
  return run([
    '-f', 'lavfi', '-i', `testsrc2=size=${args.width}x${args.height}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2',
    ...(args.extra || []),
    output,
  ]);
}

function makeHlsTs(dir, { width, height, seconds, iv }) {
  cleanDir(dir);
  const fileNameBase = path.join(dir, 'index.m3u8');
  const args = [
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(dir, 'seg_%03d.ts'),
  ];
  if (iv) {
    const keyInfo = path.join(dir, 'key_info.txt');
    fs.writeFileSync(path.join(dir, 'key.bin'), Buffer.from('00112233445566778899aabbccddeeff', 'hex'));
    fs.writeFileSync(keyInfo, `key.bin\n${path.join(dir, 'key.bin').replace(/\\/g, '/')}\n${String(iv).replace(/^0x/i, '')}\n`);
    args.push('-hls_key_info_file', keyInfo);
    args.push('-hls_flags', 'independent_segments');
  }
  args.push(fileNameBase);
  run(args);
}

function makeHlsFmp4(dir, { width, height, seconds, withKey = false, iv = '' }) {
  cleanDir(dir);
  const args = [
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', 'seg_%03d.m4s',
  ];
  if (withKey) {
    const keyInfo = path.join(dir, 'key_info.txt');
    fs.writeFileSync(path.join(dir, 'key.bin'), Buffer.from('00112233445566778899aabbccddeeff', 'hex'));
    fs.writeFileSync(keyInfo, `key.bin\n${path.join(dir, 'key.bin').replace(/\\/g, '/')}\n${String(iv).replace(/^0x/i, '')}\n`);
    args.push('-hls_key_info_file', keyInfo);
  }
  args.push('index.m3u8');
  // ffmpeg 把 fMP4 的 init 段写到进程工作目录，因此在该样例目录中运行。
  run(args, { cwd: dir });
}

/** HEVC/H.265 TS 样例：mux.js 6.3 不支持该视频编码，扩展必须回退保存原始 .ts，而不是产出仅音频的 MP4。 */
function makeHevcHls(dir, { width, height, seconds }) {
  cleanDir(dir);
  run([
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1',
    '-x265-params', 'log-level=error:keyint=25:min-keyint=25:scenecut=0',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2',
    '-f', 'hls', '-hls_time', '1', '-hls_playlist_type', 'vod', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(dir, 'seg_%03d.ts'), path.join(dir, 'index.m3u8'),
  ]);
}

/**
 * 生成一个“每个 TS 分片时间戳都从约 1.4s 重新开始、但播放列表没有逐片 EXT-X-DISCONTINUITY”的点播 HLS。
 * 这是真实站点常见的打包方式；若直接拼接后交给 mux.js，会出现时间戳跳变和播放器时长异常（回归样例）。
 */
function makeResetTimelineHls(dir, { width, height, seconds }) {
  cleanDir(dir);
  const baseFile = path.join(dir, 'base.ts');
  run([
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=25`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
    '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', baseFile,
  ]);
  const listFile = path.join(dir, 'segments.csv');
  run([
    '-i', baseFile, '-c', 'copy',
    '-f', 'segment', '-segment_time', '1', '-reset_timestamps', '1',
    '-segment_list', listFile, '-segment_list_type', 'csv',
    '-segment_format', 'mpegts', path.join(dir, 'seg_%03d.ts'),
  ]);
  const rows = fs.readFileSync(listFile, 'utf8').trim().split(/\r?\n/).map((line) => line.split(','));
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  for (const row of rows) {
    const name = path.basename(row[0]);
    const duration = Math.max(0, Number(row[2]) - Number(row[1]));
    playlist.push(`#EXTINF:${Number.isFinite(duration) ? duration.toFixed(6) : '1.000000'},`, name);
  }
  playlist.push('#EXT-X-ENDLIST', '');
  fs.writeFileSync(path.join(dir, 'index.m3u8'), playlist.join('\n'));
  // 另一个回归播放列表：故意把所有 EXTINF 写得比实际分片短 0.1s（7.2s 对 8s 内容）。
  // 这会让某些分片的 EXTINF 累计起始时间早于上一片实际 DTS 结束时间；修复必须夹紧到上一片结束之后，
  // 否则 mux.js 会收到重叠/倒退的 DTS，产生巨大时长或定位花屏。
  const shortPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:1',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  for (const row of rows) shortPlaylist.push('#EXTINF:0.900000,', path.basename(row[0]));
  shortPlaylist.push('#EXT-X-ENDLIST', '');
  fs.writeFileSync(path.join(dir, 'short-extinf.m3u8'), shortPlaylist.join('\n'));
  fs.rmSync(baseFile, { force: true });
  fs.rmSync(listFile, { force: true });
  return rows.length;
}

function verifyPlayable(file) {
  // 本地 HLS 样例使用 key.bin；ffmpeg 的 HLS 解复用器默认拒绝非媒体扩展名，验证播放列表时显式放开。
  const demuxerArgs = file.toLowerCase().endsWith('.m3u8') ? ['-allowed_extensions', 'ALL'] : [];
  const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', ...demuxerArgs, '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return result.status === 0 && !String(result.stderr || '').trim();
}

function main() {
  ensureDir(FIX);
  const KEY_HEX = '00112233445566778899aabbccddeeff';
  const KEY = Buffer.from(KEY_HEX, 'hex');
  const IV_HEX = '000102030405060708090a0b0c0d0e0f';

  console.log('1/6 生成直链媒体样例…');
  const direct = path.join(FIX, 'direct');
  ensureDir(direct);
  makeVideoSource({ width: 320, height: 180 }, path.join(direct, 'sample.mp4'), 2);
  makeVideoSource({ width: 320, height: 180 }, path.join(direct, 'sample-longer-name.mp4'), 2);
  run(['-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100', '-t', '2', '-c:a', 'aac', '-b:a', '64k', '-f', 'ipod', path.join(direct, 'tone.m4a')]);
  // 一个小 WebM，验证多种直链扩展名（libvpx 不可用时跳过，不影响核心测试）。
  run(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '2', '-c:v', 'libvpx-vp9', '-b:v', '200k', '-an', path.join(direct, 'sample.webm')], { allowFailure: true });

  console.log('2/6 生成 HLS TS 高清 / 标清样例与 master…');
  const hls = path.join(FIX, 'hls');
  ensureDir(hls);
  makeHlsTs(path.join(hls, 'ts-high'), { width: 640, height: 360, seconds: 5 });
  makeHlsTs(path.join(hls, 'ts-low'), { width: 426, height: 240, seconds: 5 });
  fs.writeFileSync(path.join(hls, 'master.m3u8'), [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="独立音轨",LANGUAGE="zh",DEFAULT=YES,URI="separate-audio/audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1100000,AVERAGE-BANDWIDTH=960000,RESOLUTION=640x360,FRAME-RATE=25.000,CODECS="avc1.4d401f,mp4a.40.2"',
    'ts-high/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=480000,AVERAGE-BANDWIDTH=420000,RESOLUTION=426x240,FRAME-RATE=25.000,CODECS="avc1.4d4015,mp4a.40.2"',
    'ts-low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
    'separate-audio/video.m3u8',
    '',
  ].join('\n'));
  // 独立音频轨的 master 示例（仅用于验证探测阶段会明确拒绝，不用于播放页）。
  ensureDir(path.join(hls, 'separate-audio'));
  fs.writeFileSync(path.join(hls, 'separate-audio', 'video.m3u8'), fs.readFileSync(path.join(hls, 'ts-low', 'index.m3u8'), 'utf8')
    .replaceAll('seg_', '../ts-low/seg_'));
  fs.writeFileSync(path.join(hls, 'separate-audio', 'audio.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-ENDLIST\n#EXTINF:1,\n../ts-low/seg_000.ts\n');
  fs.writeFileSync(path.join(hls, 'separate-audio', 'master.m3u8'), [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=640x360,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
    'video.m3u8',
    '',
  ].join('\n'));

  console.log('3/6 生成 HLS AES-128（TS）样例…');
  const aesDir = path.join(hls, 'aes-ts');
  makeHlsTs(aesDir, { width: 426, height: 240, seconds: 4, iv: `0x${IV_HEX}` });
  // 重新生成带密钥的版本：在 key_info 之前需要 key.bin 存在；上面 makeHlsTs 已写入。
  fs.writeFileSync(path.join(aesDir, 'key.bin'), KEY);

  console.log('4/6 生成 HLS fMP4 样例（明文与 AES-128）…');
  makeHlsFmp4(path.join(hls, 'fmp4'), { width: 426, height: 240, seconds: 4 });
  const fmp4AesDir = path.join(hls, 'fmp4-aes');
  try {
    // ffmpeg 的 HLS muxer 暂不支持直接输出加密 fMP4：基于明文样例加密每个 m4s，init 段保持明文。
    cleanDir(fmp4AesDir);
    const fmp4Dir = path.join(hls, 'fmp4');
    fs.copyFileSync(path.join(fmp4Dir, 'init.mp4'), path.join(fmp4AesDir, 'init.mp4'));
    let playlist = fs.readFileSync(path.join(fmp4Dir, 'index.m3u8'), 'utf8');
    const segmentNames = Array.from(playlist.matchAll(/^(seg_\d+\.m4s)\s*$/gm)).map((m) => m[1]);
    const iv = Buffer.from(IV_HEX, 'hex');
    for (const name of segmentNames) {
      const plain = fs.readFileSync(path.join(fmp4Dir, name));
      const cipher = crypto.createCipheriv('aes-128-cbc', KEY, iv);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      fs.writeFileSync(path.join(fmp4AesDir, name), encrypted);
    }
    playlist = playlist.replace('#EXT-X-MAP:URI="init.mp4"', `#EXT-X-MAP:URI="init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${IV_HEX}`);
    fs.writeFileSync(path.join(fmp4AesDir, 'index.m3u8'), playlist);
    fs.writeFileSync(path.join(fmp4AesDir, 'key.bin'), KEY);
  } catch (error) {
    console.warn('fMP4 AES 样例生成失败（将跳过该项 E2E 验证）：', error.message);
    fs.rmSync(fmp4AesDir, { recursive: true, force: true });
  }

  console.log('4.5/6 生成“分片时间戳重置”的 TS HLS 回归样例…');
  const resetCount = makeResetTimelineHls(path.join(hls, 'ts-reset'), { width: 320, height: 180, seconds: 8 });
  console.log(`  已生成 ${resetCount} 个各自从 ~1.4s 重置时间戳的 TS 分片`);

  console.log('4.6/6 生成 HEVC/H.265 TS 样例（mux.js 不支持该编码，应回退原始 TS）…');
  makeHevcHls(path.join(hls, 'hevc'), { width: 320, height: 180, seconds: 3 });

  console.log('5/6 生成直播与 DASH 样例…');
  const liveDir = path.join(hls, 'live');
  cleanDir(liveDir);
  fs.writeFileSync(path.join(liveDir, 'live.m3u8'), [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:1',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:1.0,',
    '../ts-low/seg_000.ts',
    '#EXTINF:1.0,',
    '../ts-low/seg_001.ts',
    '#EXTINF:1.0,',
    '../ts-low/seg_002.ts',
    '',
  ].join('\n'));

  const dashDir = path.join(FIX, 'dash');
  ensureDir(dashDir);
  fs.writeFileSync(path.join(dashDir, 'manifest.mpd'), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT5S" minBufferTime="PT1.5S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">',
    '  <Period>',
    '    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f" segmentAlignment="true" startWithSAP="1">',
    '      <Representation id="video-720" bandwidth="1500000" width="1280" height="720">',
    '        <BaseURL>video-720.mp4</BaseURL>',
    '        <SegmentBase indexRange="0-100"><Initialization range="0-50"/></SegmentBase>',
    '      </Representation>',
    '    </AdaptationSet>',
    '  </Period>',
    '</MPD>',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dashDir, 'video-720.mp4'), Buffer.alloc(256, 0));

  console.log('6/6 核对样例可解码性…');
  const checks = [
    path.join(direct, 'sample.mp4'),
    path.join(direct, 'sample-longer-name.mp4'),
    path.join(direct, 'tone.m4a'),
    path.join(hls, 'ts-high', 'seg_000.ts'),
    path.join(hls, 'fmp4', 'index.m3u8'),
    path.join(hls, 'fmp4-aes', 'index.m3u8'),
    path.join(hls, 'aes-ts', 'index.m3u8'),
  ];
  let failed = 0;
  for (const file of checks) {
    if (!fs.existsSync(file)) {
      console.warn('  缺少样例：', file);
      failed += 1;
      continue;
    }
    const ok = verifyPlayable(file);
    console.log(`  ${ok ? 'OK ' : 'BAD'} ${path.relative(FIX, file)}`);
    if (!ok) failed += 1;
  }
  console.log('AES 清单开头：');
  console.log(fs.readFileSync(path.join(aesDir, 'index.m3u8'), 'utf8').split('\n').slice(0, 10).join('\n'));
  console.log('fMP4 清单开头：');
  console.log(fs.readFileSync(path.join(hls, 'fmp4', 'index.m3u8'), 'utf8').split('\n').slice(0, 10).join('\n'));
  if (fs.existsSync(path.join(fmp4AesDir, 'index.m3u8'))) {
    console.log('fMP4 AES 清单开头：');
    console.log(fs.readFileSync(path.join(fmp4AesDir, 'index.m3u8'), 'utf8').split('\n').slice(0, 10).join('\n'));
  }
  console.log(failed ? `完成，但有 ${failed} 项校验异常。` : '全部样例生成完毕并通过可解码性检查。');
  if (failed) process.exitCode = 1;
}

main();
