// 拾帧 · 侧边栏交互
// 资源列表、HLS 清晰度选择、下载任务管理，以及与后台的端口通信。

import { inspectHlsSource, inspectHlsVariant, probeHls, isAbortError } from './lib/hls.js';
import {
  clamp,
  formatBitrate,
  formatBytes,
  formatDuration,
  formatEta,
  formatResolution,
  formatSpeed,
  resolutionLabel,
} from './lib/utils.js';

// ---------------------------------------------------------------------------
// 静态图标（仅硬编码内容通过 innerHTML 注入，任何页面数据都使用 textContent）
// ---------------------------------------------------------------------------

const ICON_PATHS = {
  video: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.3l5 2.7-5 2.7z" fill="currentColor" stroke="none"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 16l9 5 9-5"/>',
  dash: '<path d="M4.5 6h4v12h-4zM10.3 9.5h3.4v7h-3.4zM16.3 4.5h3.2v15h-3.2z"/>',
  blob: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  audio: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  download: '<path d="M12 4v11"/><path d="M7.5 11l4.5 4.5 4.5-4.5"/><path d="M5 19h14"/>',
  copy: '<rect x="8" y="8" width="11" height="11" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  lock: '<rect x="5" y="10" width="14" height="10" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  folder: '<path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7z"/>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12h9.4l.8-12M10 11v4.5M14 11v4.5"/>',
  alert: '<path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4M12 17v.2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.2"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.2 6"/><path d="M20 4v7h-7"/>',
  spark: '<path d="M12 3l1.7 5.1L19 10l-5.3 1.9L12 17l-1.7-5.1L5 10l5.3-1.9L12 3z"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4" cy="6" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1" fill="currentColor" stroke="none"/>',
  'arrow-right': '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
};

function icon(name, size = 16, strokeWidth = 1.8) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', String(strokeWidth));
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.innerHTML = ICON_PATHS[name] || '';
  return svg;
}

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'on') {
        for (const [eventName, handler] of Object.entries(value)) node.addEventListener(eventName, handler);
      } else if (key === 'html') {
        node.innerHTML = value; // 只传入本文件内硬编码的图标
      } else if (key in node && !['list', 'form'].includes(key)) {
        try {
          node[key] = value;
        } catch {
          node.setAttribute(key, value === true ? '' : String(value));
        }
      } else {
        node.setAttribute(key, value === true ? '' : String(value));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
}

function spinnerNode(extraClass = '') {
  return h('span', { class: `spinner ${extraClass}`.trim(), 'aria-hidden': 'true' });
}

// ---------------------------------------------------------------------------
// 常量与状态
// ---------------------------------------------------------------------------

const TERMINAL = new Set(['done', 'error', 'cancelled']);
const ACTIVE_STATUSES = new Set(['preparing', 'downloading', 'processing', 'saving']);
const DEBUG_PREF_KEY = 'shijian.debugMode';
const SORT_OPTIONS = [
  { id: 'recommended', label: '推荐排序' },
  { id: 'newest', label: '最新发现' },
  { id: 'largest', label: '体积最大' },
  { id: 'duration', label: '时长最长' },
];
const EMPTY_COPY = {
  title: '还没有发现视频',
  desc: '在页面上开始播放视频，资源会自动出现在这里。直链、HLS、DASH 都能被识别。',
};
const RESTRICTED_ART = `<div class="art-restricted"><svg viewBox="0 0 24 24" width="46" height="46" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10" width="14" height="10" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15" r="1.2" fill="currentColor" stroke="none"/></svg></div>`;

const ui = {
  tabId: null,
  standalone: false,
  port: null,
  requestSeq: 0,
  pending: new Map(),
  reconnectTimer: 0,
  heartbeatTimer: 0,
  snapshot: null,
  tasks: [],
  lastVersion: -1,
  view: 'resources',
  filter: 'all',
  search: '',
  sortIndex: 0,
  busy: new Set(),
  modal: null,
  debugMode: false,
  lastTaskSignature: '',
  emptyArtDefault: '',
  noTabMessage: '',
};

let els = null;

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

init();

async function init() {
  els = {
    pageTitle: document.getElementById('pageTitle'),
    pageHost: document.getElementById('pageHost'),
    liveStatus: document.getElementById('liveStatus'),
    liveStatusText: document.getElementById('liveStatusText'),
    rescanBtn: document.getElementById('rescanBtn'),
    openStandaloneBtn: document.getElementById('openStandaloneBtn'),
    debugToggle: document.getElementById('debugToggle'),
    debugBanner: document.getElementById('debugBanner'),
    debugBannerExit: document.getElementById('debugBannerExit'),
    tabResources: document.getElementById('tabResources'),
    tabTasks: document.getElementById('tabTasks'),
    countResources: document.getElementById('countResources'),
    countActive: document.getElementById('countActive'),
    content: document.getElementById('content'),
    resourcesView: document.getElementById('resourcesView'),
    tasksView: document.getElementById('tasksView'),
    discoveryLine: document.getElementById('discoveryLine'),
    resourceControls: document.getElementById('resourceControls'),
    filterChips: document.getElementById('filterChips'),
    sortBtn: document.getElementById('sortBtn'),
    sortLabel: document.getElementById('sortLabel'),
    searchInput: document.getElementById('searchInput'),
    clearSearchBtn: document.getElementById('clearSearchBtn'),
    resourceLoading: document.getElementById('resourceLoading'),
    resourceList: document.getElementById('resourceList'),
    resourceEmpty: document.getElementById('resourceEmpty'),
    emptyArt: document.getElementById('emptyArt'),
    emptyTitle: document.getElementById('emptyTitle'),
    emptyDesc: document.getElementById('emptyDesc'),
    emptySteps: document.getElementById('emptySteps'),
    emptyActions: document.getElementById('emptyActions'),
    emptyTip: document.getElementById('emptyTip'),
    emptyReloadBtn: document.getElementById('emptyReloadBtn'),
    emptyScanBtn: document.getElementById('emptyScanBtn'),
    filteredEmpty: document.getElementById('filteredEmpty'),
    resetFiltersBtn: document.getElementById('resetFiltersBtn'),
    taskGroups: document.getElementById('taskGroups'),
    tasksEmpty: document.getElementById('tasksEmpty'),
    clearFinishedBtn: document.getElementById('clearFinishedBtn'),
    goResourcesBtn: document.getElementById('goResourcesBtn'),
    modalRoot: document.getElementById('modalRoot'),
    toastRoot: document.getElementById('toastRoot'),
  };

  ui.emptyArtDefault = els.emptyArt.innerHTML;
  bindStaticEvents();
  startHeartbeat();
  await loadDebugPreference();

  const params = new URLSearchParams(location.search);
  const queryTab = Number(params.get('tabId'));
  if (params.has('tabId') && Number.isInteger(queryTab) && queryTab >= 0) {
    ui.standalone = true;
    els.openStandaloneBtn.hidden = true;
    await bindTab(queryTab);
  } else {
    registerTabListeners();
    const tab = await getActiveTabInfo();
    if (tab && Number.isInteger(tab.id)) await bindTab(tab.id);
    else {
      ui.noTabMessage = '没有找到可操作的网页';
      renderAll();
    }
  }
}

function bindStaticEvents() {
  els.tabResources.addEventListener('click', () => switchView('resources'));
  els.tabTasks.addEventListener('click', () => switchView('tasks'));

  els.filterChips.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-filter]');
    if (!button) return;
    ui.filter = button.dataset.filter || 'all';
    renderResources();
  });

  els.searchInput.addEventListener('input', () => {
    ui.search = els.searchInput.value.trim().toLowerCase();
    els.clearSearchBtn.hidden = els.searchInput.value.length === 0;
    renderResources();
  });

  els.clearSearchBtn.addEventListener('click', () => {
    els.searchInput.value = '';
    ui.search = '';
    els.clearSearchBtn.hidden = true;
    renderResources();
    els.searchInput.focus();
  });

  els.sortBtn.addEventListener('click', () => {
    ui.sortIndex = (ui.sortIndex + 1) % SORT_OPTIONS.length;
    renderResources();
  });

  els.resourceList.addEventListener('click', handleResourceClick);

  els.rescanBtn.addEventListener('click', () => rescanPage(true));
  els.emptyScanBtn.addEventListener('click', () => rescanPage(true));
  els.emptyReloadBtn.addEventListener('click', reloadPage);
  els.resetFiltersBtn.addEventListener('click', resetFilters);
  els.goResourcesBtn.addEventListener('click', () => switchView('resources'));

  els.openStandaloneBtn.addEventListener('click', () => {
    const target = ui.tabId != null ? `?tabId=${encodeURIComponent(ui.tabId)}` : '';
    chrome.tabs.create({ url: chrome.runtime.getURL(`sidepanel.html${target}`) }).catch(() => {});
  });

  els.debugToggle.addEventListener('click', toggleDebugMode);
  els.debugBannerExit.addEventListener('click', () => {
    if (!ui.debugMode) return;
    applyDebugMode(false);
    showToast('已关闭 Debug 模式', 'info');
  });

  els.clearFinishedBtn.addEventListener('click', clearFinishedTasks);
  els.taskGroups.addEventListener('click', handleTaskClick);

  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[DEBUG_PREF_KEY]) return;
      const next = Boolean(changes[DEBUG_PREF_KEY].newValue);
      if (next !== ui.debugMode) applyDebugMode(next, { persist: false });
    });
  } catch {
    /* 本地偏好同步不可用时仅影响多面板同步 */
  }

  document.addEventListener('keydown', handleGlobalKeydown);
}

async function loadDebugPreference() {
  let enabled = false;
  try {
    const stored = await chrome.storage.local.get(DEBUG_PREF_KEY);
    enabled = Boolean(stored?.[DEBUG_PREF_KEY]);
  } catch {
    enabled = false;
  }
  applyDebugMode(enabled, { persist: false, rerender: false });
}

function applyDebugMode(enabled, { persist = true, rerender = true } = {}) {
  ui.debugMode = Boolean(enabled);
  if (els?.debugToggle) {
    els.debugToggle.setAttribute('aria-checked', String(ui.debugMode));
    els.debugToggle.title = ui.debugMode ? 'Debug 模式已开启（点击关闭）' : 'Debug 模式：查看 M3U8 分片列表';
    els.debugToggle.setAttribute('aria-label', ui.debugMode ? '关闭 Debug 模式' : '开启 Debug 模式');
  }
  if (els?.debugBanner) els.debugBanner.hidden = !ui.debugMode;
  if (persist) {
    try {
      chrome.storage.local.set({ [DEBUG_PREF_KEY]: ui.debugMode }).catch(() => {});
    } catch {
      /* 持久化失败不影响当前面板中的 Debug 模式 */
    }
  }
  if (rerender) renderResources();
}

function toggleDebugMode() {
  const next = !ui.debugMode;
  applyDebugMode(next);
  showToast(next ? 'Debug 模式已开启：HLS 卡片可查看 M3U8 分片列表' : '已关闭 Debug 模式', 'info');
}

// ---------------------------------------------------------------------------
// 标签页与端口连接
// ---------------------------------------------------------------------------

async function getActiveTabInfo() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs && tabs[0]) return tabs[0];
  } catch {
    /* 继续尝试备用查询 */
  }
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch {
    return null;
  }
}

function registerTabListeners() {
  try {
    chrome.tabs.onActivated.addListener(async () => {
      if (ui.standalone) return;
      const tab = await getActiveTabInfo();
      if (tab && Number.isInteger(tab.id) && tab.id !== ui.tabId) {
        await bindTab(tab.id);
      }
    });
  } catch {
    /* 测试环境或受限上下文 */
  }
}

async function bindTab(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (ui.modal) ui.modal.close(false);
  ui.tabId = tabId;
  ui.snapshot = null;
  ui.lastVersion = -1;
  ui.filter = 'all';
  ui.search = '';
  ui.busy.clear();
  if (els.searchInput) els.searchInput.value = '';
  if (els.clearSearchBtn) els.clearSearchBtn.hidden = true;
  renderAll();

  try {
    ensurePort();
    await sendCommand('setTab', { tabId });
  } catch (error) {
    showToast(`无法连接扩展后台：${error?.message || error}`, 'error');
  }
}

function ensurePort() {
  if (ui.port) return ui.port;
  const port = chrome.runtime.connect({ name: 'shijian-panel' });
  ui.port = port;

  port.onMessage.addListener((message) => {
    if (ui.port !== port) return;
    handlePortMessage(message);
  });

  port.onDisconnect.addListener(() => {
    if (ui.port !== port) return;
    ui.port = null;
    for (const pending of ui.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('与扩展后台的连接已断开'));
    }
    ui.pending.clear();
    scheduleReconnect();
  });

  return port;
}

function scheduleReconnect() {
  if (ui.reconnectTimer) return;
  ui.reconnectTimer = setTimeout(async () => {
    ui.reconnectTimer = 0;
    if (ui.standalone) {
      if (ui.tabId != null) await bindTab(ui.tabId);
    } else {
      const tab = await getActiveTabInfo();
      if (tab && Number.isInteger(tab.id)) await bindTab(tab.id);
    }
  }, 550);
}

function startHeartbeat() {
  if (ui.heartbeatTimer) clearInterval(ui.heartbeatTimer);
  ui.heartbeatTimer = setInterval(() => {
    try {
      ui.port?.postMessage({ type: 'ping' });
    } catch {
      /* 断线由 onDisconnect 处理 */
    }
  }, 20000);
}

function sendCommand(type, payload = {}) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensurePort();
    } catch (error) {
      reject(error);
      return;
    }
    const requestId = ++ui.requestSeq;
    const timer = setTimeout(() => {
      if (ui.pending.delete(requestId)) reject(new Error('操作超时，请重试'));
    }, 25000);
    ui.pending.set(requestId, { resolve, reject, timer });
    try {
      port.postMessage({ type, ...payload, requestId });
    } catch (error) {
      clearTimeout(timer);
      ui.pending.delete(requestId);
      reject(error);
    }
  });
}

function handlePortMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'ack') {
    const pending = ui.pending.get(message.requestId);
    if (!pending) return;
    ui.pending.delete(message.requestId);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message);
    else pending.reject(new Error(message.error || '操作失败'));
    return;
  }
  if (message.type === 'snapshot') {
    if (message.tabId !== ui.tabId) return;
    if (Number.isFinite(message.version) && message.version < ui.lastVersion) return;
    if (Number.isFinite(message.version)) ui.lastVersion = message.version;
    ui.snapshot = message;
    if (Array.isArray(message.tasks)) ui.tasks = message.tasks;
    // 页面刷新后清理已不存在的资源的等待状态。
    if (ui.busy.size) {
      const existing = new Set((message.resources || []).map((r) => r.id));
      for (const id of Array.from(ui.busy)) if (!existing.has(id)) ui.busy.delete(id);
    }
    renderAll();
    return;
  }
  if (message.type === 'tasks') {
    if (!Array.isArray(message.tasks)) return;
    ui.tasks = message.tasks;
    renderTaskChrome();
    renderTasks();
  }
}

// ---------------------------------------------------------------------------
// 页面头部与视图切换
// ---------------------------------------------------------------------------

function switchView(view) {
  if (view !== 'resources' && view !== 'tasks') return;
  ui.view = view;
  const resourcesActive = view === 'resources';
  els.tabResources.classList.toggle('is-active', resourcesActive);
  els.tabTasks.classList.toggle('is-active', !resourcesActive);
  els.tabResources.setAttribute('aria-selected', String(resourcesActive));
  els.tabTasks.setAttribute('aria-selected', String(!resourcesActive));
  els.resourcesView.hidden = !resourcesActive;
  els.tasksView.hidden = resourcesActive;
  if (els.content) els.content.scrollTop = 0;
  if (resourcesActive) renderResources();
  else renderTasks(true);
}

function renderAll() {
  renderPageHeader();
  renderTabCounts();
  renderResources();
  renderTaskChrome();
  renderTasks();
}

function renderPageHeader() {
  if (!els) return;
  const snapshot = ui.snapshot;
  const page = snapshot?.page || {};
  let sniffable = Boolean(snapshot?.sniffable);

  if (!snapshot) {
    els.pageTitle.textContent = ui.tabId == null ? '拾帧在等待一个网页' : '正在读取当前页面…';
    els.pageHost.textContent = ui.tabId == null ? (ui.noTabMessage || '请切换到普通网页') : '连接嗅探器';
    setLiveState('connecting', '连接中');
    els.rescanBtn.disabled = true;
    return;
  }

  const host = hostOf(page.url);
  els.pageTitle.textContent = page.title || host || '未命名页面';
  els.pageHost.textContent = formatPageLocation(page.url);

  if (sniffable) {
    setLiveState('live', '实时监听');
    els.rescanBtn.disabled = false;
  } else {
    setLiveState('off', '未监听');
    els.rescanBtn.disabled = true;
  }
}

function setLiveState(state, label) {
  els.liveStatus.dataset.state = state;
  els.liveStatusText.textContent = label;
  els.liveStatus.setAttribute('aria-label', `嗅探状态：${label}`);
}

function formatPageLocation(rawUrl) {
  if (!rawUrl) return '等待页面信息';
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const path = url.pathname && url.pathname !== '/' ? url.pathname : '';
      const suffix = path.length > 42 ? `${path.slice(0, 39)}…` : path;
      return `${url.host}${suffix}`;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function hostOf(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'blob:') return '页面内对象';
    return url.host || url.protocol.replace(':', '');
  } catch {
    return '未知来源';
  }
}

function renderTabCounts() {
  const resources = ui.snapshot?.resources || [];
  els.countResources.textContent = String(resources.length);
  const active = ui.tasks.filter((task) => !TERMINAL.has(task.status)).length;
  els.countActive.textContent = String(active);
  els.countActive.hidden = active === 0;
}

// ---------------------------------------------------------------------------
// 资源列表
// ---------------------------------------------------------------------------

function kindInfoForResource(resource) {
  if (resource.kind === 'direct') {
    const ext = String(resource.extension || '').toLowerCase();
    if (resource.mediaType === 'audio') {
      return {
        key: 'audio',
        icon: 'audio',
        badge: ext ? ext.toUpperCase() : 'AUDIO',
        label: `${ext ? `${ext.toUpperCase()} ` : ''}音频直链`,
      };
    }
    return {
      key: 'video',
      icon: 'video',
      badge: ext ? ext.toUpperCase() : 'VIDEO',
      label: `${ext ? `${ext.toUpperCase()} ` : ''}视频直链`,
    };
  }
  if (resource.kind === 'hls') return { key: 'hls', icon: 'layers', badge: 'HLS', label: 'HLS 流媒体' };
  if (resource.kind === 'dash') return { key: 'dash', icon: 'dash', badge: 'DASH', label: 'DASH 清单' };
  return {
    key: 'blob',
    icon: 'blob',
    badge: 'BLOB',
    label: resource.blobType === 'media-source' ? 'MediaSource 实时流' : '页面 Blob 媒体',
  };
}

function matchesFilter(resource, filter) {
  if (filter === 'all') return true;
  if (filter === 'video') return resource.kind === 'direct' && resource.mediaType !== 'audio';
  if (filter === 'audio') return resource.kind === 'direct' && resource.mediaType === 'audio';
  if (filter === 'stream') return ['hls', 'dash', 'blob'].includes(resource.kind);
  return true;
}

function categoryCounts(resources) {
  const counts = { all: resources.length, video: 0, stream: 0, audio: 0 };
  for (const resource of resources) {
    if (matchesFilter(resource, 'video')) counts.video += 1;
    else if (matchesFilter(resource, 'audio')) counts.audio += 1;
    else if (matchesFilter(resource, 'stream')) counts.stream += 1;
  }
  return counts;
}

function resourceSearchText(resource) {
  const info = kindInfoForResource(resource);
  return [resource.displayName, resource.title, resource.url, resource.mime, resource.extension, info.label, info.badge, resource.blobType]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function sortResources(resources) {
  const option = SORT_OPTIONS[ui.sortIndex]?.id || 'recommended';
  const list = [...resources];
  const byNewest = (a, b) => (b.foundAt || 0) - (a.foundAt || 0);
  if (option === 'newest') return list.sort(byNewest);
  if (option === 'largest') {
    return list.sort((a, b) => {
      const aSize = Number.isFinite(a.size) ? a.size : -1;
      const bSize = Number.isFinite(b.size) ? b.size : -1;
      return bSize - aSize || byNewest(a, b);
    });
  }
  if (option === 'duration') {
    return list.sort((a, b) => {
      const aDur = Number.isFinite(a.duration) ? a.duration : -1;
      const bDur = Number.isFinite(b.duration) ? b.duration : -1;
      return bDur - aDur || byNewest(a, b);
    });
  }
  return list.sort((a, b) => Number(Boolean(b.downloadable)) - Number(Boolean(a.downloadable)) || byNewest(a, b));
}

function renderResources() {
  if (!els) return;
  const resources = ui.snapshot?.resources || [];
  const hasSnapshot = Boolean(ui.snapshot);
  const loading = ui.tabId != null && !hasSnapshot;
  const restricted = ui.tabId == null || (hasSnapshot && !ui.snapshot.sniffable);

  els.sortLabel.textContent = SORT_OPTIONS[ui.sortIndex].label;
  els.clearSearchBtn.hidden = els.searchInput.value.length === 0;

  if (loading) {
    els.resourceLoading.hidden = false;
    els.resourceControls.hidden = true;
    els.discoveryLine.hidden = true;
    els.resourceList.replaceChildren();
    els.resourceList.hidden = true;
    els.resourceEmpty.hidden = true;
    els.filteredEmpty.hidden = true;
    return;
  }

  els.resourceLoading.hidden = true;

  if (restricted) {
    els.resourceControls.hidden = true;
    els.discoveryLine.hidden = true;
    els.resourceList.replaceChildren();
    els.resourceList.hidden = true;
    els.filteredEmpty.hidden = true;
    els.resourceEmpty.hidden = false;
    if (ui.tabId == null) {
      setEmptyState({
        title: '没有找到可操作的网页',
        desc: ui.noTabMessage ? `${ui.noTabMessage}。请切换到任意普通网页，然后再点击拾帧的扩展图标。` : '请切换到任意普通网页，然后再点击拾帧的扩展图标。',
        art: RESTRICTED_ART,
        showSteps: false,
        showActions: false,
        showTip: false,
      });
    } else {
      setEmptyState({
        title: '这个页面暂时无法读取',
        desc: '请在普通网页（http / https）中使用拾帧。浏览器内部页面、扩展页面、商店页与 data: 页面等不允许扩展读取。',
        art: RESTRICTED_ART,
        showSteps: false,
        showActions: false,
        showTip: false,
      });
    }
    return;
  }

  const counts = categoryCounts(resources);
  for (const button of els.filterChips.querySelectorAll('.chip')) {
    const filter = button.dataset.filter || 'all';
    button.classList.toggle('is-active', filter === ui.filter);
    button.setAttribute('aria-pressed', String(filter === ui.filter));
    const countNode = button.querySelector('.chip-count');
    if (countNode) countNode.textContent = String(counts[filter] ?? 0);
  }

  const hasResources = resources.length > 0;
  els.resourceControls.hidden = !hasResources;
  els.discoveryLine.hidden = !hasResources;
  els.resourceEmpty.hidden = hasResources;
  els.filteredEmpty.hidden = true;

  if (!hasResources) {
    els.resourceList.replaceChildren();
    els.resourceList.hidden = true;
    els.resourceEmpty.hidden = false;
    setEmptyState({
      title: EMPTY_COPY.title,
      desc: EMPTY_COPY.desc,
      art: ui.emptyArtDefault,
      showSteps: true,
      showActions: true,
      showTip: true,
    });
    return;
  }

  const downloadableCount = resources.filter((r) => r.downloadable).length;
  els.discoveryLine.replaceChildren(
    document.createTextNode('已发现 '),
    h('strong', { text: `${resources.length} 个媒体资源` }),
    document.createTextNode(downloadableCount > 0 ? `，其中 ${downloadableCount} 个可下载` : '，当前暂无可下载项'),
  );

  const query = ui.search;
  const filtered = resources.filter((resource) => matchesFilter(resource, ui.filter)
    && (!query || resourceSearchText(resource).includes(query)));
  const sorted = sortResources(filtered);

  els.resourceList.hidden = sorted.length === 0;
  els.resourceList.replaceChildren(...sorted.map(buildResourceCard));
  els.filteredEmpty.hidden = sorted.length !== 0;
  els.resourceEmpty.hidden = true;
}

function setEmptyState({ title, desc, art, showSteps, showActions, showTip }) {
  if (art !== undefined) els.emptyArt.innerHTML = art;
  els.emptyTitle.textContent = title;
  els.emptyDesc.textContent = desc;
  els.emptySteps.hidden = !showSteps;
  els.emptyActions.hidden = !showActions;
  els.emptyTip.hidden = !showTip;
}

function metaPill(text, title = '', extraClass = '') {
  return h('span', { class: `meta-pill ${extraClass}`.trim(), text, title: title || null });
}

function buildResourceCard(resource) {
  const info = kindInfoForResource(resource);
  const host = hostOf(resource.url);
  const busy = ui.busy.has(resource.id);

  const subParts = [
    h('span', { class: 'res-host', text: host, title: host }),
    h('span', { class: 'res-sub-dot', text: '·', 'aria-hidden': 'true' }),
    h('span', { class: 'res-kind-text', text: info.label }),
  ];

  const titleNode = h('h3', { class: 'res-title', text: resource.displayName, title: resource.title ? `${resource.displayName} — ${resource.title}` : resource.displayName });
  const badge = h('span', { class: 'res-badge', text: info.badge });
  const heading = h('div', { class: 'res-heading' },
    h('div', { class: 'res-title-row' }, titleNode, badge),
    h('div', { class: 'res-sub' }, subParts),
  );

  const actions = [];
  if (resource.kind !== 'blob' && /^https?:/i.test(resource.url)) {
    actions.push(h('button', {
      class: 'icon-action',
      type: 'button',
      title: '复制资源地址',
      'aria-label': `复制 ${resource.displayName} 的资源地址`,
      dataset: { action: 'copy', id: resource.id },
    }, icon('copy', 15)));
  }
  if (resource.downloadable) {
    actions.push(h('button', {
      class: 'download-btn',
      type: 'button',
      disabled: busy,
      title: resource.kind === 'hls' ? '读取清晰度并下载合并' : '直接下载到「下载 / 拾帧」',
      'aria-label': busy ? `正在准备下载 ${resource.displayName}` : `下载 ${resource.displayName}`,
      dataset: { action: 'download', id: resource.id },
    }, busy ? [spinnerNode('mini-spinner'), '准备中'] : [icon('download', 13, 2), '下载']));
  } else {
    actions.push(h('button', {
      class: 'download-btn',
      type: 'button',
      disabled: true,
      title: resource.reason || '当前版本暂不支持直接下载该资源',
      'aria-label': `${resource.displayName} 暂不支持直接下载：${resource.reason || ''}`,
    }, icon('lock', 12, 2), resource.kind === 'dash' ? '暂不支持' : '不可直存'));
  }

  const card = h('article', {
    class: 'resource-card',
    dataset: { kind: info.key, resourceId: resource.id },
  },
  h('div', { class: 'res-head' },
    h('div', { class: 'res-type', 'aria-hidden': 'true' }, icon(info.icon, 20, 1.9)),
    heading,
    h('div', { class: 'res-actions' }, actions),
  ));

  const meta = [];
  const resLabel = resolutionLabel(resource.width, resource.height);
  if (resLabel) meta.push(metaPill(resLabel, formatResolution(resource.width, resource.height)));
  if (Number.isFinite(resource.size) && resource.size > 0) meta.push(metaPill(formatBytes(resource.size), '响应头中的文件大小'));
  if (Number.isFinite(resource.duration) && resource.duration > 0) meta.push(metaPill(formatDuration(resource.duration), '视频时长'));
  if (resource.kind === 'hls') {
    if (!meta.length) meta.push(metaPill('可选清晰度', '点击下载后可选择画质；部分加密或直播流可能受限', 'meta-kind'));
  } else if (resource.kind === 'dash') {
    meta.push(metaPill('仅识别', '当前版本暂不支持合并 DASH 流', 'meta-warn'));
  } else if (resource.kind === 'blob' && !meta.length) {
    meta.push(metaPill(resource.blobType === 'media-source' ? 'MSE 实时流' : '页面 Blob', '由页面脚本在内存中生成，无法还原为文件', 'meta-warn'));
  } else if (resource.kind === 'direct' && !meta.length) {
    meta.push(metaPill(resource.mediaType === 'audio' ? '音频文件' : '视频文件', '', 'meta-kind'));
  }
  if (meta.length) card.append(h('div', { class: 'res-meta' }, meta));

  if (!resource.downloadable && resource.reason) {
    card.append(h('p', { class: 'res-reason' },
      icon('info', 13, 1.9),
      h('span', { text: resource.reason }),
    ));
  }
  if (ui.debugMode && resource.kind === 'hls') {
    card.append(h('button', {
      class: 'debug-card-action',
      type: 'button',
      title: 'Debug：读取 M3U8 并列出分片绝对地址',
      'aria-label': `查看 ${resource.displayName} 的 M3U8 分片列表`,
      dataset: { action: 'inspect-hls', id: resource.id },
    },
    icon('list', 14, 1.9),
    h('span', { text: '查看 M3U8 分片列表' }),
    h('span', { class: 'debug-card-hint', text: '分片' }),
    icon('arrow-right', 13, 2)));
  }
  return card;
}

function handleResourceClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  const resource = (ui.snapshot?.resources || []).find((item) => item.id === button.dataset.id);
  if (!resource) {
    showToast('资源已不存在，页面可能已刷新', 'error');
    return;
  }
  if (action === 'copy') {
    copyResourceUrl(resource);
  } else if (action === 'download') {
    if (resource.kind === 'direct') startDirectDownload(resource);
    else if (resource.kind === 'hls') openHlsModal(resource);
  } else if (action === 'inspect-hls') {
    if (resource.kind === 'hls') openHlsDebugModal(resource);
  }
}

async function copyResourceUrl(resource) {
  const ok = await copyText(resource.url);
  showToast(ok ? '已复制资源地址' : '复制失败，请手动选择链接重试', ok ? 'success' : 'error');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 尝试传统方式 */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.left = '-9999px';
  area.style.top = '0';
  document.body.appendChild(area);
  let ok = false;
  try {
    area.select();
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

function resetFilters() {
  ui.filter = 'all';
  ui.search = '';
  els.searchInput.value = '';
  els.clearSearchBtn.hidden = true;
  els.sortIndex = 0;
  renderResources();
}

async function startDirectDownload(resource) {
  if (ui.busy.has(resource.id)) return;
  ui.busy.add(resource.id);
  renderResources();
  try {
    await sendCommand('startDirect', { resourceId: resource.id, url: resource.url });
    showToast('已开始下载，可在「下载任务」中查看进度', 'success');
    switchView('tasks');
  } catch (error) {
    showToast(`无法开始下载：${error?.message || error}`, 'error');
  } finally {
    ui.busy.delete(resource.id);
    renderResources();
  }
}

async function rescanPage(showFeedback) {
  if (ui.tabId == null) return;
  els.rescanBtn.classList.add('is-spinning');
  els.rescanBtn.disabled = true;
  try {
    const result = await sendCommand('rescan');
    if (result.delivered === false) {
      showToast('当前页面没有可扫描的内容，请刷新网页后重试', 'error');
    } else if (showFeedback) {
      showToast('已重新扫描页面中的视频元素', 'success');
    }
  } catch (error) {
    showToast(`扫描失败：${error?.message || error}`, 'error');
  } finally {
    setTimeout(() => {
      els.rescanBtn.classList.remove('is-spinning');
      if (ui.snapshot?.sniffable) els.rescanBtn.disabled = false;
    }, 350);
  }
}

async function reloadPage() {
  if (ui.tabId == null) return;
  try {
    await chrome.tabs.reload(ui.tabId);
    showToast('已刷新网页，正在等待新的媒体请求', 'info');
  } catch (error) {
    showToast(`刷新失败：${error?.message || error}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// HLS 清晰度选择弹层
// ---------------------------------------------------------------------------

function openHlsModal(resource) {
  if (ui.modal) ui.modal.close(false);
  const previousFocus = document.activeElement;
  const overlay = h('div', { class: 'modal-backdrop' });

  const closeBtn = h('button', {
    class: 'sheet-close',
    type: 'button',
    'aria-label': '关闭清晰度选择',
    title: '关闭',
    on: { click: () => closeHlsModal(ui.modal, true) },
  }, icon('x', 17, 2));

  const headerHost = h('span', { class: 'source-host', text: hostOf(resource.url), title: hostOf(resource.url) });
  const headerSource = h('p', { class: 'sheet-source' },
    headerHost,
    h('span', { class: 'source-dot', text: '·', 'aria-hidden': 'true' }),
    h('span', { text: resource.displayName }),
  );

  const heading = h('div', { class: 'sheet-heading' },
    h('div', { class: 'sheet-eyebrow', text: 'HLS · 清晰度选择' }),
    h('h2', { class: 'sheet-title', id: 'hlsSheetTitle', text: '选择清晰度' }),
    headerSource,
  );

  const body = h('div', { class: 'sheet-body' });

  const startLabel = h('span', { text: '开始下载' });
  const startBtn = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    disabled: true,
    on: { click: () => startSelectedHls(ui.modal) },
  }, icon('download', 16, 2), startLabel);

  const cancelBtn = h('button', {
    class: 'btn btn-ghost',
    type: 'button',
    text: '取消',
    on: { click: () => closeHlsModal(ui.modal, true) },
  });

  const footer = h('div', { class: 'sheet-footer' },
    h('div', { class: 'sheet-save-hint' },
      icon('folder', 14, 1.9),
      h('span', { text: '保存到「下载 / 拾帧」，分片在本地合并，不会上传。' }),
    ),
    h('div', { class: 'sheet-actions' }, cancelBtn, startBtn),
  );

  const sheet = h('div', {
    class: 'sheet',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'hlsSheetTitle',
    tabindex: '-1',
  },
  h('div', { class: 'sheet-handle', 'aria-hidden': 'true' }),
  h('div', { class: 'sheet-head' }, heading, closeBtn),
  body,
  footer);

  overlay.append(sheet);
  els.modalRoot.replaceChildren(overlay);

  const modal = {
    resource,
    overlay,
    sheet,
    body,
    startBtn,
    startLabel,
    cancelBtn,
    closeBtn,
    previousFocus,
    probeResult: null,
    probeError: '',
    selectedId: null,
    abortController: null,
    probeSeq: 0,
    starting: false,
    closed: false,
    close: (restoreFocus = true) => closeHlsModal(modal, restoreFocus),
  };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay && !modal.starting) closeHlsModal(modal, true);
  });

  ui.modal = modal;
  closeBtn.focus({ preventScroll: true });
  startProbe(modal);
}

function closeHlsModal(modal, restoreFocus = true) {
  if (!modal || modal.closed) return;
  modal.closed = true;
  modal.probeSeq += 1;
  try {
    modal.abortController?.abort();
  } catch {
    /* 忽略 */
  }
  if (ui.modal === modal) ui.modal = null;
  els.modalRoot.replaceChildren();
  if (restoreFocus && modal.previousFocus && typeof modal.previousFocus.focus === 'function' && modal.previousFocus.isConnected) {
    try {
      modal.previousFocus.focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  }
}

function updateStartButton(modal) {
  if (!modal || modal.closed) return;
  const variant = modal.probeResult?.variants?.find((v) => v.id === modal.selectedId && v.supported);
  modal.startBtn.disabled = modal.starting || !variant;
  modal.startLabel.textContent = modal.starting ? '正在创建任务…' : '开始下载';
  modal.startBtn.querySelector('svg')?.classList.toggle('spin', modal.starting);
  modal.cancelBtn.disabled = modal.starting;
  modal.closeBtn.disabled = modal.starting;
}

function renderProbeLoading(modal) {
  modal.body.replaceChildren(
    h('div', { class: 'probe-loading', role: 'status' },
      spinnerNode(),
      h('div', { class: 'probe-loading-title', text: '正在读取播放列表…' }),
      h('div', { class: 'probe-loading-sub', text: '解析可用清晰度、时长与加密方式，通常只需一小会儿。' }),
    ),
  );
  updateStartButton(modal);
}

async function startProbe(modal) {
  if (!modal || modal.closed) return;
  modal.probeSeq += 1;
  const seq = modal.probeSeq;
  try {
    modal.abortController?.abort();
  } catch {
    /* 忽略 */
  }
  const controller = new AbortController();
  modal.abortController = controller;
  modal.probeResult = null;
  modal.probeError = '';
  modal.selectedId = null;
  modal.starting = false;
  renderProbeLoading(modal);

  try {
    const result = await probeHls(modal.resource.url, { signal: controller.signal });
    if (modal.closed || ui.modal !== modal || seq !== modal.probeSeq) return;
    modal.probeResult = result;
    const variants = result.variants || [];
    const recommended = variants.find((v) => v.supported && v.recommended) || variants.find((v) => v.supported);
    modal.selectedId = recommended ? recommended.id : null;
    renderProbeReady(modal);
  } catch (error) {
    if (isAbortError(error) || controller.signal.aborted) return;
    if (modal.closed || ui.modal !== modal || seq !== modal.probeSeq) return;
    modal.probeError = error?.message || '读取播放列表失败';
    renderProbeError(modal);
  }
}

function renderProbeError(modal) {
  const retryBtn = h('button', {
    class: 'btn btn-primary btn-small',
    type: 'button',
    on: { click: () => startProbe(modal) },
  }, icon('refresh', 14, 2), '重新读取');

  const copyBtn = h('button', {
    class: 'btn btn-quiet btn-small',
    type: 'button',
    on: {
      click: async () => {
        const ok = await copyText(modal.resource.url);
        showToast(ok ? '已复制播放列表地址' : '复制失败，请稍后重试', ok ? 'success' : 'error');
      },
    },
  }, icon('copy', 13, 1.9), '复制地址');

  modal.body.replaceChildren(
    h('div', { class: 'probe-error', role: 'alert' },
      h('div', { class: 'probe-error-icon' }, icon('alert', 22, 1.9)),
      h('div', { class: 'probe-error-title', text: '无法读取播放列表' }),
      h('div', { class: 'probe-error-msg', text: modal.probeError }),
      h('div', { class: 'probe-error-hint', text: '可能是资源已过期、需要登录，或站点限制了外部读取。可以先在页面中重新播放视频，再复制最新地址重试。' }),
      h('div', { class: 'probe-error-actions' }, retryBtn, copyBtn),
    ),
  );
  updateStartButton(modal);
}

function summarizeCodecs(codecs) {
  if (!codecs) return '';
  const names = [];
  const seen = new Set();
  for (const part of String(codecs).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)) {
    let name = '';
    if (part.startsWith('avc1') || part.startsWith('avc3')) name = 'H.264';
    else if (part.startsWith('hev1') || part.startsWith('hvc1')) name = 'H.265';
    else if (part.startsWith('av01')) name = 'AV1';
    else if (part.startsWith('vp09')) name = 'VP9';
    else if (part.startsWith('vp8')) name = 'VP8';
    else if (part.startsWith('mp4a')) name = 'AAC';
    else if (part.startsWith('opus')) name = 'Opus';
    else if (part === 'ac-3') name = 'AC-3';
    else if (part === 'ec-3') name = 'E-AC-3';
    else name = part.split('.')[0].toUpperCase();
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names.slice(0, 3).join(' / ');
}

function variantMetaText(variant) {
  const parts = [];
  if (variant.width > 0 && variant.height > 0) parts.push(formatResolution(variant.width, variant.height));
  if (variant.bandwidth > 0) parts.push(formatBitrate(variant.bandwidth));
  const codecText = summarizeCodecs(variant.codecs);
  if (codecText) parts.push(codecText);
  if (variant.duration > 0) parts.push(formatDuration(variant.duration));
  if (variant.segmentCount > 0) parts.push(`${variant.segmentCount} 个分片`);
  if (variant.encrypted) parts.push('AES-128 加密（本地解密）');
  else if (variant.supported) parts.push('未加密');
  return parts.join(' · ');
}

function renderProbeReady(modal) {
  const variants = modal.probeResult?.variants || [];
  const list = h('div', { class: 'quality-list', role: 'radiogroup', 'aria-label': '选择 HLS 清晰度' });
  let focusRadio = null;

  for (const variant of variants) {
    const disabled = !variant.supported;
    const input = h('input', {
      type: 'radio',
      name: 'hls-quality',
      value: variant.id,
      checked: variant.id === modal.selectedId,
      disabled,
      'aria-label': `${variant.label}${variant.supported ? '' : `，不可下载：${variant.reason}`}`,
    });
    input.addEventListener('change', () => {
      if (!input.checked || disabled) return;
      modal.selectedId = variant.id;
      for (const label of list.querySelectorAll('.quality-option')) {
        const isSelected = label.dataset.variantId === variant.id;
        label.classList.toggle('is-selected', isSelected);
      }
      updateStartButton(modal);
    });

    const tags = [];
    if (variant.recommended && variant.supported) tags.push(h('span', { class: 'quality-tag recommend', text: '推荐' }));
    if (variant.supported) tags.push(h('span', { class: 'quality-tag good', text: '可下载' }));
    else tags.push(h('span', { class: 'quality-tag live', text: variant.live ? '直播中' : '不可下载' }));
    if (variant.encrypted && variant.supported) tags.push(h('span', { class: 'quality-tag encrypted', text: 'AES-128 本地解密' }));

    const metaText = variantMetaText(variant);
    const main = h('span', { class: 'quality-main' },
      h('span', { class: 'quality-headline' },
        h('span', { class: 'quality-label', text: variant.label || '清晰度' }),
        tags,
      ),
      metaText ? h('span', { class: 'quality-meta', text: metaText }) : null,
      !variant.supported && variant.reason ? h('span', { class: 'quality-reason', text: variant.reason }) : null,
    );

    const label = h('label', {
      class: `quality-option${variant.id === modal.selectedId ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`,
      dataset: { variantId: variant.id },
    },
    input,
    h('span', { class: 'radio-mark', 'aria-hidden': 'true' }),
    main);

    if (!disabled && variant.id === modal.selectedId) focusRadio = input;
    list.append(label);
  }

  modal.body.replaceChildren(list);
  updateStartButton(modal);
  // 探测结束后把焦点放到当前选中的清晰度，键盘用户可用方向键直接切换。
  if (focusRadio && ui.modal === modal && document.activeElement === modal.closeBtn) {
    focusRadio.focus({ preventScroll: true });
  }
}

async function startSelectedHls(modal) {
  if (!modal || modal.closed || modal.starting) return;
  const variant = modal.probeResult?.variants?.find((v) => v.id === modal.selectedId && v.supported);
  if (!variant) return;

  modal.starting = true;
  updateStartButton(modal);
  modal.startBtn.setAttribute('aria-busy', 'true');
  if (!modal.startBtn.querySelector('.spinner')) {
    modal.startBtn.querySelector('svg')?.replaceWith(spinnerNode('small'));
  }

  try {
    await sendCommand('startHls', {
      variantUrl: variant.url,
      sourceUrl: modal.resource.url,
      qualityLabel: variant.label || '',
      pageTitle: ui.snapshot?.page?.title || '',
    });
    if (ui.modal === modal) {
      closeHlsModal(modal, false);
      showToast('已加入下载任务，分片合并完成后会自动保存', 'success');
      switchView('tasks');
    }
  } catch (error) {
    if (ui.modal === modal) {
      modal.starting = false;
      modal.startBtn.removeAttribute('aria-busy');
      modal.startBtn.querySelector('.spinner')?.replaceWith(icon('download', 16, 2));
      updateStartButton(modal);
      showToast(`无法开始下载：${error?.message || error}`, 'error');
    }
  }
}

function handleGlobalKeydown(event) {
  const modal = ui.modal;
  if (!modal) return;
  if (event.key === 'Escape') {
    if (modal.starting) return;
    event.preventDefault();
    modal.close(true);
    return;
  }
  if (event.key !== 'Tab') return;

  const focusable = Array.from(modal.sheet.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'))
    .filter((node) => node.getClientRects().length > 0);
  if (!focusable.length) {
    event.preventDefault();
    modal.sheet.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !modal.sheet.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !modal.sheet.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

// ---------------------------------------------------------------------------
// Debug：M3U8 分片地址列表
// ---------------------------------------------------------------------------

function debugSourceLine(label, url, target, { badge = '', title = '' } = {}) {
  return h('div', { class: 'debug-source-line' },
    h('span', { class: 'debug-source-key', text: label, title: title || label }),
    h('code', { class: 'debug-source-url', text: url, title: url }),
    badge ? h('span', { class: 'debug-tag', text: badge, title: title || badge }) : null,
    h('button', {
      class: 'debug-copy-btn',
      type: 'button',
      title: '复制地址',
      'aria-label': `复制${label}地址`,
      dataset: { debugCopy: target },
    }, icon('copy', 12, 1.9), '复制'),
  );
}

function openHlsDebugModal(resource) {
  if (!resource || resource.kind !== 'hls') return;
  if (ui.modal) ui.modal.close(false);
  const previousFocus = document.activeElement;
  const overlay = h('div', { class: 'modal-backdrop' });

  const closeBtn = h('button', {
    class: 'sheet-close',
    type: 'button',
    'aria-label': '关闭分片列表',
    title: '关闭',
    on: { click: () => closeDebugModal(ui.modal, true) },
  }, icon('x', 17, 2));

  const headerSource = h('p', { class: 'sheet-source' },
    h('span', { class: 'source-host', text: hostOf(resource.url), title: hostOf(resource.url) }),
    h('span', { class: 'source-dot', text: '·', 'aria-hidden': 'true' }),
    h('span', { text: resource.displayName }),
  );
  const heading = h('div', { class: 'sheet-heading' },
    h('div', { class: 'sheet-eyebrow', text: 'DEBUG · M3U8 分片地址' }),
    h('h2', { class: 'sheet-title', id: 'debugSheetTitle', text: 'M3U8 分片列表' }),
    headerSource,
  );

  const body = h('div', { class: 'sheet-body' });
  const copyAllLabel = h('span', { text: '复制全部分片地址' });
  const copyAllBtn = h('button', {
    class: 'btn btn-primary',
    type: 'button',
    disabled: true,
    title: '把当前清晰度的所有分片绝对地址复制到剪贴板（每行一个）',
    on: { click: () => copyAllDebugUrls(ui.modal) },
  }, icon('copy', 15, 1.9), copyAllLabel);
  const closeFooterBtn = h('button', {
    class: 'btn btn-ghost',
    type: 'button',
    text: '关闭',
    on: { click: () => closeDebugModal(ui.modal, true) },
  });
  const footer = h('div', { class: 'sheet-footer' },
    h('div', { class: 'sheet-save-hint' },
      icon('info', 14, 1.9),
      h('span', { text: '仅读取 M3U8 文本并列出分片地址，不会自动下载这些分片。' }),
    ),
    h('div', { class: 'sheet-actions' }, closeFooterBtn, copyAllBtn),
  );

  const sheet = h('div', {
    class: 'sheet debug-sheet',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'debugSheetTitle',
    tabindex: '-1',
  },
  h('div', { class: 'sheet-handle', 'aria-hidden': 'true' }),
  h('div', { class: 'sheet-head' }, heading, closeBtn),
  body,
  footer);

  overlay.append(sheet);
  const modal = {
    kind: 'debug',
    resource,
    overlay,
    sheet,
    body,
    closeBtn,
    previousFocus,
    abortController: null,
    seq: 0,
    closed: false,
    starting: false,
    loading: false,
    error: '',
    isMaster: false,
    variants: [],
    selectedVariantUrl: '',
    selectedVariantLabel: '',
    playlist: null,
    copyAllBtn,
    copyAllLabel,
    retry: null,
    focusSelectAfterRender: false,
    close: (restoreFocus = true) => closeDebugModal(modal, restoreFocus),
  };

  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closeDebugModal(modal, true);
  });
  body.addEventListener('click', (event) => handleDebugBodyClick(event, modal));
  els.modalRoot.replaceChildren(overlay);
  ui.modal = modal;
  closeBtn.focus({ preventScroll: true });
  loadDebugSource(modal);
}

function closeDebugModal(modal, restoreFocus = true) {
  if (!modal || modal.closed) return;
  modal.closed = true;
  modal.seq += 1;
  try {
    modal.abortController?.abort();
  } catch {
    /* 忽略 */
  }
  if (ui.modal === modal) ui.modal = null;
  els.modalRoot.replaceChildren();
  if (restoreFocus && modal.previousFocus && typeof modal.previousFocus.focus === 'function' && modal.previousFocus.isConnected) {
    try {
      modal.previousFocus.focus({ preventScroll: true });
    } catch {
      /* 忽略 */
    }
  }
}

function resetDebugFooter(modal) {
  modal.copyAllBtn.disabled = true;
  modal.copyAllBtn.classList.remove('is-copied');
  modal.copyAllLabel.textContent = '复制全部分片地址';
}

function renderDebugLoading(modal, title = '正在解析 M3U8…', sub = '读取播放列表并计算每个分片的绝对地址，不会下载分片。') {
  modal.body.replaceChildren(
    h('div', { class: 'probe-loading', role: 'status' },
      spinnerNode(),
      h('div', { class: 'probe-loading-title', text: title }),
      h('div', { class: 'probe-loading-sub', text: sub }),
    ),
  );
  resetDebugFooter(modal);
}

function startDebugRequest(modal) {
  modal.seq += 1;
  const seq = modal.seq;
  try {
    modal.abortController?.abort();
  } catch {
    /* 忽略 */
  }
  const controller = new AbortController();
  modal.abortController = controller;
  modal.loading = true;
  modal.error = '';
  return { seq, controller };
}

async function loadDebugSource(modal) {
  if (!modal || modal.closed) return;
  const { seq, controller } = startDebugRequest(modal);
  modal.variants = [];
  modal.isMaster = false;
  modal.playlist = null;
  modal.selectedVariantUrl = '';
  modal.selectedVariantLabel = '';
  modal.retry = null;
  modal.focusSelectAfterRender = false;
  renderDebugLoading(modal);

  try {
    const result = await inspectHlsSource(modal.resource.url, { signal: controller.signal });
    if (modal.closed || ui.modal !== modal || seq !== modal.seq) return;
    modal.loading = false;
    modal.isMaster = Boolean(result.isMaster);
    modal.variants = Array.isArray(result.variants) ? result.variants : [];
    modal.playlist = result.playlist;
    modal.selectedVariantUrl = result.selectedVariantUrl || '';
    modal.selectedVariantLabel = result.selectedVariantLabel || '';
    renderDebugReady(modal);
  } catch (error) {
    if (isAbortError(error) || controller.signal.aborted) return;
    if (modal.closed || ui.modal !== modal || seq !== modal.seq) return;
    modal.loading = false;
    modal.error = error?.message || '解析 M3U8 失败';
    modal.retry = () => loadDebugSource(modal);
    renderDebugError(modal);
  }
}

async function loadDebugVariant(modal, variantUrl) {
  if (!modal || modal.closed || !variantUrl) return;
  const { seq, controller } = startDebugRequest(modal);
  modal.selectedVariantUrl = variantUrl;
  const variant = modal.variants.find((item) => item.url === variantUrl);
  modal.selectedVariantLabel = variant?.label || '';
  modal.playlist = null;
  modal.retry = null;
  renderDebugLoading(modal, '正在读取该清晰度…', '解析所选清晰度 M3U8 的分片列表与绝对地址。');

  try {
    const result = await inspectHlsVariant(variantUrl, { signal: controller.signal });
    if (modal.closed || ui.modal !== modal || seq !== modal.seq) return;
    modal.loading = false;
    modal.playlist = result.playlist;
    renderDebugReady(modal);
  } catch (error) {
    if (isAbortError(error) || controller.signal.aborted) return;
    if (modal.closed || ui.modal !== modal || seq !== modal.seq) return;
    modal.loading = false;
    modal.error = error?.message || '读取该清晰度的 M3U8 失败';
    modal.retry = () => loadDebugVariant(modal, variantUrl);
    renderDebugError(modal);
  }
}

function renderDebugError(modal) {
  const retryBtn = h('button', {
    class: 'btn btn-primary btn-small',
    type: 'button',
    on: { click: () => modal.retry?.() },
  }, icon('refresh', 14, 2), '重试');
  const copyBtn = h('button', {
    class: 'btn btn-quiet btn-small',
    type: 'button',
    on: { click: () => copyDebugText(modal.resource.url, '已复制原 M3U8 地址') },
  }, icon('copy', 13, 1.9), '复制原 M3U8 地址');

  modal.body.replaceChildren(
    h('div', { class: 'probe-error', role: 'alert' },
      h('div', { class: 'probe-error-icon' }, icon('alert', 22, 1.9)),
      h('div', { class: 'probe-error-title', text: '无法解析 M3U8' }),
      h('div', { class: 'probe-error-msg', text: modal.error }),
      h('div', { class: 'probe-error-hint', text: '请确认清单地址仍可访问；需要登录或防盗链校验的资源，可先在页面中重新播放，再打开最新出现的 M3U8 重试。' }),
      h('div', { class: 'probe-error-actions' }, retryBtn, copyBtn),
    ),
  );
  resetDebugFooter(modal);
}

function debugVariantOptionText(variant) {
  const parts = [variant.label || '清晰度'];
  if (variant.width > 0 && variant.height > 0) parts.push(formatResolution(variant.width, variant.height));
  if (variant.bandwidth > 0) parts.push(formatBitrate(variant.bandwidth));
  const codecs = summarizeCodecs(variant.codecs);
  if (codecs) parts.push(codecs);
  if (variant.independentAudio) parts.push('独立音频');
  return parts.join(' · ');
}

function debugSegmentDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const rounded = Math.round(seconds * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}s`;
}

function renderDebugReady(modal) {
  const playlist = modal.playlist;
  if (!playlist) return;
  const children = [];
  let variantSelect = null;

  if (modal.isMaster && modal.variants.length) {
    variantSelect = h('select', {
      class: 'debug-select',
      id: 'debugVariantSelect',
      'aria-label': '选择要查看的清晰度',
      title: '切换清晰度，查看对应 M3U8 内的分片地址',
    });
    for (const variant of modal.variants) {
      variantSelect.append(h('option', {
        value: variant.url,
        text: debugVariantOptionText(variant),
        selected: variant.url === modal.selectedVariantUrl,
      }));
    }
    variantSelect.value = modal.selectedVariantUrl;
    variantSelect.addEventListener('change', () => {
      modal.focusSelectAfterRender = true;
      loadDebugVariant(modal, variantSelect.value);
    });
    children.push(h('div', { class: 'debug-variant-row' },
      h('label', { class: 'debug-variant-label', for: 'debugVariantSelect', text: '清晰度' }),
      variantSelect,
    ));
  }

  const encryptionText = playlist.encryptionMethods.length
    ? playlist.encryptionMethods.join(' / ')
    : '未加密';
  const stats = [
    { key: 'segments', label: '分片总数', value: String(playlist.segmentCount) },
    { key: 'ts', label: 'TS 文件', value: String(playlist.tsCount), accent: playlist.tsCount > 0 },
    { key: 'duration', label: '总时长', value: playlist.duration > 0 ? formatDuration(playlist.duration) : '—' },
    { key: 'encryption', label: '加密', value: encryptionText, accent: playlist.encrypted, title: encryptionText },
  ];
  children.push(h('div', { class: 'debug-stats' }, stats.map((stat) => h('div', { class: 'debug-stat', dataset: { stat: stat.key } },
    h('span', { class: 'debug-stat-label', text: stat.label }),
    h('span', { class: `debug-stat-value${stat.accent ? ' accent' : ''}`, text: stat.value, title: stat.title || stat.value }),
  ))));

  if (playlist.live) {
    children.push(h('div', { class: 'debug-notice' },
      icon('info', 14, 1.9),
      h('span', { text: '这是直播或动态播放列表（没有 #EXT-X-ENDLIST）：后续分片与地址可能随播放继续变化，列表仅代表本次读取时的内容。' }),
    ));
  }

  const sourceRows = [];
  if (modal.resource.url !== playlist.url) {
    sourceRows.push(debugSourceLine('原始 M3U8', modal.resource.url, 'source'));
  }
  sourceRows.push(debugSourceLine(modal.isMaster ? '当前媒体清单' : 'M3U8 地址', playlist.url, 'playlist'));
  for (const [index, init] of (playlist.initSegments || []).entries()) {
    sourceRows.push(debugSourceLine('初始化段', init.url, `init:${index}`, {
      badge: init.byteRange ? `bytes ${init.byteRange.start}–${init.byteRange.end}` : '',
      title: 'EXT-X-MAP 媒体初始化分片',
    }));
  }
  children.push(h('div', { class: 'debug-source-box' }, sourceRows));

  children.push(h('div', { class: 'debug-list-head' },
    h('span', { class: 'debug-list-title', text: playlist.tsCount > 0 ? `分片地址列表（含 TS ${playlist.tsCount} 个）` : '分片地址列表' }),
    h('span', { class: 'debug-list-sub', text: `${playlist.segmentCount} 个分片${playlist.gapCount > 0 ? ` · GAP ${playlist.gapCount} 个` : ''}` }),
  ));

  if (!playlist.segments.length) {
    children.push(h('div', { class: 'debug-empty' },
      icon('list', 26, 1.6),
      h('span', { text: '该 M3U8 播放列表中没有可列出的分片。' }),
    ));
  } else {
    const items = playlist.segments.map((segment, index) => {
      const tags = [];
      const durationText = debugSegmentDuration(segment.duration);
      if (durationText) tags.push(h('span', { class: 'debug-tag', text: durationText, title: 'EXTINF 分片时长' }));
      if (segment.byteRange) tags.push(h('span', { class: 'debug-tag', text: `bytes ${segment.byteRange.start}–${segment.byteRange.end}`, title: 'EXT-X-BYTERANGE 字节区间' }));
      if (segment.discontinuity) tags.push(h('span', { class: 'debug-tag', text: '不连续', title: 'EXT-X-DISCONTINUITY' }));
      if (segment.encrypted) tags.push(h('span', { class: 'debug-tag enc', text: segment.keyMethod || '已加密', title: 'EXT-X-KEY 加密方式' }));
      if (segment.gap) tags.push(h('span', { class: 'debug-tag gap', text: 'GAP 跳过', title: 'EXT-X-GAP：播放器会跳过该分片' }));

      return h('li', { class: 'debug-segment', dataset: { segmentIndex: String(index), type: segment.type } },
        h('div', { class: 'debug-seg-head' },
          h('span', { class: 'debug-seq', text: `#${String(index + 1).padStart(3, '0')}` }),
          h('span', { class: `debug-type ${segment.type}`, text: segment.typeLabel, title: segment.extension ? `.${segment.extension}` : '未根据 URL 识别出扩展名' }),
          tags,
          h('button', {
            class: 'debug-copy-btn',
            type: 'button',
            title: '复制该分片地址',
            'aria-label': `复制第 ${index + 1} 个分片的地址`,
            dataset: { debugCopy: `seg:${index}` },
          }, icon('copy', 12, 1.9), '复制'),
        ),
        h('code', { class: 'debug-url', text: segment.url, title: segment.url }),
      );
    });
    children.push(h('ol', { class: 'debug-segment-list', 'aria-label': '分片地址列表' }, items));
  }

  modal.body.replaceChildren(...children);
  modal.copyAllBtn.disabled = playlist.segments.length === 0;
  modal.copyAllBtn.classList.remove('is-copied');
  modal.copyAllLabel.textContent = '复制全部分片地址';

  if (modal.focusSelectAfterRender) {
    modal.focusSelectAfterRender = false;
    variantSelect?.focus({ preventScroll: true });
  }
}

async function copyDebugText(text, successMessage = '已复制地址') {
  const ok = await copyText(text);
  showToast(ok ? successMessage : '复制失败，请手动选择地址重试', ok ? 'success' : 'error');
  return ok;
}

function flashCopiedDebugButton(button) {
  if (!button) return;
  button.classList.add('is-copied');
  button.replaceChildren(icon('check', 12, 2.2), '已复制');
  setTimeout(() => {
    if (!button.isConnected || !button.classList.contains('is-copied')) return;
    button.classList.remove('is-copied');
    button.replaceChildren(icon('copy', 12, 1.9), '复制');
  }, 1400);
}

async function handleDebugBodyClick(event, modal) {
  const button = event.target.closest('button[data-debug-copy]');
  if (!button || !modal || modal.closed) return;
  const target = button.dataset.debugCopy || '';
  let url = '';
  if (target === 'source') url = modal.resource.url;
  else if (target === 'playlist') url = modal.playlist?.url || '';
  else if (target.startsWith('seg:')) url = modal.playlist?.segments?.[Number(target.slice(4))]?.url || '';
  else if (target.startsWith('init:')) url = modal.playlist?.initSegments?.[Number(target.slice(5))]?.url || '';
  if (!url) return;
  const ok = await copyText(url);
  showToast(ok ? '已复制分片地址' : '复制失败，请重试', ok ? 'success' : 'error');
  if (ok && !modal.closed && button.isConnected) flashCopiedDebugButton(button);
}

async function copyAllDebugUrls(modal) {
  if (!modal || modal.closed) return;
  const segments = modal.playlist?.segments || [];
  if (!segments.length) return;
  const ok = await copyText(segments.map((segment) => segment.url).join('\n'));
  if (!ok) {
    showToast('复制失败，请重试', 'error');
    return;
  }
  showToast(`已复制全部 ${segments.length} 个分片地址`, 'success');
  if (modal.closed || modal.copyAllBtn.disabled) return;
  modal.copyAllLabel.textContent = '已复制全部分片地址';
  modal.copyAllBtn.classList.add('is-copied');
  setTimeout(() => {
    if (modal.closed || !modal.copyAllBtn.isConnected) return;
    modal.copyAllLabel.textContent = '复制全部分片地址';
    modal.copyAllBtn.classList.remove('is-copied');
  }, 1600);
}

// ---------------------------------------------------------------------------
// 下载任务
// ---------------------------------------------------------------------------

function taskStatusText(task) {
  if (task.cancelRequested && task.status === 'saving') return '正在取消…';
  switch (task.status) {
    case 'preparing': return '准备中';
    case 'downloading': return `下载中 ${Math.floor(clamp(Number(task.percent) || 0, 0, 100))}%`;
    case 'processing': return '正在合并';
    case 'saving': return '正在保存';
    case 'done': return '已完成';
    case 'error': return '下载失败';
    case 'cancelled': return '已取消';
    default: return '处理中';
  }
}

function taskProgressPercent(task) {
  if (task.status === 'done') return 100;
  if (task.status === 'preparing') return clamp(Number(task.percent) || 3, 2, 8);
  if (task.status === 'processing') return clamp(Number(task.percent) || 96, 90, 99);
  if (task.status === 'saving') return clamp(Number(task.percent) || 99, 90, 99);
  if (task.status === 'downloading') return clamp(Number(task.percent) || 0, 0, 100);
  return 0;
}

function taskStatsText(task) {
  if (task.cancelRequested && task.status === 'saving') return '正在取消浏览器下载，等待写入停止…';
  switch (task.status) {
    case 'preparing':
      return '正在读取播放列表与分片信息…';
    case 'downloading': {
      const parts = [];
      if (task.totalSegments > 0) parts.push(`分片 ${task.completedSegments} / ${task.totalSegments}`);
      if (task.receivedBytes > 0) parts.push(`已接收 ${formatBytes(task.receivedBytes)}`);
      if (task.speedBps > 0) parts.push(formatSpeed(task.speedBps));
      if (Number.isFinite(task.etaSeconds)) parts.push(formatEta(task.etaSeconds));
      return parts.join(' · ') || '正在下载分片…';
    }
    case 'processing':
      return task.totalSegments > 0
        ? `已下载 ${task.completedSegments} / ${task.totalSegments} 个分片 · 正在本地转封装…`
        : '正在本地转封装…';
    case 'saving':
      return task.kind === 'hls'
        ? `分片已合并${task.receivedBytes > 0 ? `（约 ${formatBytes(task.receivedBytes)}）` : ''}，正在写入下载目录…`
        : '浏览器正在保存文件…';
    case 'done': {
      const parts = [];
      if (Number.isFinite(task.size) && task.size > 0) parts.push(formatBytes(task.size));
      if (task.totalSegments > 0) parts.push(`${task.totalSegments} 个分片`);
      parts.push('已保存到「下载 / 拾帧」');
      return parts.join(' · ');
    }
    default:
      return '';
  }
}

function taskKindIcon(task) {
  return task.kind === 'hls' ? 'layers' : 'download';
}

function taskGroupFor(task) {
  return ACTIVE_STATUSES.has(task.status) ? 'active' : 'finished';
}

function buildTaskViewModel(task) {
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    displayName: task.displayName || task.filenameBase || '未命名下载',
    qualityLabel: task.qualityLabel || '',
    extension: task.extension || '',
    error: task.error || '',
    note: task.note || '',
    cancelRequested: Boolean(task.cancelRequested),
    downloadId: task.downloadId,
    size: task.size,
  };
}

function tasksRenderSignature(active, finished) {
  return [...active, ...finished].map((task) => {
    const view = buildTaskViewModel(task);
    return [view.id, view.kind, view.status, view.displayName, view.qualityLabel, view.extension, view.error, view.note, view.cancelRequested ? '1' : '0', view.downloadId ?? '', view.size ?? ''].join('\u001f');
  }).join('\u001e');
}

function renderTaskChrome() {
  if (!els) return;
  const active = ui.tasks.filter((task) => !TERMINAL.has(task.status)).length;
  els.countActive.textContent = String(active);
  els.countActive.hidden = active === 0;
  const finished = ui.tasks.filter((task) => TERMINAL.has(task.status)).length;
  els.clearFinishedBtn.hidden = finished === 0;
  els.tasksEmpty.hidden = ui.tasks.length > 0;
  els.taskGroups.hidden = ui.tasks.length === 0;
}

function renderTasks(force = false) {
  if (!els) return;
  const active = ui.tasks.filter((task) => taskGroupFor(task) === 'active').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const finished = ui.tasks.filter((task) => taskGroupFor(task) === 'finished').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (!ui.tasks.length) {
    ui.lastTaskSignature = '';
    els.taskGroups.replaceChildren();
    els.taskGroups.hidden = true;
    els.tasksEmpty.hidden = false;
    return;
  }

  const signature = tasksRenderSignature(active, finished);
  if (!force && signature === ui.lastTaskSignature) {
    updateTaskDynamic();
    return;
  }
  ui.lastTaskSignature = signature;

  const groups = [];
  if (active.length) {
    groups.push(h('section', { class: 'task-group', 'aria-label': '进行中的下载' },
      h('div', { class: 'task-group-title', text: `进行中 · ${active.length}` }),
      active.map(buildTaskCard),
    ));
  }
  if (finished.length) {
    groups.push(h('section', { class: 'task-group', 'aria-label': '已结束的下载' },
      h('div', { class: 'task-group-title', text: '已结束' }),
      finished.map(buildTaskCard),
    ));
  }
  els.taskGroups.replaceChildren(...groups);
  els.taskGroups.hidden = false;
  els.tasksEmpty.hidden = true;
}

function buildTaskCard(task) {
  const terminal = TERMINAL.has(task.status);
  const active = !terminal;
  const showTrack = active || task.status === 'done';
  const indeterminate = task.status === 'saving' && task.kind === 'direct';
  const pillText = taskStatusText(task);
  const statsText = taskStatsText(task);

  const fill = h('div', { class: 'progress-fill', dataset: { role: 'fill' } });
  if (!indeterminate) fill.style.width = `${taskProgressPercent(task)}%`;
  const track = h('div', {
    class: `progress-track${indeterminate ? ' is-indeterminate' : ''}`,
    role: active ? 'progressbar' : null,
    'aria-label': active ? '下载进度' : null,
    'aria-valuemin': active ? '0' : null,
    'aria-valuemax': active ? '100' : null,
    'aria-valuenow': active && !indeterminate ? String(Math.round(taskProgressPercent(task))) : null,
    dataset: { role: 'track' },
  }, fill);

  const subtitleParts = [];
  if (task.kind === 'hls') subtitleParts.push('HLS');
  else subtitleParts.push(task.extension ? String(task.extension).toUpperCase() : '直链');
  if (task.qualityLabel) subtitleParts.push(task.qualityLabel);
  subtitleParts.push('下载 / 拾帧');

  const head = h('div', { class: 'task-head' },
    h('div', { class: 'task-type', 'aria-hidden': 'true' }, icon(taskKindIcon(task), 18, 1.9)),
    h('div', { class: 'task-info' },
      h('h3', { class: 'task-name', text: task.displayName || task.filenameBase || '未命名下载', title: task.displayName || task.filename || '' }),
      h('div', { class: 'task-sub' }, subtitleParts.flatMap((part, index) => index === 0 ? [part] : [h('span', { class: 'dot', text: '·', 'aria-hidden': 'true' }), part])),
    ),
    h('span', { class: 'task-status-pill', dataset: { role: 'status' }, text: pillText }),
  );

  const children = [head];
  if (showTrack) children.push(track);
  if (statsText) children.push(h('div', { class: 'task-stats', dataset: { role: 'stats' }, text: statsText }));

  if (task.status === 'error') {
    children.push(h('div', { class: 'task-error', role: 'alert' },
      icon('alert', 13, 1.9),
      h('span', { text: task.error || '下载失败，请重试' }),
    ));
  }
  if (task.status === 'done' && task.note) {
    children.push(h('div', { class: 'task-note', text: task.note }));
  }

  const actions = [];
  if (active) {
    if (!task.cancelRequested) {
      actions.push(h('button', {
        class: 'task-action danger',
        type: 'button',
        dataset: { taskAction: 'cancel', taskId: task.id },
        'aria-label': `取消下载 ${task.displayName || ''}`,
      }, icon('x', 12, 2), '取消'));
    }
  } else {
    if (task.status === 'done' && Number.isInteger(task.downloadId)) {
      actions.push(h('button', {
        class: 'task-action primary',
        type: 'button',
        dataset: { taskAction: 'folder', taskId: task.id },
        'aria-label': `打开 ${task.displayName || ''} 所在文件夹`,
      }, icon('folder', 12, 1.9), '打开文件夹'));
    }
    actions.push(h('button', {
      class: 'task-action',
      type: 'button',
      dataset: { taskAction: 'remove', taskId: task.id },
      'aria-label': `移除 ${task.displayName || '任务'} 的下载记录`,
    }, icon('trash', 12, 1.9), task.status === 'error' ? '移除记录' : '移除'));
  }
  children.push(h('div', { class: 'task-actions' }, actions));

  return h('article', {
    class: 'task-card',
    dataset: { taskId: task.id, kind: task.kind, status: task.status },
  }, children);
}

/** 进度事件只更新数字与进度条，不重建卡片，避免下载过程中按钮被重绘导致点击失效。 */
function updateTaskDynamic() {
  for (const task of ui.tasks) {
    const card = els.taskGroups.querySelector(`[data-task-id="${cssEscape(task.id)}"]`);
    if (!card) continue;
    const statusNode = card.querySelector('[data-role="status"]');
    if (statusNode) statusNode.textContent = taskStatusText(task);
    const statsNode = card.querySelector('[data-role="stats"]');
    if (statsNode) statsNode.textContent = taskStatsText(task);
    const fill = card.querySelector('[data-role="fill"]');
    if (fill) fill.style.width = `${taskProgressPercent(task)}%`;
    const track = card.querySelector('[data-role="track"]');
    if (track) {
      const indeterminate = task.status === 'saving' && task.kind === 'direct';
      track.classList.toggle('is-indeterminate', indeterminate);
      if (task.status === 'downloading' && !indeterminate) track.setAttribute('aria-valuenow', String(Math.round(taskProgressPercent(task))));
    }
  }
}

function cssEscape(value) {
  if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') return globalThis.CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}

async function handleTaskClick(event) {
  const button = event.target.closest('button[data-task-action]');
  if (!button) return;
  const action = button.dataset.taskAction;
  const taskId = button.dataset.taskId;
  const task = ui.tasks.find((item) => item.id === taskId);
  if (!task) return;

  if (action === 'cancel') {
    button.disabled = true;
    try {
      await sendCommand('cancelTask', { taskId });
      showToast(task.status === 'saving' ? '已请求取消下载' : '下载已取消', 'info');
    } catch (error) {
      button.disabled = false;
      showToast(`取消失败：${error?.message || error}`, 'error');
    }
    return;
  }

  if (action === 'remove') {
    button.disabled = true;
    try {
      await sendCommand('removeTask', { taskId });
    } catch (error) {
      button.disabled = false;
      showToast(`移除失败：${error?.message || error}`, 'error');
    }
    return;
  }

  if (action === 'folder') {
    if (!Number.isInteger(task.downloadId)) {
      showToast('找不到这条保存记录，文件可能已被移走', 'error');
      return;
    }
    try {
      await chrome.downloads.show(task.downloadId);
    } catch {
      showToast('无法打开文件夹，下载记录可能已被清除', 'error');
    }
  }
}

async function clearFinishedTasks() {
  try {
    const result = await sendCommand('clearFinishedTasks');
    showToast(result.count ? `已清除 ${result.count} 条已结束的记录` : '没有可清除的记录', 'info');
  } catch (error) {
    showToast(`清除失败：${error?.message || error}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

function showToast(message, tone = 'info') {
  if (!els?.toastRoot) return;
  const text = String(message || '').trim();
  if (!text) return;
  const iconName = tone === 'error' ? 'alert' : tone === 'success' ? 'check' : 'info';
  const node = h('div', { class: 'toast', role: tone === 'error' ? 'alert' : 'status', dataset: { tone } },
    icon(iconName, 14, 2),
    h('span', { text }),
  );
  els.toastRoot.append(node);
  while (els.toastRoot.children.length > 3) els.toastRoot.firstElementChild?.remove();
  const lifetime = tone === 'error' ? 4500 : 3000;
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 240);
  }, lifetime);
}
