<div align="center">

<img src="assets/icons/icon128.png" width="96" alt="拾帧图标">

# 拾帧 · 网页视频下载 (Shizhen)

**把网页里的视频，留在本地。**

[![CI](https://github.com/ufatfat/shizhen/actions/workflows/ci.yml/badge.svg)](https://github.com/ufatfat/shizhen/actions/workflows/ci.yml)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Browser](https://img.shields.io/badge/Chrome%20%2F%20Edge-116%2B-0078D4?logo=microsoftedge&logoColor=white)](#安装)
[![Zero Build](https://img.shields.io/badge/Build-Zero%20Build-16a34a)](#安装)
[![Version](https://img.shields.io/badge/Version-1.1.2-ea580c)](https://github.com/ufatfat/shizhen)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b)](LICENSE)

一个无需构建、没有远程服务的 **Chrome / Edge Manifest V3 扩展**。<br>
点击工具栏图标打开侧边栏，自动嗅探当前标签页的直链视音频与 HLS 流，支持本地 AES-128 解密、TS 时间轴修复与标准交织 MP4 重封装。

[功能一览](#功能一览) · [安装](#安装) · [使用指南](#使用指南) · [权限与隐私](#权限与隐私) · [架构](#架构) · [开发与测试](#开发与测试) · [参与贡献](#参与贡献)

</div>

<br>

| 发现 HLS 资源 | 选择清晰度 | 下载合并完成 |
| --- | --- | --- |
| <img src="docs/screenshots/05-hls-resources.png" width="250" alt="HLS 资源列表"> | <img src="docs/screenshots/06-hls-quality-modal.png" width="250" alt="选择清晰度弹层"> | <img src="docs/screenshots/07-task-hls-completed.png" width="250" alt="下载任务完成"> |

| 直链资源 | 下载进度 | 深色模式 |
| --- | --- | --- |
| <img src="docs/screenshots/02-resources-direct.png" width="250" alt="直链视频和音频资源"> | <img src="docs/screenshots/11-download-progress.png" width="250" alt="HLS 下载进度"> | <img src="docs/screenshots/13-dark-mode.png" width="250" alt="深色模式"> |

| Debug 模式 | 查看 M3U8 / TS 分片地址 |
| --- | --- |
| <img src="docs/screenshots/15-debug-mode.png" width="250" alt="Debug 模式：HLS 卡片出现分片列表入口"> | <img src="docs/screenshots/16-debug-ts-list.png" width="250" alt="Debug 弹层：M3U8 中的 TS 列表与绝对地址"> |

---

## 功能一览

- **实时嗅探当前标签页**：通过 `webRequest` 读取响应类型、大小与 `Content-Disposition`，识别直链视频、音频、HLS 清单（`.m3u8`）与 DASH 清单（`.mpd`）。不会把 XHR/fetch 拉取的 `.ts` / `.m4s` 分片，或没有扩展名、只带 `video/mp2t` / `video/iso.segment` 等分段 MIME 的请求误当成直链刷屏。
- **页面视频补充识别**：隔离世界内容脚本收集 `<video>` 的 `currentSrc`、分辨率、时长与标题，并与网络请求结果去重合并；页面 MAIN world 的轻量钩子会标记 `URL.createObjectURL(MediaSource / Blob)`，用于展示“页面内流”。
- **直链下载**：MP4、WebM、MOV、MKV、FLV、M4A、MP3 等由浏览器下载管理器直接保存到 `下载 / 拾帧`。
- **HLS 清晰度探测**：解析 master 播放列表，通常列出最高画质的 16 个清晰度（若全不可用则继续探测下一批，总上限 48 个），提供分辨率、码率、编码、时长、分片数与加密方式；推荐最高画质的可下载项，并把直播流、独立音频轨、DRM 等不可下载原因直接显示出来。
- **HLS 下载与合并**：
  - 支持 MPEG-TS 与 fMP4（`EXT-X-MAP`）分片、`EXT-X-BYTERANGE`（服务器忽略 `Range` 时自动缓存整份文件，后续区间本地切片，不会每个分片重下整文件）、相对/绝对 URL、`EXT-X-GAP`；
  - 支持 `AES-128`（显式 `IV` 或按媒体序列号推导 IV），密钥只拉取一次；
  - TS（H.264/AAC）在转封装前会校正分片的 PES 时间戳：连续时间轴只做整体平移，遇到分片 PTS/DTS 重置或跳变（常见于每片都从 ~1.4 秒重新开始、但没有逐片 `EXT-X-DISCONTINUITY` 的站点）时，按 `EXTINF` 累计时间轴重新锚定，并夹紧到上一片实际 DTS 结束之后（避免 `EXTINF` 偏短时时间轴重叠/倒退），避免合并后的 MP4 只可播放前几段、显示数百小时或定位预览花屏；随后通过打包的 [mux.js](https://github.com/videojs/mux.js) 转封装，并经纯 JS 的 [lib/mp4-remux.js](lib/mp4-remux.js) 重封装为**标准 fast-start 交织 MP4**（`ftyp + moov + mdat`，包含完整的 `stts` / `ctts` / `stss` / `stsc` / `stsz` / `stco`|`co64`、`edts`/`elst` 音画对齐及约 0.5s 音视频 chunk 交织），彻底解决拖动进度条时视频卡顿与播放器预览兼容性问题。转封装器无法处理的编码会自动回退为原始 `.ts` 文件并明确提示（包括 mux.js 不支持的 H.265/HEVC 视频轨，不会静默产出仅音频的 MP4）；
  - fMP4 直接拼接 `init + 分片` 输出 **MP4**；ADTS 音频流（包括分片开头带 ID3v2 标签的 Packed Audio AAC）剥离标签后合并为 `.aac`；MP3 / AC-3 等其它 Packed Audio 在探测阶段明确标为不支持；
  - 下载、合并、保存各阶段实时进度、速度、预计剩余时间；支持取消任务。
- **任务管理**：侧边栏“下载任务”页显示进行中 / 已结束任务、进度条、统计信息、失败原因；完成后可以打开所在文件夹或移除记录。
- **Debug 模式**：右上角的 `Debug` 开关会把模式保存到本机扩展偏好；开启后 HLS 资源卡片下方出现「查看 M3U8 分片列表」入口。弹层会解析当前 M3U8（master 可切换清晰度），列出其中每个 TS / M4S / AAC 等分片的序号、类型、时长、加密方式、字节区间、GAP / 不连续标记以及**完整绝对地址**；支持逐条复制、一键复制全部地址，并可查看 `EXT-X-MAP` 初始化段地址。详细用法见下文「Debug 模式：查看 M3U8 / TS 分片地址」。
- **中文界面**：暖纸色 + 朱砂橙的视觉设计，支持系统深色模式、320px 窄侧栏、键盘焦点管理、减少动态效果偏好。
- **本地优先**：没有统计、远程配置或云端上传；任务与资源列表只保存在 `storage.session`（关闭浏览器即清空），仅 Debug 开关偏好以布尔值保存到 `storage.local`。

### 支持矩阵

| 资源 | 识别 | 下载 | 说明 |
| --- | --- | --- | --- |
| 直链视频（MP4 / WebM / MOV / MKV / FLV / TS 等） | ✅ | ✅ | 根据 URL 扩展名或响应 `Content-Type`；`.ts` 仅在 `<video>` 直接请求或直接打开时收录，避免与 HLS 分片混淆 |
| 直链音频（M4A / MP3 / AAC / FLAC / OGG / WAV / Opus 等） | ✅ | ✅ | 显示在“音频”分类 |
| HLS 点播（含 `#EXT-X-ENDLIST`） | ✅ | ✅ | 支持 master / media 播放列表、TS / fMP4、AES-128、BYTERANGE；每批最多 16 个清晰度，首批全不可用时继续探测下一批（总上限 48）；自动校正 TS 分片的时间戳重置/跳变 |
| HLS 直播（缺少结束标记） | ✅ | ❌ | 选项会标为“直播中 / 不可下载”，不会假装能录完整 |
| 使用独立音频轨的 HLS 清晰度 | ✅ | ❌ | 只有 `AUDIO` 组实际关联到带 `URI` 的独立 rendition 时才视为独立音频轨并禁用；没有 URI 的组按音频已混入变体流处理。暂不把独立音轨与视频轨重新封装 |
| SAMPLE-AES / FairPlay / Widevine 等 DRM | ✅ | ❌ | 本扩展不会绕过 DRM，会明确说明不支持该加密方式或密钥格式 |
| DASH（`.mpd`） | ✅ | ❌ | 当前版本只识别并提示“暂不支持下载合并”，不会给出会失败的下载按钮 |
| 页面内 `blob:`（MediaSource / Blob） | ✅ | ❌ | MSE 实时流与页面 Blob 不能从 Blob URL 还原为文件；若来自 HLS，请选择嗅探到的网络清单 |

### 已知限制

- **DASH 下载尚未实现**：只识别，不解析 SegmentTemplate/BaseURL，也不做音视频轨合并。
- **直播与独立音频轨 HLS 不下载**：仅支持带结束标记、音视频合一的点播流。
- **受保护内容不支持**：任何 DRM / SAMPLE-AES 流都会被拒绝；本扩展只处理明确标记为 AES-128 的普通 HLS 加密。
- **部分 HLS 可能下载失败**：需要 `Referer` / `Origin` 防盗链校验、一次性签名已过期、需要登录态之外的额外请求头、或使用非标准封装时，探测或分片请求可能返回 403/失败；错误会显示在任务中。扩展会携带目标站点的 Cookie，但不会伪造任意请求头。
- **内存合并**：HLS 分片在 offscreen 文档中合并为内存 Blob 后再保存，非常大的视频会占用大量内存；内存不足时会给出错误，建议先选择较低清晰度。
- **转封装不是转码**：TS → MP4 只是重新封装 H.264/AAC 等兼容编码，不改变视频编码；不支持的编码（例如 H.265/HEVC 视频）会回退为原始 `.ts`，可用 VLC / PotPlayer / mpv 等播放器打开。不输出字幕，也不选择独立音轨。
- **TS 时间轴修复范围**：时间戳修复针对标准 188 字节 MPEG-TS，依赖播放列表每片的 `EXTINF` 时长对齐重置点；没有 PTS/DTS 的流、M2TS（192 字节包）/多节目/多视频轨等非标准封装，或 `EXTINF` 严重失真的播放列表可能无法完全校正。
- **只采集安装/刷新之后加载的资源**：如果页面在安装扩展前就已加载完成，请刷新页面并重新播放视频。`<video>` 的 DOM 元数据只读取顶层页面（含开放的 Shadow DOM）；跨域 iframe 内的媒体主要依赖网络嗅探发现，纯页面内 Blob 可能看不到。
- **BFCache 恢复**：后退/前进从 BFCache 恢复页面时，扩展会丢弃上一页面的资源并用当前 DOM 重建，避免“页头是 A、列表却是 B”。被恢复页面先前通过纯网络请求发现、但页面恢复后没有重新请求的资源不会重现；重新播放或刷新即可再次捕获。
- **Debug 分片列表的类型判定**：分片徽标依据 URL 扩展名（TS / M4S / MP4 / AAC / MP3 等）；没有扩展名的分片显示为“分片”，Debug 不会为判定类型而额外下载分片。Debug 目前只针对 HLS（M3U8），不解析 DASH；直播/动态清单的列表仅反映本次读取时刻的内容。
- **不针对特定站点写解析规则**：例如把音视频拆成两条签名流、再用站点专属逻辑拼接的播放器，不在支持范围内；嗅探到的地址也可能因受保护而无法直接下载。
- **测试环境说明**：项目的自动化端到端测试在无头 Microsoft Edge 中加载未打包扩展。测试使用 CDP `Browser.setDownloadBehavior` 把下载定向到隔离目录，该模式下 Chromium 会给 Blob 下载写入随机文件名；因此测试通过任务记录的 `downloadId` 定位文件并校验解码，同时单独断言扩展提交给 `chrome.downloads` 的目标相对路径（`拾帧/...`）。正常浏览器中保存时会使用该目标路径与显示名。

### 常见问题：合并后的 MP4 为什么只有前几段，播放器还显示整段视频的时长很大？

**原因**：不少站点的 HLS 会把每个 TS 分片独立打包，使每片的 PTS/DTS 都从相近的值（例如约 1.4 秒）重新开始，但播放列表没有逐片写 `EXT-X-DISCONTINUITY`。旧版把全部分片直接交给 mux.js 一次性转封装；mux.js 的时间戳回绕处理把每次重置误判为约 2³² tick 的大跨度前进，于是第 2 片起的新帧时间戳会跳到数万秒甚至更远。文件里的帧数可能并不少，但时间轴出现巨大跳跃，播放器就表现为只能正常播放开头几段，而总时长显示为几百小时。

**修复（v1.1.1 + v1.1.2）**：新增 [lib/ts-timeline.js](lib/ts-timeline.js)，在 mux.js 转封装前扫描每个 TS 分片 PES 头里的 PTS/DTS：连续时间戳只做一次整体平移，遇到重置/跳变则把该片对齐到前面各分片 `EXTINF` 累计出的时间点；v1.1.2 进一步把重锚定位置夹紧到上一片实际最后 DTS 加上一个估计帧间隔之后，绝不允许因 `EXTINF` 偏短而把下一片压到上一片末尾之前。随后由 [lib/transmux.js](lib/transmux.js) 交给 mux.js。下载器把与分片对齐的 `durations` 传给转封装器，Debug / 手动解析与回退 `.ts` 也共用同一份原始分片数据。

**验证**：

- 回归样例 8 个各自从约 1.4 秒重置的 TS 分片（8 秒视频）：修复后容器时长约 **8.1 秒**、视频 **200 帧（25fps × 8 秒）**、最后视频帧约 8.08 秒、音频约 8 秒；旧算法会得到数百小时的错误时长。
- 诊断用长样例（30 个重置分片、25fps）：旧算法容器时长显示为 **384:25:34.89**，修复后为 **约 30.08 秒**、750 帧全部可连续解码；60 个连续时间戳分片的长样例仍为约 60 秒、1500 帧，行为无回归。
- v1.1.2 重叠修复：8 秒内容、`EXTINF` 被故意写成合计 7.2 秒时，v1.1.1 输出 **92:47:40.33**；修复后为 **8.08 秒、200 帧**，并在 0.5 / 2.2 / 4.2 / 6.3 / 7.4 秒快速定位取帧均无解码错误、无偏绿损坏帧。开放 GOP 的 60 秒重置样例旧版为 **251:52:53.42** 并报非单调 DTS，修复后为 **60.10 秒、1500 帧**；30 分钟、900 个重置分片的压力样例输出 **30:01.22**，视频 45000 帧 / 900 个关键帧，在 718 秒等位置定位取帧正常。

### 常见问题：为什么拖动进度条后视频画面会短暂卡顿，而音频不卡？

**原因**：早期版本把所有 TS 分片一次性喂给 `mux.js` 后只 `flush()` 一次，产出的是只有 2 个巨型 `moof`（整条音频在前、整条视频在后）、且缺少 `stss` 关键帧表与 `sidx`/`mfra` 索引的 fragmented MP4。拖动进度条时，AAC 音频每帧独立可解几乎无感，但视频轨因缺乏分段边界和关键帧索引，解复用器难以瞬间定位到前一个 IDR 关键帧，导致画面短暂停顿。

**修复**：新增零依赖纯 JS 模块 [lib/mp4-remux.js](lib/mp4-remux.js)，接入 [lib/transmux.js](lib/transmux.js)。在 `mux.js` 转封装后自动将单 `moof` fMP4 重封装为标准 fast-start 交织 MP4（`ftyp + moov + mdat`）：
- 生成完整的 `stts`、`ctts`（自动归一化负 CTO）、`stss`（视频关键帧 1-based 索引）、`stsc`、`stsz`、`stco`（超过 4 GB 自动升级 `co64`）；
- 写入真实 `mvhd` / `tkhd` / `mdhd` 时长并通过 `edts` / `elst` 保持音画同步；
- 按约 0.5 秒（视频最长 1.0 秒且尽量在关键帧处切分）切分小 chunk 并按时间交织排列（对原 `mdat` 缓冲区零拷贝切片）。

### 常见问题：播放器进度条预览为什么会出现绿色花屏？

绿色/马赛克花屏通常是 H.264 的**参考帧链不完整**：预览器为了抓取一帧，快速定位到一个非关键帧（IDR），或者从错误的时间点开始只解一帧，解码器拿不到它引用的参考画面，就只能用绿色/灰块掩盖。它不一定代表整段视频数据损坏，也不等于正常播放时也会出错。常见来源有三类：

1. **合并文件的时间轴/关键帧表有误**。本次修复的 DTS 重叠就是其中一种：v1.1.1 在 `EXTINF` 比实际 DTS 跨度短时会生成重叠/倒退 DTS，mux.js 随之产出非单调 DTS 与异常 sample duration，定位到这些位置就可能拿到损坏的预览帧。v1.1.2 已修复并加入定位取帧回归。
2. **播放器的预览管线与文件封装不兼容**。原生 `EXT-X-MAP` fMP4 流直接拼接输出 fragmented MP4（`ftyp + moov + moof/mdat`）；TS 流经 mux.js 转封装后会再由 [lib/mp4-remux.js](lib/mp4-remux.js) 重封装为带完整 `stss` 关键帧索引与音视频 chunk 交织的标准 fast-start MP4（`ftyp + moov + mdat`）。若某播放器对特定 MP4 预览仍有异常，可交给 VLC / mpv / Chrome 对照，或执行 `ffmpeg -i 输入.mp4 -c copy -movflags +faststart 输出.mp4` 排查。
3. **源流本身的问题**：原始 HLS 使用开放 GOP / 非 IDR 的 I 帧、分片器在非关键帧处切割、CDN 丢包导致某一 TS 分片损坏，或者源视频是 H.265/HEVC 等 mux.js 不能转封装的编码。可在原网页或 VLC 中直接播放同一时间点对照；如果原始流/源文件在同一位置也绿，扩展无法靠重新封装修复，需要重新获取该分片。v1.1.2 对“TS 中有视频轨但 mux.js 没识别出视频轨”的情况会回退保存原始 `.ts`，不再静默输出仅音频的 MP4；HEVC 请用支持 H.265 的播放器打开回退后的 `.ts`。

如果更新到 v1.1.2 后预览仍会绿：请先在该时间点**正常播放**并用“跳转到 11:58”定位，观察是否仍然花屏；记录使用的播放器名称；再用 VLC/mpv 或 ffmpeg 重建普通 MP4 对照。若所有播放器在同一时间点线性播放/精确定位都绿，基本可判断是源分片或编码参数问题；若只有某个播放器的悬停预览绿，则更可能是该播放器的预览提取管线。提供上述对照结果（以及必要时该时间点附近的 M3U8 分片地址信息），可以继续定位。

---

## 安装

要求：**Chrome 116+** 或 **Microsoft Edge 116+**（需支持 `chrome.sidePanel`、`chrome.offscreen` 与 `chrome.runtime.getContexts`）。

### 方式一：直接加载源码（推荐，无需构建）

本扩展运行本身没有构建步骤，也没有运行时 npm 依赖，克隆仓库或下载源码即可加载：

```bash
git clone https://github.com/ufatfat/shizhen.git
```

（也可以前往 [GitHub Releases](https://github.com/ufatfat/shizhen/releases) 下载已打包好的精简扩展 zip，或在仓库页面点击 **Code → Download ZIP** 解压到本地。）

1. 打开 `chrome://extensions`（Edge 为 `edge://extensions`），开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择包含 `manifest.json` 的仓库目录 `shizhen`。
3. 可在工具栏的扩展菜单中把“拾帧”固定出来。**点击扩展图标会直接打开侧边栏**（由 `sidePanel.setPanelBehavior({ openPanelOnActionClick: true })` 设置）。
4. 如果当前已经打开视频页面，**刷新该页面**再播放；然后点击工具栏上的“拾帧”。

> Chrome 不能直接从 zip 安装未上架商店的扩展，必须先解压；不需要开启“允许访问文件网址”开关。

### 方式二：本地打包精简发布版

如需排除测试与样例、生成仅含运行时文件的精简发布目录与分发 zip（产物位于 `release/`，已被 `.gitignore` 忽略）：

```bash
cd shizhen
npm install        # 仅在需要运行测试、生成样例或重新打包时
npm run package    # 生成 release/shijian-v1.1.2/ 与 release/shijian-v1.1.2.zip
```

然后在扩展管理页选择 **加载已解压的扩展程序** → 选择生成的 `release/shijian-v1.1.2/` 目录即可。

---

## 使用指南

1. 打开一个普通网页（`http` / `https`），播放视频或音频。也可以直接打开一个视频文件地址。
2. 点击工具栏中的“拾帧”图标。侧边栏会跟随**当前窗口的活动标签页**；切换标签页时会自动切换嗅探目标。
3. “发现资源”页会按 **全部 / 视频 / 流媒体 / 音频** 分类展示资源，支持：
   - 搜索文件名、域名、格式或 MIME；
   - 切换排序：推荐排序（可下载优先，再按发现时间）/ 最新发现 / 体积最大 / 时长最长；
   - 复制资源原始地址、重新扫描页面视频元素（右上角刷新按钮）、刷新网页以重新嗅探（空状态按钮）。
4. **下载直链**：在 MP4 / WebM / 音频卡片上点击「下载」。任务会自动出现在「下载任务」页，完成后可点「打开文件夹」。
5. **下载 HLS**：
   - 在 HLS 卡片点击「下载」，等待“读取播放列表”完成；
   - 在弹出的清晰度面板中选择一项（推荐项默认选中；不可用项会显示原因）；
   - 点击「开始下载」，弹层关闭并切到「下载任务」；
   - 进度条显示分片进度、已接收大小、速度与预计剩余时间，可随时「取消」；
   - 完成后文件会出现在下载管理器中，任务显示最终文件大小、分片数及处理说明（如“TS 分片已在本地转封装为 MP4”）。
6. 文件默认保存在浏览器下载目录的 `拾帧` 子文件夹中（对应传给 `chrome.downloads` 的相对路径 `拾帧/<文件名>`）；若同名文件已存在，浏览器会自动追加后缀。

> 提示：嗅探到的 HLS 子清单（例如 `index.m3u8`）和 master 清单可能同时出现在列表中。选 master 可以在清晰度面板里切换全部画质；选某个子清单则直接下载该固定清晰度。直播流与独立音频轨 master 会显示不可下载原因。

### Debug 模式：查看 M3U8 / TS 分片地址

1. 点击侧边栏右上角的 **Debug** 开关。开启后顶部出现提示条，每个 HLS 资源卡片下方多出一个「查看 M3U8 分片列表」按钮；直链、DASH 与页面内 Blob 卡片不会出现该入口。
2. 点击某个 HLS 卡片的入口，弹层标题为「M3U8 分片列表」。上方先显示：
   - **清晰度下拉框**（仅当入口是 master 播放列表时）：默认选择最高画质的非独立音频变体，可切换到任意变体（包括标注了独立音频的变体），切换后会读取对应 media M3U8 并刷新列表；
   - **统计卡片**：分片总数、识别为 TS 的分片数量、总时长、加密方式（`未加密` / `AES-128` 等）；
   - **清单与初始化段地址**：原始 M3U8（master 时）、当前读取的 media M3U8、以及 `EXT-X-MAP` 指定的 fMP4 初始化段地址（带字节区间时显示标签）；
   - 直播/动态播放列表会显示“无 `#EXT-X-ENDLIST`，分片可能继续变化”的提示。
3. 下方「分片地址列表」逐条展示分片：
   - 序号（`#001`、`#002`…）与类型徽标：`TS`、`M4S`、`MP4`、`AAC`、`MP3` 或 `分片`（类型按 URL 扩展名判断；Debug 只读取 M3U8 文本，不下载分片，因此不会额外请求分片去嗅探魔数）；
   - 每片的 `EXTINF` 时长、`EXT-X-BYTERANGE` 字节区间、`EXT-X-DISCONTINUITY` 不连续、`EXT-X-KEY` 加密方式、`EXT-X-GAP` 跳过标记；
   - 每条分片的完整绝对地址（相对地址已按最终播放列表 URL 解析），可直接选中，也可点右侧「复制」。
4. 弹层底部提供：
   - **复制全部分片地址**：把当前清晰度的所有分片 URL 复制到剪贴板，每行一个（Windows 剪贴板可能以 CRLF 存储换行）；
   - **关闭**：或按 `Esc` / 点击遮罩关闭。
5. Debug 开关状态保存在 `chrome.storage.local`（仅一个布尔值），关闭并重新打开侧边栏或新开标签页时保持开启；关闭后提示条与所有 Debug 入口立即隐藏。读取失败时弹层会给出错误原因与「重试」按钮。

> Debug 分片列表说明的是“清单里写了什么”，不代表这些分片一定能直接访问或下载：带时效签名的地址可能过期，防盗链或需要额外请求头的地址可能返回 403/404；这些仍受下载支持矩阵中的限制约束。

### 界面截图

完整的 16 张截图（390×860，包含空状态、直链资源、320px 窄侧栏、HLS 资源、清晰度弹层、已完成任务、AES 弹层、混合协议、直播不可下载、下载中、已取消、深色模式、受限页面、Debug 模式开关与 M3U8 分片列表）都在 [docs/screenshots/](docs/screenshots/)。

---

## 权限与隐私

| 权限 | 用途 | 说明 |
| --- | --- | --- |
| `host_permissions: ["<all_urls>"]` | 嗅探媒体请求；由扩展页面读取 HLS 清单、密钥与分片 | 仅访问当前页面已引用的媒体地址；下载直链使用 `downloads` API，由浏览器按其规则请求 |
| `webRequest` | 观察响应类型、Content-Length、Content-Disposition | 只读观察，不拦截、不修改、不读取请求体 |
| `tabs` | 获取活动标签页的编号、标题、URL；重载/发送重新扫描消息 | 用于侧边栏跟随活动标签页 |
| `downloads` | 保存直链/HLS 合并后的文件；显示任务完成状态；打开所在文件夹 | 只操作用户主动点击下载的文件 |
| `storage` | 用 `chrome.storage.session` 保存当前浏览器会话内的标签页资源与任务状态；用 `chrome.storage.local` 只保存 Debug 开关布尔值 | 会话资源/任务不写入 `storage.local`、不跨会话保留；唯一跨会话保留的是 `shijian.debugMode` 偏好；均不写入远程 |
| `sidePanel` | 在浏览器侧边栏显示中文界面 | 点击扩展图标打开 |
| `offscreen` | 在隐藏文档中下载/解密/转封装 HLS 分片并生成 Blob | 仅在 HLS 任务期间存在；无任务时自动关闭 |

**数据流向：**

- 扩展没有后端服务器，不包含统计、追踪、广告或远程配置；不上传页面 URL、Cookie、视频链接或文件。
- 外部网络请求只会发往当前页面资源本身涉及的地址（HLS 的 master / media 清单、AES 密钥、分片、`EXT-X-MAP` 初始化段，或者浏览器下载器请求直链地址）。
- 从播放列表里解析出的所有实际请求（变体、分片、密钥、初始化段）都限制为 `http` / `https`；`data:`、`file:` 等其它协议会被拒绝，避免不可信清单借用扩展权限发起本地请求。
- 会话状态的序列化数据只保存在本机浏览器进程的 `storage.session` 中，关闭浏览器后清空。唯一写入 `chrome.storage.local` 的是 Debug 模式开关布尔值（键名 `shijian.debugMode`），不包含页面、地址或任务数据。复制到剪贴板的链接会包含原站点的签名/令牌，请自行妥善保管。
- 运行时唯一的第三方库是随扩展打包的 `mux.js`（Apache-2.0，用于 TS → fMP4 转封装），没有远程加载代码，也没有 `eval`；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## 架构

```text
                   ┌──────────────────────────── 网页 (http/https) ───────────────────────────┐
                   │  <video> / <audio>        hls.js / MSE 播放器        网络请求（XHR/fetch）  │
                   └───────┬───────────────────────────┬──────────────────────────────┬─────────┘
                           │ DOM                       │ blob: 标记                   │ 响应
                           ▼                           ▼                              ▼
                 content.js (隔离世界)  ◄── page-hook.js (MAIN world)         background.js 的 webRequest 观察
                           │  page:dom (video 元数据 + blob 信息)                    │
                           └───────────────────────┬────────────────────────────────┘
                                                   ▼
                                     background.js（Service Worker）
                        标签页资源表（network / DOM-only / DOM Blob）+ 会话任务表 + 端口通信
                              │                         │                         │
                    chrome.downloads          · 直链下载：保存 URL          startHls / cancelTask
                              │                         ▼                         ▼
                              │              offscreen.js（隐藏文档）◄── lib/hls.js：探测、解密、合并
                              │                         │
                              └────────── 保存合并后的 Blob URL ◄──────────────┘
                                                   │
                                                   ▼
                 sidepanel.html / sidepanel.js / sidepanel.css ←── 长连接端口 ←── background.js
```

### 关键文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单：权限、host permissions、MAIN world 页面钩子、隔离世界内容脚本、侧边栏、模块化 Service Worker |
| `background.js` | 嗅探 `webRequest` 响应、接收 DOM 快照并去重、按标签页维护资源、端口协议、任务状态机、调用 `downloads` API、offscreen 生命周期管理 |
| `content.js` | 读取顶层 `<video>`（含开放 Shadow DOM）的地址/分辨率/时长/标题，桥接 blob 标记；变化时节流上报 |
| `page-hook.js` | MAIN world 的只读标记钩子：包装 `URL.createObjectURL` / `MediaSource.addSourceBuffer` 以识别 `blob:` 类型，不影响页面逻辑 |
| `sidepanel.html/.css/.js` | 资源列表、搜索/筛选/排序、HLS 清晰度弹层、Debug 开关与 M3U8 分片列表弹层、下载任务视图、Toast、深色模式与无障碍交互 |
| `offscreen.html/.js` | 不可见下载引擎：调用 `lib/hls.js` 下载/解密/合并，通过 `lib/transmux.js` + mux.js 转封装 TS，保留 Blob URL 直到后台确认浏览器下载结束 |
| `lib/hls.js` | 无 DOM 依赖的 HLS 引擎：master/media 解析、可下载性判断、Debug 分片检查（`inspectHlsSource` / `inspectHlsVariant`）、AES-128、BYTERANGE、EXT-X-MAP、进度、取消、TS/fMP4/ADTS 输出 |
| `lib/ts-timeline.js` | MPEG-TS 时间轴修复：解析 PES 的 PTS/DTS，识别时间戳重置/跳变并按 `EXTINF` 累计时间轴重新锚定；连续流只整体平移；重锚定夹紧到上一片实际 DTS 结束之后，避免 DTS 重叠；处理 33 位回绕 |
| `lib/transmux.js` | 生产共用 TS → 标准 MP4 封装：先调用 `normalizeTsTimeline` 校正时间戳，再交给 mux.js，并校验 mux.js 真正识别到了输入中的视频轨（HEVC 等无法转封装时抛错触发 `.ts` 回退），最后经 `lib/mp4-remux.js` 重封装为标准 fast-start 交织 MP4；offscreen 与 Node 集成测试共用 |
| `lib/mp4-remux.js` | 纯 JS 的 fMP4 → 标准交织 MP4 重封装器：构建完整 `stts` / `ctts` / `stss` / `stsc` / `stsz` / `stco`（或 `co64`）与 `edts`/`elst` 音画对齐表，按时间交织音视频 chunk，解决拖动进度条时视频卡顿问题 |
| `lib/media.js` | URL / Content-Type / 请求类型 → 资源类别与扩展名；抑制分片噪声；Content-Disposition 文件名解析 |
| `lib/utils.js` | 文件名清理（跨平台非法字符、Windows 保留设备名、长度）、字节/时长/码率/速度格式化 |
| `lib/vendor/mux.min.js` | 随包引入的 mux.js 6.3.0 浏览器构建（Apache-2.0），离线可用 |

### HLS 处理流程

1. **探测**：`probeHls` 读取 master；对每个变体并行读取 media 播放列表，取得时长、分片数、分片容器线索、加密方式、`ENDLIST` 状态，并给出 `supported / reason`。独立音频轨变体不读取子列表，直接标记不可用。结果按“可下载在前、高画质优先”排序并标出推荐项。
2. **下载**：`downloadHls` 重新读取所选 media 播放列表（避免使用已过期的探测结果），依次下载未标记 `GAP` 的分片；按需以 `Range` 获取字节区间；按 `EXT-X-KEY` 状态进行 AES-128-CBC 解密；`EXT-X-MAP` 只在初始化段变化时写入一次。
3. **输出**：
   - 有 `EXT-X-MAP` → `init + 分片` 顺序拼接为 MP4（`video/mp4`）；
   - 无 MAP 且解密后的首字节像 MPEG-TS（`0x47` 同步字节）→ 先由 `normalizeTsTimeline` 按 `EXTINF` 时长校正每个 TS 分片的 PES PTS/DTS（连续时间轴不重锚，只在整体平移后保持原间隔；重置/跳变分片重新锚定到累计时间轴，并夹紧到上一片实际 DTS 结束之后）→ 交给 mux.js 转封装为 MP4 → 校验输入里有视频 PES 时分封装结果确实包含视频轨；若转封装失败、编码不支持（如 HEVC/H.265）或未识别到视频轨 → 回退已校正时间戳的原始 `.ts` 并记录 `remuxError`；
   - 像 ADTS（`0xFFF` 同步字；允许分片开头带一个或多个 ID3v2 标签）→ 先剥离 ID3v2 标签再输出 `.aac`；
   - 其他情况（例如缺少 `EXT-X-MAP` 的 fMP4）→ 明确报错，不输出损坏文件。
4. **保存、取消与生命周期**：offscreen 创建 Blob URL 并回报后台；后台调用 `chrome.downloads.download({ url, filename: '拾帧/<名称>.<扩展名>' })`；`downloads.onChanged` 到达 `complete` 后释放 Blob URL，并在没有其他任务时关闭 offscreen 文档。取消分片下载会中止当前请求并立即标记“已取消”；进入浏览器保存阶段后会调用 `chrome.downloads.cancel()` 取消真实下载，最终状态以浏览器中断/完成事件为准（不会先报已取消、随后又翻成已完成）。offscreen 的创建/关闭通过队列串行化，任务失败或取消后会自动回收。

任务状态：`preparing → downloading → processing → saving → done`，任意进行中阶段可转为 `cancelled` 或 `error`。

### 稳定性与边界处理

- **用户取消优先但以事实为准**：已交给浏览器下载管理器的任务，在取消请求发出后保持“进行中（正在取消…）”，等待 `interrupted` 或 `complete`；若文件在取消生效前已保存完成，任务会如实显示“已完成”并说明取消请求未生效，而不是假装成功取消。
- **下载错误原因**：`downloads.onChanged` 的 `state` 不包含错误码，代码从独立的 `delta.error.current`（或回查 `downloads.search`）读取 `FILE_NO_SPACE`、`NETWORK_*` 等具体原因并映射为中文提示。
- **Service Worker 重启对账**：`downloadId` 在进入浏览器下载后立即持久化；Service Worker 重启时会对保存中的任务查询 `downloads.search` 补全终态，遗留的无 `downloadId` 保存任务会明确报错而不是永久转圈。
- **分片去噪**：无扩展名请求仅在 `<video>`/`<audio>` 或直接导航（`media`/`main_frame`/`sub_frame`）时按 MIME 判断直链；资源达到上限时优先淘汰普通直链，保护 HLS/DASH 清单。
- **不可信播放列表**：所有实际 fetch 只允许 `http`/`https`；没有 `EXT-X-MAP` 的 `.m4s`/`.mp4`、暂不支持的 Packed Audio（MP3/AC-3 等）在探测阶段就禁用，不会先显示“可下载”再失败。
- **TS 分片时间戳修复**：`downloadHls` 把与分片对齐的 `durations`（各有效分片 `EXTINF`）传给转封装器；`normalizeTsTimeline` 逐片解析 PES PTS/DTS。原始 DTS 间隔与上一片 `EXTINF` 的偏差在容差内（0.1–0.35 秒，取决于分片时长）时视为连续，沿用同一偏移；超出容差则把该片视频 DTS 重新锚定到累计播放列表时间。重锚定前会计算该片实际 DTS 跨度与估计帧间隔，目标位置不得早于上一片最后一个 DTS 加一个帧间隔，避免 `EXTINF` 偏短或 B 帧/开放 GOP 导致 DTS 重叠与倒退。33 位回绕用有符号差值识别，不会被误判为跳变。修复会就地改写已下载的 TS 分片；若 mux.js 失败回退 `.ts`，回退文件使用相同时间轴。
- **视频轨完整性校验**：`transmuxTsToMp4` 会记录输入中是否存在视频 PES；若 mux.js 没有产出视频轨（典型是 H.265/HEVC 这类它不支持的编码），任务回退保存原始 `.ts`，而不是把只有音频的 MP4 当成功。此回退已在真实 HEVC 样例上通过 integration 测试。

### Debug 分片列表的解析规则

- `inspectHlsSource(url)` 读取并判断清单类型：media 列表直接解析；master 列表按分辨率/码率排序全部变体，标出是否关联带 URI 的独立音频轨，并默认读取最高画质的非独立音频变体。`inspectHlsVariant(variantUrl)` 用于切换清晰度时读取指定 media 列表。
- 解析复用下载引擎的 `parseMasterPlaylist` / `parseMediaPlaylist`，因此 Debug 显示的分片顺序、`#EXT-X-BYTERANGE`、`EXT-X-GAP`、`EXT-X-DISCONTINUITY`、`EXT-X-KEY`、`EXT-X-MAP` 与实际下载逻辑一致。所有分片、初始化段地址都相对于**最终响应 URL**解析为绝对地址。
- Debug 只请求播放列表文本（必要时再读取所选变体的播放列表），不会请求任何分片或密钥内容，也不改变资源列表、下载任务或页面播放状态；弹层中的「复制」操作只写剪贴板。
- 为了让“看 M3U8 分片”与下载过程互不干扰，Debug 的 master 探测不经过 `probeHls` 的直播/DRM 可下载性过滤，因此直播、加密或标注独立音频的清晰度也可以在 Debug 中被查看（仅用于查看，不代表可下载）。

---

## 开发与测试

环境：Node.js 22+、npm；端到端测试使用本机 Microsoft Edge（Chromium），可用 `EDGE_PATH` 指定其他 Chromium 可执行文件，或用 `EXTENSION_PATH=release/shijian-v1.1.2` 验证本地打包后的发布目录。

```bash
git clone https://github.com/ufatfat/shizhen.git
cd shizhen
npm install

npm test                 # 单元测试 58 项 + 真实样例集成测试 11 项（共 69 项）
npm run test:e2e         # 真实 Edge 加载扩展，11 组场景与 ffmpeg 解码验证
npm run fixtures         # 重新用 ffmpeg-static 生成 tests/fixtures 中的真实媒体样例
npm run package          # 本地生成 release/shijian-v1.1.2/ 与 release/shijian-v1.1.2.zip（不提交至 Git）
```

- **单元测试** `tests/unit/`：HLS 属性/主清单/媒体清单解析、探测排序与不可下载原因、TS/fMP4 合并、转封装与回退、AES-128 显式 IV 与序列号 IV、BYTERANGE 的 206/200 处理（含忽略 Range 时只下一份整文件的计数断言）、直播/DRM/缺 MAP/取消、带 ID3v2 前缀的 ADTS（Packed Audio）、无 URI 的 muxed AUDIO 组、前 16 个变体不可用时的后备批次、非 http(s) URI 拒绝、无扩展名 XHR 分段过滤、文件名 UTF-8 字节上限、格式化函数；Debug 的 `inspectHlsSource` / `inspectHlsVariant`；`tests/unit/ts-timeline.test.mjs`（PES 解析、首片平移、连续流保持间隔、逐片重置对齐、中途跳变、非整数 EXTINF、33 位回绕、不可解析分片跳过、音视频相对偏移、`EXTINF` 偏短时的 DTS 重叠夹紧与偏长间隙保留）；以及 `tests/unit/mp4-remux.test.mjs`（标准 fast-start 交织 MP4 重封装、`stss` 关键帧索引、`mvhd`/`tkhd`/`mdhd` 真实时长、`edts`/`elst` 音画对齐、负 CTO 归一化、纯视频/纯音频、多 `moof` 间隙填补、原生 fMP4 与跨 `part` 边界切割）。
- **真实样例集成测试** `tests/integration/hls-real.test.mjs`：用本地测试服务器 + ffmpeg 生成的样例（TS 高清/标清、AES-128 TS、fMP4、AES-128 fMP4、master、直播、独立音频 master，以及 **ts-reset：8 个各自从 ~1.4s 重置时间戳、但不带逐片 DISCONTINUITY 的 TS 分片**、**ts-reset/short-extinf：同一组 TS 但 EXTINF 故意写成合计 7.2s（实际 8s）**、**hevc：H.265/HEVC TS**），在 Node 中用真实 mux.js + **生产共用的 `lib/transmux.js`** 运行完整下载流程，最后用 **ffmpeg 实际解码**验证每个输出文件（包括视频与音频轨）。时间戳重置样例额外断言容器时长约 8 秒、视频 200 帧、视频/音频最终时间均约 8 秒，并在 0.5 / 2.2 / 4.2 / 6.3 / 7.4 秒快速定位取帧校验无解码错误、无偏绿花屏帧；short-extinf 回归旧版会得到 92:47:40.33，修复后为 8.08 秒 / 200 帧；HEVC 样例断言回退为 `.ts` 且保留约 75 帧 HEVC 视频，而非仅音频 MP4。
- **端到端测试** `tests/e2e.mjs`：使用 `playwright-core` 启动无头 Edge 并加载未打包扩展（不依赖商店安装），打开本地样例页面，验证：
  1. 空白页空状态；
  2. 直链 MP4 / WebM / M4A 的嗅探、DOM 元数据合并、搜索/筛选/排序/复制/重新扫描、320px 无横向溢出、直链下载与 ffmpeg 解码；
  3. 限速直链在浏览器保存期间取消：`chrome.downloads.cancel()` 真正中断浏览器下载，任务保持“已取消”，不产生完成文件、也不会稍后翻回“已完成”；
  4. 真实 hls.js 页面（MSE 播放）的 master / 子清单 / Blob 识别、清晰度弹层（推荐、禁用原因）、切换 240p、下载、转封装 MP4 与解码；
  5. AES-128 TS 下载解密转封装；
  6. AES-128 fMP4 下载解密合并；
  7. DASH 提示、直播/独立音频轨不可下载、慢速下载中的进度与取消（不产生文件）、清除结束任务；
  8. 深色模式与 `data:` 受限页面提示；
  9. 启用浏览器 BFCache（通过 `ignoreDefaultArgs: ['--disable-back-forward-cache']`）后真实执行“页面 A（HLS 清单）→ 页面 B（DASH 清单）→ 后退恢复 A”：验证确实由 `pageshow.persisted` 恢复，并且 B 的 DASH 资源不会残留在 A 的页头下。
  10. Debug 模式：开关开启/关闭及在 `chrome.storage.local` 的持久化；HLS 卡片出现分片入口而 Blob 卡片没有；打开 master 的「M3U8 分片列表」，校验默认 360p、三档清晰度下拉、5 个 TS 分片的序号/类型/时长/完整绝对地址、原始与当前清单地址、单项复制与“复制全部分片地址”剪贴板内容；切换 240p 后刷新为对应 5 条 URL 且焦点保持在下拉框；`Escape` 关闭；AES-128 TS media 列表直接显示 4 条 TS 与加密标签；fMP4 显示 4 条 M4S、TS 数为 0 并列出 `EXT-X-MAP` 初始化段地址。
  11. TS 时间戳重置 + 偏短 EXTINF 回归：在真实 Edge 中通过扩展完整下载 `ts-reset/short-extinf.m3u8`（8 个各自从约 1.4 秒重启的 TS 分片，EXTINF 故意写成每片 0.9s、合计仅 7.2s）；校验任务完成且 mux.js 转封装成功、输出经 ffmpeg 可解码，容器时长约 **8.08 秒**、视频 **200 帧**、视频最后时间约 8 秒、音频约 8 秒，并在 0.6 / 2.3 / 4.4 / 6.2 / 7.5 秒做模拟进度条预览的快速 seek 取帧，断言无解码错误、无偏绿花屏帧；旧版 v1.1.1 会得到约 92:47:40 的错误时长。
- 端到端测试会把下载隔离到 `tests/.tmp/downloads`（默认结束后删除，`KEEP_E2E=1` 可保留）；测试截图覆盖写入 [docs/screenshots/](docs/screenshots/)。当前验证环境中 BFCache 场景日志确认实际走了 BFCache 恢复（`pageshow.persisted = true`）。
- 当前验证环境：Windows、Microsoft Edge **159.0.4402.55**（Chromium 内核）、Node.js **22.18.0**。`npm test` 与 `npm run test:e2e` 均全部通过；端到端下载的 HLS 输出文件均经 ffmpeg 解码校验（包含视频与音频）。
- `tests/fixtures/` 中的媒体样例由 ffmpeg-static 在开发期生成，仅用于离线测试；它们不会被打进扩展发布包。重新生成样例需要安装开发依赖。

### 目录结构

```text
shizhen/
├─ manifest.json
├─ background.js / content.js / page-hook.js
├─ offscreen.html / offscreen.js
├─ sidepanel.html / sidepanel.css / sidepanel.js
├─ lib/
│  ├─ hls.js / media.js / utils.js / transmux.js / mp4-remux.js / ts-timeline.js
│  └─ vendor/mux.min.js + mux.js.LICENSE
├─ assets/icons/                     # 16 / 32 / 48 / 128 / 256 PNG 图标
├─ docs/screenshots/                 # README 与验收截图
├─ tests/
│  ├─ unit/                          # Node 单元测试（含 ts-timeline、mp4-remux）
│  ├─ integration/                   # 真实样例 + ffmpeg 解码与快进定位验证
│  ├─ fixtures/                      # 真实 MP4 / WebM / M4A / HLS / DASH 样例
│  ├─ local-server.mjs               # 本地测试站点与带 Range/延迟的静态服务
│  ├─ make-fixtures.mjs              # 样例生成脚本
│  └─ e2e.mjs                        # 真实浏览器端到端验证
├─ scripts/
│  ├─ make_icons.py                  # 图标生成脚本（Pillow）
│  └─ package.mjs                    # 本地打包脚本（输出到已忽略的 release/）
├─ README.md / LICENSE / THIRD_PARTY_NOTICES.md
├─ package.json / package-lock.json
└─ .gitignore
```

---

## 参与贡献

欢迎提交 Issue 与 Pull Request！

- **反馈问题**：请尽量附上浏览器版本、扩展版本、复现步骤以及现象截图；若涉及特定 HLS 流，可开启右上角 `Debug` 模式导出清单结构/分片类型信息（**注意在公开 Issue 中移除包含个人令牌或敏感签名的 URL 参数**）。
- **提交 PR**：
  1. Fork 本仓库并从 `main` 创建特性分支；
  2. 保持零构建与纯 ES Module 风格，不引入不必要的运行时依赖；
  3. 提交前确保 `npm test` 全部通过；若改动了后台嗅探、UI、下载流程或转封装链路，请一并运行 `npm run test:e2e` 并补充相应测试；
  4. 本项目不接受绕过 DRM、反爬验证或针对特定商业站点破解逻辑的 PR。

## 路线图（可选）

- DASH（`.mpd`）SegmentTemplate / BaseURL 下载与音视频轨合并；
- 直播 HLS 的限时录制；
- HLS 独立音频轨与字幕轨选择；
- 下载历史（跨会话）、并行分片加速与断点续传；
- 浏览器内设置页（默认保存目录、清晰度偏好、体积提醒）。

## 许可

本项目代码采用 [MIT License](LICENSE)。随包引入的 `mux.js` 使用 Apache-2.0，其许可全文见 [lib/vendor/mux.js.LICENSE](lib/vendor/mux.js.LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

请仅在你拥有相应权利或获得授权的前提下下载受版权保护的媒体，并遵守目标网站的服务条款与当地法律。
