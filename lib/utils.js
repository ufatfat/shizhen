// 拾帧 · 共用的小工具（无 DOM 依赖，background / offscreen / sidepanel / Node 测试均可使用）

export function uid(prefix = 'id') {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${random}`;
}

export function formatBytes(bytes, digits = 1) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(digits);
  return `${fixed.replace(/\.0+$/, '')} ${units[unit]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(bps >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 1) return '即将完成';
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `约 ${Math.ceil(seconds / 60)} 分钟`;
  return `约 ${(seconds / 3600).toFixed(1)} 小时`;
}

export function formatResolution(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return '';
  return `${Math.round(width)}×${Math.round(height)}`;
}

export function resolutionLabel(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return '';
  return `${Math.round(height)}p`;
}

/**
 * 清理为 Windows / macOS / Linux 都安全的单段文件名（不含目录与扩展名）。
 * 斜杠、冒号、控制字符、结尾的点与空格都会被处理，并避开 Windows 保留设备名。
 */
export function sanitizeFilename(input, { fallback = 'video', maxLength = 96, maxBytes = 190 } = {}) {
  let name = String(input ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/g, '');

  if (!name) name = fallback;
  let chars = Array.from(name);
  if (chars.length > maxLength) chars = chars.slice(0, maxLength);
  // 同时限制 UTF-8 字节数：90 个汉字约 270 字节，会超过 Linux/macOS 常见的 255 字节文件名上限。
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    const encoder = new TextEncoder();
    let kept = '';
    let used = 0;
    for (const char of chars) {
      const size = encoder.encode(char).length;
      if (used + size > maxBytes) break;
      kept += char;
      used += size;
    }
    name = kept;
  } else {
    name = chars.join('');
  }
  name = name.replace(/[.\s]+$/g, '').trim();
  if (!name) name = fallback;

  // Windows 上 CON、NUL、COM1 等名称（无论有无扩展名）都不允许作为文件名。
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
    name = `_${name}`;
  }
  // 结尾的点和空格在 Windows 上会被系统静默去掉，提前清理。
  name = name.replace(/[.\s]+$/g, '');
  return name || fallback;
}

/** 取 URL 路径里最后一段作为候选文件名（已解码，不含扩展名）。 */
export function filenameStemFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const parts = url.pathname.split('/').filter(Boolean);
    const last = parts.at(-1) || '';
    const decoded = decodeURIComponent(last);
    const extMatch = decoded.match(/^(.*)\.[a-z0-9]{2,5}$/i);
    return extMatch ? extMatch[1] : decoded;
  } catch {
    return '';
  }
}

export function getExtensionFromName(name) {
  const clean = String(name || '').split(/[?#]/)[0];
  const match = clean.match(/\.([a-z0-9]{2,5})$/i);
  return match ? match[1].toLowerCase() : '';
}

export function stripExtension(name) {
  return String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '');
}

/**
 * 生成 HLS 文件名主体。标题为空或只是域名时退回流名称/时间戳，避免大量文件同名。
 */
export function buildHlsFilenameBase({ title, url, quality, fallback = '视频' }) {
  const cleanTitle = String(title || '').trim();
  const meaningful = cleanTitle && cleanTitle.length > 1 && !/^https?:\/\//i.test(cleanTitle);
  const stem = meaningful ? cleanTitle : (filenameStemFromUrl(url) || fallback);
  const qualityPart = quality ? ` ${quality}` : '';
  return sanitizeFilename(`${stem}${qualityPart}`, { fallback: `${fallback}-${Date.now()}` });
}

export function buildDirectFilename({ pageTitle, url, suggestedFilename, extension, folder = '拾帧' }) {
  let stem = '';
  let ext = (extension || '').toLowerCase();

  if (suggestedFilename) {
    const clean = sanitizeFilename(suggestedFilename, { fallback: '' });
    if (clean) {
      const suggestedExt = getExtensionFromName(clean);
      if (suggestedExt) {
        ext = ext || suggestedExt;
        stem = stripExtension(clean);
      } else {
        stem = clean;
      }
    }
  }

  if (!stem) stem = filenameStemFromUrl(url);
  // 一些 CDN 的路径末段是纯数字、哈希或 index，把这类名字换成页面标题。
  if (!stem || /^(index|master|playlist|video|media|file|\d+|[a-f0-9]{16,})$/i.test(stem)) {
    stem = pageTitle || stem || '视频';
  }
  stem = sanitizeFilename(stem, { fallback: '视频' });
  const filename = ext ? `${stem}.${ext}` : stem;
  return folder ? `${folder}/${filename}` : filename;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
