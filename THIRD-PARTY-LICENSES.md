# 第三方组件、版本与许可证清单

核对日期：2026-12-23（依据仓库 `package-lock.json` 与 `node_modules` 实际安装版本生成）。
版本升级或安装可选语音模型包后，请重新核对并更新本文件。

## 1. 随应用包分发的运行时依赖（`node_modules` 生产依赖）

| 组件 | 版本 | 许可证 | 用途 | 许可证文件 |
|---|---|---|---|---|
| [busboy](https://github.com/mscdex/busboy) | 1.6.0 | MIT（包内 `LICENSE`，版权 Brian White） | multipart 表单与文件上传解析 | `node_modules/busboy/LICENSE` |
| [streamsearch](https://github.com/mscdex/streamsearch) | 1.1.0 | MIT（包内 `LICENSE`，版权 Brian White） | busboy 的分隔符流式搜索依赖 | `node_modules/streamsearch/LICENSE` |
| [fflate](https://github.com/101arrowz/fflate) | 0.8.4 | MIT | DOCX（zip）解析、备份归档 zip 读写 | `node_modules/fflate/LICENSE` |
| [nodemailer](https://github.com/nodemailer/nodemailer) | 7.0.13 | MIT-0 | SMTP 邮件通知与连接测试 | `node_modules/nodemailer/LICENSE` |
| [unpdf](https://github.com/unjs/unpdf) | 1.9.1 | MIT；其 `dist/pdfjs.mjs` 内嵌 PDF.js 构建（[pdfjs-dist](https://github.com/mozilla/pdf.js)，Apache-2.0） | 从 PDF 验收材料中提取文字 | `node_modules/unpdf/LICENSE`、`node_modules/unpdf/dist/pdfjs.mjs` |
| [sherpa-onnx-node](https://github.com/k2-fsa/sherpa-onnx) | 2.0.4 | Apache-2.0（包内未附 LICENSE 文件，以仓库 LICENSE 为准） | 说话人分离与声纹嵌入的 Node.js 原生绑定（默认声纹引擎） | https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE |
| sherpa-onnx-darwin-arm64（按平台安装的预编译原生库，含 ONNX Runtime） | 2.0.4 | Apache-2.0（sherpa-onnx；ONNX Runtime 为 MIT） | 提供 `sherpa-onnx.node`、`libsherpa-onnx-c-api.dylib`、`libonnxruntime.dylib`；其他平台由 npm optionalDependencies 自动安装对应包 | 同上；ONNX Runtime：https://github.com/microsoft/onnxruntime/blob/main/LICENSE |

说明：`unpdf` 的 npm 包不声明任何外部运行时依赖（`dependencies` 为空），PDF 解析代码已打入其 `dist/pdfjs.mjs`（约 1.7 MB）。发布前如需再分发 `pdfjs-dist` 的完整许可证文本，可从 https://github.com/mozilla/pdf.js 获取 Apache-2.0 许可证与 NOTICE 信息。

## 2. 打包进前端静态资源（`web/dist/assets/*.js`）的库

前端由 Vite 构建为单个 JS/CSS 产物，下列 MIT 许可库的运行时代码被编译进该产物（不再以原包形式分发）：

| 组件 | 版本 | 许可证 |
|---|---|---|
| [vue](https://github.com/vuejs/core) | 3.5.48 | MIT |
| @vue/runtime-core / @vue/runtime-dom / @vue/reactivity / @vue/shared | 3.5.48 | MIT |
| [vue-router](https://github.com/vuejs/router) | 4.6.5 | MIT |
| @vue/devtools-api（vue-router 依赖） | 6.6.4 | MIT |

编译型依赖（如 `@vue/compiler-core`、`@vue/compiler-dom`、`@vue/compiler-sfc`）仅用于构建阶段，不随产物分发。

## 3. 运行时平台与外部组件（非 npm 分发）

| 组件 | 版本/来源 | 许可证 | 分发方式 |
|---|---|---|---|
| [Node.js](https://nodejs.org) | 24.x（本机 v24.13.0；Docker 镜像 `node:24-bookworm-slim`） | MIT（Node.js 及其内置依赖的许可证见官方 `LICENSE`） | 普通电脑需用户自行安装；Docker 基础镜像提供 |
| `node:sqlite`（内置 SQLite） | 随 Node 24 提供 | SQLite 为 Public Domain；`node:sqlite` 模块随 Node.js | 随 Node.js 提供，无需单独安装数据库 |
| [ffmpeg](https://ffmpeg.org) | 用户自行安装或 Docker 镜像内由 Debian `ffmpeg` 软件包安装（未锁定版本） | 取决于所安装构建（通常含 LGPL/GPL 组件，详见所装版本 `ffmpeg -L`） | 不随应用包分发；仅用于 M4A/WebM 等非 WAV 音频解码，WAV/MP3 解析为项目自实现代码 |
| 浏览器内置 API（MediaRecorder / getUserMedia / Web Audio） | 用户浏览器提供 | 随浏览器 | 仅用于“我的声纹 → 麦克风 3 段短句”录制，不随项目分发 |

## 4. 可选语音模型包与适配器（不随应用包或镜像分发）

规划中建议的语音识别与说话人分组件**不会**在构建或安装时自动下载，需管理员按 `models/README.txt` 自行准备并记录版本与许可证：

| 组件 | 状态 | 上游许可证（以实际下载版本为准） | 说明 |
|---|---|---|---|
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) | 已提供适配器（`server/src/providers/transcription/localWhisper.ts`），需自行安装二进制与 GGML 模型 | 代码 MIT；模型权重随所选模型卡（如 OpenAI Whisper 系列等）核对 | 通过 `LocalWhisperProvider` 调用 `whisper-cli/cli -oj` 并解析 JSON；未安装模型时使用占位 DSP 引擎 |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | 已接入并设为默认（`server/src/providers/voice/sherpa.ts`，运行时 `sherpa-onnx-node` 随应用安装）；需自行下载两个模型文件 | 代码 Apache-2.0；说话人分割模型（pyannote segmentation 3.0）与声纹嵌入模型（3D-Speaker CAM++ 中文，Apache-2.0）权重许可以实际下载版本为准 | 通过 worker 线程执行 pyannote 分割 + 3D-Speaker 声纹嵌入；模型缺失时自动回退占位引擎并在界面提示 |
| 占位 DSP 引擎（本项目自实现） | 仅用于测试/低配回退，无需模型 | 同项目代码 | 仅做能量分段、频谱聚类与声纹向量比对；sherpa 模型不可用时自动回退并提示；转写结果为占位文字 |

安装可选模型后，请把以下信息补充到 `models/README.txt` 并同步更新本表：模型名称、版本/文件哈希、来源 URL、许可证名称、安装日期与机器。

## 5. 仅用于开发、构建与测试的工具（不随应用包/镜像运行时分发）

这些包位于 `devDependencies`，应用包通过 `npm ci --omit=dev` 排除；Docker 运行时阶段同样只安装生产依赖。

| 组件 | 版本 | 许可证 |
|---|---|---|
| vite | 7.3.8 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| vue-tsc | 2.2.12 | MIT |
| @vitejs/plugin-vue | 6.1.2 | MIT |
| @types/node / @types/busboy / @types/nodemailer | 24.19.5 / 1.5.5 / 7.0.12 | MIT |
| 其余开发依赖（@vue/compiler-*、esbuild、rollup 等） | 见 `package-lock.json` | 各自 `node_modules/<包>/LICENSE` |

## 6. 核对方法与更新

- 查看实际生产依赖树：`npm ls --omit=dev --all`；或按 `package-lock.json` 中未标记 `dev` 的条目核对版本。
- 许可证文本：各包目录下的 `LICENSE` / `LICENSE.md`；生产依赖随应用包一并分发，可在 `dist-package/perfi-<version>/node_modules/` 下查阅。
- 升级依赖前请重新执行：`npm ci` → `npm run typecheck` → `npm test` → `npm run package`，并更新本清单的版本号与核对日期。
- 本清单不改变各上游组件的许可条款；项目自有代码的版权与授权由项目方另行确定。
