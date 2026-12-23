// 本地端到端测试服务器：提供真实媒体样例、带 Range 的静态文件，以及模拟播放页。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const HLS_JS = path.join(__dirname, '..', 'node_modules', 'hls.js', 'dist', 'hls.min.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.mpd': 'application/dash+xml',
  '.bin': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function page(title, body, script = '') {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#151b17;color:#eff2e9;margin:0;padding:28px;line-height:1.6}main{max-width:760px;margin:auto}h1{font-size:24px;margin:0 0 8px}p{color:#aab5ad;margin:0 0 18px}video{width:100%;max-height:420px;border-radius:16px;background:#000}audio{width:100%;margin-top:12px}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>拾帧端到端测试页面 · 普通网页中的媒体资源</p>${body}</main>${script ? `<script>${script}</script>` : ''}</body></html>`;
}

export function startServer({ port = 0, segmentDelayMs = 0 } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === '/vendor/hls.min.js') {
        res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
        fs.createReadStream(HLS_JS).pipe(res);
        return;
      }

      if (pathname === '/page/direct') {
        const body = [
          '<video id="v" controls muted playsinline preload="auto" src="/direct/sample.mp4" width="640" height="360"></video>',
          '<video id="v2" controls muted playsinline preload="metadata" src="/direct/sample.webm" width="320" height="180"></video>',
          '<audio id="a" controls muted preload="metadata" src="/direct/tone.m4a"></audio>',
        ].join('');
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · 直链视频', body, "document.getElementById('v')?.play?.().catch(()=>{});"));
        return;
      }

      if (pathname === '/page/empty') {
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · 空白页面', '<p>这个页面没有任何视频或音频资源，用来展示空状态。</p>'));
        return;
      }

      if (pathname === '/page/hls') {
        const body = '<script src="/vendor/hls.min.js"></script><video id="video" controls muted autoplay playsinline></video><p id="status">正在加载 HLS…</p>';
        const script = `
          const video = document.getElementById('video');
          const status = document.getElementById('status');
          if (window.Hls && Hls.isSupported()) {
            const hls = new Hls({ enableWorker: false });
            window.__hls = hls;
            hls.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) status.textContent = 'HLS 播放错误：' + data.details; });
            hls.loadSource('/hls/master.m3u8');
            hls.attachMedia(video);
            hls.on(Hls.Events.MEDIA_ATTACHED, () => { video.play().catch(()=>{}); status.textContent = 'HLS 已就绪'; });
          } else { status.textContent = '此浏览器不支持 MSE HLS 播放'; }
        `;
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · HLS 播放页', body, script));
        return;
      }

      if (pathname === '/page/player') {
        const src = url.searchParams.get('src') || '/hls/aes-ts/index.m3u8';
        const title = url.searchParams.get('title') || 'HLS 播放测试';
        const body = '<video id="video" controls muted autoplay playsinline></video><p id="status">正在加载 HLS…</p>';
        const script = `
          const video = document.getElementById('video');
          const status = document.getElementById('status');
          if (window.Hls && Hls.isSupported()) {
            const hls = new Hls({ enableWorker: false });
            window.__hls = hls;
            hls.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) status.textContent = 'HLS 播放错误：' + data.details; });
            hls.loadSource(${JSON.stringify(src)});
            hls.attachMedia(video);
            hls.on(Hls.Events.MEDIA_ATTACHED, () => { video.play().catch(()=>{}); status.textContent = 'HLS 已就绪'; });
          } else { status.textContent = '此浏览器不支持 MSE HLS 播放'; }
        `;
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page(title, '<script src="/vendor/hls.min.js"></script>' + body, script));
        return;
      }

      if (pathname === '/page/misc') {
        const script = `
          window.__misc = {};
          fetch('/dash/manifest.mpd').then(r => r.text()).then(t => window.__misc.dash = t.length).catch(e => window.__misc.dashError = String(e));
          fetch('/hls/live/live.m3u8').then(r => r.text()).then(t => window.__misc.live = t.length).catch(e => window.__misc.liveError = String(e));
          fetch('/hls/separate-audio/master.m3u8').then(r => r.text()).then(t => window.__misc.audioMaster = t.length).catch(e => window.__misc.audioMasterError = String(e));
          fetch('/slow/hls/ts-high/index.m3u8').then(r => r.text()).then(t => window.__misc.slow = t.length).catch(e => window.__misc.slowError = String(e));
        `;
        const body = '<p>此页面会发出 DASH、直播 HLS、独立音频 master 与慢速 HLS 清单请求，用于验证识别与限制提示。</p>';
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · 多协议探测页', body, script));
        return;
      }

      if (pathname === '/page/slow') {
        const body = '<video id="v" controls muted autoplay playsinline width="640" height="360"></video><p>播放时会以慢速加载 HLS 分片，用于观察下载进度与取消。</p>';
        const script = `
          // hls.js 使用 XHR 按序拉取慢速分片，方便在界面上看到下载中状态。
          const s = document.createElement('script'); s.src = '/vendor/hls.min.js';
          s.onload = () => {
            if (window.Hls && Hls.isSupported()) {
              const hls = new Hls({ enableWorker: false, maxBufferLength: 4 });
              window.__hls = hls;
              hls.loadSource('/slow/hls/ts-high/index.m3u8');
              hls.attachMedia(document.getElementById('v'));
            }
          };
          document.head.appendChild(s);
        `;
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · 慢速 HLS 下载页', body, script));
        return;
      }

      if (pathname === '/page/direct-slow') {
        // 限速的直链响应：响应头立即返回，正文慢慢写出，让「正在保存」有足够长的可观察窗口。
        const body = '<video id="v" controls muted preload="metadata" src="/slow-direct/direct/sample.mp4" width="640" height="360"></video>'
          + '<p>这个页面加载的是限速直链；扩展下载也会被限速，用来验证取消真实浏览器下载。</p>';
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · 慢速直链下载页', body));
        return;
      }

      if (pathname === '/page/bfcache-a') {
        const body = '<p>页面 A：只请求 HLS 清单，不包含 &lt;video&gt;，用于验证 BFCache 后退恢复时不会残留页面 B 的资源。</p>';
        const script = "fetch('/hls/master.m3u8').then(r => r.text()).then(() => { window.__bfA = 1; }).catch(() => { window.__bfA = -1; });";
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(page('拾帧样例 · BFCache A（HLS 清单）', body, script));
        return;
      }

      if (pathname === '/page/bfcache-b') {
        const body = '<p>页面 B：只请求 DASH 清单。从本页后退到页面 A，不应在 A 的页头下继续显示本页的 DASH 资源。</p>';
        const script = "fetch('/dash/manifest.mpd').then(r => r.text()).then(() => { window.__bfB = 1; }).catch(() => { window.__bfB = -1; });";
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(page('拾帧样例 · BFCache B（DASH 清单）', body, script));
        return;
      }

      if (pathname === '/page/shadow') {
        const body = '<div id="host"></div>';
        const script = `
          const host = document.getElementById('host');
          const root = host.attachShadow({mode:'open'});
          root.innerHTML = '<video id="shadowVideo" controls muted playsinline width="480" height="270"></video>';
          const v = root.getElementById('shadowVideo');
          v.src = '/direct/sample-longer-name.mp4';
          v.play().catch(()=>{});
        `;
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        res.end(page('拾帧样例 · Shadow DOM 视频', body, script));
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      // /slow/...：带延迟的静态样例，用于观察 HLS 下载中的进度与取消。
      let filePathname = pathname;
      let delay = 0;
      let slowDirect = false;
      if (pathname.startsWith('/slow/')) {
        filePathname = pathname.slice('/slow'.length);
        delay = filePathname.endsWith('.m3u8') ? 100 : (filePathname.endsWith('.ts') ? Math.max(segmentDelayMs, 420) : 50);
      } else if (pathname.startsWith('/slow-direct/')) {
        filePathname = pathname.slice('/slow-direct'.length);
        slowDirect = true;
      }

      const resolved = path.resolve(FIXTURES, `.${filePathname}`);
      const rootWithSep = FIXTURES.endsWith(path.sep) ? FIXTURES : FIXTURES + path.sep;
      if (!resolved.startsWith(rootWithSep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));

      const ext = path.extname(resolved).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const headers = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      };

      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match) {
          let start = match[1] === '' ? null : Number(match[1]);
          let end = match[2] === '' ? null : Number(match[2]);
          if (start == null && end != null) {
            start = Math.max(0, stat.size - end);
            end = stat.size - 1;
          } else if (start != null && end == null) {
            end = stat.size - 1;
          }
          if (start != null && end != null && start <= end && start < stat.size) {
            end = Math.min(end, stat.size - 1);
            headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
            headers['Content-Length'] = String(end - start + 1);
            res.writeHead(206, headers);
            fs.createReadStream(resolved, { start, end }).pipe(res);
            return;
          }
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end();
          return;
        }
      }

      headers['Content-Length'] = String(stat.size);
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (slowDirect) {
        // 用 4KB/220ms 的节奏缓慢写出文件；客户端断开（例如取消下载）时立即停止。
        const data = fs.readFileSync(resolved);
        let offset = 0;
        let closed = false;
        res.on('close', () => { closed = true; });
        const pump = () => {
          if (closed) return;
          if (offset >= data.length) {
            res.end();
            return;
          }
          const end = Math.min(data.length, offset + 4096);
          res.write(data.subarray(offset, end));
          offset = end;
          setTimeout(pump, 220);
        };
        pump();
        return;
      }
      fs.createReadStream(resolved).pipe(res);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Server error: ${error?.message || error}`);
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4173;
  const { baseUrl } = await startServer({ port });
  console.log(`拾帧测试站点运行于 ${baseUrl}`);
  console.log(`  直链页面: ${baseUrl}/page/direct`);
  console.log(`  HLS 页面: ${baseUrl}/page/hls`);
}
