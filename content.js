// 隔离世界的页面采集脚本：读取 <video> 元素当前地址与元数据，并桥接 page-hook 的 blob 标记。
// 不访问页面 JS 变量，所有数据仅以纯文本发送给扩展后台。
(() => {
  const MAX_NODES = 2600;
  const MAX_VIDEOS = 24;
  const blobInfo = new Map(); // blob: URL -> { mime, blobType }
  let lastSignature = '';
  let scanTimer = 0;
  let stopped = false;
  let pendingRestoreReset = false;

  const runtimeAlive = () => {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };

  if (!runtimeAlive()) return;

  function onPageMessage(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__shijian !== true || data.channel !== 'shijian-media-hook') return;
    const payload = data.payload;
    if (!payload || typeof payload.url !== 'string' || !payload.url.startsWith('blob:')) return;
    if (payload.url.length > 2048) return;
    if (data.event === 'blob') {
      if (blobInfo.size > 200 && !blobInfo.has(payload.url)) blobInfo.clear();
      blobInfo.set(payload.url, {
        mime: typeof payload.mime === 'string' ? payload.mime.slice(0, 120) : '',
        blobType: typeof payload.blobType === 'string' ? payload.blobType.slice(0, 24) : 'blob',
      });
      scheduleScan(80);
    } else if (data.event === 'blob-revoked') {
      blobInfo.delete(payload.url);
    }
  }
  window.addEventListener('message', onPageMessage);

  function collectVideos() {
    const byUrl = new Map();
    const roots = [document];
    const visitedRoots = new Set([document]);
    let visited = 0;

    // 从 document 与开放的 shadow root 中收集视频（closed shadow root 无法访问）。
    while (roots.length && visited < MAX_NODES) {
      const root = roots.shift();
      let videos = [];
      try {
        videos = root.querySelectorAll('video');
      } catch {
        videos = [];
      }
      for (const video of videos) {
        const item = describeVideo(video);
        if (!item) continue;
        const existing = byUrl.get(item.url);
        if (!existing || score(item) > score(existing)) byUrl.set(item.url, item);
      }

      if (root.querySelectorAll) {
        let elements = [];
        try {
          elements = root.querySelectorAll('*');
        } catch {
          elements = [];
        }
        for (const el of elements) {
          visited += 1;
          if (visited >= MAX_NODES) break;
          const shadow = el.shadowRoot;
          if (shadow && !visitedRoots.has(shadow)) {
            visitedRoots.add(shadow);
            roots.push(shadow);
          }
        }
      }
    }

    return Array.from(byUrl.values()).slice(0, MAX_VIDEOS);
  }

  function score(item) {
    return (item.width > 0 && item.height > 0 ? 4 : 0) + (item.duration != null ? 2 : 0) + (item.playing ? 1 : 0);
  }

  function describeVideo(video) {
    let rawUrl = '';
    try {
      rawUrl = video.currentSrc || video.src || '';
    } catch {
      rawUrl = '';
    }
    if (!rawUrl) {
      try {
        const sources = Array.from(video.querySelectorAll('source'))
          .map((s) => s.src)
          .filter((s) => typeof s === 'string' && s);
        rawUrl = sources.at(-1) || '';
      } catch {
        rawUrl = '';
      }
    }
    if (!rawUrl || rawUrl.length > 16384) return null;
    if (!/^(https?:|blob:)/i.test(rawUrl)) return null;

    let width = 0;
    let height = 0;
    let duration = null;
    let playing = false;
    let currentTime = null;
    try {
      width = Number(video.videoWidth) || 0;
      height = Number(video.videoHeight) || 0;
      const d = Number(video.duration);
      duration = Number.isFinite(d) && d > 0 ? d : null;
      playing = !video.paused && !video.ended;
      currentTime = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : null;
    } catch {
      /* 某些跨域元素读取属性可能抛错，忽略 */
    }

    let blob = null;
    if (rawUrl.startsWith('blob:')) {
      blob = blobInfo.get(rawUrl) || { mime: '', blobType: 'unknown' };
    }

    let title = '';
    try {
      title = String(video.title || video.getAttribute('aria-label') || '').trim().slice(0, 160);
    } catch {
      title = '';
    }

    return {
      url: rawUrl,
      mime: blob ? blob.mime || '' : '',
      blobType: blob ? blob.blobType || 'blob' : '',
      width,
      height,
      duration,
      playing,
      currentTime,
      title,
    };
  }

  function sendSnapshot() {
    if (stopped || !runtimeAlive()) {
      stop();
      return;
    }
    let videos = [];
    let pageUrl = '';
    let pageTitle = '';
    try {
      videos = collectVideos();
      pageUrl = location.href;
      pageTitle = document.title || '';
    } catch {
      return;
    }
    const compact = videos.map((v) => ({
      u: v.url,
      m: v.mime,
      b: v.blobType,
      w: Math.round(v.width),
      h: Math.round(v.height),
      d: v.duration != null ? Math.round(v.duration * 100) / 100 : null,
      p: v.playing ? 1 : 0,
      t: v.title || '',
    }));
    const signature = JSON.stringify({ pageUrl, pageTitle, videos: compact });
    if (signature === lastSignature) return;
    lastSignature = signature;

    try {
      const result = chrome.runtime.sendMessage({
        type: 'page:dom',
        restored: pendingRestoreReset,
        pageUrl,
        pageTitle,
        videos: videos.map((v) => ({
          url: v.url,
          mime: v.mime,
          blobType: v.blobType,
          width: v.width,
          height: v.height,
          duration: v.duration,
          title: v.title,
          playing: v.playing,
        })),
      });
      pendingRestoreReset = false;
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      stop();
    }
  }

  function scheduleScan(delay = 180) {
    if (stopped) return;
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      sendSnapshot();
    }, delay);
  }

  function stop() {
    stopped = true;
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = 0;
    }
    try {
      clearInterval(intervalId);
      observer?.disconnect();
      window.removeEventListener('message', onPageMessage);
    } catch {
      /* 忽略 */
    }
  }

  // 媒体元素事件通常在捕获阶段出现，冒泡到 document 时再统一扫描。
  for (const eventName of ['loadedmetadata', 'durationchange', 'resize', 'playing', 'loadstart', 'emptied', 'error']) {
    document.addEventListener(eventName, () => scheduleScan(120), true);
  }

  // 浏览器「后退/前进」从 BFCache 恢复页面时不会重新发起网络请求，也不会重建内容脚本。
  // 此时需要让后台先丢弃上一页面的资源，再用当前 DOM 快照重新填充，避免页头与列表“串页”。
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    pendingRestoreReset = true;
    lastSignature = '';
    scheduleScan(0);
  });

  let observer = null;
  function startObserver() {
    try {
      observer = new MutationObserver(() => scheduleScan(260));
      observer.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src'],
      });
    } catch {
      /* MutationObserver 不可用时依靠 interval 轮询 */
    }
  }

  const intervalId = setInterval(() => sendSnapshot(), 3000);

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== 'page:rescan') return false;
      lastSignature = '';
      sendSnapshot();
      try {
        sendResponse({ ok: true });
      } catch {
        /* 忽略 */
      }
      return false;
    });
  } catch {
    stop();
    return;
  }

  if (document.readyState === 'loading') {
    // documentElement 可能尚未创建，等 DOM 可用后再挂 observer；先扫描一次以捕获解析中的 <video>。
    document.addEventListener('DOMContentLoaded', () => {
      startObserver();
      scheduleScan(0);
    }, { once: true });
  } else {
    startObserver();
    scheduleScan(0);
  }
  // 轮询和 MutationObserver 之外的兜底：窗口完全加载后再核对一次尺寸/时长。
  window.addEventListener('load', () => scheduleScan(50), { once: true });
})();
