import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TS_PACKET_SIZE,
  normalizeTsTimeline,
  parseTsPesTimestamps,
} from '../../lib/ts-timeline.js';

const PTS_MODULO = 8589934592;

function writePts(bytes, offset, value, prefix) {
  const v = ((value % PTS_MODULO) + PTS_MODULO) % PTS_MODULO;
  bytes[offset] = prefix | (((Math.floor(v / 1073741824) & 0x07) << 1) | 1);
  bytes[offset + 1] = Math.floor(v / 4194304) & 0xff;
  bytes[offset + 2] = (((Math.floor(v / 32768) & 0x7f) << 1) | 1);
  bytes[offset + 3] = Math.floor(v / 128) & 0xff;
  bytes[offset + 4] = (((v & 0x7f) << 1) | 1);
}

function pesPacket({ pid = 0x100, streamId = 0xe0, pts, dts = null, cc = 0 }) {
  const packet = new Uint8Array(TS_PACKET_SIZE);
  packet[0] = 0x47;
  packet[1] = 0x40 | ((pid >> 8) & 0x1f); // PUSI=1
  packet[2] = pid & 0xff;
  packet[3] = 0x10 | (cc & 0x0f); // 仅负载
  let pos = 4;
  packet.set([0x00, 0x00, 0x01, streamId, 0x00, 0x00, 0x80], pos);
  pos += 7;
  const hasDts = dts != null;
  packet[pos] = hasDts ? 0xc0 : 0x80;
  packet[pos + 1] = hasDts ? 10 : 5;
  pos += 2;
  writePts(packet, pos, pts, hasDts ? 0x30 : 0x20);
  pos += 5;
  if (hasDts) {
    writePts(packet, pos, dts, 0x10);
  }
  return packet;
}

function concatBytes(...parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 一个 TS 分片：视频 PTS = DTS + 3600（B 帧重排延迟），音频 PTS 与视频 PTS 对齐。 */
function chunkWithVideoDts(dts, { audioLead = 0 } = {}) {
  const pts = dts + 3600;
  return concatBytes(
    pesPacket({ pid: 0x100, streamId: 0xe0, pts, dts }),
    pesPacket({ pid: 0x101, streamId: 0xc0, pts: pts + audioLead }),
  );
}

function videoTimestamps(bytes) {
  const parsed = parseTsPesTimestamps(bytes);
  const video = parsed.entries.find((entry) => entry.kind === 'video');
  return { pts: video.pts, dts: video.dts, audio: parsed.entries.find((entry) => entry.kind === 'audio').pts };
}

/** 一个包含多个视频 PES 帧的分片（每帧 DTS 相隔 3600 ticks），带一个音频 PES。 */
function multiFrameChunk(dtsList) {
  const videoPackets = dtsList.map((dts, index) => pesPacket({ pid: 0x100, streamId: 0xe0, pts: dts + 3600, dts, cc: index & 0x0f }));
  return concatBytes(...videoPackets, pesPacket({ pid: 0x101, streamId: 0xc0, pts: dtsList[0] + 3600, cc: 0 }));
}

function videoDtsList(bytes) {
  return parseTsPesTimestamps(bytes).entries.filter((entry) => entry.kind === 'video').map((entry) => entry.dts);
}

test('parseTsPesTimestamps 解析 PTS+DTS 视频与 PTS-only 音频，并容忍非 TS 数据返回 null', () => {
  const chunk = chunkWithVideoDts(126000);
  const parsed = parseTsPesTimestamps(chunk);
  assert.equal(parsed.packetCount, 2);
  assert.equal(parsed.badPackets, 0);
  assert.equal(parsed.entries.length, 2);
  assert.deepEqual(
    parsed.entries.map(({ kind, pts, dts }) => ({ kind, pts, dts: dts ?? null })),
    [
      { kind: 'video', pts: 129600, dts: 126000 },
      { kind: 'audio', pts: 129600, dts: null },
    ],
  );
  assert.equal(parseTsPesTimestamps(new Uint8Array(10)), null);
  assert.equal(parseTsPesTimestamps(new Uint8Array(TS_PACKET_SIZE * 4).fill(0x11)), null);
  // 连续 3 个 PTS-only 的音频 PES 也都能解析
  const audioOnly = concatBytes(
    pesPacket({ pid: 0x101, streamId: 0xc0, pts: 9000 }),
    pesPacket({ pid: 0x101, streamId: 0xc0, pts: 12600, cc: 1 }),
  );
  assert.deepEqual(parseTsPesTimestamps(audioOnly).entries.map((e) => e.pts), [9000, 12600]);
});

test('首个分片平移时间轴：视频 DTS 锚点对齐到 0，PTS 与音频相对关系保持不变', () => {
  const chunk = chunkWithVideoDts(126000);
  const stats = normalizeTsTimeline([chunk], { durations: [1] });
  assert.equal(stats.parsed, 1);
  assert.equal(stats.reanchored, 1);
  assert.equal(stats.adjustedTimestamps, 3);
  assert.deepEqual(videoTimestamps(chunk), { pts: 3600, dts: 0, audio: 3600 });
});

test('连续时间戳分片保持原有间隔：仅整体平移一次，不为每片重新锚定', () => {
  const chunks = [chunkWithVideoDts(126000), chunkWithVideoDts(216000), chunkWithVideoDts(306000)];
  const stats = normalizeTsTimeline(chunks, { durations: [1, 1, 1] });
  assert.equal(stats.parsed, 3);
  assert.equal(stats.reanchored, 1, '连续分片不应被逐片重新锚定');
  assert.deepEqual(chunks.map(videoTimestamps), [
    { pts: 3600, dts: 0, audio: 3600 },
    { pts: 93600, dts: 90000, audio: 93600 },
    { pts: 183600, dts: 180000, audio: 183600 },
  ]);
});

test('逐片重置时间戳（每片都从 ~1.4s 开始）被对齐为 0s / 1s / 2s 的连续时间轴', () => {
  const chunks = [chunkWithVideoDts(126000), chunkWithVideoDts(126000), chunkWithVideoDts(126000)];
  const stats = normalizeTsTimeline(chunks, { durations: [1, 1, 1] });
  assert.equal(stats.parsed, 3);
  assert.equal(stats.reanchored, 3);
  assert.equal(stats.adjustedTimestamps, 9);
  assert.deepEqual(chunks.map(videoTimestamps), [
    { pts: 3600, dts: 0, audio: 3600 },
    { pts: 93600, dts: 90000, audio: 93600 },
    { pts: 183600, dts: 180000, audio: 183600 },
  ]);
});

test('中途一次时间戳跳变只重锚定跳变分片，之后延续新的时间轴', () => {
  // 连续两片后，第三片时间戳重置；第四片从重置后的时间戳继续递增。
  const chunks = [chunkWithVideoDts(126000), chunkWithVideoDts(216000), chunkWithVideoDts(126000), chunkWithVideoDts(216000)];
  const stats = normalizeTsTimeline(chunks, { durations: [1, 0.5, 1, 1] });
  assert.equal(stats.parsed, 4);
  assert.equal(stats.reanchored, 2, '首个分片 + 第三片各一次');
  assert.deepEqual(chunks.map((chunk) => videoTimestamps(chunk).dts), [0, 90000, 135000, 225000]);
});

test('使用 EXTINF 非整数时长与重置时间轴：第二片对齐到 1.5 秒', () => {
  const chunks = [chunkWithVideoDts(126000), chunkWithVideoDts(126000)];
  normalizeTsTimeline(chunks, { durations: [1.5, 1.5] });
  assert.deepEqual(chunks.map((chunk) => videoTimestamps(chunk).dts), [0, 135000]);
});

test('33 位时间戳回绕处仍判定为连续，不发生虚假的大跳变', () => {
  const firstDts = PTS_MODULO - 45000; // 很靠近回绕点
  const chunks = [chunkWithVideoDts(firstDts, { audioLead: 1200 }), chunkWithVideoDts(45000, { audioLead: 1200 })];
  const stats = normalizeTsTimeline(chunks, { durations: [1, 1] });
  assert.equal(stats.reanchored, 1, '跨回绕的连续增量应按 90000 ticks 处理');
  assert.deepEqual(chunks.map((chunk) => videoTimestamps(chunk).dts), [0, 90000]);
});

test('不可解析的分片保持字节不变，后续有效分片按累计 EXTINF 重新定位', () => {
  const junk = new Uint8Array(TS_PACKET_SIZE * 2).fill(0x55);
  const junkCopy = junk.slice();
  const valid = chunkWithVideoDts(126000);
  const stats = normalizeTsTimeline([junk, valid], { durations: [1, 1] });
  assert.equal(stats.skipped, 1);
  assert.equal(stats.parsed, 1);
  assert.deepEqual(junk, junkCopy, '非 TS 数据不应被改写');
  // 累计 EXTINF=1s，因此第二片应从现在起 1s 处开始
  assert.deepEqual(videoTimestamps(valid), { pts: 93600, dts: 90000, audio: 93600 });
});

test('音频 PTS 略早于视频 PTS 时保持同一分片内相对偏移', () => {
  const chunk = chunkWithVideoDts(126000, { audioLead: -1800 });
  normalizeTsTimeline([chunk], { durations: [1] });
  assert.deepEqual(videoTimestamps(chunk), { pts: 3600, dts: 0, audio: 1800 });
});

test('EXTINF 短于分片实际 DTS 跨度：重锚定被夹紧到上一片结束之后，不重叠也不倒退 DTS', () => {
  // 每片 25 帧（1 秒）且时间戳逐片重置，EXTINF 只写了 0.9s；直接按累计 EXTINF 锚定会与上一片末尾重叠 0.1s。
  const frames = Array.from({ length: 25 }, (_, index) => 126000 + index * 3600);
  const chunks = [
    multiFrameChunk(frames),
    multiFrameChunk(frames),
    multiFrameChunk(frames),
  ];
  const stats = normalizeTsTimeline(chunks, { durations: [0.9, 0.9, 0.9] });
  assert.equal(stats.reanchored, 3);
  assert.deepEqual(chunks.map((chunk) => { const dts = videoDtsList(chunk); return [dts[0], dts.at(-1)]; }), [
    [0, 86400],
    [90000, 176400],
    [180000, 266400],
  ]);
  for (const list of chunks.map(videoDtsList)) {
    for (let i = 1; i < list.length; i += 1) assert.ok(list[i] > list[i - 1], '片内 DTS 必须递增');
  }
});

test('EXTINF 长于实际跨度时保留正常间隙，不把下一片提前', () => {
  const frames = Array.from({ length: 25 }, (_, index) => 126000 + index * 3600);
  const chunks = [multiFrameChunk(frames), multiFrameChunk(frames)];
  normalizeTsTimeline(chunks, { durations: [1.2, 1.2] });
  assert.deepEqual(chunks.map((chunk) => { const dts = videoDtsList(chunk); return [dts[0], dts.at(-1)]; }), [
    [0, 86400],
    [108000, 194400],
  ]);
});
