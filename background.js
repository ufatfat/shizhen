// 拾帧 · 后台 Service Worker
// 职责：网络嗅探、合并页面 <video> 信息、维护每个标签页的资源、调度 offscreen 下载引擎、
// 调用 chrome.downloads 保存文件并广播状态给侧边栏。

import {
  KIND,
  MEDIA_TYPE,
  classifyDomSource,
  classifyNetworkResponse,
  fileNameFromUrl,
  filenameFromContentDisposition,
  getUrlExtension,
  isHttpUrl,
  kindLabel,
  normalizeMime,
} from './lib/media.js';
import {
  buildDirectFilename,
  buildHlsFilenameBase,
  clamp,
  getExtensionFromName,
  sanitizeFilename,
  uid,
} from './lib/utils.js';

const SESSION_KEY = 'shijian.session.v1';
const PANEL_PORT = 'shijian-panel';
const DOWNLOAD_FOLDER = '拾帧';
const MAX_NETWORK_RESOURCES = 200;
const MAX_DOM_VIDEOS = 24;
const MAX_TASKS = 60;
const OWN_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, '');
const ACTIVE_HLS = new Set(['preparing', 'downloading', 'processing']);
const TASK_TERMINAL = new Set(['done', 'error', 'cancelled']);

const state = {
  tabs: new Map(), // tabId -> { network: Map<url, resource>, domOnly: Set<url>, domBlobs: Map<url, resource>, page, version }
  tasks: new Map(),
  hydrated: false,
};

const panelPorts = new Map(); // port -> { tabId }
const tabBroadcastTimers = new Map();
let persistTimer = 0;
let writeChain = Promise.resolve();
let offscreenCreating = null;

// ---------------------------------------------------------------------------
// 初始化与持久化
// ---------------------------------------------------------------------------

async function hydrate() {
  try {
    const stored = await chrome.storage.session.get(SESSION_KEY);
    const data = stored?.[SESSION_KEY];
    if (data && typeof data === 'object') {
      if (data.tabs && typeof data.tabs === 'object') {
        for (const [key, raw] of Object.entries(data.tabs)) {
          const tabId = Number(key);
          if (!Number.isInteger(tabId)) continue;
          const tab = createEmptyTab(raw.page || {});
          tab.version = Number(raw.version) || 0;
          for (const resource of raw.network || []) {
            if (resource && typeof resource.url === 'string') tab.network.set(resource.url, resource);
          }
          // 兼容旧结构：没有 network 数组但有 resources 数组。
          for (const resource of raw.resources || []) {
            if (resource && typeof resource.url === 'string') tab.network.set(resource.url, resource);
          }
          for (const url of raw.domOnly || []) tab.domOnly.add(url);
          for (const resource of raw.domBlobs || []) {
            if (resource && typeof resource.url === 'string') tab.domBlobs.set(resource.url, resource);
          }
          state.tabs.set(tabId, tab);
        }
      }
      if (Array.isArray(data.tasks)) {
        for (const task of data.tasks) {
          if (task && typeof task.id === 'string') state.tasks.set(task.id, task);
        }
      }
    }
  } catch (error) {
    console.warn('[拾帧] 读取会话状态失败，将使用空状态。', error);
  } finally {
    state.hydrated = true;
  }
}

function serializeState() {
  const tabs = {};
  for (const [tabId, tab] of state.tabs) {
    tabs[tabId] = {
      page: tab.page,
      version: tab.version,
      network: Array.from(tab.network.values()),
      domOnly: Array.from(tab.domOnly),
      domBlobs: Array.from(tab.domBlobs.values()),
    };
  }
  return {
    version: 1,
    tabs,
    tasks: Array.from(state.tasks.values()).map((task) => ({ ...task })),
  };
}

async function writeSession() {
  try {
    await chrome.storage.session.set({ [SESSION_KEY]: serializeState() });
  } catch (error) {
    console.warn('[拾帧] 保存会话状态失败。', error);
  }
}

function schedulePersist(delay = 120) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = 0;
    writeChain = writeChain.then(writeSession).catch(() => {});
  }, delay);
}

function persistNow() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = 0;
  }
  writeChain = writeChain.then(writeSession).catch(() => {});
  return writeChain;
}

// ---------------------------------------------------------------------------
// 标签页资源状态
// ---------------------------------------------------------------------------

function createEmptyTab(page = {}) {
  return {
    network: new Map(),
    domOnly: new Set(),
    domBlobs: new Map(),
    page: {
      url: typeof page.url === 'string' ? page.url : '',
      title: typeof page.title === 'string' ? page.title : '',
    },
    version: 0,
  };
}

function ensureTab(tabId) {
  let tab = state.tabs.get(tabId);
  if (!tab) {
    tab = createEmptyTab();
    state.tabs.set(tabId, tab);
  }
  return tab;
}

function bumpTab(tabId) {
  const tab = ensureTab(tabId);
  tab.version += 1;
  return tab;
}

function hashString(input) {
  let hash = 2166136261;
  const s = String(input);
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function resourceId(url) {
  return `r_${hashString(url)}_${url.length.toString(36)}`;
}

function createResource({ url, kind, mediaType, extension = '', mime = '', size = null, suggestedFilename = '', source = 'network', now = Date.now() }) {
  return {
    id: resourceId(url),
    url,
    kind,
    mediaType,
    extension,
    mime,
    size: Number.isFinite(size) && size >= 0 ? size : null,
    suggestedFilename,
    source,
    width: null,
    height: null,
    duration: null,
    title: '',
    foundAt: now,
    lastSeenAt: now,
  };
}

function applyDomMeta(resource, video) {
  const width = Number(video.width);
  const height = Number(video.height);
  if (Number.isFinite(width) && width > 0 && width <= 32768 && Number.isFinite(height) && height > 0 && height <= 32768) {
    resource.width = Math.round(width);
    resource.height = Math.round(height);
  }
  const duration = Number(video.duration);
  if (Number.isFinite(duration) && duration > 0 && duration <= 60 * 60 * 24 * 14) {
    resource.duration = Math.round(duration * 100) / 100;
  }
  if (typeof video.title === 'string' && video.title.trim()) {
    resource.title = video.title.trim().slice(0, 160);
  }
}

function publicResource(resource) {
  const kind = resource.kind;
  let displayName = '';
  if (kind === KIND.BLOB) {
    displayName = resource.blobType === 'media-source' ? 'MediaSource 实时流' : '页面 Blob 媒体';
  } else {
    displayName = (resource.suggestedFilename && sanitizeFilename(resource.suggestedFilename, { fallback: '' }))
      || fileNameFromUrl(resource.url)
      || `${kindLabel(kind)}资源`;
  }

  let reason = '';
  let downloadable = false;
  if (kind === KIND.DIRECT) {
    downloadable = true;
  } else if (kind === KIND.HLS) {
    downloadable = true;
  } else if (kind === KIND.DASH) {
    reason = '已识别 DASH 清单；当前版本暂不支持下载合并。';
  } else if (kind === KIND.BLOB) {
    if (resource.blobType === 'media-source') {
      reason = '由页面的 MediaSource 实时生成（常见于 MSE 播放器），无法直接保存。若它来自 HLS / DASH，请选择列表中嗅探到的流地址。';
    } else if (resource.blobType === 'blob') {
      reason = '这是页面脚本创建的 Blob 媒体对象，当前版本不支持直接另存。';
    } else {
      reason = 'Blob 地址只在页面内有效，扩展无法直接读取，因此不能另存。';
    }
  }

  return {
    id: resource.id,
    url: resource.url,
    kind,
    mediaType: resource.mediaType || MEDIA_TYPE.UNKNOWN,
    extension: resource.extension || '',
    displayName,
    mime: resource.mime || '',
    size: Number.isFinite(resource.size) ? resource.size : null,
    width: resource.width || null,
    height: resource.height || null,
    duration: Number.isFinite(resource.duration) ? resource.duration : null,
    title: resource.title || '',
    source: resource.source || 'network',
    blobType: resource.blobType || '',
    foundAt: resource.foundAt || 0,
    lastSeenAt: resource.lastSeenAt || 0,
    downloadable,
    reason,
  };
}

function listResources(tab) {
  const list = [];
  for (const resource of tab.network.values()) list.push(resource);
  for (const resource of tab.domBlobs.values()) list.push(resource);
  return list.map(publicResource);
}

function isSniffableUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return '';
  const lower = name.toLowerCase();
  for (const header of headers) {
    if (header && String(header.name || '').toLowerCase() === lower) return String(header.value ?? '');
  }
  return '';
}

function resetTab(tabId, url = '') {
  const tab = createEmptyTab({ url, title: '' });
  tab.version = (state.tabs.get(tabId)?.version || 0) + 1;
  state.tabs.set(tabId, tab);
  scheduleTabBroadcast(tabId, 0);
  schedulePersist(80);
}

function handleMainFrameNavigation(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  resetTab(tabId, url);
}

function evictOldResources(tab) {
  if (tab.network.size <= MAX_NETWORK_RESOURCES) return;
  const removable = [];
  for (const [url, resource] of tab.network) {
    if (!tab.domOnly.has(url)) {
      // 达到上限时优先淘汰普通的直链资源，保护 HLS / DASH 清单不被分片类噪声挤掉。
      removable.push({
        url,
        foundAt: resource.foundAt || 0,
        priority: resource.kind === KIND.DIRECT ? 0 : 1,
      });
    }
  }
  removable.sort((a, b) => a.priority - b.priority || a.foundAt - b.foundAt);
  while (tab.network.size > MAX_NETWORK_RESOURCES && removable.length) {
    tab.network.delete(removable.shift().url);
  }
}

function handleNetworkResponse(details, info, headers) {
  if (!Number.isInteger(details.tabId) || details.tabId < 0) return;
  if (!isHttpUrl(details.url)) return;
  // 扩展自身（侧边栏 / offscreen）读取播放列表与分片的请求不属于页面资源。
  const initiator = String(details.initiator || '');
  if (initiator === OWN_ORIGIN) return;

  const now = Date.now();
  const tab = ensureTab(details.tabId);
  const mime = normalizeMime(headers.mime);
  const disposition = filenameFromContentDisposition(headers.disposition);
  const suggestedFilename = disposition ? sanitizeFilename(disposition, { fallback: '', maxLength: 120 }) : '';
  let resource = tab.network.get(details.url);

  if (!resource) {
    resource = createResource({
      url: details.url,
      kind: info.kind,
      mediaType: info.mediaType,
      extension: info.extension || '',
      mime,
      size: headers.size,
      suggestedFilename,
      source: 'network',
      now,
    });
    tab.network.set(details.url, resource);
    evictOldResources(tab);
  } else {
    // 网络响应比根据 URL 猜测的信息更准确（例如无扩展名、由 Content-Type 识别）。
    if (resource.source === 'dom' || !resource.extension) {
      resource.kind = info.kind;
      resource.mediaType = info.mediaType;
      resource.extension = info.extension || resource.extension;
    }
    if (mime) resource.mime = mime;
    if (headers.size != null && Number.isFinite(headers.size)) resource.size = headers.size;
    if (suggestedFilename) resource.suggestedFilename = suggestedFilename;
    if (!resource.extension && info.extension) resource.extension = info.extension;
    resource.source = 'network';
    resource.lastSeenAt = now;
    if (tab.domOnly.has(details.url)) {
      tab.domOnly.delete(details.url);
      // 保留页面提供的标题、宽高与时长。
    }
  }

  bumpTab(details.tabId);
  scheduleTabBroadcast(details.tabId, 60);
  schedulePersist(160);
}

function handleDomSnapshot(tabId, message) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  let tab = ensureTab(tabId);
  if (message.restored === true) {
    // 页面从 BFCache 恢复：之前离开时资源已被清空，这里先丢弃该标签页所有旧状态，再接收当前页面的 DOM 快照。
    const oldVersion = tab.version;
    tab = createEmptyTab();
    tab.version = oldVersion;
    state.tabs.set(tabId, tab);
  }
  const videos = Array.isArray(message.videos) ? message.videos.slice(0, MAX_DOM_VIDEOS) : [];

  if (typeof message.pageUrl === 'string' && isHttpUrl(message.pageUrl)) {
    tab.page.url = message.pageUrl.slice(0, 4096);
  }
  if (typeof message.pageTitle === 'string') {
    tab.page.title = message.pageTitle.slice(0, 300);
  }

  const newBlobs = new Map();
  const newDomOnly = new Set();
  const seenHttp = new Set();

  for (const video of videos) {
    if (!video || typeof video !== 'object') continue;
    const rawUrl = typeof video.url === 'string' ? video.url.slice(0, 16384) : '';
    if (!rawUrl) continue;

    if (/^blob:/i.test(rawUrl)) {
      if (newBlobs.has(rawUrl)) continue;
      const blobType = typeof video.blobType === 'string' ? video.blobType.slice(0, 24) : 'unknown';
      const resource = createResource({
        url: rawUrl,
        kind: KIND.BLOB,
        mediaType: MEDIA_TYPE.STREAM,
        mime: typeof video.mime === 'string' ? video.mime.slice(0, 120) : '',
        source: 'page',
      });
      resource.blobType = blobType;
      applyDomMeta(resource, video);
      newBlobs.set(rawUrl, resource);
      continue;
    }

    if (!/^https?:/i.test(rawUrl) || seenHttp.has(rawUrl)) continue;
    seenHttp.add(rawUrl);
    let resource = tab.network.get(rawUrl);
    if (!resource) {
      const info = classifyDomSource(rawUrl, typeof video.mime === 'string' ? video.mime : '');
      if (!info) continue;
      resource = createResource({
        url: rawUrl,
        kind: info.kind,
        mediaType: info.mediaType,
        extension: getUrlExtension(rawUrl),
        mime: typeof video.mime === 'string' ? video.mime.slice(0, 120) : '',
        source: 'dom',
      });
      tab.network.set(rawUrl, resource);
    }
    if (resource.source === 'dom') newDomOnly.add(rawUrl);
    applyDomMeta(resource, video);
    resource.lastSeenAt = Date.now();
  }

  // DOM 中已消失、且仅由 DOM 发现的资源要移除；真正通过网络嗅探到的历史资源保留。
  for (const oldUrl of tab.domOnly) {
    if (newDomOnly.has(oldUrl)) continue;
    const resource = tab.network.get(oldUrl);
    if (resource && resource.source === 'dom') tab.network.delete(oldUrl);
  }
  // 当前仍在 DOM 中的 dom-only 资源（可能在遍历时因网络数据补齐而改变）保留其标记。
  for (const url of newDomOnly) {
    const resource = tab.network.get(url);
    if (resource && resource.source === 'dom') {
      // 保持
    } else {
      newDomOnly.delete(url);
    }
  }
  tab.domOnly = newDomOnly;
  tab.domBlobs = newBlobs;

  bumpTab(tabId);
  scheduleTabBroadcast(tabId, 50);
  schedulePersist(160);
}

// ---------------------------------------------------------------------------
// 面板通信
// ---------------------------------------------------------------------------

function postToPort(port, message) {
  try {
    port.postMessage(message);
  } catch {
    /* 端口已断开 */
  }
}

function publicTask(task) {
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    percent: Number.isFinite(task.percent) ? task.percent : null,
    filenameBase: task.filenameBase || '',
    displayName: task.displayName || '',
    filename: task.filename || '',
    extension: task.extension || '',
    qualityLabel: task.qualityLabel || '',
    size: Number.isFinite(task.size) ? task.size : null,
    completedSegments: Number(task.completedSegments) || 0,
    totalSegments: Number(task.totalSegments) || 0,
    receivedBytes: Number(task.receivedBytes) || 0,
    speedBps: Number(task.speedBps) || 0,
    etaSeconds: Number.isFinite(task.etaSeconds) ? task.etaSeconds : null,
    error: task.error || '',
    note: task.note || '',
    cancelRequested: Boolean(task.cancelRequested),
    downloadId: Number.isInteger(task.downloadId) ? task.downloadId : null,
    createdAt: task.createdAt || 0,
    updatedAt: task.updatedAt || 0,
    completedAt: task.completedAt || 0,
  };
}

function allPublicTasks() {
  return Array.from(state.tasks.values())
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map(publicTask);
}

function broadcastTasks() {
  const tasks = allPublicTasks();
  for (const port of panelPorts.keys()) postToPort(port, { type: 'tasks', tasks });
}

async function buildTabSnapshot(tabId) {
  const tab = state.tabs.get(tabId) || createEmptyTab();
  let page = { ...tab.page };
  if (!page.url || !page.title) {
    try {
      const info = await chrome.tabs.get(tabId);
      if (info) {
        if (!page.url && info.url) page.url = info.url;
        if (!page.title && info.title) page.title = info.title;
      }
    } catch {
      /* 标签页可能已关闭 */
    }
  }
  return {
    type: 'snapshot',
    tabId,
    version: tab.version,
    page,
    sniffable: isSniffableUrl(page.url),
    resources: listResources(tab),
    tasks: allPublicTasks(),
  };
}

function scheduleTabBroadcast(tabId, delay = 60) {
  if (tabBroadcastTimers.has(tabId)) return;
  const timer = setTimeout(async () => {
    tabBroadcastTimers.delete(tabId);
    const targets = [];
    for (const [port, entry] of panelPorts) {
      if (entry.tabId === tabId) targets.push(port);
    }
    if (!targets.length) return;
    const snapshot = await buildTabSnapshot(tabId);
    for (const port of targets) postToPort(port, snapshot);
  }, delay);
  tabBroadcastTimers.set(tabId, timer);
}

async function sendSnapshotToPort(port, entry) {
  if (!entry || !Number.isInteger(entry.tabId)) return;
  const snapshot = await buildTabSnapshot(entry.tabId);
  postToPort(port, snapshot);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT) return;
  const entry = { tabId: null };
  panelPorts.set(port, entry);

  port.onMessage.addListener((message) => {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'ping') {
      postToPort(port, { type: 'pong' });
      return;
    }
    ready
      .then(() => handlePanelMessage(port, entry, message))
      .catch((error) => {
        if (message.requestId != null) {
          postToPort(port, {
            type: 'ack',
            requestId: message.requestId,
            ok: false,
            error: friendlyError(error),
          });
        }
      });
  });

  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
  });
});

async function handlePanelMessage(port, entry, message) {
  const reply = (payload = {}) => {
    if (message.requestId != null) postToPort(port, { type: 'ack', requestId: message.requestId, ok: true, ...payload });
  };

  switch (message.type) {
    case 'setTab': {
      const tabId = Number(message.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) throw new Error('无效的标签页编号');
      entry.tabId = tabId;
      reply();
      await sendSnapshotToPort(port, entry);
      return;
    }
    case 'getSnapshot': {
      if (!Number.isInteger(entry.tabId)) throw new Error('尚未选择标签页');
      reply();
      await sendSnapshotToPort(port, entry);
      return;
    }
    case 'startHls': {
      const task = await startHlsDownload(entry, message);
      reply({ task: publicTask(task) });
      return;
    }
    case 'startDirect': {
      const task = await startDirectDownload(entry, message);
      reply({ task: publicTask(task) });
      return;
    }
    case 'cancelTask': {
      await cancelTask(String(message.taskId || ''));
      reply();
      return;
    }
    case 'removeTask': {
      removeTask(String(message.taskId || ''));
      reply();
      return;
    }
    case 'clearFinishedTasks': {
      const count = clearFinishedTasks();
      reply({ count });
      return;
    }
    case 'clearResources': {
      const tabId = entry.tabId;
      if (!Number.isInteger(tabId)) throw new Error('尚未选择标签页');
      const tab = state.tabs.get(tabId);
      if (tab) {
        // 保留当前页面信息；仅清空已发现的资源，之后的新请求会重新出现。
        const fresh = createEmptyTab(tab.page);
        fresh.version = tab.version + 1;
        state.tabs.set(tabId, fresh);
      }
      scheduleTabBroadcast(tabId, 0);
      schedulePersist(50);
      reply();
      return;
    }
    case 'rescan': {
      const tabId = entry.tabId;
      if (!Number.isInteger(tabId)) throw new Error('尚未选择标签页');
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'page:rescan' });
      } catch {
        // 受限页面或标签页正在加载时会没有接收端，依然返回成功但标记提示。
        reply({ delivered: false });
        return;
      }
      reply({ delivered: true });
      return;
    }
    default:
      throw new Error('未知操作');
  }
}

function friendlyError(error) {
  if (!error) return '操作失败';
  return String(error.message || error);
}

// ---------------------------------------------------------------------------
// 下载任务
// ---------------------------------------------------------------------------

function touchTask(task) {
  task.updatedAt = Date.now();
}

function printTask(task) {
  broadcastTasks();
  schedulePersist(160);
}

function trimCompletedTasksIfNeeded() {
  if (state.tasks.size <= MAX_TASKS) return;
  const finished = Array.from(state.tasks.values())
    .filter((task) => TASK_TERMINAL.has(task.status))
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  while (state.tasks.size > MAX_TASKS && finished.length) {
    state.tasks.delete(finished.shift().id);
  }
}

async function startDirectDownload(entry, message) {
  const tabId = entry.tabId;
  if (!Number.isInteger(tabId)) throw new Error('尚未选择标签页');
  const tab = state.tabs.get(tabId);
  if (!tab) throw new Error('当前页面还没有可下载的资源');

  const all = [...tab.network.values(), ...tab.domBlobs.values()];
  const resource = all.find((item) => item.id === message.resourceId) || all.find((item) => item.url === message.url);
  if (!resource) throw new Error('资源已不存在，页面可能已刷新');
  if (resource.kind !== KIND.DIRECT) throw new Error('只有直链资源可以通过这个按钮直接下载');
  if (!isHttpUrl(resource.url)) throw new Error('该资源地址不能直接下载');

  const pageTitle = tab.page.title || resource.title || '';
  const ext = resource.extension || getUrlExtension(resource.url) || 'mp4';
  const filename = buildDirectFilename({
    pageTitle,
    url: resource.url,
    suggestedFilename: resource.suggestedFilename,
    extension: ext,
    folder: DOWNLOAD_FOLDER,
  });
  const displayName = filename.split('/').pop();

  const now = Date.now();
  const task = {
    id: uid('dl'),
    kind: 'direct',
    status: 'saving',
    percent: null,
    filenameBase: displayName.replace(/\.[a-z0-9]{2,5}$/i, ''),
    displayName,
    filename,
    extension: ext,
    qualityLabel: resource.mediaType === MEDIA_TYPE.AUDIO ? '原始音频' : '原始画质',
    error: '',
    note: '',
    downloadId: null,
    createdAt: now,
    updatedAt: now,
  };
  state.tasks.set(task.id, task);
  trimCompletedTasksIfNeeded();
  broadcastTasks();

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: resource.url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify',
    });
  } catch (error) {
    if (task.cancelRequested) {
      setTaskCancelled(task);
    } else {
      task.status = 'error';
      task.percent = null;
      task.error = humanizeDownloadError(error?.message || String(error));
    }
    touchTask(task);
    broadcastTasks();
    await persistNow();
    throw new Error(task.status === 'cancelled' ? '下载已取消' : task.error);
  }

  task.downloadId = downloadId;
  touchTask(task);
  broadcastTasks();
  // 先持久化 downloadId，再对账；避免 Service Worker 在窗口内被回收后任务永远停在「正在保存」。
  await persistNow();
  if (task.cancelRequested) {
    await cancelBrowserDownload(task);
    return task;
  }
  // 极小的文件可能在我们拿到 downloadId 之前就已完成；主动查一次，避免错过事件。
  await reconcileTaskWithDownloadItem(task, downloadId);
  return task;
}

async function startHlsDownload(entry, message) {
  const tabId = entry.tabId;
  if (!Number.isInteger(tabId)) throw new Error('尚未选择标签页');
  const variantUrl = typeof message.variantUrl === 'string' ? message.variantUrl : '';
  if (!isHttpUrl(variantUrl)) throw new Error('HLS 清晰度地址无效');
  const sourceUrl = typeof message.sourceUrl === 'string' && isHttpUrl(message.sourceUrl) ? message.sourceUrl : variantUrl;

  const tab = state.tabs.get(tabId);
  const pageTitle = tab?.page?.title || (typeof message.pageTitle === 'string' ? message.pageTitle : '');
  let rawLabel = typeof message.qualityLabel === 'string' ? message.qualityLabel.trim() : '';
  if (rawLabel === '原始清晰度') rawLabel = '';
  const qualityLabel = rawLabel ? sanitizeFilename(rawLabel, { fallback: '', maxLength: 24 }) : '';
  const filenameBase = sanitizeFilename(
    buildHlsFilenameBase({ title: pageTitle, url: variantUrl, quality: qualityLabel, fallback: '视频' }),
    { fallback: `视频-${Date.now()}`, maxLength: 90 },
  );

  const now = Date.now();
  const task = {
    id: uid('hls'),
    kind: 'hls',
    status: 'preparing',
    stage: 'preparing',
    percent: 1,
    filenameBase,
    displayName: `${filenameBase}.mp4`,
    filename: '',
    extension: '',
    qualityLabel: qualityLabel || '原始清晰度',
    sourceHost: safeHost(variantUrl),
    sourceUrl,
    variantUrl,
    completedSegments: 0,
    totalSegments: 0,
    receivedBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    error: '',
    note: '',
    downloadId: null,
    blobUrl: '',
    blobOwned: false,
    cancelRequested: false,
    createdAt: now,
    updatedAt: now,
  };
  state.tasks.set(task.id, task);
  trimCompletedTasksIfNeeded();
  broadcastTasks();
  await persistNow();

  if (task.cancelRequested) return task;
  try {
    await sendToOffscreen({ type: 'hls:start', taskId: task.id, url: variantUrl });
  } catch (error) {
    if (task.status !== 'cancelled') {
      task.status = 'error';
      task.stage = 'error';
      task.percent = null;
      task.error = `无法启动下载引擎：${friendlyError(error)}`;
      touchTask(task);
      broadcastTasks();
      await persistNow();
    }
    throw new Error(task.error || '下载已取消');
  }
  return task;
}

function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// offscreen 的创建/关闭串行执行，避免「旧任务刚结束正在关闭」与「新任务刚开始创建/复用」互相踩踏。
let offscreenLifecycle = Promise.resolve();

function queueOffscreenLifecycle(fn) {
  const run = offscreenLifecycle.then(fn, fn);
  offscreenLifecycle = run.catch(() => {});
  return run;
}

function needsOffscreen() {
  return Array.from(state.tasks.values()).some((task) => {
    if (task.kind !== 'hls') return false;
    return ACTIVE_HLS.has(task.status) || task.blobOwned === true || (task.status === 'saving' && Boolean(task.blobUrl));
  });
}

async function ensureOffscreenUnlocked() {
  const offscreenUrl = chrome.runtime.getURL('offscreen.html');
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (contexts && contexts.length > 0) return;
  } catch {
    /* 低版本或上下文不可查询时继续尝试创建 */
  }
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: '在后台下载并合并 HLS 视频分片，生成本地 Blob 文件后保存到下载目录。',
    }).catch((error) => {
      const text = String(error?.message || error || '');
      if (/single offscreen|only a single|已有/i.test(text)) return;
      throw error;
    }).finally(() => {
      offscreenCreating = null;
    });
  }
  await offscreenCreating;
}

function ensureOffscreen() {
  return queueOffscreenLifecycle(ensureOffscreenUnlocked);
}

async function sendToOffscreen(payload) {
  await ensureOffscreen();
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await chrome.runtime.sendMessage({ target: 'offscreen', ...payload });
      if (!response) {
        lastError = new Error('下载引擎没有响应');
      } else if (!response.ok) {
        throw new Error(response.error || '下载引擎拒绝了请求');
      } else {
        return response;
      }
    } catch (error) {
      if (String(error?.message || '').includes('拒绝')) throw error;
      lastError = error;
      if (error?.message && /no response|Receiving end does not exist|Could not establish connection/i.test(error.message)) {
        await new Promise((resolve) => setTimeout(resolve, 120 + attempt * 150));
        continue;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError || new Error('无法连接到下载引擎');
}

async function maybeCloseOffscreenUnlocked() {
  // 进入队列时先看一次，await getContexts() 之后再复查，防止关闭期间新任务刚开始使用文档。
  if (needsOffscreen()) return;
  try {
    const offscreenUrl = chrome.runtime.getURL('offscreen.html');
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (!contexts || contexts.length === 0) return;
    if (needsOffscreen()) return;
    await chrome.offscreen.closeDocument();
  } catch {
    /* 文档可能已被浏览器回收 */
  }
}

function maybeCloseOffscreen() {
  return queueOffscreenLifecycle(maybeCloseOffscreenUnlocked);
}

/** 通知 offscreen 释放某个任务的 Blob URL（若文档存在），随后在空闲时关闭文档。 */
async function releaseOffscreenBlob(taskId) {
  try {
    const offscreenUrl = chrome.runtime.getURL('offscreen.html');
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (contexts && contexts.length > 0) {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'hls:release', taskId });
    }
  } catch {
    /* offscreen 已关闭时 Blob URL 已自动失效 */
  }
  await maybeCloseOffscreen().catch(() => {});
}

async function releaseBlobForTask(task) {
  if (!task || task.kind !== 'hls' || !task.blobOwned) return;
  task.blobOwned = false;
  task.blobUrl = '';
  schedulePersist(200);
  await releaseOffscreenBlob(task.id);
}

function handleHlsProgress(message) {
  const task = state.tasks.get(message.taskId);
  if (!task || task.kind !== 'hls') return;
  if (task.status === 'cancelled' || task.status === 'done' || task.status === 'error' || task.status === 'saving') return;
  const stage = ['preparing', 'downloading', 'processing'].includes(message.stage) ? message.stage : 'downloading';
  task.status = stage;
  task.stage = stage;
  task.percent = clamp(Number(message.percent) || 0, 0, 100);
  task.completedSegments = Number(message.completedSegments) || 0;
  task.totalSegments = Number(message.totalSegments) || 0;
  task.receivedBytes = Number(message.receivedBytes) || 0;
  task.speedBps = Number(message.speedBps) || 0;
  task.etaSeconds = Number.isFinite(message.etaSeconds) ? message.etaSeconds : null;
  touchTask(task);
  broadcastTasks();
  schedulePersist(1200);
}

async function handleHlsComplete(message) {
  const task = state.tasks.get(message.taskId);
  if (!task || task.kind !== 'hls') {
    await releaseOffscreenBlob(message.taskId);
    return;
  }
  if (TASK_TERMINAL.has(task.status) || task.cancelRequested) {
    // 后台已取消但 Blob 刚好生成：释放而不保存。
    await releaseOffscreenBlob(task.id);
    return;
  }

  const allowedExtensions = new Set(['mp4', 'ts', 'aac', 'm4a', 'webm']);
  let ext = String(message.extension || 'ts').toLowerCase();
  if (!allowedExtensions.has(ext)) ext = 'ts';
  const filename = `${DOWNLOAD_FOLDER}/${task.filenameBase}.${ext}`;
  const displayName = `${task.filenameBase}.${ext}`;

  task.status = 'saving';
  task.stage = 'saving';
  task.percent = 99;
  task.extension = ext;
  task.filename = filename;
  task.displayName = displayName;
  task.transmuxed = Boolean(message.transmuxed);
  task.remuxFallback = Boolean(message.remuxFallback);
  task.remuxError = message.remuxError || '';
  task.size = Number.isFinite(Number(message.size)) && Number(message.size) > 0 ? Number(message.size) : null;
  task.blobUrl = typeof message.blobUrl === 'string' ? message.blobUrl : '';
  task.blobOwned = Boolean(task.blobUrl);
  if (ext === 'ts') {
    task.note = '已合并为 MPEG-TS（.ts）；如默认播放器不支持，请使用 VLC / PotPlayer / mpv 打开。';
  } else if (ext === 'aac') {
    task.note = '已合并为 AAC 音频文件。';
  } else if (task.transmuxed) {
    task.note = 'TS 分片已在本地转封装为 MP4。';
  } else {
    task.note = 'fMP4 分片已合并为 MP4。';
  }
  touchTask(task);
  broadcastTasks();

  if (!task.blobUrl) {
    task.status = 'error';
    task.stage = 'error';
    task.error = '下载引擎没有返回可保存的文件';
    task.blobOwned = false;
    touchTask(task);
    broadcastTasks();
    await persistNow();
    await maybeCloseOffscreen().catch(() => {});
    return;
  }

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: task.blobUrl,
      filename,
      saveAs: false,
      conflictAction: 'uniquify',
    });
  } catch (error) {
    if (task.cancelRequested) {
      setTaskCancelled(task);
    } else {
      task.status = 'error';
      task.stage = 'error';
      task.percent = null;
      task.error = humanizeDownloadError(error?.message || String(error));
    }
    touchTask(task);
    broadcastTasks();
    await persistNow();
    await releaseBlobForTask(task);
    return;
  }

  task.downloadId = downloadId;
  touchTask(task);
  broadcastTasks();
  await persistNow();
  if (task.cancelRequested) {
    await cancelBrowserDownload(task);
    return;
  }
  await reconcileTaskWithDownloadItem(task, downloadId);
}

async function handleHlsFailed(message) {
  const task = state.tasks.get(message.taskId);
  if (!task || task.kind !== 'hls') return;
  if (task.status === 'cancelled' || task.cancelRequested) return;
  if (task.status === 'done' || task.status === 'saving') return;
  task.status = 'error';
  task.stage = 'error';
  task.error = message.cancelled ? '下载已取消' : (message.message || '下载失败');
  task.percent = null;
  touchTask(task);
  broadcastTasks();
  await persistNow();
  await maybeCloseOffscreen().catch(() => {});
}

chrome.runtime.onMessage.addListener((message, _sender, _sendResponse) => {
  if (!message || message.target !== 'background') return false;
  ready.then(async () => {
    switch (message.type) {
      case 'hls:progress':
        handleHlsProgress(message);
        break;
      case 'hls:complete':
        await handleHlsComplete(message);
        break;
      case 'hls:failed':
        await handleHlsFailed(message);
        break;
      default:
        break;
    }
  }).catch((error) => console.warn('[拾帧] 处理下载引擎消息失败：', error));
  return false;
});

function setTaskCancelled(task, note = '下载已取消') {
  task.status = 'cancelled';
  task.stage = 'cancelled';
  task.percent = null;
  task.error = '';
  task.note = note;
  task.speedBps = 0;
  task.etaSeconds = null;
  task.cancelRequested = false;
  touchTask(task);
}

/**
 * 取消已经交给浏览器下载管理器的任务。浏览器取消是异步的：
 * 这里只发送取消请求并安排一次主动对账，最终状态由 onChanged / 对账结果决定，
 * 不先落成 cancelled，避免文件其实已经保存后 UI 又翻回 done。
 */
async function cancelBrowserDownload(task) {
  if (!task || !Number.isInteger(task.downloadId)) return false;
  const { id: taskId, downloadId } = task;
  try {
    await chrome.downloads.cancel(downloadId);
  } catch {
    /* 下载可能刚好完成，或已被取消；以随后对账为准 */
  }
  setTimeout(() => {
    reconcileActiveTaskDownload(taskId, downloadId).catch(() => {});
  }, 450);
  return true;
}

async function reconcileActiveTaskDownload(taskId, downloadId) {
  const task = state.tasks.get(taskId);
  if (!task || task.downloadId !== downloadId || TASK_TERMINAL.has(task.status)) return;
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!item) {
      if (task.cancelRequested) finishTask(task, { error: 'DOWNLOAD_FAILED' });
      return;
    }
    if (item.state === 'complete') {
      finishTask(task, { completed: true });
    } else if (item.state === 'interrupted') {
      finishTask(task, { error: item.error || 'DOWNLOAD_FAILED' });
    } else if (task.cancelRequested) {
      // 事件可能已在 Service Worker 休眠时丢失；仍在进行中则再确认一次取消。
      try { await chrome.downloads.cancel(downloadId); } catch { /* 忽略 */ }
    }
  } catch {
    /* 依赖 onChanged 事件 */
  }
}

async function cancelTask(taskId) {
  const task = state.tasks.get(taskId);
  if (!task) throw new Error('任务不存在');
  if (TASK_TERMINAL.has(task.status)) return;

  task.cancelRequested = true;
  touchTask(task);

  // 已拿到 downloadId：取消真实浏览器下载。保持当前状态，等待中断/完成事件或对账结果。
  if (task.downloadId != null) {
    broadcastTasks();
    await persistNow();
    await cancelBrowserDownload(task);
    return;
  }

  // 仍在准备、下载分片或本地合并：可以立刻取消，并通知引擎中止当前请求。
  if (task.kind === 'hls' && ACTIVE_HLS.has(task.status)) {
    setTaskCancelled(task);
    broadcastTasks();
    await persistNow();
    try {
      await sendToOffscreen({ type: 'hls:cancel', taskId: task.id });
    } catch {
      /* 引擎不存在时任务已标记取消 */
    }
    // 取消后若没有其它进行中或等待保存的任务，关闭隐藏的 offscreen 文档以释放内存。
    setTimeout(() => { maybeCloseOffscreen().catch(() => {}); }, 700);
    return;
  }

  // saving 但 downloadId 还没回填：浏览器下载正在启动，不能先宣布取消；
  // 启动流程拿到 downloadId 后会检查 cancelRequested 并立即取消真实下载。
  broadcastTasks();
  await persistNow();
  const pendingId = task.id;
  setTimeout(() => {
    const current = state.tasks.get(pendingId);
    if (current && current.cancelRequested && !TASK_TERMINAL.has(current.status) && current.downloadId == null) {
      setTaskCancelled(current);
      if (current.kind === 'hls' && current.blobOwned) releaseBlobForTask(current).catch(() => {});
      broadcastTasks();
      persistNow();
    }
  }, 5000);
}

function removeTask(taskId) {
  const task = state.tasks.get(taskId);
  if (!task) throw new Error('任务不存在');
  if (!TASK_TERMINAL.has(task.status)) throw new Error('进行中的任务需要先取消');
  state.tasks.delete(taskId);
  if (task.kind === 'hls' && task.blobOwned) releaseBlobForTask(task).catch(() => {});
  maybeCloseOffscreen().catch(() => {});
  broadcastTasks();
  schedulePersist(60);
}

function clearFinishedTasks() {
  let count = 0;
  for (const [id, task] of state.tasks) {
    if (TASK_TERMINAL.has(task.status)) {
      state.tasks.delete(id);
      count += 1;
      if (task.kind === 'hls' && task.blobOwned) releaseBlobForTask(task).catch(() => {});
    }
  }
  if (count) {
    maybeCloseOffscreen().catch(() => {});
    broadcastTasks();
    schedulePersist(60);
  }
  return count;
}

function humanizeDownloadError(raw) {
  const text = String(raw || '').trim();
  const map = {
    USER_CANCELED: '下载已取消',
    FILE_NO_SPACE: '磁盘空间不足',
    FILE_ACCESS_DENIED: '没有写入下载目录的权限',
    FILE_NAME_TOO_LONG: '文件名过长',
    FILE_TOO_LARGE: '文件过大，无法保存',
    FILE_TRANSIENT_ERROR: '写入文件时出现临时错误，请检查磁盘后重试',
    FILE_BLOCKED: '浏览器或安全软件阻止了该文件',
    FILE_SECURITY_CHECK_FAILED: '文件未通过安全检查',
    FILE_FAILED: '写入文件失败',
    SERVER_FAILED: '服务器拒绝下载或连接中断',
    NETWORK_FAILED: '网络错误，下载中断',
    NETWORK_TIMEOUT: '网络超时，下载中断',
    NETWORK_DISCONNECTED: '网络已断开，下载中断',
    NETWORK_SERVER_DOWN: '服务器不可用，下载中断',
    CRASH: '浏览器下载进程异常退出',
    INVALID_URL: '下载地址无效',
    DOWNLOAD_FAILED: '浏览器下载失败',
  };
  if (map[text]) return map[text];
  if (text.startsWith('Invalid filename')) return '文件名无效，浏览器拒绝保存';
  return text || '下载失败';
}

function finishTask(task, { error = '', completed = false } = {}) {
  if (!task) return;
  if (completed) {
    task.status = 'done';
    task.stage = 'done';
    task.percent = 100;
    task.completedAt = Date.now();
    task.error = '';
    task.speedBps = 0;
    task.etaSeconds = null;
    if (task.kind === 'hls') {
      task.completedSegments = task.totalSegments || task.completedSegments;
    }
    if (task.cancelRequested) {
      // 取消请求发出时文件已被浏览器保存：如实显示已完成并说明原因，而不是谎报已取消。
      task.cancelRequested = false;
      task.note = task.note ? `${task.note} 取消请求发出时文件已保存完成。` : '取消请求发出时文件已保存完成。';
    }
  } else if (task.cancelRequested) {
    task.status = 'cancelled';
    task.stage = 'cancelled';
    task.percent = null;
    task.error = '';
    task.note = '下载已取消';
    task.speedBps = 0;
    task.etaSeconds = null;
    task.cancelRequested = false;
  } else {
    task.status = 'error';
    task.stage = 'error';
    task.percent = null;
    task.error = humanizeDownloadError(error);
    task.speedBps = 0;
    task.etaSeconds = null;
    task.cancelRequested = false;
  }
  touchTask(task);
  broadcastTasks();
  if (task.kind === 'hls' && task.blobOwned) releaseBlobForTask(task).catch(() => {});
  persistNow();
}

async function reconcileTaskWithDownloadItem(task, downloadId) {
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!item) return;
    if (item.state === 'complete') finishTask(task, { completed: true });
    else if (item.state === 'interrupted') finishTask(task, { error: item.error || 'DOWNLOAD_FAILED' });
    else if (item.filename) {
      // 浏览器可能会对重名文件追加后缀，以实际保存名为准更新展示。
      const finalName = String(item.filename).split(/[\\/]/).pop();
      if (finalName && finalName !== task.displayName && task.kind === 'hls') {
        // 仅在浏览器对我们提交的文件名做了重名后缀处理时同步展示名；
        // 某些下载管理器会在下载中返回临时随机名，不应把它当成最终文件名展示给用户。
        const ext = getExtensionFromName(finalName);
        if (ext && ext === task.extension && task.filenameBase && finalName.startsWith(task.filenameBase)) {
          task.displayName = finalName;
          task.filename = `${DOWNLOAD_FOLDER}/${finalName}`;
          broadcastTasks();
        }
      }
    }
  } catch {
    /* 查询失败时依赖 onChanged 事件 */
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !Number.isInteger(delta.id)) return;
  ready.then(async () => {
    const task = Array.from(state.tasks.values()).find((t) => t.downloadId === delta.id);
    if (!task) return;
    if (delta.state?.current === 'complete') {
      finishTask(task, { completed: true });
    } else if (delta.state?.current === 'interrupted') {
      // DownloadDelta.state 只有 { previous, current }，错误码在独立的 delta.error.current 中。
      // 若同一次变化没带上错误码，主动读取 DownloadItem.error，避免丢失「磁盘已满」「网络错误」等具体原因。
      let code = delta.error?.current || '';
      if (!code) {
        try {
          const [item] = await chrome.downloads.search({ id: delta.id });
          code = item?.error || '';
        } catch {
          /* 使用兜底文案 */
        }
      }
      finishTask(task, { error: code || 'DOWNLOAD_FAILED' });
    } else if (delta.error?.current && task.status === 'error') {
      // 极少数情况下 error 会在 interrupted 之后作为单独的 delta 到达，补齐更具体的失败原因。
      if (task.error === humanizeDownloadError('DOWNLOAD_FAILED') && delta.error.current !== 'DOWNLOAD_FAILED') {
        task.error = humanizeDownloadError(delta.error.current);
        touchTask(task);
        broadcastTasks();
        await persistNow();
      }
    }
  }).catch((error) => console.warn('[拾帧] 处理下载状态变化失败：', error));
});

// ---------------------------------------------------------------------------
// 网络与页面事件监听
// ---------------------------------------------------------------------------

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type !== 'main_frame' || !Number.isInteger(details.tabId) || details.tabId < 0) return;
    if (!isSniffableUrl(details.url)) return;
    ready.then(() => handleMainFrameNavigation(details.tabId, details.url)).catch(() => {});
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (!Number.isInteger(details.tabId) || details.tabId < 0) return;
    if (!isHttpUrl(details.url)) return;
    const initiator = String(details.initiator || '');
    if (initiator === OWN_ORIGIN) return;

    const headers = {
      mime: getHeader(details.responseHeaders, 'content-type'),
      disposition: getHeader(details.responseHeaders, 'content-disposition'),
      size: null,
    };
    const lenHeader = getHeader(details.responseHeaders, 'content-length');
    const len = Number(lenHeader);
    if (lenHeader && Number.isFinite(len) && len >= 0) headers.size = len;

    const info = classifyNetworkResponse({
      url: details.url,
      mime: headers.mime,
      requestType: details.type,
    });
    if (!info) return;

    ready.then(() => handleNetworkResponse(details, info, headers)).catch((error) => {
      console.warn('[拾帧] 处理网络响应失败：', error);
    });
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object', 'main_frame', 'sub_frame'] },
  ['responseHeaders'],
);

chrome.runtime.onMessage.addListener((message, sender, _sendResponse) => {
  if (!message || message.type !== 'page:dom') return false;
  const tabId = sender?.tab?.id;
  if (!Number.isInteger(tabId) || tabId < 0 || sender.frameId > 0) return false;
  ready.then(() => handleDomSnapshot(tabId, message)).catch((error) => {
    console.warn('[拾帧] 合并页面视频信息失败：', error);
  });
  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  ready.then(() => {
    const existing = state.tabs.get(tabId);
    if (!existing) return;
    let changed = false;

    if (changeInfo.url && !isHttpUrl(changeInfo.url) && !existing.page.url.startsWith('chrome-error://')) {
      // 从网页切到 chrome:// 等受限页面：看不到内容，也不应继续展示上一页的旧资源。
      if (existing.page.url !== changeInfo.url || existing.network.size || existing.domBlobs.size) {
        resetTab(tabId, changeInfo.url);
        return;
      }
    }

    if (tab?.url && isHttpUrl(tab.url) && existing.page.url !== tab.url) {
      existing.page.url = tab.url;
      changed = true;
    }
    if (typeof tab?.title === 'string' && tab.title && existing.page.title !== tab.title) {
      existing.page.title = tab.title;
      changed = true;
    }
    if (changed) {
      scheduleTabBroadcast(tabId, 80);
      schedulePersist(200);
    }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    state.tabs.delete(tabId);
    const timer = tabBroadcastTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      tabBroadcastTimers.delete(tabId);
    }
    schedulePersist(200);
  }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// 让 action 点击直接打开侧边栏（安装后与开发重载时都尝试设置一次）。
try {
  chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
} catch {
  /* 忽略 */
}

// 启动时恢复会话状态；所有事件处理都会等待 ready。
const ready = hydrate();
ready.then(() => {
  // 若 Service Worker 在浏览器下载进行中被回收，重启后按持久化的 downloadId 对账一次。
  setTimeout(() => {
    reconcileHydratedTasks().catch((error) => console.warn('[拾帧] 恢复下载任务状态失败：', error));
  }, 120);
});

async function reconcileHydratedTasks() {
  for (const task of Array.from(state.tasks.values())) {
    if (TASK_TERMINAL.has(task.status)) continue;
    if (task.downloadId != null) {
      await reconcileActiveTaskDownload(task.id, task.downloadId);
      continue;
    }
    // 没有 downloadId 的 direct / saving 任务无法再交给浏览器取消：说明启动窗口被中断，标为失败避免永远「正在保存」。
    if (task.kind === 'direct' || task.status === 'saving') {
      const wasCancelled = Boolean(task.cancelRequested);
      if (task.kind === 'hls' && task.blobOwned) {
        task.blobOwned = false;
        task.blobUrl = '';
        await releaseOffscreenBlob(task.id);
      }
      if (wasCancelled) setTaskCancelled(task);
      else {
        task.status = 'error';
        task.stage = 'error';
        task.percent = null;
        task.error = '下载启动被浏览器中断，请重试。';
      }
      task.cancelRequested = false;
      touchTask(task);
      broadcastTasks();
      await persistNow();
    }
  }
}
