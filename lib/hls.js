// 拾帧 · HLS 引擎
// 纯 ES Module，无 DOM 专属依赖：浏览器 offscreen / sidepanel 与 Node 测试共用。
// 支持：master / media 播放列表、TS 与 fMP4、AES-128 解密、BYTERANGE、EXT-X-MAP、取消。
// 不处理 DRM（SAMPLE-AES / FairPlay / Widevine 等），也不会绕过任何访问控制。

import { formatBitrate } from './utils.js';

const TS_PACKET_SIZE = 188;

export class HlsError extends Error {
  constructor(message, code = 'HLS_ERROR', cause) {
    super(message);
    this.name = 'HlsError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

export function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 20);
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new DOMException('下载已取消', 'AbortError');
  }
}

export function isMasterPlaylist(text) {
  return /^#EXT-X-STREAM-INF:/m.test(text || '');
}

export function parseAttributeList(input) {
  const result = {};
  const s = String(input || '');
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ',' || s[i] === ' ' || s[i] === '\t')) i += 1;
    if (i >= s.length) break;
    const eq = s.indexOf('=', i);
    if (eq < 0) break;
    const key = s.slice(i, eq).trim();
    i = eq + 1;
    let value = '';
    if (s[i] === '"') {
      i += 1;
      let out = '';
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) {
          i += 1;
        }
        out += s[i];
        i += 1;
      }
      if (i < s.length && s[i] === '"') i += 1;
      value = out;
    } else {
      const comma = s.indexOf(',', i);
      const end = comma < 0 ? s.length : comma;
      value = s.slice(i, end).trim();
      i = end;
    }
    if (key) result[key] = value;
  }
  return result;
}

function resolveUri(uri, baseUrl, code = 'INVALID_URI') {
  if (!uri) throw new HlsError('播放列表包含空地址', code);
  try {
    return new URL(uri, baseUrl).href;
  } catch (error) {
    throw new HlsError(`播放列表中的地址无效：${uri}`, code, error);
  }
}

function splitLines(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function ensurePlaylist(text) {
  const lines = splitLines(text);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new HlsError('返回的内容不是有效的 M3U8 播放列表', 'INVALID_PLAYLIST');
  }
  return lines;
}

function parseByteRange(spec, previousEnd = 0) {
  const match = /^(\d+)(?:@(\d+))?$/.exec(String(spec || '').trim());
  if (!match) return null;
  const length = Number(match[1]);
  const start = match[2] != null ? Number(match[2]) : previousEnd;
  if (!Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(start) || start < 0) return null;
  return { start, end: start + length - 1, length };
}

/**
 * 解析 master（多码率）播放列表。返回变体与音频 rendition；所有 URI 已绝对化。
 */
export function parseMasterPlaylist(text, baseUrl) {
  const lines = ensurePlaylist(text);
  const variants = [];
  const audioRenditions = [];
  let pending = null;
  const byUrl = new Map();

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
      const bandwidth = Number(attrs.BANDWIDTH) || 0;
      const averageBandwidth = Number(attrs['AVERAGE-BANDWIDTH']) || 0;
      let width = 0;
      let height = 0;
      if (attrs.RESOLUTION) {
        const m = /^(\d+)[xX](\d+)$/.exec(attrs.RESOLUTION);
        if (m) {
          width = Number(m[1]);
          height = Number(m[2]);
        }
      }
      pending = {
        bandwidth,
        averageBandwidth,
        width,
        height,
        codecs: attrs.CODECS || '',
        frameRate: Number(attrs['FRAME-RATE']) || 0,
        audioGroup: attrs.AUDIO || '',
        videoRange: attrs['VIDEO-RANGE'] || '',
        name: attrs.NAME || '',
      };
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      if (String(attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs.URI) {
        audioRenditions.push({
          groupId: attrs['GROUP-ID'] || '',
          name: attrs.NAME || '',
          language: attrs.LANGUAGE || '',
          isDefault: attrs.DEFAULT === 'YES',
          autoSelect: attrs.AUTOSELECT === 'YES',
          channels: attrs.CHANNELS || '',
          uri: resolveUri(attrs.URI, baseUrl),
        });
      }
    } else if (line.startsWith('#')) {
      // EXT-X-I-FRAME-STREAM-INF、EXT-X-SESSION-KEY 等不参与普通变体列表。
      if (line.startsWith('#EXT-X-STREAM-INF')) continue;
    } else if (pending) {
      const url = resolveUri(line, baseUrl);
      const variant = { ...pending, url };
      const existing = byUrl.get(url);
      if (!existing || variant.bandwidth > existing.bandwidth) {
        if (existing) {
          const idx = variants.indexOf(existing);
          if (idx >= 0) variants[idx] = variant;
        } else {
          variants.push(variant);
        }
        byUrl.set(url, variant);
      }
      pending = null;
    }
  }

  if (!variants.length) {
    throw new HlsError('master 播放列表中没有可用的清晰度', 'EMPTY_MASTER');
  }
  return { isMaster: true, variants, audioRenditions };
}

/**
 * 解析 media（分片）播放列表。返回分片、加密信息、EXT-X-MAP 与时长。
 */
export function parseMediaPlaylist(text, baseUrl) {
  const lines = ensurePlaylist(text);
  if (isMasterPlaylist(text)) {
    throw new HlsError('这是 master 播放列表，需要先选择清晰度', 'MASTER_PLAYLIST');
  }

  let mediaSequence = 0;
  let targetDuration = 0;
  let playlistType = '';
  let endList = false;
  let pendingDuration = null;
  let pendingByteRangeSpec = null;
  let pendingGap = false;
  let pendingDiscontinuity = false;
  let pendingKeyMethods = new Set();
  let keysByFormat = new Map();
  let currentMap = null;
  const rangeEndByUrl = new Map();
  const segments = [];

  const currentKey = () => keysByFormat.get('identity') || keysByFormat.values().next().value || null;

  for (const line of lines) {
    if (!line.startsWith('#')) {
      if (pendingDuration == null) {
        // 某些播放列表会在第一个分片前放置注释以外的裸 URI，这是无效的。
        throw new HlsError('播放列表分片缺少 EXTINF 时长信息', 'INVALID_PLAYLIST');
      }
      const url = resolveUri(line, baseUrl);
      let byteRange = null;
      if (String(pendingByteRangeSpec || '').trim()) {
        byteRange = parseByteRange(pendingByteRangeSpec, rangeEndByUrl.get(url) || 0);
        if (!byteRange) throw new HlsError('EXT-X-BYTERANGE 格式无效', 'INVALID_PLAYLIST');
        rangeEndByUrl.set(url, byteRange.end + 1);
      }
      const sequence = mediaSequence + segments.length;
      segments.push({
        url,
        duration: pendingDuration,
        sequence,
        key: currentKey(),
        map: currentMap,
        byteRange,
        gap: pendingGap,
        discontinuity: pendingDiscontinuity,
      });
      pendingDuration = null;
      pendingByteRangeSpec = null;
      pendingGap = false;
      pendingDiscontinuity = false;
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const raw = line.slice('#EXTINF:'.length);
      const comma = raw.indexOf(',');
      const value = parseFloat(comma >= 0 ? raw.slice(0, comma) : raw);
      pendingDuration = Number.isFinite(value) && value >= 0 ? value : 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const n = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim());
      if (Number.isSafeInteger(n) && n >= 0) mediaSequence = n;
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length).trim()) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim();
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
      continue;
    }
    if (line.startsWith('#EXT-X-GAP')) {
      pendingGap = true;
      continue;
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY') && !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRangeSpec = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      const mapUrl = resolveUri(attrs.URI, baseUrl);
      const byteRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null;
      if (attrs.BYTERANGE && !byteRange) throw new HlsError('EXT-X-MAP 的 BYTERANGE 格式无效', 'INVALID_PLAYLIST');
      currentMap = { url: mapUrl, byteRange, key: currentKey() };
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = String(attrs.METHOD || 'NONE').trim().toUpperCase();
      pendingKeyMethods.add(method);
      if (method === 'NONE') {
        keysByFormat = new Map();
        continue;
      }
      const format = attrs.KEYFORMAT || 'identity';
      const key = {
        method,
        keyFormat: format,
        uri: attrs.URI ? resolveUri(attrs.URI, baseUrl) : null,
        iv: attrs.IV || null,
      };
      keysByFormat.set(format, key);
      continue;
    }
  }

  const duration = segments.reduce((sum, seg) => sum + (Number.isFinite(seg.duration) ? seg.duration : 0), 0);
  const encryptionMethods = Array.from(new Set(segments.filter((s) => s.key).map((s) => s.key.method)));
  const keyFormats = Array.from(new Set(segments.filter((s) => s.key).map((s) => s.key.keyFormat || 'identity')));
  const hasMap = segments.some((s) => Boolean(s.map));
  return {
    isMaster: false,
    segments,
    mediaSequence,
    targetDuration,
    playlistType,
    endList,
    duration,
    hasMap,
    encryptionMethods,
    keyFormats,
    pendingKeyMethods: Array.from(pendingKeyMethods),
  };
}

function qualityLabel({ height, bandwidth }) {
  if (Number.isFinite(height) && height > 0) return `${Math.round(height)}p`;
  if (Number.isFinite(bandwidth) && bandwidth > 0) {
    return formatBitrate(bandwidth).replace(' Mbps', 'M').replace(' kbps', 'K');
  }
  return '原始清晰度';
}

function variantSort(a, b) {
  const areaA = (a.width || 0) * (a.height || 0);
  const areaB = (b.width || 0) * (b.height || 0);
  if (areaB !== areaA) return areaB - areaA;
  return (b.bandwidth || 0) - (a.bandwidth || 0);
}

function summarizeMedia(parsed, { label, bandwidth = 0, audioGroup = '' } = {}) {
  const methods = parsed.encryptionMethods;
  const unsupportedMethods = methods.filter((m) => m !== 'AES-128');
  const nonIdentityFormats = parsed.keyFormats.filter((f) => f !== 'identity');
  let reason = '';
  if (!parsed.segments.length) {
    reason = '播放列表中没有可下载的分片';
  } else if (!parsed.endList) {
    reason = '这是直播流（缺少结束标记），当前版本仅支持点播 HLS';
  } else if (audioGroup) {
    reason = '该清晰度使用独立音频轨，当前版本暂不支持音视频合并';
  } else if (unsupportedMethods.length || nonIdentityFormats.length) {
    reason = `不支持该加密方式${unsupportedMethods.length ? `（${unsupportedMethods.join('、')}）` : ''}或 DRM 密钥格式；本扩展不会绕过 DRM`;
  } else if (!parsed.segments.some((s) => !s.gap)) {
    reason = '播放列表中的分片均为空（EXT-X-GAP）';
  }
  const activeSegments = parsed.segments.filter((s) => !s.gap);
  const first = activeSegments[0];
  const firstExt = first ? getPathExtension(first.url) : '';
  let container = parsed.hasMap ? 'fmp4' : 'auto';
  if (first && !parsed.hasMap && /^(m4s|mp4)$/i.test(firstExt)) container = 'missing-map';
  if (!reason) {
    if (container === 'missing-map') {
      reason = '播放列表缺少初始化分片（EXT-X-MAP），无法合并为 MP4';
    } else if (!parsed.hasMap && /^(mp3|ac3|ec3|eac3)$/i.test(firstExt)) {
      reason = `暂不支持该 Packed Audio 格式（.${firstExt}）；当前支持 MPEG-TS、fMP4 与 ADTS/AAC`;
    }
  }

  return {
    supported: reason === '',
    reason,
    live: !parsed.endList,
    duration: parsed.duration,
    segmentCount: activeSegments.length,
    encrypted: methods.includes('AES-128'),
    encryption: methods.includes('AES-128') ? 'AES-128' : '',
    container,
    label: label || qualityLabel({ height: 0, bandwidth }),
    bandwidth,
  };
}

function getPathExtension(url) {
  try {
    const path = new URL(url).pathname;
    const m = path.match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function describeFetchError(error) {
  const raw = String(error?.message || error || '').trim();
  if (/failed to fetch|networkerror|load failed|fetch failed/i.test(raw)) {
    return '无法连接该资源（网络不可达、权限不足或站点防盗链限制）';
  }
  return raw || '未知网络错误';
}

async function request(url, { fetchImpl = fetch, signal, headers = {} } = {}) {
  throwIfAborted(signal);
  // 安全白名单：播放列表里解析出的所有实际请求（变体、分片、密钥、初始化段）只能是 http/https。
  // 防止不可信播放列表通过 data:、file: 等协议借用扩展的 host permissions 发起请求。
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HlsError('不支持的资源地址协议，仅允许 http/https', 'UNSUPPORTED_URI');
    }
  } catch (error) {
    if (error instanceof HlsError) throw error;
    throw new HlsError('资源地址格式无效', 'INVALID_URL');
  }
  try {
    return await fetchImpl(url, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      headers,
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new HlsError(`网络请求失败：${describeFetchError(error)}`, 'NETWORK_ERROR', error);
  }
}

async function fetchPlaylistText(url, options = {}) {
  const response = await request(url, options);
  if (!response.ok) {
    throw new HlsError(`读取播放列表失败（HTTP ${response.status}）`, 'HTTP_ERROR');
  }
  let text;
  try {
    text = await response.text();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new HlsError('读取播放列表内容失败', 'NETWORK_ERROR', error);
  }
  if (!text || text.length > 20 * 1024 * 1024) {
    throw new HlsError('播放列表内容为空或异常过大', 'INVALID_PLAYLIST');
  }
  return { text, url: response.url || url };
}

/**
 * 探测 HLS：返回清晰度列表、时长、是否直播、加密与可下载性。
 * 对于 master 播放列表，会并行读取每个变体的 media 播放列表，以给出准确的时长与限制原因。
 */
export async function probeHls(sourceUrl, { fetchImpl = fetch, signal } = {}) {
  try {
    const parsedUrl = new URL(sourceUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new HlsError('仅支持 http/https 的 HLS 地址', 'INVALID_URL');
    }
  } catch (error) {
    if (error instanceof HlsError) throw error;
    throw new HlsError('HLS 地址格式无效', 'INVALID_URL');
  }

  const first = await fetchPlaylistText(sourceUrl, { fetchImpl, signal });
  if (!isMasterPlaylist(first.text)) {
    const parsed = parseMediaPlaylist(first.text, first.url);
    const summary = summarizeMedia(parsed, { label: '原始清晰度' });
    return {
      url: first.url,
      isMaster: false,
      variants: [{ id: 'original', url: first.url, bandwidth: 0, width: 0, height: 0, codecs: '', frameRate: 0, audioGroup: '', ...summary }],
    };
  }

  const master = parseMasterPlaylist(first.text, first.url);
  const sorted = [...master.variants].sort(variantSort);
  // 只有实际关联到「带 URI 的独立音频 rendition」才需要拒绝；AUDIO 组全部没有 URI 时音频已混在变体流中。
  const separateAudioGroups = new Set(master.audioRenditions.filter((rendition) => rendition.uri).map((rendition) => rendition.groupId));
  const results = [];
  // 通常只探测最高画质的前 16 个变体；如果这一批全部不可用，再继续探测下一批，避免更高画质的 DRM 项挡住可下载项。
  // 上限 48 个，防止异常 master 让网络请求无限膨胀。
  for (let offset = 0; offset < sorted.length && offset < 48; offset += 16) {
    const batch = sorted.slice(offset, offset + 16);
    const batchResults = await Promise.all(batch.map(async (variant, localIndex) => {
      const index = offset + localIndex;
      const base = {
        id: `v${index}`,
        url: variant.url,
        bandwidth: variant.bandwidth || variant.averageBandwidth || 0,
        width: variant.width,
        height: variant.height,
        codecs: variant.codecs,
        frameRate: variant.frameRate,
        audioGroup: variant.audioGroup,
        label: qualityLabel(variant),
      };
      if (variant.audioGroup && separateAudioGroups.has(variant.audioGroup)) {
        return {
          ...base,
          supported: false,
          reason: '该清晰度使用独立音频轨，当前版本暂不支持音视频合并',
          live: false,
          duration: 0,
          segmentCount: 0,
          encrypted: false,
          encryption: '',
          container: 'auto',
        };
      }
      try {
        const mediaFetched = await fetchPlaylistText(variant.url, { fetchImpl, signal });
        const parsed = parseMediaPlaylist(mediaFetched.text, mediaFetched.url);
        const summary = summarizeMedia(parsed, { label: base.label, bandwidth: base.bandwidth, audioGroup: '' });
        return { ...base, ...summary, url: variant.url };
      } catch (error) {
        if (isAbortError(error)) throw error;
        return {
          ...base,
          supported: false,
          reason: error instanceof HlsError ? error.message : `读取清晰度失败：${error?.message || error}`,
          live: false,
          duration: 0,
          segmentCount: 0,
          encrypted: false,
          encryption: '',
          container: 'auto',
        };
      }
    }));
    results.push(...batchResults);
    if (results.some((variant) => variant.supported)) break;
  }

  // 可下载的清晰度排在前面；两组内部保持高画质优先，并标出推荐项。
  results.sort((a, b) => Number(b.supported) - Number(a.supported) || variantSort(a, b));
  let recommendedMarked = false;
  for (const v of results) {
    if (v.supported && !recommendedMarked) {
      v.recommended = true;
      recommendedMarked = true;
    }
  }
  return { url: first.url, isMaster: true, variants: results };
}

// ---------------------------------------------------------------------------
// Debug 模式：列出 M3U8 中的分片（TS / fMP4 / 音频）及其绝对地址
// 这里只做解析与展示，不下载任何分片；分片数据仍由页面正常播放/下载流程处理。
// ---------------------------------------------------------------------------

function assertHttpPlaylistUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HlsError('仅支持 http/https 的 HLS 地址', 'INVALID_URL');
    }
  } catch (error) {
    if (error instanceof HlsError) throw error;
    throw new HlsError('HLS 地址格式无效', 'INVALID_URL');
  }
}

function describeSegmentUrl(url) {
  const extension = getPathExtension(url);
  if (extension === 'ts' || extension === 'm2ts' || extension === 'mts') {
    return { extension, kind: 'ts', label: 'TS' };
  }
  if (extension === 'm4s') return { extension, kind: 'm4s', label: 'M4S' };
  if (extension === 'mp4' || extension === 'm4v') return { extension, kind: 'mp4', label: 'MP4' };
  if (extension === 'aac') return { extension, kind: 'aac', label: 'AAC' };
  if (extension === 'mp3') return { extension, kind: 'mp3', label: 'MP3' };
  return { extension, kind: 'other', label: extension ? extension.toUpperCase() : '分片' };
}

function buildPlaylistInspection(parsed, playlistUrl) {
  const segments = parsed.segments.map((segment, index) => {
    const info = describeSegmentUrl(segment.url);
    const key = segment.key && segment.key.method !== 'NONE' ? segment.key : null;
    return {
      index: index + 1,
      sequence: segment.sequence,
      url: segment.url,
      extension: info.extension,
      type: info.kind,
      typeLabel: info.label,
      duration: segment.duration,
      byteRange: segment.byteRange ? { ...segment.byteRange } : null,
      gap: Boolean(segment.gap),
      discontinuity: Boolean(segment.discontinuity),
      encrypted: Boolean(key),
      keyMethod: key?.method || '',
      keyUri: key?.uri || '',
      hasInit: Boolean(segment.map),
    };
  });

  const initSegments = [];
  const seenInit = new Set();
  for (const segment of parsed.segments) {
    if (!segment.map) continue;
    const rangeKey = segment.map.byteRange ? `${segment.map.byteRange.start}-${segment.map.byteRange.end}` : '';
    const cacheKey = `${segment.map.url}|${rangeKey}`;
    if (seenInit.has(cacheKey)) continue;
    seenInit.add(cacheKey);
    initSegments.push({
      url: segment.map.url,
      byteRange: segment.map.byteRange ? { ...segment.map.byteRange } : null,
      encrypted: Boolean(segment.map.key && segment.map.key.method !== 'NONE'),
      keyMethod: segment.map.key?.method || '',
    });
  }

  const gapCount = segments.filter((segment) => segment.gap).length;
  return {
    url: playlistUrl,
    mediaSequence: parsed.mediaSequence,
    targetDuration: parsed.targetDuration,
    playlistType: parsed.playlistType || '',
    endList: parsed.endList,
    live: !parsed.endList,
    duration: parsed.duration,
    segmentCount: segments.length,
    gapCount,
    tsCount: segments.filter((segment) => segment.type === 'ts').length,
    encrypted: parsed.encryptionMethods.length > 0,
    encryptionMethods: parsed.encryptionMethods,
    hasInit: parsed.hasMap,
    initSegments,
    segments,
  };
}

/**
 * Debug：解析一个 M3U8 并返回可展示的分片列表。
 * - 如果传入的是 media 播放列表，直接返回它的分片。
 * - 如果传入的是 master 播放列表，返回全部变体，并默认查看第一个非独立音频的最高画质变体；
 *   切换清晰度时用 inspectHlsVariant(variant.url) 获取对应的 media 播放列表。
 * 返回的每个 segment.url / initSegments[].url 都是根据清单相对地址解析出的绝对 URL，不会下载分片内容。
 */
export async function inspectHlsSource(sourceUrl, { fetchImpl = fetch, signal } = {}) {
  assertHttpPlaylistUrl(sourceUrl);
  const first = await fetchPlaylistText(sourceUrl, { fetchImpl, signal });

  if (!isMasterPlaylist(first.text)) {
    const parsed = parseMediaPlaylist(first.text, first.url);
    return {
      url: first.url,
      isMaster: false,
      variants: [],
      selectedVariantUrl: first.url,
      selectedVariantLabel: '原始清晰度',
      playlist: buildPlaylistInspection(parsed, first.url),
    };
  }

  const master = parseMasterPlaylist(first.text, first.url);
  const separateAudioGroups = new Set(master.audioRenditions.map((rendition) => rendition.groupId));
  const variants = [...master.variants].sort(variantSort).map((variant, index) => ({
    id: `v${index}`,
    url: variant.url,
    label: qualityLabel(variant),
    width: variant.width || 0,
    height: variant.height || 0,
    bandwidth: variant.bandwidth || variant.averageBandwidth || 0,
    codecs: variant.codecs || '',
    frameRate: variant.frameRate || 0,
    audioGroup: variant.audioGroup || '',
    independentAudio: Boolean(variant.audioGroup && separateAudioGroups.has(variant.audioGroup)),
  }));

  const selected = variants.find((variant) => !variant.independentAudio) || variants[0];
  // 选中的变体通常已经是 http(s)，且 request() 会再次校验；直接读取它的 media 播放列表。
  const media = await inspectHlsVariant(selected.url, { fetchImpl, signal });
  return {
    url: first.url,
    isMaster: true,
    variants,
    selectedVariantUrl: selected.url,
    selectedVariantLabel: selected.label,
    playlist: media.playlist,
  };
}

/**
 * Debug：读取指定清晰度（变体地址）的 media 播放列表并返回分片列表。
 * 只接受 media 播放列表；如果该地址仍返回 master 列表会抛出 MASTER_PLAYLIST。
 */
export async function inspectHlsVariant(variantUrl, { fetchImpl = fetch, signal } = {}) {
  assertHttpPlaylistUrl(variantUrl);
  const first = await fetchPlaylistText(variantUrl, { fetchImpl, signal });
  if (isMasterPlaylist(first.text)) {
    throw new HlsError('该地址仍是 master 播放列表，请选择具体清晰度', 'MASTER_PLAYLIST');
  }
  const parsed = parseMediaPlaylist(first.text, first.url);
  return {
    url: variantUrl,
    resolvedUrl: first.url,
    playlist: buildPlaylistInspection(parsed, first.url),
  };
}

export function looksLikeTs(bytes) {
  if (!bytes || bytes.length < TS_PACKET_SIZE * 2 + 1) {
    // 单个完整 TS 包也接受
    if (bytes && bytes.length >= TS_PACKET_SIZE && bytes[0] === 0x47 && (bytes.length < TS_PACKET_SIZE + 1 || bytes[TS_PACKET_SIZE] === 0x47)) return true;
    return false;
  }
  return bytes[0] === 0x47 && bytes[TS_PACKET_SIZE] === 0x47 && bytes[TS_PACKET_SIZE * 2] === 0x47;
}

export function looksLikeAdts(bytes) {
  if (!bytes || bytes.length < 7) return false;
  // ADTS syncword: 12 bits 0xFFF, layer bits must be 00.
  return bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
}

/** 去掉分片开头的 ID3v2 标签（Packed Audio 的每个 HLS 分片都允许带 ID3 PRIV 时间戳）。 */
export function stripLeadingId3(bytes) {
  if (!bytes) return bytes;
  let offset = 0;
  // 连续多个 ID3 标签也一并跳过；限制循环次数与边界，避免畸形输入。
  for (let guard = 0; guard < 8 && bytes.byteLength - offset >= 10; guard += 1) {
    if (!(bytes[offset] === 0x49 && bytes[offset + 1] === 0x44 && bytes[offset + 2] === 0x33)) break;
    const version = bytes[offset + 3];
    const revision = bytes[offset + 4];
    if (version === 0xff || revision === 0xff) break;
    const b6 = bytes[offset + 6];
    const b7 = bytes[offset + 7];
    const b8 = bytes[offset + 8];
    const b9 = bytes[offset + 9];
    if ((b6 | b7 | b8 | b9) & 0x80) break; // 不是合法的 synchsafe 长度
    const size = (b6 << 21) | (b7 << 14) | (b8 << 7) | b9;
    const footer = (bytes[offset + 5] & 0x10) !== 0 ? 10 : 0;
    const total = 10 + size + footer;
    if (total <= 0 || offset + total > bytes.byteLength) break;
    offset += total;
  }
  return offset === 0 ? bytes : bytes.subarray(offset);
}

function concatUint8(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function parseIv(ivHex, sequence) {
  const iv = new Uint8Array(16);
  if (ivHex) {
    const clean = String(ivHex).trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length > 32) {
      throw new HlsError('EXT-X-KEY 的 IV 不是有效的 128 位十六进制数', 'INVALID_IV');
    }
    const padded = clean.padStart(32, '0');
    for (let i = 0; i < 16; i += 1) iv[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    return iv;
  }
  // 未显式给出 IV 时，按 RFC 8216 使用媒体序列号的 128 位大端表示。
  const view = new DataView(iv.buffer);
  view.setBigUint64(8, BigInt(sequence) & 0xffffffffffffffffn);
  return iv;
}

async function readBody(response, { signal, onProgress, expectedLength = 0 } = {}) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const data = new Uint8Array(await response.arrayBuffer());
    onProgress?.(data.byteLength, expectedLength || data.byteLength);
    return data;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        received += value.byteLength;
        onProgress?.(received, expectedLength);
      }
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      /* 忽略取消时的二次错误 */
    }
    if (isAbortError(error)) throw error;
    throw new HlsError(`读取媒体分片失败：${describeFetchError(error)}`, 'NETWORK_ERROR', error);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 忽略 */
    }
  }
  return concatUint8(chunks);
}

async function fetchBytes(url, { fetchImpl, signal, headers = {}, range = null, onProgress, expectedLength, rangeFallbackCache = null } = {}) {
  if (range && rangeFallbackCache && rangeFallbackCache.has(url)) {
    // 该 URL 之前已经证明不支持 Range：直接复用缓存的整份响应，避免每个分片都重新下载整个文件。
    const full = await rangeFallbackCache.get(url);
    const cached = trimRange(full, range, 200);
    onProgress?.(cached.byteLength, cached.byteLength);
    return cached;
  }
  const requestHeaders = { ...headers, ...byteRangeHeader(range) };
  const response = await request(url, { fetchImpl, signal, headers: requestHeaders });
  if (!response.ok) {
    throw new HlsError(`下载媒体数据失败（HTTP ${response.status}）`, 'HTTP_ERROR');
  }
  const contentLength = Number(response.headers.get('content-length')) || 0;
  try {
    let data = await readBody(response, {
      signal,
      onProgress,
      expectedLength: expectedLength || (range ? range.length : contentLength),
    });
    if (range) {
      if (response.status === 200 && rangeFallbackCache) {
        // 保存完整响应（未裁剪）；同一个资源的后续区间将从这里切片。
        rangeFallbackCache.set(url, Promise.resolve(data));
      }
      data = trimRange(data, range, response.status);
    }
    return data;
  } catch (error) {
    if (isAbortError(error) || error instanceof HlsError) throw error;
    throw new HlsError(`读取媒体数据失败：${describeFetchError(error)}`, 'NETWORK_ERROR', error);
  }
}

async function fetchKey(keyUrl, { fetchImpl, signal }) {
  const bytes = await fetchBytes(keyUrl, { fetchImpl, signal });
  if (bytes.byteLength !== 16) {
    throw new HlsError('AES-128 密钥长度不是 16 字节', 'INVALID_KEY');
  }
  try {
    return await crypto.subtle.importKey('raw', bytes, { name: 'AES-CBC' }, false, ['decrypt']);
  } catch (error) {
    throw new HlsError('无法导入 AES-128 密钥', 'INVALID_KEY', error);
  }
}

async function decryptAes128(data, cryptoKey, iv) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data));
  } catch (error) {
    throw new HlsError('AES-128 解密失败：密钥、IV 或加密数据不匹配', 'DECRYPT_ERROR', error);
  }
}

function validateSegmentsForDownload(parsed) {
  if (!parsed.segments.length) throw new HlsError('播放列表中没有可下载的分片', 'EMPTY_PLAYLIST');
  if (!parsed.endList) throw new HlsError('这是直播流（缺少结束标记），当前版本仅支持点播 HLS', 'LIVE_NOT_SUPPORTED');
  if (!parsed.segments.some((s) => !s.gap)) throw new HlsError('播放列表中的分片均为空（EXT-X-GAP）', 'EMPTY_PLAYLIST');
  for (const seg of parsed.segments) {
    const key = seg.key;
    if (!key || key.method === 'NONE') continue;
    if (key.method !== 'AES-128') {
      throw new HlsError(`不支持该加密方式（${key.method}），本扩展不会绕过 DRM`, 'UNSUPPORTED_ENCRYPTION');
    }
    if ((key.keyFormat || 'identity') !== 'identity') {
      throw new HlsError(`不支持该 DRM 密钥格式（${key.keyFormat}），本扩展不会绕过 DRM`, 'UNSUPPORTED_DRM');
    }
    if (!key.uri) throw new HlsError('AES-128 加密信息缺少密钥地址', 'MISSING_KEY_URI');
  }
}

function byteRangeHeader(range) {
  return range ? { Range: `bytes=${range.start}-${range.end}` } : {};
}

function trimRange(data, range, status) {
  if (!range) return data;
  // 有的静态服务器忽略 Range 返回 200 整个文件，这时在本地截取所需区间。
  if (status === 200) {
    const sliced = data.slice(range.start, Math.min(data.byteLength, range.end + 1));
    if (sliced.byteLength !== range.length) {
      throw new HlsError('服务器返回的数据短于请求的字节区间', 'RANGE_ERROR');
    }
    return sliced;
  }
  if (data.byteLength < range.length) {
    throw new HlsError('服务器返回的数据短于请求的字节区间', 'RANGE_ERROR');
  }
  return data.byteLength > range.length ? data.slice(0, range.length) : data;
}

/**
 * 下载并合并一个 HLS 点播流。
 * @param {object} input
 * @param {string} input.url  media 播放列表地址；如果误传 master 地址会自动选择推荐清晰度。
 * @param {Function} [input.onProgress]  进度回调。
 * @param {AbortSignal} [input.signal]
 * @param {Function} [input.fetchImpl]
 * @param {Function} [input.transmux]  可选：把 TS 分片数组转封装为 MP4 分片数组；第二参数为
 *   `{ durations: number[] }`（与分片对齐的 EXTINF 时间轴，用于修复 PTS/DTS 重置或跳变）；失败时回退为 .ts。
 * @returns {Promise<{blob: Blob, extension: string, mime: string, container: string, transmuxed: boolean, remuxFallback: boolean, remuxError: string}>}
 */
export async function downloadHls(input) {
  const { url, onProgress = () => {}, signal, fetchImpl = fetch, transmux } = input || {};
  if (!url) throw new HlsError('缺少 HLS 播放列表地址', 'INVALID_URL');

  const startedAt = Date.now();
  let lastEmitAt = 0;
  const emit = (state, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmitAt < 160) return;
    lastEmitAt = now;
    try {
      onProgress(state);
    } catch {
      /* 界面回调异常不影响下载 */
    }
  };

  emit({ stage: 'preparing', percent: 2, completedSegments: 0, totalSegments: 0, receivedBytes: 0, speedBps: 0, etaSeconds: null }, true);

  let playlistUrl = url;
  let fetched = await fetchPlaylistText(playlistUrl, { fetchImpl, signal });

  if (isMasterPlaylist(fetched.text)) {
    const probed = await probeHls(playlistUrl, { fetchImpl, signal });
    const best = probed.variants.find((v) => v.supported);
    if (!best) {
      const reason = probed.variants[0]?.reason || '没有可下载的清晰度';
      throw new HlsError(reason, 'NO_SUPPORTED_VARIANT');
    }
    playlistUrl = best.url;
    fetched = await fetchPlaylistText(playlistUrl, { fetchImpl, signal });
  }

  const parsed = parseMediaPlaylist(fetched.text, fetched.url);
  validateSegmentsForDownload(parsed);

  const activeSegments = parsed.segments.filter((s) => !s.gap);
  const totalSegments = activeSegments.length;
  const totalDuration = parsed.duration;
  // 供 TS 转封装器修复分片时间戳重置/跳变：各活跃分片按播放顺序对应的 EXTINF 时长。
  // （被 EXT-X-GAP 跳过的分片不进入 tsChunks，也不计入时间轴累计。）
  const timeline = {
    durations: activeSegments.map((segment) => (Number.isFinite(segment.duration) && segment.duration > 0 ? segment.duration : 0)),
  };

  const keyCache = new Map();
  const getCryptoKey = (key) => {
    if (!keyCache.has(key.uri)) {
      keyCache.set(key.uri, fetchKey(key.uri, { fetchImpl, signal }).catch((error) => {
        keyCache.delete(key.uri);
        throw error;
      }));
    }
    return keyCache.get(key.uri);
  };

  const decryptIfNeeded = async (data, key, sequence) => {
    if (!key || key.method === 'NONE') return data;
    const cryptoKey = await getCryptoKey(key);
    const iv = parseIv(key.iv, sequence);
    return decryptAes128(data, cryptoKey, iv);
  };

  let receivedBytes = 0;
  let completedSegments = 0;
  let currentSegmentBytes = 0;
  let currentSegmentExpected = 0;
  let lastProgressAt = startedAt;
  let bytesAtLastSample = 0;
  let speedBps = 0;

  const updateSpeed = () => {
    const now = Date.now();
    const elapsed = now - lastProgressAt;
    if (elapsed >= 350) {
      const instant = Math.max(0, ((receivedBytes - bytesAtLastSample) * 1000) / elapsed);
      speedBps = speedBps > 0 ? speedBps * 0.65 + instant * 0.35 : instant;
      lastProgressAt = now;
      bytesAtLastSample = receivedBytes;
    }
  };

  const emitDownloading = (force = false) => {
    updateSpeed();
    const fraction = totalSegments > 0 ? completedSegments / totalSegments : 0;
    const inSegmentFraction = currentSegmentExpected > 0
      ? Math.min(1, currentSegmentBytes / currentSegmentExpected)
      : 0;
    const rawFraction = Math.min(1, fraction + inSegmentFraction / Math.max(1, totalSegments));
    const percent = Math.min(95, 3 + rawFraction * 92);
    let etaSeconds = null;
    if (speedBps > 0 && completedSegments > 0 && completedSegments < totalSegments) {
      const averageSegmentBytes = receivedBytes / Math.max(1, completedSegments + inSegmentFraction);
      const remainingSegments = totalSegments - completedSegments - inSegmentFraction;
      etaSeconds = Math.max(0, (averageSegmentBytes * remainingSegments) / speedBps);
    }
    emit({
      stage: 'downloading',
      percent,
      completedSegments,
      totalSegments,
      receivedBytes,
      speedBps,
      etaSeconds,
    }, force);
  };

  const fetchedBytes = [];
  const tsChunks = [];
  const mapCache = new Map();
  const rangeFallbackCache = new Map();
  let lastMapKey = null;
  let container = parsed.hasMap ? 'fmp4' : 'pending';

  const mapCacheKey = (map) => `${map.url}|${map.byteRange ? `${map.byteRange.start}-${map.byteRange.end}` : ''}`;

  const loadInit = async (map) => {
    const cacheKey = mapCacheKey(map);
    if (mapCache.has(cacheKey)) return mapCache.get(cacheKey);
    const promise = (async () => {
      let bytes = await fetchBytes(map.url, {
        fetchImpl,
        signal,
        range: map.byteRange,
        rangeFallbackCache,
      });
      if (map.key && map.key.method !== 'NONE') {
        if (map.key.method !== 'AES-128') throw new HlsError('不支持该初始化分片的加密方式', 'UNSUPPORTED_ENCRYPTION');
        bytes = await decryptIfNeeded(bytes, map.key, 0);
      }
      return bytes;
    })();
    mapCache.set(cacheKey, promise);
    return promise;
  };

  for (let index = 0; index < activeSegments.length; index += 1) {
    throwIfAborted(signal);
    const segment = activeSegments[index];
    currentSegmentBytes = 0;
    currentSegmentExpected = segment.byteRange ? segment.byteRange.length : 0;

    let mapKey = null;
    if (container === 'fmp4' && segment.map) {
      mapKey = mapCacheKey(segment.map);
      if (mapKey !== lastMapKey) {
        const initBytes = await loadInit(segment.map);
        fetchedBytes.push(initBytes);
        lastMapKey = mapKey;
      }
    }

    let segmentBytes;
    try {
      segmentBytes = await fetchBytes(segment.url, {
        fetchImpl,
        signal,
        range: segment.byteRange,
        rangeFallbackCache,
        expectedLength: segment.byteRange?.length || 0,
        onProgress: (bytesRead, expected) => {
          if (expected > 0) currentSegmentExpected = expected;
          currentSegmentBytes = segment.byteRange ? bytesRead : Math.min(bytesRead, currentSegmentExpected || bytesRead);
          // Range 请求被忽略（200 整文件）时，读取的字节数可能远超分片长度，按分片长度封顶以保证进度条单调。
          if (segment.byteRange) currentSegmentBytes = Math.min(bytesRead, segment.byteRange.length);
          else if (expected > 0) currentSegmentBytes = Math.min(bytesRead, expected);
          emitDownloading();
        },
      });
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (error instanceof HlsError) throw new HlsError(`第 ${index + 1}/${totalSegments} 个分片：${error.message}`, error.code, error);
      throw error;
    }

    const rawBytes = segmentBytes.byteLength;
    receivedBytes += rawBytes;

    const decoded = await decryptIfNeeded(segmentBytes, segment.key, segment.sequence);
    const id3Stripped = stripLeadingId3(decoded);
    if (container === 'pending') {
      // 无 EXT-X-MAP 时，用解密后的分片魔数判断：MPEG-TS 或 ADTS（Packed Audio 开头可能带 ID3 标签）。
      // 二者都不是则说明 fMP4 缺少初始化分片，或使用了尚未支持的 Packed Audio 编码。
      if (looksLikeTs(id3Stripped) || looksLikeTs(decoded)) container = 'ts';
      else if (looksLikeAdts(id3Stripped)) container = 'adts';
      else {
        throw new HlsError('无法识别该 HLS 分片的格式（缺少 EXT-X-MAP 的 fMP4，或暂不支持的 Packed Audio 编码）', 'MISSING_INIT_SEGMENT');
      }
    }
    if (container === 'fmp4') {
      // 初始化分片已在分片前放入；这里仅追加媒体分片。
      if (!segment.map) {
        throw new HlsError('该 HLS 流的 fMP4 分片缺少初始化分片（EXT-X-MAP），无法合并', 'MISSING_INIT_SEGMENT');
      }
      fetchedBytes.push(decoded);
    } else {
      // TS / ADTS 输出前去掉分片开头的 ID3 标签；fMP4 保持原样。
      tsChunks.push(id3Stripped);
    }

    completedSegments += 1;
    currentSegmentBytes = currentSegmentExpected || rawBytes;
    emitDownloading(true);
  }

  throwIfAborted(signal);

  if (!fetchedBytes.length && !tsChunks.length) {
    throw new HlsError('没有读取到任何媒体数据', 'EMPTY_OUTPUT');
  }

  let extension = 'ts';
  let mime = 'video/mp2t';
  let containerOut = container;
  let parts = tsChunks;
  let transmuxed = false;
  let remuxFallback = false;
  let remuxError = '';

  if (container === 'fmp4') {
    extension = 'mp4';
    mime = 'video/mp4';
    parts = fetchedBytes;
    containerOut = 'fmp4';
  } else if (container === 'adts') {
    extension = 'aac';
    mime = 'audio/aac';
    parts = tsChunks;
    containerOut = 'adts';
  } else {
    // MPEG-TS：优先尝试用调用方提供的 transmux 转封装为 MP4，失败则保留原始 TS 文件（VLC/PotPlayer 可播放）。
    emit({
      stage: 'processing',
      percent: 96,
      completedSegments,
      totalSegments,
      receivedBytes,
      speedBps,
      etaSeconds: null,
    }, true);
    if (typeof transmux === 'function') {
      try {
        // 传入 tsChunks 的浅拷贝数组（Uint8Array 缓冲仍共享）：时间轴修复会就地改写 PES 时间戳，
        // 若随后转封装失败回退 .ts，回退文件也使用校正后的时间戳。
        const result = await transmux(tsChunks.slice(), timeline);
        throwIfAborted(signal);
        if (result && Array.isArray(result) && result.length > 0) {
          parts = result;
          extension = 'mp4';
          mime = 'video/mp4';
          containerOut = 'fmp4';
          transmuxed = true;
        } else {
          remuxError = '转封装器没有返回数据';
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        remuxFallback = true;
        remuxError = String(error?.message || error || '未知错误');
      }
    }
    if (!transmuxed) remuxFallback = true;
  }

  const blob = new Blob(parts, { type: mime });
  if (!blob.size) throw new HlsError('合并后的文件为空', 'EMPTY_OUTPUT');
  emit({ stage: 'done', percent: 100, completedSegments, totalSegments, receivedBytes, speedBps, etaSeconds: null }, true);

  return {
    blob,
    extension,
    mime,
    container: containerOut,
    transmuxed,
    remuxFallback,
    remuxError,
    size: blob.size,
    duration: totalDuration,
    segmentCount: totalSegments,
  };
}
