import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { remuxFmp4ToMp4 } from '../../lib/mp4-remux.js';
import { transmuxTsToMp4 } from '../../lib/transmux.js';

const require = createRequire(import.meta.url);
const muxjs = require('mux.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIX_HLS = path.resolve(__dirname, '../fixtures/hls');

function concatBuffers(parts) {
  return Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
}

function readBoxes(buf, start = 0, end = buf.length) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    let headerSize = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(p + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - p;
    }
    out.push({ type, offset: p, size, dataStart: p + headerSize, end: p + size });
    if (size < headerSize) break;
    p += size;
  }
  return out;
}

function parseStandardMp4Info(buf) {
  const top = readBoxes(buf, 0, buf.length);
  const moov = top.find((b) => b.type === 'moov');
  assert.ok(moov, '应包含 moov box');
  const mc = readBoxes(buf, moov.dataStart, moov.end);
  const mvhd = mc.find((b) => b.type === 'mvhd');
  const mvhdVer = buf[mvhd.dataStart];
  const mvhdTimescale = buf.readUInt32BE(mvhd.dataStart + (mvhdVer === 1 ? 20 : 12));
  const mvhdDuration = mvhdVer === 1
    ? Number(buf.readBigUInt64BE(mvhd.dataStart + 24))
    : buf.readUInt32BE(mvhd.dataStart + 16);
  const nextTrackId = buf.readUInt32BE(mvhd.dataStart + (mvhdVer === 1 ? 108 : 96));

  const tracks = [];
  for (const trak of mc.filter((b) => b.type === 'trak')) {
    const tc = readBoxes(buf, trak.dataStart, trak.end);
    const tkhd = tc.find((b) => b.type === 'tkhd');
    const tkhdVer = buf[tkhd.dataStart];
    const trackId = buf.readUInt32BE(tkhd.dataStart + (tkhdVer === 1 ? 20 : 12));
    const tkhdDuration = tkhdVer === 1
      ? Number(buf.readBigUInt64BE(tkhd.dataStart + 28))
      : buf.readUInt32BE(tkhd.dataStart + 20);
    const volume = buf.readUInt16BE(tkhd.dataStart + (tkhdVer === 1 ? 48 : 36));

    const edts = tc.find((b) => b.type === 'edts');
    const elstEntries = [];
    if (edts) {
      const elst = readBoxes(buf, edts.dataStart, edts.end).find((b) => b.type === 'elst');
      if (elst) {
        const ver = buf[elst.dataStart];
        const count = buf.readUInt32BE(elst.dataStart + 4);
        let p = elst.dataStart + 8;
        for (let i = 0; i < count; i += 1) {
          if (ver === 1) {
            elstEntries.push({
              segmentDuration: Number(buf.readBigUInt64BE(p)),
              mediaTime: Number(buf.readBigInt64BE(p + 8)),
            });
            p += 20;
          } else {
            elstEntries.push({
              segmentDuration: buf.readUInt32BE(p),
              mediaTime: buf.readInt32BE(p + 4),
            });
            p += 12;
          }
        }
      }
    }

    const mdia = tc.find((b) => b.type === 'mdia');
    const mdc = readBoxes(buf, mdia.dataStart, mdia.end);
    const mdhd = mdc.find((b) => b.type === 'mdhd');
    const mdhdVer = buf[mdhd.dataStart];
    const timescale = buf.readUInt32BE(mdhd.dataStart + (mdhdVer === 1 ? 20 : 12));
    const mdhdDuration = mdhdVer === 1
      ? Number(buf.readBigUInt64BE(mdhd.dataStart + 24))
      : buf.readUInt32BE(mdhd.dataStart + 16);
    const hdlr = mdc.find((b) => b.type === 'hdlr');
    const handler = buf.toString('ascii', hdlr.dataStart + 8, hdlr.dataStart + 12);

    const minf = mdc.find((b) => b.type === 'minf');
    const stbl = readBoxes(buf, minf.dataStart, minf.end).find((b) => b.type === 'stbl');
    const sc = readBoxes(buf, stbl.dataStart, stbl.end);

    const readArrayBox = (type, extraOffset = 0) => {
      const b = sc.find((x) => x.type === type);
      if (!b) return null;
      const count = buf.readUInt32BE(b.dataStart + 4 + extraOffset);
      const values = [];
      for (let i = 0; i < count; i += 1) {
        values.push(buf.readUInt32BE(b.dataStart + 8 + extraOffset + i * 4));
      }
      return values;
    };

    const cttsBox = sc.find((b) => b.type === 'ctts');
    const cttsVersion = cttsBox ? buf[cttsBox.dataStart] : null;
    const stsz = readArrayBox('stsz', 4);
    const stco = readArrayBox('stco', 0);
    const stss = readArrayBox('stss', 0);

    tracks.push({
      trackId,
      handler,
      tkhdDuration,
      volume,
      timescale,
      mdhdDuration,
      elstEntries,
      stblTypes: sc.map((b) => b.type),
      cttsVersion,
      stszCount: stsz ? stsz.length : 0,
      stco,
      stss,
    });
  }

  return {
    topTypes: top.map((b) => b.type),
    mvhdTimescale,
    mvhdDuration,
    nextTrackId,
    tracks,
  };
}

function loadTsChunks(dirName) {
  const dir = path.join(FIX_HLS, dirName);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).sort();
  return files.map((f) => new Uint8Array(fs.readFileSync(path.join(dir, f))));
}

function countAlternations(videoOffsets, audioOffsets) {
  const combined = [
    ...videoOffsets.map((o) => ({ o, t: 'v' })),
    ...audioOffsets.map((o) => ({ o, t: 'a' })),
  ].sort((a, b) => a.o - b.o);
  let switches = 0;
  for (let i = 1; i < combined.length; i += 1) {
    if (combined[i].t !== combined[i - 1].t) switches += 1;
  }
  return switches;
}

// ---------------------------------------------------------------------------
// 合成 fMP4 构造器（测试边界情况）
// ---------------------------------------------------------------------------

function box(type, ...payloads) {
  const bodyLen = payloads.reduce((s, p) => s + p.length, 0);
  const out = Buffer.alloc(8 + bodyLen);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, 'ascii');
  let p = 8;
  for (const payload of payloads) {
    payload.copy(out, p);
    p += payload.length;
  }
  return out;
}

function fullBox(type, version, flags, ...payloads) {
  const hdr = Buffer.alloc(4);
  hdr[0] = version;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  return box(type, hdr, ...payloads);
}

function buildSyntheticFmp4({
  handler = 'vide',
  trackId = 1,
  timescale = 90000,
  fragments = [],
  includeTrunOffsets = true,
} = {}) {
  const mvhd = Buffer.alloc(96);
  mvhd.writeUInt32BE(90000, 8);
  mvhd.writeUInt32BE(0xffffffff, 12);
  mvhd.writeUInt32BE(0x00010000, 16);
  mvhd.writeUInt16BE(0x0100, 20);
  mvhd.writeUInt32BE(0x00010000, 32);
  mvhd.writeUInt32BE(0x00010000, 48);
  mvhd.writeUInt32BE(0x40000000, 64);
  mvhd.writeUInt32BE(trackId + 1, 92);

  const tkhd = Buffer.alloc(80);
  tkhd.writeUInt32BE(trackId, 8);
  tkhd.writeUInt32BE(0xffffffff, 16);
  tkhd.writeUInt16BE(handler === 'soun' ? 0x0100 : 0, 32);
  tkhd.writeUInt32BE(0x00010000, 36);
  tkhd.writeUInt32BE(0x00010000, 52);
  tkhd.writeUInt32BE(0x40000000, 68);
  if (handler === 'vide') {
    tkhd.writeUInt32BE(320 << 16, 72);
    tkhd.writeUInt32BE(180 << 16, 76);
  }

  const mdhd = Buffer.alloc(20);
  mdhd.writeUInt32BE(timescale, 8);
  mdhd.writeUInt32BE(0xffffffff, 12);
  mdhd.writeUInt16BE(0x55c4, 16);

  const hdlrBody = Buffer.alloc(20);
  hdlrBody.write(handler, 4, 4, 'ascii');
  const hdlr = fullBox('hdlr', 0, 0, hdlrBody);

  const mediaHdr = handler === 'soun'
    ? fullBox('smhd', 0, 0, Buffer.alloc(4))
    : fullBox('vmhd', 0, 1, Buffer.alloc(8));
  const dinf = box('dinf', fullBox('dref', 0, 0, Buffer.from([0, 0, 0, 1]), fullBox('url ', 0, 1)));
  const stsd = fullBox('stsd', 0, 0, Buffer.from([0, 0, 0, 1]), box(handler === 'soun' ? 'mp4a' : 'avc1', Buffer.alloc(24)));
  const stbl = box('stbl', stsd);
  const minf = box('minf', mediaHdr, dinf, stbl);
  const mdia = box('mdia', fullBox('mdhd', 0, 0, mdhd), hdlr, minf);
  const trak = box('trak', fullBox('tkhd', 0, 3, tkhd), mdia);
  const moov = box('moov', fullBox('mvhd', 0, 0, mvhd), trak);
  const ftyp = box('ftyp', Buffer.from('isom\0\0\x02\0isom', 'binary'));

  const parts = [new Uint8Array(ftyp), new Uint8Array(moov)];
  for (const frag of fragments) {
    const samples = frag.samples;
    const trunVersion = frag.trunVersion ?? 0;
    const hasCto = samples.some((s) => s.cto != null && s.cto !== 0);
    const hasFlags = handler === 'vide';
    const trunFlags = (includeTrunOffsets ? 0x001 : 0) | 0x100 | 0x200 | (hasFlags ? 0x400 : 0) | (hasCto ? 0x800 : 0);
    const rowSize = 8 + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
    const sampleData = Buffer.concat(samples.map((s) => Buffer.alloc(s.size, s.fill ?? 0xaa)));

    const tfhdBody = Buffer.alloc(4);
    tfhdBody.writeUInt32BE(trackId, 0);
    const tfhd = fullBox('tfhd', 0, 0x020000, tfhdBody);

    const tfdtBody = Buffer.alloc(4);
    tfdtBody.writeUInt32BE(frag.tfdt ?? 0, 0);
    const tfdt = fullBox('tfdt', 0, 0, tfdtBody);

    const buildTrun = (dataOffset) => {
      const body = Buffer.alloc(4 + (includeTrunOffsets ? 4 : 0) + samples.length * rowSize);
      let p = 0;
      body.writeUInt32BE(samples.length, p); p += 4;
      if (includeTrunOffsets) { body.writeInt32BE(dataOffset, p); p += 4; }
      for (const s of samples) {
        body.writeUInt32BE(s.duration, p); p += 4;
        body.writeUInt32BE(s.size, p); p += 4;
        if (hasFlags) { body.writeUInt32BE(s.isSync ? 0x02000000 : 0x01010000, p); p += 4; }
        if (hasCto) {
          if (trunVersion === 1) body.writeInt32BE(s.cto || 0, p);
          else body.writeUInt32BE((s.cto || 0) >>> 0, p);
          p += 4;
        }
      }
      return fullBox('trun', trunVersion, trunFlags, body);
    };

    const dummyMoof = box('moof', box('traf', tfhd, tfdt, buildTrun(0)));
    const dataOffset = dummyMoof.length + 8;
    const moof = box('moof', box('traf', tfhd, tfdt, buildTrun(dataOffset)));
    const mdat = box('mdat', sampleData);
    parts.push(new Uint8Array(Buffer.concat([moof, mdat])));
  }

  return parts;
}

// ---------------------------------------------------------------------------
// 测试用例
// ---------------------------------------------------------------------------

test('remuxFmp4ToMp4：将 mux.js 的 ts-high 输出转为带 stss 与交织 chunk 的标准 fast-start MP4', () => {
  const chunks = loadTsChunks('ts-high');
  const outParts = transmuxTsToMp4(chunks, { durations: chunks.map(() => 1) }, { muxjs });
  const buf = concatBuffers(outParts);
  const info = parseStandardMp4Info(buf);

  assert.deepEqual(info.topTypes, ['ftyp', 'moov', 'mdat'], '顶层必须为 fast-start 标准 MP4 结构，且不含 moof');
  assert.equal(info.nextTrackId, 3);
  assert.notEqual(info.mvhdDuration, 0xffffffff);
  const movieSec = info.mvhdDuration / info.mvhdTimescale;
  assert.ok(movieSec > 4.9 && movieSec < 5.3, `mvhd 时长应约 5s，实际 ${movieSec}`);

  assert.equal(info.tracks.length, 2);
  const video = info.tracks[0];
  const audio = info.tracks[1];
  assert.equal(video.handler, 'vide');
  assert.equal(audio.handler, 'soun');
  assert.equal(video.trackId, 1);
  assert.equal(audio.trackId, 2);
  assert.equal(video.volume, 0);
  assert.equal(audio.volume, 0x0100);
  assert.notEqual(video.tkhdDuration, 0xffffffff);
  assert.notEqual(video.mdhdDuration, 0xffffffff);
  assert.notEqual(audio.tkhdDuration, 0xffffffff);
  assert.notEqual(audio.mdhdDuration, 0xffffffff);

  for (const boxType of ['stsd', 'stts', 'ctts', 'stss', 'stsc', 'stsz', 'stco']) {
    assert.ok(video.stblTypes.includes(boxType), `视频轨 stbl 应包含 ${boxType}`);
  }
  assert.equal(video.cttsVersion, 0);
  assert.deepEqual(video.stss, [1, 26, 51, 76, 101], 'ts-high 5s@25fps GOP=25 的关键帧序号应准确');
  assert.ok(!audio.stblTypes.includes('stss'), '音频轨所有帧均为 sync，不应包含 stss');

  assert.ok(video.stco.length >= 5, `视频应切分为多个 chunk，实际 ${video.stco.length}`);
  assert.ok(audio.stco.length >= 5, `音频应切分为多个 chunk，实际 ${audio.stco.length}`);
  assert.ok(countAlternations(video.stco, audio.stco) >= 6, '音视频 chunk 应按时间交织排列');

  // 音画对齐：video 的最早呈现时间晚于 audio（tfdt=2816/48000 ≈ 0.0587s vs cto=7200/90000 = 0.08s），应有 edts/elst。
  assert.equal(video.elstEntries.length, 2, '视频轨应包含 empty edit + media edit 以对齐音画');
  assert.equal(video.elstEntries[0].mediaTime, -1);
  assert.ok(video.elstEntries[1].mediaTime > 0);
});

test('remuxFmp4ToMp4：ts-reset 8s 样例包含全部 8 个关键帧索引与交织 chunk', () => {
  const chunks = loadTsChunks('ts-reset');
  const outParts = transmuxTsToMp4(chunks, { durations: chunks.map(() => 1) }, { muxjs });
  const buf = concatBuffers(outParts);
  const info = parseStandardMp4Info(buf);

  assert.deepEqual(info.topTypes, ['ftyp', 'moov', 'mdat']);
  const movieSec = info.mvhdDuration / info.mvhdTimescale;
  assert.ok(movieSec > 7.9 && movieSec < 8.3, `mvhd 时长应约 8s，实际 ${movieSec}`);
  const video = info.tracks.find((t) => t.handler === 'vide');
  const audio = info.tracks.find((t) => t.handler === 'soun');
  assert.equal(video.stszCount, 200);
  assert.deepEqual(video.stss, [1, 26, 51, 76, 101, 126, 151, 176]);
  assert.ok(countAlternations(video.stco, audio.stco) >= 10, '8s 音视频 chunk 应充分交织');
});

test('remuxFmp4ToMp4：支持纯视频、纯音频、负 CTO 归一化与多 moof 间隙填补', () => {
  // 纯视频 + trun v1 负 CTO
  const videoOnly = buildSyntheticFmp4({
    handler: 'vide',
    fragments: [{
      tfdt: 0,
      trunVersion: 1,
      samples: [
        { duration: 3600, size: 100, isSync: true, cto: 7200, fill: 1 },
        { duration: 3600, size: 50, isSync: false, cto: -3600, fill: 2 },
        { duration: 3600, size: 50, isSync: false, cto: 0, fill: 3 },
      ],
    }],
  });
  const vInfo = parseStandardMp4Info(concatBuffers(remuxFmp4ToMp4(videoOnly)));
  assert.deepEqual(vInfo.topTypes, ['ftyp', 'moov', 'mdat']);
  assert.equal(vInfo.tracks.length, 1);
  assert.equal(vInfo.tracks[0].cttsVersion, 0, '负 CTO 归一化后应输出 ctts v0');
  assert.deepEqual(vInfo.tracks[0].stss, [1]);
  assert.ok(vInfo.tracks[0].elstEntries.length >= 1 && vInfo.tracks[0].elstEntries.at(-1).mediaTime >= 0);

  // 纯音频 + 多 moof 存在小空隙
  const audioOnly = buildSyntheticFmp4({
    handler: 'soun',
    timescale: 48000,
    fragments: [
      { tfdt: 0, samples: [{ duration: 1024, size: 40, fill: 4 }, { duration: 1024, size: 40, fill: 5 }] },
      { tfdt: 2560, samples: [{ duration: 1024, size: 40, fill: 6 }] }, // 中间空出 512 ticks
    ],
  });
  const aInfo = parseStandardMp4Info(concatBuffers(remuxFmp4ToMp4(audioOnly)));
  assert.deepEqual(aInfo.topTypes, ['ftyp', 'moov', 'mdat']);
  assert.equal(aInfo.tracks.length, 1);
  assert.equal(aInfo.tracks[0].handler, 'soun');
  assert.equal(aInfo.tracks[0].mdhdDuration, 3584, '片段间隙应被上一帧 duration 填平以维持 DTS 连续');
  assert.ok(!aInfo.tracks[0].stblTypes.includes('stss'));
});

test('remuxFmp4ToMp4：真实多 moof 原生 fMP4 与跨 part 边界切割输入均能正常重封装', () => {
  const dir = path.join(FIX_HLS, 'fmp4');
  const init = new Uint8Array(fs.readFileSync(path.join(dir, 'init.mp4')));
  const segFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.m4s')).sort();
  const segs = segFiles.map((f) => new Uint8Array(fs.readFileSync(path.join(dir, f))));
  const parts = [init, ...segs];

  const out1 = parseStandardMp4Info(concatBuffers(remuxFmp4ToMp4(parts)));
  assert.deepEqual(out1.topTypes, ['ftyp', 'moov', 'mdat']);
  const video1 = out1.tracks.find((t) => t.handler === 'vide');
  const audio1 = out1.tracks.find((t) => t.handler === 'soun');
  assert.ok(video1.stss && video1.stss.length >= 4);
  assert.ok(audio1.stszCount > 100);

  // 把整份字节流在任意非 box 边界处切开，模拟跨 part 边界。
  const merged = concatBuffers(parts);
  const splitParts = [
    new Uint8Array(merged.subarray(0, 17)),
    new Uint8Array(merged.subarray(17, 1500)),
    new Uint8Array(merged.subarray(1500)),
  ];
  const out2 = parseStandardMp4Info(concatBuffers(remuxFmp4ToMp4(splitParts)));
  assert.deepEqual(out2.topTypes, ['ftyp', 'moov', 'mdat']);
  assert.equal(out2.tracks.find((t) => t.handler === 'vide').stszCount, video1.stszCount);
});

test('remuxFmp4ToMp4：空输入或缺少 moov 时抛出明确错误', () => {
  assert.throws(() => remuxFmp4ToMp4([]), /没有可重封装/);
  assert.throws(() => remuxFmp4ToMp4([new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65])]), /moov/);
});
