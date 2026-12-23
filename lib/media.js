// 资源分类：URL / Content-Type / 请求类型 → 直链、HLS、DASH 或忽略。

export const KIND = Object.freeze({
  DIRECT: 'direct',
  HLS: 'hls',
  DASH: 'dash',
  BLOB: 'blob',
});

export const MEDIA_TYPE = Object.freeze({
  VIDEO: 'video',
  AUDIO: 'audio',
  STREAM: 'stream',
  UNKNOWN: 'unknown',
});

export const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'flv', 'f4v', 'wmv', 'ogv', '3gp', '3g2',
  'mpg', 'mpeg', 'm2v', 'asf', 'vob', 'rm', 'rmvb', 'divx',
]);

// 这些扩展名可能同时是 HLS / DASH 分片，只接受由 <video>/直接导航发起的请求，避免把几十个分片列成资源。
const SEGMENT_LIKE_EXTENSIONS = new Set(['ts', 'm2ts', 'mts', 'm4s', 'aac']);

export const AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'flac', 'wav', 'opus', 'oga', 'ogg', 'wma', 'amr', 'aiff', 'aif', 'ape',
]);

export const HLS_EXTENSIONS = new Set(['m3u8', 'm3u']);
export const DASH_EXTENSIONS = new Set(['mpd']);

const HLS_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'application/mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/vnd.apple.mpegurl.audio',
]);

const DASH_MIME_TYPES = new Set([
  'application/dash+xml',
]);

// 有些 CDN 用 octet-stream 返回视频，仅在 URL 扩展名或页面 <video> 已确认时才收录。
const STREAM_TYPES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/mp4',
  'application/ogg',
  'application/vnd.rn-realmedia',
]);

export function normalizeMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

export function getUrlExtension(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const match = url.pathname.match(/\.([a-z0-9]{2,5})$/i);
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function fileNameFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const last = url.pathname.split('/').filter(Boolean).at(-1) || '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 对页面 <video> 的地址（http/https/blob）进行分类。
 * @returns {{kind: string, mediaType: string}|null}
 */
export function classifyDomSource(rawUrl, mime = '') {
  if (!rawUrl) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol === 'blob:') {
    return { kind: KIND.BLOB, mediaType: MEDIA_TYPE.STREAM };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const fromUrl = classifyUrl(rawUrl);
  if (fromUrl) return fromUrl;
  const type = normalizeMime(mime);
  if (type.startsWith('video/')) return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO };
  if (type.startsWith('audio/') && !HLS_MIME_TYPES.has(type)) return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO };
  return null;
}

/** 只根据 URL 分类（HLS/DASH 清单优先于普通扩展名）。 */
export function classifyUrl(rawUrl) {
  const ext = getUrlExtension(rawUrl);
  if (!ext) return null;
  if (HLS_EXTENSIONS.has(ext)) return { kind: KIND.HLS, mediaType: MEDIA_TYPE.STREAM };
  if (DASH_EXTENSIONS.has(ext)) return { kind: KIND.DASH, mediaType: MEDIA_TYPE.STREAM };
  if (VIDEO_EXTENSIONS.has(ext)) return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO };
  if (AUDIO_EXTENSIONS.has(ext)) return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO };
  return null;
}

/**
 * 综合 URL 与响应头判断网络请求是否值得收录。
 * @param {{url: string, mime?: string, requestType?: string}} input
 * @returns {{kind: string, mediaType: string, extension?: string, streamHint?: boolean}|null}
 */
export function classifyNetworkResponse({ url, mime, requestType = '' }) {
  if (!isHttpUrl(url)) return null;
  const ext = getUrlExtension(url);
  const type = normalizeMime(mime);
  const directRequest = requestType === 'media' || requestType === 'main_frame' || requestType === 'sub_frame';
  const segmentLike = SEGMENT_LIKE_EXTENSIONS.has(ext);
  const trustedDirectExt = Boolean(ext && (VIDEO_EXTENSIONS.has(ext) || AUDIO_EXTENSIONS.has(ext)));

  // 分片类扩展名只信任真正的媒体元素请求或直接打开页面，避免 XHR 拉取的 .ts/.m4s 淹没列表。
  if (segmentLike && !directRequest) return null;

  if (HLS_EXTENSIONS.has(ext) || HLS_MIME_TYPES.has(type)) {
    return { kind: KIND.HLS, mediaType: MEDIA_TYPE.STREAM, extension: 'm3u8' };
  }
  if (DASH_EXTENSIONS.has(ext) || DASH_MIME_TYPES.has(type)) {
    return { kind: KIND.DASH, mediaType: MEDIA_TYPE.STREAM, extension: 'mpd' };
  }

  // 纯 .m3u8 即便 Content-Type 是 text/plain 也已经是 HLS；剩下的按 MIME / 扩展名判断直链。
  // 对 XHR/fetch/other 等脚本发起的请求，无扩展名时不能只凭 video/*、audio/* MIME 就认定为直链：
  // HLS/DASH 播放器常用无扩展名 URL 拉取 video/mp2t、video/iso.segment、video/mp4、audio/mp4 分片，
  // 这些不应被当成可下载直链刷满列表。无扩展名的直链请由 <video>/<audio>（media）或直接导航捕获。
  if (type.startsWith('video/')) {
    if (!directRequest && !trustedDirectExt) return null;
    return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: pickVideoExtension(type, ext) };
  }
  if (type.startsWith('audio/')) {
    if (!directRequest && !trustedDirectExt) return null;
    return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO, extension: pickAudioExtension(type, ext) };
  }
  if (ext && VIDEO_EXTENSIONS.has(ext)) {
    if (type && !STREAM_TYPES.has(type) && !type.startsWith('video/')) {
      // URL 像视频但服务器明确给出 text/html 等类型，多半是错误页或软 404。
      if (type === 'text/html' || type === 'application/json' || type === 'text/plain') return null;
    }
    return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.VIDEO, extension: ext };
  }
  if (ext && AUDIO_EXTENSIONS.has(ext)) {
    if (type && !STREAM_TYPES.has(type) && !type.startsWith('audio/')) {
      if (type === 'text/html' || type === 'application/json' || type === 'text/plain') return null;
    }
    return { kind: KIND.DIRECT, mediaType: MEDIA_TYPE.AUDIO, extension: ext };
  }
  if (type === 'application/ogg') {
    return { kind: KIND.DIRECT, mediaType: ext === 'oga' ? MEDIA_TYPE.AUDIO : MEDIA_TYPE.VIDEO, extension: ext || 'ogv' };
  }
  return null;
}

function pickVideoExtension(mime, ext) {
  if (ext && VIDEO_EXTENSIONS.has(ext)) return ext;
  return ({
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-msvideo': 'avi',
    'video/x-matroska': 'mkv',
    'video/x-flv': 'flv',
    'video/ogg': 'ogv',
    'video/3gpp': '3gp',
    'video/mp2t': 'ts',
  })[mime] || 'mp4';
}

function pickAudioExtension(mime, ext) {
  if (ext && AUDIO_EXTENSIONS.has(ext)) return ext;
  return ({
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
    'audio/flac': 'flac',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/opus': 'opus',
  })[mime] || 'm4a';
}

/** 从 Content-Disposition 中尽量取出文件名。 */
export function filenameFromContentDisposition(value) {
  if (!value) return '';
  const star = value.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {
      /* 继续尝试普通 filename */
    }
  }
  const quoted = value.match(/filename\s*=\s*"((?:[^"\\]|\\.)*)"/i);
  if (quoted) return quoted[1].replace(/\\(.)/g, '$1').trim();
  const bare = value.match(/filename\s*=\s*([^;]+)/i);
  return bare ? bare[1].trim().replace(/^"|"$/g, '') : '';
}

export function kindLabel(kind) {
  switch (kind) {
    case KIND.HLS: return 'HLS 流';
    case KIND.DASH: return 'DASH 流';
    case KIND.BLOB: return '页面内流';
    case KIND.DIRECT: return '直链';
    default: return '媒体';
  }
}
