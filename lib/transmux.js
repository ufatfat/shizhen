// 拾帧 · MPEG-TS → 标准交织 MP4 转封装（mux.js + fMP4→MP4 重封装）
// 与 offscreen 页面及 Node 集成测试共用同一套生产逻辑：
// 先把分片的 PES 时间戳对齐到播放列表时间轴，再交给 mux.js 转封装为 fMP4，
// 最后由 lib/mp4-remux.js 转为带完整 stts/ctts/stss/stco 索引与音视频交织的标准 fast-start MP4。
// 输入分片会被就地修正时间戳——这样即使 mux.js 转封装失败、下载器回退保存原始 TS，回退文件的时间轴也更健康。

import { remuxFmp4ToMp4 } from './mp4-remux.js';
import { normalizeTsTimeline } from './ts-timeline.js';

/**
 * @param {Uint8Array[]} tsChunks 已解密的 MPEG-TS 分片（按播放顺序）
 * @param {{durations?: number[]}} timeline 与 tsChunks 对齐的分片 EXTINF 时长（秒）
 * @param {{muxjs?: object, keepOriginalTimestamps?: boolean, standardMp4?: boolean}} options
 * @returns {Uint8Array[]} 标准 MP4（ftyp + moov + mdatHeader + 交织 chunk 切片），或 standardMp4=false 时的 fMP4 片段
 */
export function transmuxTsToMp4(tsChunks, timeline = {}, { muxjs = globalThis.muxjs, keepOriginalTimestamps = false, standardMp4 = true } = {}) {
  if (!Array.isArray(tsChunks) || tsChunks.length === 0) {
    throw new Error('没有可转封装的 TS 分片');
  }
  if (!muxjs || !muxjs.mp4 || typeof muxjs.mp4.Transmuxer !== 'function') {
    throw new Error('转封装组件未加载');
  }

  // 关键修复：分片 PTS/DTS 重置或跳变时，直接拼接会让 mux.js 的时间轴进入 2^32 量级并导致只可播放前几段。
  const stats = normalizeTsTimeline(tsChunks, timeline);

  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps });
  const events = [];
  transmuxer.on('data', (segment) => {
    if (segment && segment.data && segment.data.byteLength > 0) events.push(segment);
  });
  for (const chunk of tsChunks) {
    transmuxer.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
  }
  transmuxer.flush();
  if (!events.length) throw new Error('转封装器没有解析出可用的媒体数据');
  const hasVideoTrack = events.some((event) => event.type === 'video' || event.type === 'combined' || (event.info && Number.isFinite(event.info.width)));
  if (stats.videoChunks > 0 && !hasVideoTrack) {
    // mux.js 6.3 只支持 H.264 视频。HEVC/H.265 等编码的 TS 里仍有视频 PES，但 mux.js 只解析得出音频轨；
    // 若不检查就会把“仅含音频的 MP4”当成转封装成功，视频内容被静默丢失。抛错让下载器回退保存原始 .ts。
    throw new Error('转封装器未识别到视频轨（可能是不支持的视频编码，如 H.265/HEVC），已回退为原始 TS');
  }

  // 单个 MP4 文件只需要一份初始化段（ftyp + moov），后续是连续的 moof + mdat。
  const parts = [];
  const firstInit = events[0].initSegment;
  if (firstInit && firstInit.byteLength > 0) {
    parts.push(firstInit instanceof Uint8Array ? firstInit : new Uint8Array(firstInit));
  }
  for (const event of events) {
    parts.push(event.data instanceof Uint8Array ? event.data : new Uint8Array(event.data));
  }
  if (!parts.length) throw new Error('转封装器返回了空数据');
  if (!standardMp4) return parts;
  // 将 mux.js 产出的无索引单 moof fMP4 重封装为标准 fast-start 交织 MP4，解决拖动进度条视频卡顿与预览兼容性问题。
  return remuxFmp4ToMp4(parts);
}
