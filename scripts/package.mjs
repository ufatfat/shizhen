// 打包可加载的扩展目录与分发 zip。
// 输出：release/shijian-v<版本号>/（解压后的加载目录）与 release/shijian-v<版本号>.zip
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const NAME = `shijian-v${VERSION}`;
const RELEASE = path.join(ROOT, 'release');
const UNPACKED = path.join(RELEASE, NAME);
const ZIP_PATH = path.join(RELEASE, `${NAME}.zip`);

const FILES = [
  'manifest.json',
  'background.js',
  'offscreen.html',
  'offscreen.js',
  'sidepanel.html',
  'sidepanel.css',
  'sidepanel.js',
  'content.js',
  'page-hook.js',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];
const DIRS = ['lib', 'assets', 'docs/screenshots'];

// 目标路径必须严格位于 release 目录内，再执行清理。
const releaseRoot = path.resolve(RELEASE) + path.sep;
if (path.dirname(path.resolve(RELEASE)) !== path.resolve(ROOT) || path.basename(path.resolve(RELEASE)) !== 'release') {
  throw new Error(`拒绝清理非项目 release 目录：${path.resolve(RELEASE)}`);
}
for (const target of [UNPACKED, ZIP_PATH]) {
  const resolved = path.resolve(target);
  if (!resolved.startsWith(releaseRoot)) throw new Error(`拒绝清理 release 目录之外的路径：${resolved}`);
}
// 每次打包都重建 release/，避免旧版本目录与压缩包混在交付物中。
fs.rmSync(RELEASE, { recursive: true, force: true });
fs.mkdirSync(UNPACKED, { recursive: true });

function copy(relative) {
  const from = path.join(ROOT, relative);
  const to = path.join(UNPACKED, relative);
  if (!fs.existsSync(from)) throw new Error(`打包缺少必需文件：${relative}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

for (const file of FILES) copy(file);
for (const dir of DIRS) copy(dir);

// 简单的打包前自检：manifest 引用到的运行时文件必须存在。
const manifest = JSON.parse(fs.readFileSync(path.join(UNPACKED, 'manifest.json'), 'utf8'));
const referenced = [
  manifest.background?.service_worker,
  manifest.side_panel?.default_path,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.content_scripts || []).flatMap((entry) => [...(entry.js || []), ...(entry.css || [])]),
].filter(Boolean);
for (const rel of referenced) {
  if (!fs.existsSync(path.join(UNPACKED, rel))) throw new Error(`manifest 引用的文件缺失：${rel}`);
}
for (const runtime of ['offscreen.html', 'offscreen.js', 'lib/vendor/mux.min.js', 'lib/vendor/mux.js.LICENSE']) {
  if (!fs.existsSync(path.join(UNPACKED, runtime))) throw new Error(`打包缺少运行时文件：${runtime}`);
}
if (fs.existsSync(path.join(UNPACKED, 'tests')) || fs.existsSync(path.join(UNPACKED, 'node_modules'))) {
  throw new Error('发布包不应包含测试或开发依赖目录');
}

const zip = new AdmZip();
zip.addLocalFolder(UNPACKED, NAME);
zip.writeZip(ZIP_PATH);

// 回读验证 zip 可以解压、manifest 内容一致且版本号正确。
const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shijian-package-verify-'));
try {
  const reopened = new AdmZip(ZIP_PATH);
  reopened.extractAllTo(verifyDir, true);
  const extractedManifest = JSON.parse(fs.readFileSync(path.join(verifyDir, NAME, 'manifest.json'), 'utf8'));
  if (extractedManifest.version !== VERSION) throw new Error('zip 回读的版本号不一致');
  if (JSON.stringify(extractedManifest) !== JSON.stringify(manifest)) throw new Error('zip 回读的 manifest 不一致');
  for (const rel of ['background.js', 'offscreen.js', 'sidepanel.html', 'lib/vendor/mux.min.js']) {
    if (!fs.existsSync(path.join(verifyDir, NAME, rel))) throw new Error(`zip 回读缺少：${rel}`);
  }
  console.log(`zip 回读校验通过：${reopened.getEntries().length} 个条目`);
} finally {
  fs.rmSync(verifyDir, { recursive: true, force: true });
}

function directorySize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(p) : fs.statSync(p).size;
  }
  return total;
}

console.log(`已生成加载目录：${path.relative(ROOT, UNPACKED)}（${(directorySize(UNPACKED) / 1024).toFixed(1)} KB）`);
console.log(`已生成分发压缩包：${path.relative(ROOT, ZIP_PATH)}（${(fs.statSync(ZIP_PATH).size / 1024).toFixed(1)} KB）`);
