# 第三方组件声明 / Third-party notices

“拾帧 · 网页视频下载”的扩展源码采用 MIT License（见 [LICENSE](LICENSE)）。下列第三方组件适用于各自许可证；本项目不声称对其拥有版权。

## 随扩展一起分发（运行时）

### mux.js 6.3.0

- 用途：在浏览器本地把 MPEG-TS 分片转封装为 fMP4/MP4 分片（HLS 下载流程）。
- 文件：`lib/vendor/mux.min.js`（官方 `dist/mux.min.js` 构建，未做修改）。
- 许可证：Apache License 2.0。
- 许可全文随附于：`lib/vendor/mux.js.LICENSE`（来自 mux.js 包的 LICENSE 文件）。
- 项目主页：<https://github.com/videojs/mux.js>
- 版权归 Video.js / Brightcove 及其贡献者所有。

Apache-2.0 要求保留版权、许可与声明；本项目保留了原始许可文件。`mux.min.js` 内部可能包含其上游第三方声明（如存在，以该文件头部与 `mux.js.LICENSE` 为准）。

## 仅用于开发、测试或生成样例（不随扩展发布包分发）

以下组件在 `package.json` 的 `devDependencies` 中声明，只用于测试、生成样例或重新打包；扩展运行时不加载它们，`release/` 中也不包含 `node_modules`。

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| `hls.js` | 1.7.5 | Apache-2.0 | 在端到端测试页面中真实播放 HLS，触发 MSE 与网络嗅探 |
| `mux.js`（npm 包） | 6.3.0 | Apache-2.0 | 集成测试与从官方 dist 提取 `lib/vendor/mux.min.js` 的来源 |
| `playwright-core` | 1.66.0 | Apache-2.0 | 启动本机 Edge/Chromium 做端到端测试 |
| `ffmpeg-static` | 5.3.0 | GPL-3.0-or-later（具体以该包及其 ffmpeg 构建所附许可为准） | 仅在开发期生成 `tests/fixtures` 的测试媒体、验证输出能解码；不进入发布包 |
| `adm-zip` | 0.5.16 | MIT | `scripts/package.mjs` 生成与回读校验发布 zip |

图标由本项目脚本（Pillow）原创绘制；界面使用系统字体，不附带字体文件。

## 参考与致谢

- HLS 规范：RFC 8216（HTTP Live Streaming）与 Apple 的 HLS 作者规范，用于解析、AES-128 IV 约定与可下载性判断。
- mux.js、hls.js、Video.js 社区的开源工作。
- 测试媒体使用 FFmpeg 的 `testsrc2` / `sine` 合成器生成，不含任何真实站点内容。
