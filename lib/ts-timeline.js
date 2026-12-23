// 拾帧 · MPEG-TS 时间轴修复
// 某些 HLS 的每个 TS 分片都从相近的 PTS/DTS（例如 1.4s）重新开始，但播放列表没有逐片标记 EXT-X-DISCONTINUITY，
// 或存在时间戳跳变。直接把这样的分片拼在一起交给 mux.js，会让时间戳以 2^32 量级跳变，播放器表现为
// “只能播放前几段 / 总时长显示几百小时”。这里把 PES 的 PTS/DTS 重新定位到 EXTINF 播放列表时间轴：
// - 连续时间戳的分片保持原有相对时间关系，只做整体平移；
// - 检测到跳变/重置时，把该片对齐到期望的播放列表起始时间（之前各有效分片 EXTINF 之和）。
// 只改写每个 PES 的 PTS/DTS 字段（33-bit，90kHz），不改变音视频负载；不依赖 DOM 或 Node 专属 API。

export const TS_PACKET_SIZE = 188;
export const TS_CLOCK_RATE = 90000;
const PTS_MODULO = 8589934592; // 2^33
const PTS_HALF = 4294967296; // 2^32
const VIDEO_STREAM_MIN = 0xe0;
const VIDEO_STREAM_MAX = 0xef;
const AUDIO_STREAM_MIN = 0xc0;
const AUDIO_STREAM_MAX = 0xdf;

/** 读取 5 字节 MPEG-TS 时间戳（33 位，90kHz）。 */
function readTimestamp(bytes, offset) {
  return (((bytes[offset] & 0x0e) >> 1) * 1073741824)
    + (bytes[offset + 1] * 4194304)
    + (((bytes[offset + 2] & 0xfe) >> 1) * 32768)
    + (bytes[offset + 3] * 128)
    + ((bytes[offset + 4] & 0xfe) >> 1);
}

/** 以原前缀（PTS-only / PTS+DTS / DTS）写回 33 位时间戳，保留 marker 位。 */
function writeTimestamp(bytes, offset, value, prefix) {
  const v = ((value % PTS_MODULO) + PTS_MODULO) % PTS_MODULO;
  bytes[offset] = prefix | (((Math.floor(v / 1073741824) & 0x07) << 1) | 1);
  bytes[offset + 1] = Math.floor(v / 4194304) & 0xff;
  bytes[offset + 2] = (((Math.floor(v / 32768) & 0x7f) << 1) | 1);
  bytes[offset + 3] = Math.floor(v / 128) & 0xff;
  bytes[offset + 4] = (((v & 0x7f) << 1) | 1);
}

/** 两个 33 位时间戳的有符号差（处理 26.5 小时回绕）。 */
function wrapDelta(delta) {
  let d = delta % PTS_MODULO;
  if (d > PTS_HALF) d -= PTS_MODULO;
  else if (d < -PTS_HALF) d += PTS_MODULO;
  return d;
}

/**
 * 扫描一个 TS 分片中的所有 PES 头，收集视频/音频的 PTS、DTS 及其在字节数组中的位置。
 * 返回 null 表示这不是可解析的 TS 分片（将保持原样，不修改）。
 */
export function parseTsPesTimestamps(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const packetCount = Math.floor(bytes.byteLength / TS_PACKET_SIZE);
  if (packetCount === 0) return null;

  const entries = [];
  let badPackets = 0;
  for (let packet = 0; packet < packetCount; packet += 1) {
    const start = packet * TS_PACKET_SIZE;
    const end = start + TS_PACKET_SIZE;
    if (bytes[start] !== 0x47) {
      badPackets += 1;
      continue;
    }
    const payloadUnitStart = (bytes[start + 1] & 0x40) !== 0;
    if (!payloadUnitStart) continue;
    const adaptationControl = (bytes[start + 3] >> 4) & 0x03;
    let pos = start + 4;
    if (adaptationControl & 0x02) {
      if (pos >= end) continue;
      pos += 1 + bytes[pos];
    }
    if (!(adaptationControl & 0x01) || pos + 9 > end) continue;
    if (!(bytes[pos] === 0x00 && bytes[pos + 1] === 0x00 && bytes[pos + 2] === 0x01)) continue;

    const streamId = bytes[pos + 3];
    let kind = '';
    if (streamId >= VIDEO_STREAM_MIN && streamId <= VIDEO_STREAM_MAX) kind = 'video';
    else if (streamId >= AUDIO_STREAM_MIN && streamId <= AUDIO_STREAM_MAX) kind = 'audio';
    else continue;

    const flags = bytes[pos + 7] & 0xc0;
    if (flags !== 0x80 && flags !== 0xc0) continue; // 00: 无时间戳；01: 禁止；只有 10 / 11 可解析
    const ptsOffset = pos + 9;
    if (ptsOffset + 5 > end) continue;
    if (flags === 0xc0 && ptsOffset + 10 > end) continue;
    const pts = readTimestamp(bytes, ptsOffset);
    const ptsPrefix = bytes[ptsOffset] & 0xf0;
    let dts = null;
    let dtsOffset = -1;
    let dtsPrefix = 0;
    if (flags === 0xc0) {
      dtsOffset = ptsOffset + 5;
      dts = readTimestamp(bytes, dtsOffset);
      dtsPrefix = bytes[dtsOffset] & 0xf0;
    }
    entries.push({ kind, pts, ptsOffset, ptsPrefix, dts, dtsOffset, dtsPrefix });
  }

  // 容忍极少数损坏包；同步字节错误比例过高则说明并非 MPEG-TS（或数据损坏），不贸然改写。
  if (badPackets > Math.max(2, Math.floor(packetCount * 0.02))) return null;
  if (!entries.length) return null;
  return { entries, packetCount, badPackets };
}

/**
 * 就地修正一组 TS 分片的 PES 时间戳，使其对齐到连续的播放列表时间轴。
 *
 * @param {Uint8Array[]} chunks - 已解密的 TS 分片（按播放顺序）。可解析的分片会被就地改写。
 * @param {{durations?: number[]}} timeline - 与 chunks 对齐的各分片 EXTINF 时长（秒）。
 * @returns {{total:number, parsed:number, skipped:number, reanchored:number, adjustedTimestamps:number, videoChunks:number, audioChunks:number}}
 */
export function normalizeTsTimeline(chunks, timeline = {}) {
  const stats = { total: chunks.length, parsed: 0, skipped: 0, reanchored: 0, adjustedTimestamps: 0, videoChunks: 0, audioChunks: 0 };
  if (!Array.isArray(chunks) || !chunks.length) return stats;
  const durations = Array.isArray(timeline?.durations) ? timeline.durations : [];

  let previousRawAnchor = null;
  let previousShift = 0;
  let previousVideoEnd = null;
  let cumulativeSeconds = 0;

  for (let index = 0; index < chunks.length; index += 1) {
    const original = chunks[index];
    if (!(original instanceof Uint8Array)) continue;
    const parsed = parseTsPesTimestamps(original);

    if (parsed) {
      const first = parsed.entries[0];
      const reference = first.dts != null ? first.dts : first.pts;
      const videoEntry = parsed.entries.find((entry) => entry.kind === 'video');
      const audioEntry = parsed.entries.find((entry) => entry.kind === 'audio');
      const anchorEntry = videoEntry || audioEntry || first;
      const anchorValue = anchorEntry.dts != null ? anchorEntry.dts : anchorEntry.pts;
      const anchorAbs = reference + wrapDelta(anchorValue - reference);
      const targetTicks = Math.round(cumulativeSeconds * TS_CLOCK_RATE);

      // 分段实际 DTS 跨度有时会略大于 EXTINF（B 帧重排、开放 GOP、分片器取整）。
      // 若下一片直接锚定到偏小的 EXTINF 累计时间，就会与上一片末尾的 DTS 重叠，
      // mux.js 会产生非单调 DTS、巨大 sample duration，播放器定位预览因此花屏。
      // 记录上一片视频最后一个 DTS 再加一个估计帧间隔，作为下一片起始时间的下限。
      const videoEntries = parsed.entries.filter((entry) => entry.kind === 'video');
      if (videoEntries.length) stats.videoChunks += 1;
      if (parsed.entries.some((entry) => entry.kind === 'audio')) stats.audioChunks += 1;
      let videoMinDtsAbs = null;
      let videoMaxDtsAbs = null;
      let videoStep = 0;
      if (videoEntries.length) {
        const dtsValues = videoEntries.map((entry) => {
          const raw = entry.dts != null ? entry.dts : entry.pts;
          return anchorAbs + wrapDelta(raw - anchorValue);
        });
        videoMinDtsAbs = Math.min(...dtsValues);
        videoMaxDtsAbs = Math.max(...dtsValues);
        if (dtsValues.length > 1) {
          videoStep = Math.max(0, Math.round((videoMaxDtsAbs - videoMinDtsAbs) / (dtsValues.length - 1)));
        }
      }

      let reanchor = previousRawAnchor == null;
      if (!reanchor) {
        const rawDelta = wrapDelta(anchorAbs - previousRawAnchor);
        const previousDuration = index > 0 && Number.isFinite(durations[index - 1]) && durations[index - 1] > 0
          ? durations[index - 1]
          : 0;
        const expected = previousDuration * TS_CLOCK_RATE;
        // 正常连续分片的首个 DTS 间隔应接近上一片 EXTINF；允许最多 0.35s 的容器/取整误差。
        const tolerance = Math.max(9000, Math.min(31500, Math.round(expected * 0.25)));
        if (!(expected > 0) || Math.abs(rawDelta - expected) > tolerance) reanchor = true;
      }

      let shift = reanchor ? targetTicks - anchorAbs : previousShift;
      if (reanchor && previousVideoEnd != null && videoMinDtsAbs != null) {
        // 只允许把分片向后推到上一片结束之后，绝不能向前压到上一片末尾之前。
        const minShift = previousVideoEnd - videoMinDtsAbs;
        if (shift < minShift) shift = minShift;
      }
      if (reanchor) stats.reanchored += 1;

      for (const entry of parsed.entries) {
        const newPts = ((entry.pts + shift) % PTS_MODULO + PTS_MODULO) % PTS_MODULO;
        if (newPts !== entry.pts) {
          writeTimestamp(original, entry.ptsOffset, newPts, entry.ptsPrefix);
          stats.adjustedTimestamps += 1;
        }
        if (entry.dts != null) {
          const newDts = ((entry.dts + shift) % PTS_MODULO + PTS_MODULO) % PTS_MODULO;
          if (newDts !== entry.dts) {
            writeTimestamp(original, entry.dtsOffset, newDts, entry.dtsPrefix);
            stats.adjustedTimestamps += 1;
          }
        }
      }

      previousRawAnchor = anchorAbs;
      previousShift = shift;
      if (videoMaxDtsAbs != null) previousVideoEnd = videoMaxDtsAbs + shift + videoStep;
      else previousVideoEnd = null;
      stats.parsed += 1;
    } else {
      // 不可解析的分片保持原样，并中断连续性判断；后续可解析分片会重新锚定到时间轴。
      previousRawAnchor = null;
      previousShift = 0;
      previousVideoEnd = null;
      stats.skipped += 1;
    }

    const duration = Number.isFinite(durations[index]) && durations[index] > 0 ? durations[index] : 0;
    cumulativeSeconds += duration;
  }

  return stats;
}
