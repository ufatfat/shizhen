// 运行在页面 MAIN world（document_start），只做无侵入的轻量记录：
// 标记由 MediaSource / 媒体 Blob 生成的 blob: URL，供隔离世界的 content script 展示。
// 不读取页面数据、不修改媒体内容，所有异常都被吞掉，避免影响站点自身播放。
(() => {
  const FLAG = '__shijianMediaHookInstalled__';
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true, configurable: false, enumerable: false });
  } catch {
    window[FLAG] = true;
  }

  const URLRef = window.URL;
  if (!URLRef || typeof URLRef.createObjectURL !== 'function') return;
  const origCreate = URLRef.createObjectURL;
  const origRevoke = URLRef.revokeObjectURL;

  try {
    const blobInfo = new Map(); // blob: URL -> { mime, blobType }
    const sourceInfo = new WeakMap(); // MediaSource -> { url, mime, blobType }

    const post = (event, payload) => {
      try {
        window.postMessage({ __shijian: true, channel: 'shijian-media-hook', event, payload }, '*');
      } catch {
        /* 页面已卸载时忽略 */
      }
    };

    const notify = (info) => {
      if (!info) return;
      post('blob', { url: info.url, mime: info.mime || '', blobType: info.blobType });
    };

    URLRef.createObjectURL = function createObjectURL(object) {
      const url = origCreate.call(this, object);
      try {
        if (typeof MediaSource !== 'undefined' && object instanceof MediaSource) {
          const info = { url, mime: String(object.type || ''), blobType: 'media-source' };
          blobInfo.set(url, info);
          sourceInfo.set(object, info);
          notify(info);
        } else if (typeof Blob !== 'undefined' && object instanceof Blob && /^(video|audio)\//i.test(object.type || '')) {
          const info = { url, mime: String(object.type || ''), blobType: 'blob' };
          blobInfo.set(url, info);
          notify(info);
        }
      } catch {
        /* 不影响页面自身调用 */
      }
      return url;
    };

    if (typeof MediaSource !== 'undefined' && MediaSource.prototype && typeof MediaSource.prototype.addSourceBuffer === 'function') {
      const origAdd = MediaSource.prototype.addSourceBuffer;
      MediaSource.prototype.addSourceBuffer = function addSourceBuffer(type) {
        const result = origAdd.call(this, type);
        try {
          const info = sourceInfo.get(this);
          if (info) {
            // addSourceBuffer 的 codecs 字符串比 MediaSource.type 更具体，优先使用它。
            info.mime = String(type || info.mime || '');
            notify(info);
          }
        } catch {
          /* 忽略 */
        }
        return result;
      };
    }

    URLRef.revokeObjectURL = function revokeObjectURL(url) {
      try {
        if (blobInfo.has(url)) {
          blobInfo.delete(url);
          post('blob-revoked', { url });
        }
      } catch {
        /* 忽略 */
      }
      return origRevoke.call(this, url);
    };
  } catch {
    /* 页面环境异常时直接放弃安装钩子 */
  }
})();
