// 拾帧 · 不可见的下载引擎（offscreen document）
// 下载 HLS 分片、AES-128 解密、TS → 标准交织 MP4 转封装，然后把 Blob URL 交给后台保存。
// 常驻内存里保留每个任务的 Blob URL，直到后台确认浏览器下载已结束再释放。

import { downloadHls, isAbortError } from './lib/hls.js';
import { transmuxTsToMp4 } from './lib/transmux.js';

const engineTasks = new Map(); // taskId -> { controller, blobUrl }

function notifyBackground(payload) {
  return chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => {});
}

function friendlyEngineError(error) {
  if (!error) return '下载失败';
  const message = String(error.message || error);
  if (/out of memory|allocation failed|array buffer allocation/i.test(message)) {
    return '浏览器内存不足，无法合并这个视频。可以尝试选择更低清晰度，或关闭其他标签页后重试';
  }
  return message;
}

async function startHlsTask(message) {
  const taskId = String(message.taskId || '');
  const url = String(message.url || '');
  if (!taskId || !url || engineTasks.has(taskId)) return;

  const controller = new AbortController();
  const record = { controller, blobUrl: '' };
  engineTasks.set(taskId, record);

  try {
    const result = await downloadHls({
      url,
      signal: controller.signal,
      fetchImpl: (input, init) => fetch(input, init),
      // 共用 lib/transmux.js 的生产转封装逻辑：先按播放列表时间轴校正 TS 分片时间戳，再交给 mux.js。
      transmux: (chunks, timeline) => transmuxTsToMp4(chunks, timeline, { muxjs: globalThis.muxjs }),
      onProgress: (progress) => {
        if (controller.signal.aborted) return;
        notifyBackground({
          type: 'hls:progress',
          taskId,
          stage: progress.stage,
          percent: progress.percent,
          completedSegments: progress.completedSegments,
          totalSegments: progress.totalSegments,
          receivedBytes: progress.receivedBytes,
          speedBps: progress.speedBps,
          etaSeconds: progress.etaSeconds,
        });
      },
    });

    if (controller.signal.aborted) {
      await notifyBackground({ type: 'hls:failed', taskId, cancelled: true, message: '下载已取消' });
      engineTasks.delete(taskId);
      return;
    }

    const blobUrl = URL.createObjectURL(result.blob);
    record.blobUrl = blobUrl;
    await notifyBackground({
      type: 'hls:complete',
      taskId,
      blobUrl,
      size: result.size,
      extension: result.extension,
      mime: result.mime,
      container: result.container,
      transmuxed: result.transmuxed,
      remuxFallback: result.remuxFallback,
      remuxError: result.remuxError,
    });
    // 记录继续保留，等待后台在浏览器下载完成/失败后发送 hls:release。
  } catch (error) {
    if (record.blobUrl) {
      try { URL.revokeObjectURL(record.blobUrl); } catch { /* 忽略 */ }
    }
    engineTasks.delete(taskId);
    if (isAbortError(error) || controller.signal.aborted) {
      await notifyBackground({ type: 'hls:failed', taskId, cancelled: true, message: '下载已取消' });
    } else {
      await notifyBackground({ type: 'hls:failed', taskId, cancelled: false, message: friendlyEngineError(error) });
    }
  }
}

function cancelTask(taskId) {
  const record = engineTasks.get(taskId);
  if (!record) return;
  try {
    record.controller.abort();
  } catch {
    /* 忽略 */
  }
}

function releaseTask(taskId) {
  const record = engineTasks.get(taskId);
  if (!record) return;
  if (record.blobUrl) {
    try {
      URL.revokeObjectURL(record.blobUrl);
    } catch {
      /* 忽略 */
    }
    record.blobUrl = '';
  }
  engineTasks.delete(taskId);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  switch (message.type) {
    case 'hls:start': {
      // 立即确认，下载在后台继续；进度与结果通过 target: background 的消息回报。
      startHlsTask(message);
      sendResponse({ ok: true });
      break;
    }
    case 'hls:cancel': {
      cancelTask(String(message.taskId || ''));
      sendResponse({ ok: true });
      break;
    }
    case 'hls:release': {
      releaseTask(String(message.taskId || ''));
      sendResponse({ ok: true });
      break;
    }
    case 'ping': {
      sendResponse({ ok: true, engine: 'shijian-hls', active: engineTasks.size });
      break;
    }
    default:
      sendResponse({ ok: false, error: '下载引擎不支持该操作' });
  }
  return false;
});
