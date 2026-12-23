// 拾帧 · 真实浏览器端到端验证
// 使用本机 Microsoft Edge（Chromium 内核）加载未打包扩展，通过本地 HTTP 样例站点验证：
// 1) 直链 / HLS / DASH / Blob 的嗅探与展示；2) 直链下载；3) HLS master 画质选择与合并；
// 4) AES-128、TS、fMP4 的真实下载；5) 直播 / 独立音频 / DASH 的明确限制提示；
// 6) 慢速下载进度与取消；7) 窄侧栏、空状态、深色模式与截图。
//
// 运行：npm run test:e2e   （可用 EDGE_PATH 指定浏览器可执行文件，KEEP_E2E=1 保留临时文件）

import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from './local-server.mjs';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EDGE = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
// 默认验证源码目录；可设 EXTENSION_PATH=release/shijian-v1.1.2 验证实际发布目录。
const EXTENSION_PATH = process.env.EXTENSION_PATH ? path.resolve(ROOT, process.env.EXTENSION_PATH) : ROOT;
const TMP = path.join(__dirname, '.tmp');
const PROFILE = path.join(TMP, 'profile');
const DOWNLOADS = path.join(TMP, 'downloads');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
const KEEP = process.env.KEEP_E2E === '1';
const ACTIVE_STATUSES = ['preparing', 'downloading', 'processing', 'saving'];

let stepNo = 0;
function step(title) {
  stepNo += 1;
  console.log(`\n[${String(stepNo).padStart(2, '0')}] ${title}`);
}

async function waitUntil(fn, { timeout = 15000, interval = 120, label = '条件' } = {}) {
  const start = Date.now();
  let lastError;
  for (;;) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - start > timeout) {
      throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

function validateMedia(file, { requireVideo = true, requireAudio = false } = {}) {
  assert.ok(fs.existsSync(file), `下载文件应存在：${file}`);
  assert.ok(fs.statSync(file).size > 1000, `下载文件不应为空：${file}`);
  const map = [];
  if (requireVideo) map.push('-map', '0:v:0');
  if (requireAudio) map.push('-map', '0:a:0');
  if (!requireVideo && !requireAudio) map.push('-map', '0');
  const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', file, ...map, '-f', 'null', '-'], { encoding: 'utf8' });
  assert.equal(result.status, 0, `ffmpeg 应能解码 ${path.basename(file)}：${result.stderr}`);
  assert.equal(String(result.stderr || '').trim(), '', `ffmpeg 不应报告解码错误：${result.stderr}`);
}

function parseClock(text) {
  const parts = String(text).split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(parts[0]) || 0;
}

/** 读取容器时长、视频帧数/最后时间与音频最后时间，用于验证多分片合并的时间轴是否完整。 */
function inspectMediaTimeline(file) {
  const info = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  const durationMatch = /Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(info.stderr);
  const videoRun = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:v:0', '-f', 'null', '-'], { encoding: 'utf8' });
  const videoLines = [...videoRun.stderr.replace(/\r/g, '\n').matchAll(/frame=\s*(\d+)[^\n]*?time=([0-9:.]+)/g)];
  const lastVideo = videoLines.at(-1);
  const audioRun = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:a:0', '-f', 'null', '-'], { encoding: 'utf8' });
  const audioTimes = [...audioRun.stderr.replace(/\r/g, '\n').matchAll(/(?:size=\S+|size=N\/A)\s+time=([0-9:.]+)/g)];
  return {
    durationSeconds: durationMatch ? parseClock(durationMatch[1]) : null,
    videoFrames: lastVideo ? Number(lastVideo[1]) : 0,
    videoTimeSeconds: lastVideo ? parseClock(lastVideo[2]) : null,
    audioTimeSeconds: audioTimes.length ? parseClock(audioTimes.at(-1)[1]) : null,
  };
}

/** 模拟播放器进度条预览：快速 seek 到多个时间点各取一帧，不能有解码错误，也不能是整体偏绿的花屏帧。 */
function checkSeekPreviewFrames(file, { width = 320, height = 180, times = [0.6, 2.3, 4.4, 6.2, 7.5] } = {}) {
  const frameBytes = width * height * 3 / 2;
  for (const time of times) {
    const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-ss', String(time), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 20 * 1024 * 1024 });
    assert.equal(result.status, 0, `快速定位到 ${time}s 应成功：${result.stderr}`);
    assert.equal(String(result.stderr || '').trim(), '', `快速定位到 ${time}s 不应有解码错误：${result.stderr}`);
    assert.equal(result.stdout.length, frameBytes, `快速定位到 ${time}s 应返回完整一帧`);
    const ySize = width * height;
    let uSum = 0;
    let vSum = 0;
    for (let i = 0; i < ySize / 4; i += 1) {
      uSum += result.stdout[ySize + i];
      vSum += result.stdout[ySize + ySize / 4 + i];
    }
    const uMean = uSum / (ySize / 4);
    const vMean = vSum / (ySize / 4);
    assert.ok(!(uMean < 100 && vMean < 105), `快速定位到 ${time}s 的预览帧不应偏绿损坏（U=${uMean.toFixed(1)}, V=${vMean.toFixed(1)}）`);
  }
}

function relativeToRoot(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}

async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(PROFILE, 'Default'), { recursive: true });
  fs.mkdirSync(DOWNLOADS, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: DOWNLOADS, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: DOWNLOADS },
    intl: { accept_languages: 'zh-CN,zh' },
  }));

  const site = await startServer({ segmentDelayMs: 420 });
  let context;
  const sideErrors = [];

  try {
    context = await chromium.launchPersistentContext(PROFILE, {
      executablePath: EDGE,
      headless: true,
      viewport: { width: 1280, height: 800 },
      locale: 'zh-CN',
      acceptDownloads: true,
      // Playwright 默认禁止 BFCache；保留浏览器原生后退缓存以便验证真实 pageshow(persisted) 恢复路径。
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2,Translate',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--autoplay-policy=no-user-gesture-required',
      ],
    });

    let [sw] = context.serviceWorkers();
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
    const extensionId = new URL(sw.url()).host;
    const extUrl = (p) => `chrome-extension://${extensionId}/${p}`;
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch((error) => console.log('   [提示] 无法授予剪贴板测试权限：', error.message));
    console.log(`浏览器：${EDGE}`);
    console.log(`扩展目录：${EXTENSION_PATH}`);
    console.log(`扩展 ID：${extensionId}`);
    console.log(`本地站点：${site.baseUrl}`);

    const side = context.pages()[0];
    await side.setViewportSize({ width: 390, height: 860 });
    side.on('console', (message) => {
      if (message.type() === 'error') {
        sideErrors.push(message.text());
        console.log('   [side console error]', message.text());
      }
    });
    side.on('pageerror', (error) => {
      sideErrors.push(String(error));
      console.log('   [side page error]', String(error));
    });

    // 通过 CDP 把浏览器下载定向到隔离目录，避免污染真实「下载」文件夹。
    const cdp = await context.newCDPSession(side);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS, eventsEnabled: true });
    await side.goto(extUrl('sidepanel.html'), { waitUntil: 'domcontentloaded' });

    const shots = async (name) => {
      await side.waitForTimeout(260);
      await side.screenshot({ path: path.join(SHOTS, name) });
      console.log(`   截图 → docs/screenshots/${name}`);
    };

    async function tabIdFor(sitePage) {
      let id = null;
      const expected = sitePage.url().split('#')[0];
      await waitUntil(async () => {
        const tabs = await side.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url })));
        const tab = tabs.find((t) => t.url && t.url.split('#')[0] === expected);
        id = tab ? tab.id : null;
        return id != null;
      }, { label: `找到标签页 ${expected}` });
      return id;
    }

    async function openPanelFor(tabId) {
      await side.bringToFront();
      await side.goto(extUrl(`sidepanel.html?tabId=${tabId}`), { waitUntil: 'domcontentloaded' });
      await waitUntil(async () => await side.evaluate(() => {
        const host = document.getElementById('pageHost');
        return Boolean(host && host.textContent && host.textContent !== '连接嗅探器');
      }), { label: '侧边栏读取页面信息' });
    }

    async function newSitePage(pathname) {
      const p = await context.newPage();
      await p.goto(`${site.baseUrl}${pathname}`, { waitUntil: 'domcontentloaded' });
      await p.bringToFront();
      return p;
    }

    async function waitForCard(title, kind, timeout = 20000) {
      let id = null;
      await waitUntil(async () => {
        id = await side.evaluate(({ title, kind }) => {
          const cards = Array.from(document.querySelectorAll('.resource-card'));
          const card = cards.find((node) => node.querySelector('.res-title')?.textContent === title && (!kind || node.dataset.kind === kind));
          return card?.dataset.resourceId || null;
        }, { title, kind });
        return Boolean(id);
      }, { timeout, label: `资源卡片「${title}」` });
      return side.locator(`.resource-card[data-resource-id="${id}"]`);
    }

    async function cardSummaries() {
      return side.locator('.resource-card').evaluateAll((cards) => cards.map((card) => ({
        kind: card.dataset.kind,
        title: card.querySelector('.res-title')?.textContent || '',
        badge: card.querySelector('.res-badge')?.textContent || '',
        buttonDisabled: Boolean(card.querySelector('.download-btn')?.disabled),
        buttonText: card.querySelector('.download-btn')?.textContent?.trim() || '',
        reason: card.querySelector('.res-reason')?.textContent?.trim() || '',
        meta: card.querySelector('.res-meta')?.textContent?.replace(/\s+/g, ' ').trim() || '',
      })));
    }

    async function waitForQualityOptions(count, timeout = 20000) {
      await waitUntil(async () => {
        if (await side.locator('.probe-error').count()) {
          const message = await side.locator('.probe-error-msg').innerText().catch(() => '');
          throw new Error(`读取播放列表失败：${message}`);
        }
        return (await side.locator('.quality-option').count()) === count;
      }, { timeout, label: `出现 ${count} 个清晰度选项` });
    }

    async function qualityInfo() {
      return side.locator('.quality-option').evaluateAll((options) => options.map((option) => ({
        label: option.querySelector('.quality-label')?.textContent || '',
        meta: option.querySelector('.quality-meta')?.textContent || '',
        reason: option.querySelector('.quality-reason')?.textContent || '',
        tags: Array.from(option.querySelectorAll('.quality-tag')).map((t) => t.textContent),
        selected: option.classList.contains('is-selected'),
        disabled: option.classList.contains('is-disabled') || Boolean(option.querySelector('input')?.disabled),
      })));
    }

    async function waitForNewTaskResult(beforeCount, timeout = 60000) {
      let newest = null;
      await waitUntil(async () => {
        const tasks = await side.locator('.task-card').evaluateAll((cards) => cards.map((card) => ({
          status: card.dataset.status,
          kind: card.dataset.kind,
          text: card.innerText.replace(/\s+/g, ' ').trim(),
          note: card.querySelector('.task-note')?.textContent || '',
          error: card.querySelector('.task-error')?.textContent || '',
        })));
        if (tasks.length <= beforeCount) return false;
        if (tasks.some((task) => ACTIVE_STATUSES.includes(task.status))) return false;
        newest = tasks[0];
        return true;
      }, { timeout, interval: 200, label: '新下载任务完成' });
      return newest;
    }

    async function allDownloads() {
      return side.evaluate(async () => (await chrome.downloads.search({})).map((d) => ({
        id: d.id, filename: d.filename, state: d.state, error: d.error || '', exists: d.exists, mime: d.mime || '', totalBytes: d.totalBytes || 0,
      })));
    }

    async function waitForCompletedDownload(knownIds, predicate, timeout = 20000) {
      let found = null;
      await waitUntil(async () => {
        const items = await allDownloads();
        found = items.find((item) => !knownIds.has(item.id) && item.state === 'complete' && predicate(item));
        return Boolean(found);
      }, { timeout, label: '浏览器下载完成记录' });
      return found;
    }

    async function waitForDownloadById(downloadId, timeout = 20000) {
      let found = null;
      await waitUntil(async () => {
        const items = await allDownloads();
        found = items.find((item) => item.id === downloadId && item.state === 'complete');
        return Boolean(found);
      }, { timeout, label: `下载记录 #${downloadId} 完成` });
      return found;
    }

    async function closeModal() {
      if (await side.locator('.sheet').count()) {
        await side.locator('.sheet-close').click();
        await waitUntil(async () => (await side.locator('.sheet').count()) === 0, { label: '关闭弹层' });
      }
    }

    async function sessionTasks() {
      const state = await side.evaluate(async () => (await chrome.storage.session.get(null))['shijian.session.v1'] || null);
      return state?.tasks || [];
    }

    // =====================================================================
    // 场景 1：空白页 → 空状态
    // =====================================================================
    step('空白页展示空状态，不出现虚假资源');
    {
      const emptyPage = await newSitePage('/page/empty');
      const tabId = await tabIdFor(emptyPage);
      await openPanelFor(tabId);
      await side.waitForSelector('#resourceEmpty:not([hidden])', { timeout: 10000 });
      assert.equal(await side.locator('#emptyTitle').innerText(), '还没有发现视频');
      assert.equal(await side.locator('#resourceControls').isHidden(), true);
      assert.equal(await side.locator('.resource-card').count(), 0);
      assert.equal(await side.locator('#liveStatus').getAttribute('data-state'), 'live');
      await waitUntil(async () => (await side.locator('#resourceLoading').isHidden()), { label: '骨架屏隐藏' });
      await shots('01-empty-state.png');
      await emptyPage.close();
    }

    // =====================================================================
    // 场景 2：直链页面 → 嗅探直链与音频 → 直链下载
    // =====================================================================
    step('直链 MP4 / WebM / M4A 页面：嗅探、合并 DOM 元数据与直链下载');
    let directSummary;
    {
      const page = await newSitePage('/page/direct');
      await page.waitForFunction(() => {
        const video = document.querySelector('video');
        return video && video.readyState >= 1 && video.videoWidth > 0;
      }, null, { timeout: 15000 });
      await page.waitForTimeout(700);
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);

      const mp4Card = await waitForCard('sample.mp4', 'video');
      await waitForCard('sample.webm', 'video');
      await waitForCard('tone.m4a', 'audio');
      const summaries = await cardSummaries();
      console.log('   资源列表：', summaries.map((s) => `${s.title}[${s.kind}]`).join('、'));
      assert.equal(summaries.length, 3, '直链页面应发现 3 个资源，且不出现重复');
      const mp4 = summaries.find((s) => s.title === 'sample.mp4');
      assert.equal(mp4.badge, 'MP4');
      assert.match(mp4.buttonText, /下载/);
      assert.equal(mp4.buttonDisabled, false);
      assert.match(mp4.meta, /180p/);
      assert.match(mp4.meta, /75\.3 KB/);
      assert.match(mp4.meta, /0:02/);
      assert.equal(await side.locator('.res-title').first().evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true, '标题不应溢出');
      await shots('02-resources-direct.png');

      // 搜索 / 清除搜索 / 分类筛选 / 排序 / 复制地址 / 重新扫描
      await side.fill('#searchInput', 'webm');
      await waitUntil(async () => (await side.locator('.resource-card').count()) === 1, { label: '搜索 webm 只剩 1 条' });
      assert.equal(await side.locator('.resource-card .res-title').innerText(), 'sample.webm');
      assert.equal(await side.locator('#clearSearchBtn').isVisible(), true);
      await side.locator('#clearSearchBtn').click();
      await waitUntil(async () => (await side.locator('.resource-card').count()) === 3, { label: '清除搜索恢复 3 条' });
      assert.equal(await side.locator('#searchInput').inputValue(), '');

      await side.locator('#filterChips button[data-filter="audio"]').click();
      await waitUntil(async () => (await side.locator('.resource-card').count()) === 1, { label: '音频筛选只剩 1 条' });
      assert.equal(await side.locator('.resource-card .res-title').innerText(), 'tone.m4a');
      assert.equal(await side.locator('#filterChips button[data-filter="audio"]').getAttribute('aria-pressed'), 'true');
      await side.locator('#filterChips button[data-filter="all"]').click();
      await waitUntil(async () => (await side.locator('.resource-card').count()) === 3, { label: '全部筛选恢复 3 条' });

      await side.locator('#sortBtn').click(); // → 最新发现
      await side.locator('#sortBtn').click(); // → 体积最大
      assert.equal(await side.locator('#sortLabel').innerText(), '体积最大');
      await waitUntil(async () => (await side.locator('.resource-card .res-title').first().innerText()) === 'sample.mp4', { label: '按体积排序后 sample.mp4 居首' });
      await side.locator('#sortBtn').click(); // → 时长最长
      await side.locator('#sortBtn').click(); // → 推荐排序
      assert.equal(await side.locator('#sortLabel').innerText(), '推荐排序');

      // 复制资源地址（带降级路径），确认剪贴板里是真实媒体 URL
      await mp4Card.locator('button[data-action="copy"]').click();
      await waitUntil(async () => (await side.locator('.toast').allInnerTexts()).some((text) => text.includes('已复制资源地址')), { label: '复制成功提示' });
      const clipboard = await side.evaluate(() => navigator.clipboard.readText());
      assert.equal(clipboard, `${site.baseUrl}/direct/sample.mp4`);

      // 重新扫描页面按钮应通知内容脚本并给出反馈
      await side.locator('#rescanBtn').click();
      await waitUntil(async () => (await side.locator('.toast').allInnerTexts()).some((text) => text.includes('已重新扫描页面中的视频元素')), { label: '重新扫描反馈' });
      await waitUntil(async () => await side.locator('#rescanBtn').isEnabled(), { label: '扫描按钮恢复可用' });
      await waitUntil(async () => (await side.locator('.toast').count()) === 0, { timeout: 7000, label: '操作提示消失' });

      // 窄侧栏下不能横向溢出
      await side.setViewportSize({ width: 320, height: 760 });
      const overflowNarrow = await side.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
      assert.ok(overflowNarrow.scroll <= overflowNarrow.inner + 1, `320px 宽度出现横向溢出：${JSON.stringify(overflowNarrow)}`);
      await side.screenshot({ path: path.join(SHOTS, '03-narrow-320.png') });
      console.log('   截图 → docs/screenshots/03-narrow-320.png');
      await side.setViewportSize({ width: 390, height: 860 });

      const beforeIds = new Set((await allDownloads()).map((d) => d.id));
      const beforeTasks = await side.locator('.task-card').count();
      await mp4Card.locator('button[data-action="download"]').click();
      await waitUntil(async () => (await side.locator('#tasksView').isVisible()), { label: '切换到下载任务视图' });
      const result = await waitForNewTaskResult(beforeTasks);
      console.log('   任务结果：', result.text.slice(0, 120));
      assert.equal(result.status, 'done', `直链下载应成功：${result.text}`);
      assert.match(result.text, /已完成/);
      const item = await waitForCompletedDownload(beforeIds, (d) => d.filename.includes('sample.mp4'));
      console.log('   保存位置：', item.filename.replace(DOWNLOADS, '<隔离下载目录>'));
      validateMedia(item.filename, { requireVideo: true, requireAudio: true });
      const tasks = await sessionTasks();
      const task = tasks.find((t) => t.kind === 'direct' && t.status === 'done');
      assert.equal(task.filename, '拾帧/sample.mp4', '传给 downloads API 的相对路径应包含「拾帧」文件夹');
      directSummary = { item: item.filename, summaries };
      await shots('04-task-completed-direct.png');
      await page.close();
    }

    // =====================================================================
    // 场景 3：限速直链 → 浏览器保存期间取消真实下载
    // =====================================================================
    step('限速直链：在浏览器保存期间取消真实下载，任务保持已取消且不产生完成文件');
    {
      const page = await newSitePage('/page/direct-slow');
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      const card = await waitForCard('sample.mp4', 'video');
      const beforeIds = new Set((await allDownloads()).map((d) => d.id));
      const beforeTasks = await side.locator('.task-card').count();
      await card.locator('button[data-action="download"]').click();
      await waitUntil(async () => (await side.locator('#tasksView').isVisible()), { label: '切换到下载任务视图' });
      await waitUntil(async () => await side.evaluate((n) => {
        const cards = Array.from(document.querySelectorAll('.task-card'));
        return cards.length > n && cards[0].dataset.status === 'saving';
      }, beforeTasks), { timeout: 10000, label: '出现保存中的直链任务' });
      console.log('   已进入保存阶段：', (await side.locator('.task-card').first().innerText()).replace(/\s+/g, ' ').slice(0, 90));

      await side.locator('.task-card').first().locator('button[data-task-action="cancel"]').click();
      await waitUntil(async () => await side.evaluate(() => {
        const card = document.querySelector('.task-card');
        return Boolean(card && card.dataset.status === 'cancelled');
      }), { timeout: 15000, label: '直链任务变为已取消' });
      // 取消后多等一会儿，确认不会被浏览器随后的 complete 事件翻转成「已完成」。
      await side.waitForTimeout(900);
      const cancelled = await side.locator('.task-card').first().evaluate((node) => ({ status: node.dataset.status, text: node.innerText.replace(/\s+/g, ' ').trim() }));
      console.log('   取消后状态：', cancelled.text.slice(0, 100));
      assert.equal(cancelled.status, 'cancelled', '取消直链后任务不应翻转为已完成');
      assert.match(cancelled.text, /已取消/);
      const created = (await allDownloads()).filter((item) => !beforeIds.has(item.id));
      assert.equal(created.length, 1, '应只有一条新的浏览器下载记录');
      assert.equal(created[0].state, 'interrupted', `浏览器下载应已被真正取消：${JSON.stringify(created[0])}`);
      const recentDirect = (await sessionTasks()).filter((t) => t.kind === 'direct').sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      assert.ok(recentDirect);
      assert.equal(recentDirect.status, 'cancelled');
      assert.equal(recentDirect.cancelRequested, false, '取消完成后应清理 cancelRequested 标记');
      await page.close();
    }

    // =====================================================================
    // 场景 4：HLS master 页面（hls.js + MSE）→ 清晰度选择 → 下载合并
    // =====================================================================
    step('HLS 页面（hls.js MSE）：识别 master / 子清单 / MediaSource Blob，选择 240p 并合并为 MP4');
    {
      const page = await newSitePage('/page/hls');
      await page.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page.waitForTimeout(1800);
      console.log('   页面状态：', await page.locator('#status').innerText());
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);

      const masterCard = await waitForCard('master.m3u8', 'hls');
      const blobCard = await waitForCard('MediaSource 实时流', 'blob', 20000);
      const summaries = await cardSummaries();
      console.log('   资源列表：', summaries.map((s) => `${s.title}[${s.kind}]`).join('、'));
      assert.ok(summaries.some((s) => s.title === 'master.m3u8' && s.kind === 'hls' && !s.buttonDisabled));
      const blob = summaries.find((s) => s.kind === 'blob');
      assert.ok(blob, '应出现 MediaSource 实时流卡片');
      assert.equal(blob.buttonDisabled, true);
      assert.match(blob.buttonText, /不可直存/);
      assert.match(blob.reason, /MediaSource/);
      assert.match(blob.reason, /HLS/);
      // HLS 分片不应被当作直链刷屏
      assert.equal(summaries.some((s) => s.kind === 'video' && s.title.endsWith('.ts')), false, 'XHR 拉取的 TS 分片不应出现在直链列表');
      await shots('05-hls-resources.png');

      await masterCard.locator('button[data-action="download"]').click();
      await waitForQualityOptions(3);
      const options = await qualityInfo();
      console.log('   清晰度选项：', options.map((o) => `${o.label}${o.disabled ? '(禁用)' : ''}`).join('、'));
      assert.equal(options[0].label, '360p');
      assert.equal(options[0].selected, true);
      assert.equal(options[0].disabled, false);
      assert.ok(options[0].tags.includes('推荐'));
      assert.match(options[0].meta, /640×360/);
      assert.match(options[0].meta, /Mbps/);
      assert.match(options[0].meta, /H\.264/);
      assert.match(options[0].meta, /0:05/);
      assert.equal(options[1].label, '240p');
      assert.equal(options[1].disabled, false);
      assert.equal(options[2].label, '720p');
      assert.equal(options[2].disabled, true);
      assert.match(options[2].reason, /独立音频轨/);
      assert.ok(options[2].tags.includes('不可下载'));
      assert.equal(await side.locator('.sheet-actions .btn-primary').isEnabled(), true);
      await shots('06-hls-quality-modal.png');

      // 改选 240p，确认选中样式与开始按钮
      await side.locator('.quality-option').filter({ hasText: '240p' }).click();
      await waitUntil(async () => {
        const info = await qualityInfo();
        return info.find((o) => o.label === '240p')?.selected === true && info.filter((o) => o.selected).length === 1;
      }, { label: '切换到 240p' });
      assert.equal(await side.locator('.sheet-actions .btn-primary').isEnabled(), true);

      const beforeIds = new Set((await allDownloads()).map((d) => d.id));
      const beforeTasks = await side.locator('.task-card').count();
      await side.locator('.sheet-actions .btn-primary').click();
      await waitUntil(async () => (await side.locator('.sheet').count()) === 0, { label: '开始后关闭弹层' });
      const result = await waitForNewTaskResult(beforeTasks, 75000);
      console.log('   任务结果：', result.text.slice(0, 140));
      if (result.status !== 'done') {
        console.error('   任务错误详情：', result.error, '；会话任务：', JSON.stringify((await sessionTasks()).at(-1), null, 2));
      }
      assert.equal(result.status, 'done', `HLS 下载应成功：${result.text}`);
      assert.match(result.text, /已完成/);
      assert.match(result.text, /240p/);
      assert.match(result.note, /转封装为 MP4/);
      const task = (await sessionTasks()).find((t) => t.kind === 'hls' && t.status === 'done' && t.qualityLabel === '240p');
      assert.ok(task);
      assert.equal(task.transmuxed, true, 'TS → MP4 应由 mux.js 转封装成功');
      assert.equal(task.extension, 'mp4');
      assert.equal(task.filename, '拾帧/拾帧样例 · HLS 播放页 240p.mp4');
      assert.equal(task.displayName, '拾帧样例 · HLS 播放页 240p.mp4');
      // CDP 接管下载时会把 Blob 下载保存为随机文件名，因此用任务记录的 downloadId 精确定位隔离目录中的文件。
      const item = await waitForDownloadById(task.downloadId);
      console.log('   保存位置：', path.basename(item.filename), '（预期文件名：' + task.displayName + '）');
      validateMedia(item.filename, { requireVideo: true, requireAudio: true });
      await shots('07-task-hls-completed.png');
      await page.close();
    }

    // =====================================================================
    // 场景 5：AES-128 TS 与 AES-128 fMP4 的真实下载
    // =====================================================================
    step('AES-128 加密 HLS（TS）在浏览器中下载、解密、转封装并保存');
    {
      const params = new URLSearchParams({ src: '/hls/aes-ts/index.m3u8', title: 'AES 加密视频测试' });
      const page = await newSitePage(`/page/player?${params.toString()}`);
      await page.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page.waitForTimeout(1600);
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      const card = await waitForCard('index.m3u8', 'hls');
      const beforeTasks = await side.locator('.task-card').count();
      await card.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const options = await qualityInfo();
      assert.equal(options[0].label, '原始清晰度');
      assert.equal(options[0].disabled, false);
      assert.ok(options[0].tags.includes('AES-128 本地解密'));
      assert.match(options[0].meta, /AES-128 加密（本地解密）/);
      await shots('08-hls-aes-modal.png');
      await side.locator('.sheet-actions .btn-primary').click();
      const result = await waitForNewTaskResult(beforeTasks, 75000);
      if (result.status !== 'done') console.error('   任务错误详情：', result.error, JSON.stringify((await sessionTasks()).at(-1), null, 2));
      assert.equal(result.status, 'done', `AES HLS 下载应成功：${result.text}`);
      assert.match(result.note, /转封装为 MP4/);
      const task = (await sessionTasks()).find((t) => t.kind === 'hls' && t.status === 'done' && t.filenameBase.startsWith('AES 加密视频测试'));
      assert.ok(task, '应记录 AES 视频任务');
      assert.equal(task.filename, '拾帧/AES 加密视频测试.mp4');
      assert.equal(task.transmuxed, true);
      const item = await waitForDownloadById(task.downloadId);
      validateMedia(item.filename, { requireVideo: true, requireAudio: true });
      console.log('   AES TS 已保存并验证：', path.basename(item.filename));
      await page.close();
    }

    step('AES-128 加密 HLS（fMP4）在浏览器中下载、解密并合并');
    {
      const params = new URLSearchParams({ src: '/hls/fmp4-aes/index.m3u8', title: 'fMP4 加密视频测试' });
      const page = await newSitePage(`/page/player?${params.toString()}`);
      await page.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page.waitForTimeout(1500);
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      const card = await waitForCard('index.m3u8', 'hls');
      const beforeTasks = await side.locator('.task-card').count();
      await card.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const options = await qualityInfo();
      assert.ok(options[0].tags.includes('AES-128 本地解密'));
      await side.locator('.sheet-actions .btn-primary').click();
      const result = await waitForNewTaskResult(beforeTasks, 75000);
      if (result.status !== 'done') console.error('   任务错误详情：', result.error, JSON.stringify((await sessionTasks()).at(-1), null, 2));
      assert.equal(result.status, 'done', `AES fMP4 下载应成功：${result.text}`);
      assert.match(result.note, /fMP4 分片已合并为 MP4/);
      const task = (await sessionTasks()).find((t) => t.kind === 'hls' && t.status === 'done' && t.filenameBase.startsWith('fMP4 加密视频测试'));
      assert.ok(task, '应记录 fMP4 视频任务');
      assert.equal(task.filename, '拾帧/fMP4 加密视频测试.mp4');
      assert.equal(task.transmuxed, false, 'fMP4 应直接拼接，不应走 TS 转封装');
      const item = await waitForDownloadById(task.downloadId);
      validateMedia(item.filename, { requireVideo: true, requireAudio: true });
      console.log('   AES fMP4 已保存并验证：', path.basename(item.filename));
      await page.close();
    }

    // =====================================================================
    // 场景 6：DASH / 直播 / 独立音频轨 / 慢速 HLS → 限制提示、进度、取消
    // =====================================================================
    step('多协议探测页：DASH 不可下载提示、直播 / 独立音频原因与慢速下载进度、取消');
    {
      const page = await newSitePage('/page/misc');
      await page.waitForFunction(() => window.__misc && window.__misc.dash && window.__misc.live && window.__misc.audioMaster && window.__misc.slow, null, { timeout: 15000 });
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      await waitForCard('manifest.mpd', 'dash');
      await waitForCard('live.m3u8', 'hls');
      await waitForCard('master.m3u8', 'hls');
      const slowCard = await waitForCard('index.m3u8', 'hls');
      const summaries = await cardSummaries();
      console.log('   资源列表：', summaries.map((s) => `${s.title}[${s.kind}]`).join('、'));
      const dash = summaries.find((s) => s.kind === 'dash');
      assert.equal(dash.buttonDisabled, true);
      assert.match(dash.buttonText, /暂不支持/);
      assert.match(dash.reason, /DASH/);
      assert.ok(summaries.some((s) => s.title === 'live.m3u8' && s.kind === 'hls'));
      assert.ok(summaries.some((s) => s.title === 'master.m3u8' && s.kind === 'hls'));
      await shots('09-mixed-resources.png');

      // DASH 卡片：没有可用的下载按钮
      const dashCard = await waitForCard('manifest.mpd', 'dash');
      assert.equal(await dashCard.locator('.download-btn').isDisabled(), true);
      assert.equal(await dashCard.locator('button[data-action="copy"]').count(), 1);

      // 直播流：单选项禁用，给出直播说明
      const liveCard = await waitForCard('live.m3u8', 'hls');
      await liveCard.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const liveOptions = await qualityInfo();
      assert.equal(liveOptions[0].disabled, true);
      assert.match(liveOptions[0].reason, /直播流/);
      assert.ok(liveOptions[0].tags.includes('直播中'));
      assert.equal(await side.locator('.sheet-actions .btn-primary').isDisabled(), true);
      await shots('10-live-unsupported.png');
      await closeModal();

      // 独立音频轨 master：说明原因
      const audioMasterCard = await waitForCard('master.m3u8', 'hls');
      await audioMasterCard.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const audioOptions = await qualityInfo();
      assert.equal(audioOptions[0].disabled, true);
      assert.match(audioOptions[0].reason, /独立音频轨/);
      assert.equal(await side.locator('.sheet-actions .btn-primary').isDisabled(), true);
      await closeModal();

      // 慢速 HLS：开始下载 → 观察进度 → 取消 → 标记取消且不保存文件
      const beforeSlowIds = new Set((await allDownloads()).map((d) => d.id));
      const beforeTasks = await side.locator('.task-card').count();
      await slowCard.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const slowOptions = await qualityInfo();
      assert.equal(slowOptions[0].disabled, false);
      await side.locator('.sheet-actions .btn-primary').click();
      await waitUntil(async () => (await side.locator('.task-card').count()) > beforeTasks, { label: '慢速任务出现' });
      await waitUntil(async () => await side.evaluate(() => {
        const card = document.querySelector('.task-card');
        if (!card || card.dataset.status !== 'downloading') return false;
        const stats = card.querySelector('.task-stats')?.textContent || '';
        return /分片 [1-9]\d* \/ 5/.test(stats);
      }), { timeout: 20000, label: '下载中且已有分片接收' });
      const downloading = await side.locator('.task-card').first().evaluate((card) => ({ status: card.dataset.status, text: card.innerText.replace(/\s+/g, ' ').trim(), width: card.querySelector('.progress-fill')?.style.width }));
      console.log('   下载中状态：', downloading.text.slice(0, 120));
      assert.equal(downloading.status, 'downloading');
      assert.match(downloading.text, /取消/);
      assert.ok(parseFloat(downloading.width) > 3, `进度条应有前进：${downloading.width}`);
      await shots('11-download-progress.png');

      await side.locator('.task-card').first().locator('button[data-task-action="cancel"]').click();
      await waitUntil(async () => await side.evaluate(() => {
        const card = document.querySelector('.task-card');
        return card && card.dataset.status === 'cancelled';
      }), { timeout: 10000, label: '任务标记为已取消' });
      await side.waitForTimeout(900);
      const cancelled = await side.locator('.task-card').first().evaluate((card) => ({ status: card.dataset.status, text: card.innerText.replace(/\s+/g, ' ').trim() }));
      console.log('   取消后状态：', cancelled.text.slice(0, 120));
      assert.match(cancelled.text, /已取消/);
      await shots('12-download-cancelled.png');
      const afterSlow = await allDownloads();
      const newDownloadsAfterCancel = afterSlow.filter((item) => !beforeSlowIds.has(item.id));
      assert.equal(newDownloadsAfterCancel.length, 0, '已取消的慢速下载不应产生新的下载记录或文件');
      const slowTask = (await sessionTasks())
        .filter((t) => t.kind === 'hls' && t.status === 'cancelled')
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
      assert.ok(slowTask, '会话状态中应有已取消的慢速任务');
      assert.equal(slowTask.blobOwned, false, '取消后不应持有 Blob URL');

      // 取消后清除已结束记录，确认任务管理可用
      await side.locator('#clearFinishedBtn').click();
      await waitUntil(async () => (await side.locator('.task-card').count()) === 0, { label: '清除已完成任务' });
      assert.equal(await side.locator('#tasksEmpty').isVisible(), true);
      console.log('   已清除全部结束任务，任务空状态正常');
      const state = await side.evaluate(async () => await chrome.storage.session.get(null));
      assert.ok(state['shijian.session.v1']);

      await page.close();
    }

    // =====================================================================
    // 场景 7：深色模式与受限页面
    // =====================================================================
    step('深色模式与受限（data:）页面提示');
    {
      const page = await newSitePage('/page/direct');
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 15000 });
      const tabId = await tabIdFor(page);
      await side.emulateMedia({ colorScheme: 'dark' });
      await openPanelFor(tabId);
      await waitForCard('sample.mp4', 'video');
      await side.waitForTimeout(300);
      const darkInfo = await side.evaluate(() => ({
        bg: getComputedStyle(document.body).backgroundColor,
        cardBg: getComputedStyle(document.querySelector('.resource-card')).backgroundColor,
        ink: getComputedStyle(document.body).color,
      }));
      console.log('   深色主题计算样式：', darkInfo);
      assert.notEqual(darkInfo.cardBg, 'rgb(255, 253, 248)', '深色模式下卡片不应仍为亮色');
      await shots('13-dark-mode.png');
      await side.emulateMedia({ colorScheme: 'light' });
      await page.close();

      // 受限页面（data: URL，内容脚本不会运行）应展示无法嗅探说明，而非空白或旧资源。
      // 用 data: 而不是 chrome://，因为 Playwright 在无头模式下通常不允许直接导航到浏览器内部页面。
      const restricted = await context.newPage();
      await restricted.goto('data:text/html;charset=utf-8,' + encodeURIComponent('<title>受限样例页面</title><p>data URL 页面</p>'), { waitUntil: 'domcontentloaded' });
      await restricted.bringToFront();
      let restrictedTab = null;
      await waitUntil(async () => {
        const tabs = await side.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || '' })));
        restrictedTab = tabs.find((t) => t.url.startsWith('data:text/html'));
        return Boolean(restrictedTab);
      }, { timeout: 10000, label: '找到 data: 标签页' });
      await openPanelFor(restrictedTab.id);
      await waitUntil(async () => (await side.locator('#emptyTitle').innerText()) === '这个页面暂时无法读取', { label: '受限页面提示出现' });
      assert.equal(await side.locator('#liveStatus').getAttribute('data-state'), 'off');
      assert.equal(await side.locator('#resourceControls').isHidden(), true);
      assert.match(await side.locator('#pageHost').innerText(), /^data:text\/html/);
      await shots('14-restricted-page.png');
      await restricted.close();
    }

    // =====================================================================
    // 场景 8：真实 BFCache 后退恢复 → 不残留上一页面的资源
    // =====================================================================
    step('BFCache 后退恢复：返回页面 A 后不残留页面 B 的 DASH 资源');
    {
      const page = await newSitePage('/page/bfcache-a');
      await page.waitForFunction(() => Boolean(window.__bfA), null, { timeout: 15000 });
      // 在离开 A 之前安装标记与 pageshow 监听，用来判断返回时是否真的来自 BFCache。
      await page.evaluate(() => {
        window.__bfMarker = true;
        window.__bfSawPersisted = false;
        window.addEventListener('pageshow', (event) => { if (event.persisted) window.__bfSawPersisted = true; });
      });
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      await waitForCard('master.m3u8', 'hls');

      await page.goto(`${site.baseUrl}/page/bfcache-b`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__bfB), null, { timeout: 15000 });
      await waitUntil(async () => {
        const host = await side.locator('#pageHost').innerText();
        const dashCards = await side.locator('.resource-card[data-kind="dash"]').count();
        return host.includes('/page/bfcache-b') && dashCards === 1;
      }, { label: '面板更新为页面 B 与 DASH 清单' });

      // BFCache 恢复不会再次触发 DOMContentLoaded/load；使用 commit 等待即可，随后再检查 pageshow 标记。
      await page.goBack({ waitUntil: 'commit' });
      await page.waitForFunction(() => location.pathname === '/page/bfcache-a', null, { timeout: 15000 });
      const backInfo = await page.evaluate(() => ({
        marker: window.__bfMarker === true,
        persisted: window.__bfSawPersisted === true,
        path: location.pathname,
      }));
      const usedBfcache = backInfo.marker && backInfo.persisted;
      console.log('   返回 A：BFCache 实际恢复 =', usedBfcache);

      await waitUntil(async () => (await side.locator('#pageHost').innerText()).endsWith('/page/bfcache-a'), { label: '面板页头更新为页面 A' });
      await side.waitForTimeout(700);
      const cardsAfterBack = await cardSummaries();
      console.log('   返回后资源：', cardsAfterBack.map((s) => `${s.title}[${s.kind}]`).join('、') || '（空）');
      assert.equal(cardsAfterBack.some((s) => s.kind === 'dash' || s.title === 'manifest.mpd'), false, '返回 A 后不得残留 B 的 DASH 资源');
      if (usedBfcache) {
        // 真正的 BFCache 恢复不会重放网络请求；修复后的行为是清空旧状态，再由当前 DOM 快照重建（A 没有 DOM 视频，故为空）。
        assert.equal(cardsAfterBack.length, 0, 'BFCache 恢复时应清空旧网络资源，再从当前 DOM 重建');
        assert.equal(await side.locator('#emptyTitle').innerText(), '还没有发现视频');
        assert.equal(await side.locator('#resourceEmpty').isVisible(), true);
      } else {
        // 环境不支持 BFCache 时浏览器会正常重载 A；至少应重新捕获 A 的 HLS 清单。
        await waitForCard('master.m3u8', 'hls');
      }
      await page.close();
    }

    // =====================================================================
    // 场景 9：Debug 模式 → M3U8 分片（TS）列表、清晰度切换与复制
    // =====================================================================
    step('Debug 模式：开关持久化、M3U8 分片列表、TS 绝对地址、清晰度切换与复制');
    {
      const params = new URLSearchParams({ src: '/hls/master.m3u8', title: 'Debug 分片列表测试' });
      const page = await newSitePage(`/page/player?${params.toString()}`);
      await page.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page.waitForTimeout(1700);
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      await waitForCard('master.m3u8', 'hls');

      // 默认关闭：不显示提示条与分片入口
      assert.equal(await side.locator('#debugToggle').getAttribute('aria-checked'), 'false');
      assert.equal(await side.locator('#debugBanner').isHidden(), true);
      assert.equal(await side.locator('.debug-card-action').count(), 0);

      // 开启 Debug：HLS 卡片出现入口，Blob 等非 HLS 卡片不出现
      await side.locator('#debugToggle').click();
      await waitUntil(async () => (await side.locator('#debugToggle').getAttribute('aria-checked')) === 'true'
        && (await side.locator('#debugBanner').isVisible()), { label: 'Debug 模式开启' });
      assert.ok((await side.locator('.resource-card[data-kind="hls"] .debug-card-action').count()) >= 2);
      assert.equal(await side.locator('.resource-card[data-kind="blob"] .debug-card-action').count(), 0);
      assert.equal(await side.locator('.debug-card-hint').first().innerText(), '分片');
      await waitUntil(async () => (await side.locator('.toast').count()) === 0, { timeout: 7000, label: 'Debug 开启提示消失' });
      await shots('15-debug-mode.png');

      // 重新加载侧边栏页面，Debug 开关应由 chrome.storage.local 保持开启
      await openPanelFor(tabId);
      await waitUntil(async () => (await side.locator('#debugToggle').getAttribute('aria-checked')) === 'true'
        && (await side.locator('#debugBanner').isVisible()), { label: 'Debug 模式跨面板加载保持开启' });
      assert.equal(await side.evaluate(async () => (await chrome.storage.local.get('shijian.debugMode'))['shijian.debugMode']), true);
      const masterCard = await waitForCard('master.m3u8', 'hls');
      await waitUntil(async () => (await masterCard.locator('.debug-card-action').count()) === 1, { label: 'HLS 卡片出现 Debug 入口' });

      // 打开 master 的 M3U8 分片列表
      await masterCard.locator('.debug-card-action').click();
      await side.waitForSelector('.debug-sheet .debug-segment', { timeout: 20000 });
      assert.equal(await side.locator('#debugSheetTitle').innerText(), 'M3U8 分片列表');
      const options = await side.locator('.debug-select option').evaluateAll((opts) => opts.map((o) => ({ value: o.value, text: o.textContent, selected: o.selected })));
      console.log('   清晰度选项：', options.map((o) => o.text).join(' | '));
      assert.equal(options.length, 3);
      const defaultOption = options.find((o) => o.selected);
      assert.ok(defaultOption && defaultOption.text.includes('360p'), '默认查看最高画质的非独立音频变体 360p');
      assert.ok(options.find((o) => o.text.includes('720p'))?.text.includes('独立音频'));
      assert.ok(options.find((o) => o.text.includes('240p')));

      const stats = await side.locator('.debug-stat').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.stat, e.querySelector('.debug-stat-value')?.textContent])));
      console.log('   分片统计：', stats);
      assert.deepEqual(stats, { segments: '5', ts: '5', duration: '0:05', encryption: '未加密' });
      assert.equal(await side.locator('.debug-segment').count(), 5);
      const segments = await side.locator('.debug-segment').evaluateAll((els) => els.map((e) => ({
        type: e.dataset.type,
        badge: e.querySelector('.debug-type')?.textContent || '',
        duration: e.querySelector('.debug-tag')?.textContent || '',
        url: e.querySelector('.debug-url')?.textContent || '',
        seq: e.querySelector('.debug-seq')?.textContent || '',
      })));
      console.log('   TS 列表：', segments.map((s) => `${s.seq} ${s.badge} ${s.duration} ${s.url.replace(site.baseUrl, '')}`).join(' | '));
      assert.ok(segments.every((s) => s.type === 'ts' && s.badge === 'TS' && s.duration === '1s' && s.url.startsWith(`${site.baseUrl}/hls/ts-high/seg_`)));
      assert.equal(segments[0].seq, '#001');
      assert.equal(segments[0].url, `${site.baseUrl}/hls/ts-high/seg_000.ts`);
      assert.equal(segments[4].url, `${site.baseUrl}/hls/ts-high/seg_004.ts`);
      const sourceUrls = await side.locator('.debug-source-line .debug-source-url').allInnerTexts();
      assert.ok(sourceUrls.includes(`${site.baseUrl}/hls/master.m3u8`));
      assert.ok(sourceUrls.includes(`${site.baseUrl}/hls/ts-high/index.m3u8`));

      // 单项复制 / 全部分片地址复制
      await side.locator('.debug-segment').first().locator('.debug-copy-btn').click();
      await waitUntil(async () => (await side.evaluate(() => navigator.clipboard.readText())) === segments[0].url, { label: '复制单个分片地址' });
      await side.locator('.debug-sheet .sheet-actions .btn-primary').click();
      // Windows 剪贴板可能把换行规范化为 CRLF；按规范化后的文本比较地址行。
      await waitUntil(async () => {
        const clip = await side.evaluate(() => navigator.clipboard.readText());
        return clip.replace(/\r\n/g, '\n') === segments.map((s) => s.url).join('\n');
      }, { label: '复制全部分片地址' });
      await waitUntil(async () => (await side.locator('.toast').count()) === 0, { timeout: 7000, label: '复制提示消失' });
      await shots('16-debug-ts-list.png');

      // 切换清晰度 240p：加载对应 M3U8，显示对应 TS 地址，并保持下拉框焦点
      const lowValue = options.find((o) => o.text.includes('240p')).value;
      await side.locator('.debug-select').selectOption(lowValue);
      await waitUntil(async () => {
        const urls = await side.locator('.debug-segment .debug-url').allInnerTexts();
        return urls.length === 5 && urls.every((url) => url.startsWith(`${site.baseUrl}/hls/ts-low/seg_`));
      }, { label: '切换 240p 后显示对应分片地址' });
      assert.equal(await side.locator('.debug-select').inputValue(), lowValue);
      assert.match(await side.evaluate(() => document.activeElement?.className || ''), /debug-select/, '切换清晰度后焦点应保留在下拉框');
      assert.deepEqual(await side.locator('.debug-stat').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.stat, e.querySelector('.debug-stat-value')?.textContent]))), { segments: '5', ts: '5', duration: '0:05', encryption: '未加密' });

      // Escape 关闭 Debug 弹层
      await side.keyboard.press('Escape');
      await waitUntil(async () => (await side.locator('.debug-sheet').count()) === 0, { label: 'Escape 关闭 Debug 弹层' });
      await page.close();

      // media 播放列表（AES-128 TS）直接进入 Debug：没有清晰度下拉，但显示加密标签与 4 个分片
      const params2 = new URLSearchParams({ src: '/hls/aes-ts/index.m3u8', title: 'Debug AES 分片测试' });
      const page2 = await newSitePage(`/page/player?${params2.toString()}`);
      await page2.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page2.waitForTimeout(1600);
      const tabId2 = await tabIdFor(page2);
      await openPanelFor(tabId2);
      await waitUntil(async () => (await side.locator('#debugToggle').getAttribute('aria-checked')) === 'true'
        && (await side.locator('#debugBanner').isVisible()), { label: '新标签页保持 Debug 模式' });
      const mediaCard = await waitForCard('index.m3u8', 'hls');
      await mediaCard.locator('.debug-card-action').click();
      await side.waitForSelector('.debug-sheet .debug-segment', { timeout: 20000 });
      assert.equal(await side.locator('.debug-select').count(), 0, 'media 播放列表没有清晰度切换下拉');
      const aesStats = await side.locator('.debug-stat').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.stat, e.querySelector('.debug-stat-value')?.textContent])));
      console.log('   AES media 分片统计：', aesStats);
      assert.deepEqual(aesStats, { segments: '4', ts: '4', duration: '0:04', encryption: 'AES-128' });
      const aesUrls = await side.locator('.debug-segment .debug-url').allInnerTexts();
      assert.equal(aesUrls.length, 4);
      assert.ok(aesUrls.every((url) => url.startsWith(`${site.baseUrl}/hls/aes-ts/seg_`) && url.endsWith('.ts')));
      assert.equal(await side.locator('.debug-segment .debug-tag.enc').count(), 4);
      assert.deepEqual(await side.locator('.debug-tag.enc').allInnerTexts(), ['AES-128', 'AES-128', 'AES-128', 'AES-128']);
      await side.locator('.debug-sheet .sheet-close').click();
      await waitUntil(async () => (await side.locator('.debug-sheet').count()) === 0, { label: '关闭 AES Debug 弹层' });

      // fMP4 播放列表：分片类型为 M4S，列出 EXT-X-MAP 初始化段，TS 文件数为 0
      const params3 = new URLSearchParams({ src: '/hls/fmp4-aes/index.m3u8', title: 'Debug fMP4 分片测试' });
      const page3 = await newSitePage(`/page/player?${params3.toString()}`);
      await page3.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page3.waitForTimeout(1600);
      const tabId3 = await tabIdFor(page3);
      await openPanelFor(tabId3);
      const fmp4Card = await waitForCard('index.m3u8', 'hls');
      await fmp4Card.locator('.debug-card-action').click();
      await side.waitForSelector('.debug-sheet .debug-segment', { timeout: 20000 });
      const fmp4Stats = await side.locator('.debug-stat').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.dataset.stat, e.querySelector('.debug-stat-value')?.textContent])));
      console.log('   fMP4 media 分片统计：', fmp4Stats);
      assert.deepEqual(fmp4Stats, { segments: '4', ts: '0', duration: '0:04', encryption: 'AES-128' });
      assert.equal(await side.locator('.debug-segment[data-type="m4s"]').count(), 4);
      assert.deepEqual(await side.locator('.debug-segment .debug-type').allInnerTexts(), ['M4S', 'M4S', 'M4S', 'M4S']);
      assert.equal(await side.locator('.debug-list-title').innerText(), '分片地址列表');
      const fmp4Sources = await side.locator('.debug-source-line .debug-source-url').allInnerTexts();
      assert.ok(fmp4Sources.includes(`${site.baseUrl}/hls/fmp4-aes/init.mp4`), '应列出 EXT-X-MAP 初始化段地址');
      assert.ok(fmp4Sources.includes(`${site.baseUrl}/hls/fmp4-aes/index.m3u8`));
      await side.locator('.debug-sheet .sheet-close').click();
      await waitUntil(async () => (await side.locator('.debug-sheet').count()) === 0, { label: '关闭 fMP4 Debug 弹层' });
      await page3.close();

      // 关闭 Debug 并验证关闭状态也持久化
      await side.locator('#debugToggle').click();
      await waitUntil(async () => (await side.locator('#debugToggle').getAttribute('aria-checked')) === 'false'
        && (await side.locator('#debugBanner').isHidden()), { label: 'Debug 模式关闭' });
      assert.equal(await side.locator('.debug-card-action').count(), 0);
      assert.equal(await side.evaluate(async () => (await chrome.storage.local.get('shijian.debugMode'))['shijian.debugMode']), false);
      await openPanelFor(tabId2);
      await waitForCard('index.m3u8', 'hls');
      await waitUntil(async () => (await side.locator('#debugToggle').getAttribute('aria-checked')) === 'false'
        && (await side.locator('#debugBanner').isHidden()), { label: 'Debug 关闭状态跨面板加载保持关闭' });
      assert.equal(await side.locator('.debug-card-action').count(), 0);
      await page2.close();
    }

    // =====================================================================
    // 场景 11：TS 分片时间戳重置的长视频（回归：不能只保留前几段/出现异常时长）
    // =====================================================================
    step('TS 时间戳重置 + 偏短 EXTINF 回归：8 个各自从 ~1.4s 重启、EXTINF 合计仅 7.2s 的 TS 分片经扩展下载合并后时长与帧数完整');
    {
      // short-extinf.m3u8 把每个分片的 EXTINF 故意写成 0.9s（合计 7.2s），而实际内容是 8 秒。
      // 修复后会夹紧到上一片实际 DTS 结束之后，不再产生重叠/倒退 DTS 和数百小时的错误时长。
      const params = new URLSearchParams({ src: '/hls/ts-reset/short-extinf.m3u8', title: '时间戳重置合并测试' });
      const page = await newSitePage(`/page/player?${params.toString()}`);
      await page.waitForFunction(() => Boolean(window.__hls), null, { timeout: 15000 });
      await page.waitForTimeout(1700);
      const tabId = await tabIdFor(page);
      await openPanelFor(tabId);
      const card = await waitForCard('short-extinf.m3u8', 'hls');
      await card.locator('button[data-action="download"]').click();
      await waitForQualityOptions(1);
      const option = (await qualityInfo())[0];
      assert.ok(option.meta.includes('0:07'), `清晰度面板应显示播放列表 EXTINF 合计约 7.2 秒（0:07）、8 个分片：${option.meta}`);
      assert.ok(option.tags.includes('可下载'));
      const beforeTasks = await side.locator('.task-card').count();
      await side.locator('.sheet-actions .btn-primary').click();
      const result = await waitForNewTaskResult(beforeTasks, 75000);
      console.log('   任务结果：', result.text.slice(0, 130));
      if (result.status !== 'done') console.error('   任务错误详情：', result.error, JSON.stringify((await sessionTasks()).at(-1), null, 2));
      assert.equal(result.status, 'done', `时间戳重置的 HLS 应下载成功：${result.text}`);
      assert.match(result.note, /转封装为 MP4/);
      const task = (await sessionTasks()).find((t) => t.kind === 'hls' && t.status === 'done' && t.filenameBase.startsWith('时间戳重置合并测试'));
      assert.ok(task, '应记录时间戳重置的下载任务');
      assert.equal(task.filename, '拾帧/时间戳重置合并测试.mp4');
      assert.equal(task.transmuxed, true, '应由 mux.js 转封装成功');
      assert.equal(task.remuxFallback, false);
      const item = await waitForDownloadById(task.downloadId);
      validateMedia(item.filename, { requireVideo: true, requireAudio: true });
      checkSeekPreviewFrames(item.filename);
      const timeline = inspectMediaTimeline(item.filename);
      console.log('   合并后时间轴：', timeline);
      assert.ok(timeline.durationSeconds > 7.5 && timeline.durationSeconds < 9.5, `MP4 总时长应约 8 秒，实际 ${timeline.durationSeconds} 秒（此前会显示数百小时）`);
      assert.ok(timeline.videoFrames >= 195 && timeline.videoFrames <= 205, `应保留约 200 帧，实际 ${timeline.videoFrames}`);
      assert.ok(timeline.videoTimeSeconds > 7.5 && timeline.videoTimeSeconds < 9.5, `视频最后帧应在约 8 秒，实际 ${timeline.videoTimeSeconds}`);
      assert.ok(timeline.audioTimeSeconds > 7.5 && timeline.audioTimeSeconds < 9.5, `音频最后时间应约 8 秒，实际 ${timeline.audioTimeSeconds}`);
      await page.close();
    }

    // 所有步骤完成后检查侧边栏控制台
    assert.deepEqual(sideErrors, [], `侧边栏不应有控制台错误：\n${sideErrors.join('\n')}`);
    console.log('\n全部端到端场景通过。');
  } finally {
    await context?.close().catch(() => {});
    await site.close();
    if (!KEEP) fs.rmSync(TMP, { recursive: true, force: true });
    else console.log('保留临时目录：', TMP);
  }
}

main().catch((error) => {
  console.error('\n端到端验证失败：', error?.stack || error);
  process.exitCode = 1;
});
