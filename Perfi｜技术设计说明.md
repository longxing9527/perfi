# Perfi · 会议智能督办 —— 技术设计说明

> 文档定位：描述 Perfi 当前代码库（v0.1.0）的真实技术架构、模块设计、数据模型、接口契约、异步与并发机制、AI 子系统实现、安全设计与部署形态。所有设计细节均对照源码核实，可用于技术评审、二次开发、代码走读和架构教学。
>
> 文档体系分工：
> - `README.md`：软件包是什么、怎么安装部署和配置使用；
> - `Perfi｜AI会议智能督办产品规划.md`：产品愿景、路线图与原始规划；
> - `Perfi｜业务逻辑说明.md`：纯业务规则（谁来做、按什么业务规则流转）；
> - **本文档（`Perfi｜技术设计说明.md`）**：业务规则如何用技术手段实现。

---

## 目录

1. [设计目标与核心架构原则](#一设计目标与核心架构原则)
2. [技术栈与运行时基线](#二技术栈与运行时基线)
3. [总体架构与进程/线程模型](#三总体架构与进程线程模型)
4. [HTTP 服务、路由与接口契约设计](#四http-服务路由与接口契约设计)
5. [数据库设计与迁移机制](#五数据库设计与迁移机制)
6. [持久化任务队列与异步 Worker 设计](#六持久化任务队列与异步-worker-设计)
7. [语音转写与说话人分离子系统](#七语音转写与说话人分离子系统)
8. [声纹注册、匹配与隐私保护设计](#八声纹注册匹配与隐私保护设计)
9. [文本模型适配层与防幻觉工程设计](#九文本模型适配层与防幻觉工程设计)
10. [AI 辅助验收子系统](#十ai-辅助验收子系统)
11. [提醒调度与通知发件箱模式（Outbox）](#十一提醒调度与通知发件箱模式outbox)
12. [安全与密钥管理体系](#十二安全与密钥管理体系)
13. [前端工程设计](#十三前端工程设计)
14. [部署拓扑、打包与配置管理](#十四部署拓扑打包与配置管理)
15. [备份、校验与恢复设计](#十五备份校验与恢复设计)
16. [测试与质量保障体系](#十六测试与质量保障体系)
17. [已知限制与未来扩展方向](#十七已知限制与未来扩展方向)

---

## 一、设计目标与核心架构原则

Perfi 的定位是**面向单组织/单部门内部署的 AI 增强业务系统**，其技术架构围绕以下 6 条原则展开：

1. **单体低运维（Single-binary-like Monolith）**：单个 Node 进程同时提供 REST API、静态前端资源、后台任务 Worker 与提醒调度器；数据库内嵌 SQLite，不需要独立数据库进程、缓存中间件（Redis）或消息队列（RabbitMQ/Kafka）。
2. **AI 能力可插拔（Provider Abstraction）**：文本大模型、语音转写、声纹与说话人分离三类外部 AI 能力全部抽象为接口（`server/src/providers/`），业务 Service 只依赖接口而不绑定具体厂商；测试环境可无缝替换为 Mock / 占位实现。
3. **CPU 密集推理不阻塞主线程**：神经网络声纹与说话人分离推理放在 `worker_threads` 独立线程中执行；传统 ASR 通过 `child_process.spawn` 子进程执行，保证 HTTP 主事件循环响应灵敏。
4. **AI 不信任原则（Trust-but-Verify / Programmatic Guardrails）**：大模型输出必须经过程序级严格校验（JSON 结构容错解析、引文原文子串定位、验收标准逐字一致校验、证据可定位强校验），程序代码拥有对 AI 结论的最终否决权。
5. **数据主权与本地可控**：音频、附件、SQLite 数据库全部保存在本地数据目录 `data/`；密码哈希与敏感字段加密存储；声纹必须显式授权才能建档。
6. **状态可恢复、操作可审计**：后台任务与通知发件箱均持久化在 SQLite 中，进程崩溃重启后可自动恢复执行；关键业务动作写入 `item_events` 事件流与 `audit_log` 审计日志。

---

## 二、技术栈与运行时基线

### 2.1 语言与编译配置

- **开发语言**：全栈 TypeScript `5.9`（前端 SFC `<script setup lang="ts">`、后端 `.ts`、测试 `.test.ts`），Node.js 直接通过类型擦除运行源码测试（`node --test`），构建产物为标准 ESM JavaScript。
- **`tsconfig.base.json` 关键编译选项**：
  - `target: ES2023`、`module: NodeNext`、`moduleResolution: NodeNext`（严格 ESM 模块规范）；
  - `strict: true`、`verbatimModuleSyntax: true`、`erasableSyntaxOnly: true`（禁用枚举/装饰器等非纯擦除语法，保证 Node 直接跑 `.ts` 源码兼容）；
  - `allowImportingTsExtensions: true` + `rewriteRelativeImportExtensions: true`：源码 import 写 `.ts` 后缀，`tsc` 输出 `dist/` 时自动重写为 `.js`，使开发期源码运行与编译后运行路径完全一致；
  - `sourceMap: true`（后端生成 `.js.map` 便于堆栈定位）。

### 2.2 运行时与依赖清单

| 类别 | 技术选型 | 版本 | 设计理由 / 说明 |
|---|---|---|---|
| 运行时 | Node.js（要求 ≥ 22.13，推荐 24 LTS） | 本机 v22.23.4 / Docker Node 24 | 22.13 起内置 `node:sqlite` 无需实验开关 |
| Web 服务 | 内置 `node:http`（`http.createServer`） | 内置 | 不依赖 Express/Koa，减少中间件黑盒与依赖面 |
| 数据库 | 内置 `node:sqlite`（`DatabaseSync`） | 内置（29 张表） | 同步调用模型天然契合单写者事务，无连接池开销与异步竞态 |
| 后端依赖 | `busboy` | `^1.6.0` | 流式解析 `multipart/form-data` 上传，带文件大小/数量硬限制 |
| 后端依赖 | `fflate` | `^0.8.2` | 纯 JS 实现：① 解包 `.docx` 提取 XML 文本；② 生成/校验备份 zip 归档 |
| 后端依赖 | `unpdf` | `^1.0.0` | 提取 PDF 文字（内嵌 PDF.js，无需外部命令） |
| 后端依赖 | `nodemailer` | `^7.0.0` | SMTP 邮件发送与连接测试 |
| 后端依赖 | `sherpa-onnx-node` | `2.0.4`（精确） | 官方 Node 原生绑定（C++ ONNX Runtime），内含说话人分离与声纹提取器 |
| 原生平台包 | `sherpa-onnx-darwin-arm64` 等平台包 | `2.0.4` | 随 npm 平台分发，打包进应用包，用户无需单独装 sherpa CLI |
| 外部命令 | `whisper-cli`（whisper.cpp） | 用户自备 | 本地 ASR 子进程，当前配置模型 `ggml-small-q5_1.bin` |
| 外部命令 | `ffmpeg` | 离线安装包内置 `runtime/ffmpeg`（源码/镜像部署自行安装） | 非标准音频（M4A/AAC/OGG/OPUS/FLAC/WMA/AMR/WebM/MP4 音轨及压缩 WAV）解码与 16kHz 单声道重采样 |
| 前端框架 | `vue` | `^3.5.0` | 组合式 API + `<script setup>` |
| 前端路由 | `vue-router` | `^4.5.0` | History 路由模式，由后端 `serveStatic` 回退支持 |
| 前端构建 | `vite` + `@vitejs/plugin-vue` + `vue-tsc` | `^7.0.0` / `^2.2.0` | 产出带内容 hash 的纯静态资源到 `web/dist`（生产 sourcemap 关闭） |
| 外部大模型 | OpenAI 兼容 HTTP 接口 | 任意兼容实现 | 当前实例接 `DeepSeek-V4.1-Flash`（`/chat/completions`） |

> **后端生产依赖合计仅 5 个 npm 包**（`busboy`、`fflate`、`unpdf`、`nodemailer`、`sherpa-onnx-node`）。无 Express、无 ORM（SQL 直接写在 Service 中）、无 Redis 客户端。

---

## 三、总体架构与进程/线程模型

### 3.1 部署与调用架构图

```mermaid
flowchart TB
    subgraph Browser["浏览器"]
        Vue["Vue 3 SPA（web/dist 静态产物）"]
    end

    subgraph NodeProc["Node.js 主进程（端口 8787）"]
        HTTP["node:http 服务器 + 自研 Router"]
        Auth["会话解析与权限守卫（access.ts）"]
        Svc["业务 Service 层<br/>meetings / materials / extraction / items / acceptance / voice / reminders / notifications"]
        DB[("SQLite（node:sqlite）<br/>data/perfi.db · 29 张表")]
        WorkerTimer["内置 Worker 定时器<br/>jobPollMs=1000ms / schedulerPollMs=15000ms"]
        Outbox["通知派发器 Outbox"]
        SherpaW["sherpa Worker 线程<br/>pyannote 分段 + 3D-Speaker 声纹 + 聚类"]
        Disk[("本地磁盘 data/uploads/")]
    end

    subgraph External["外部进程与服务"]
        FFmpeg["ffmpeg 子进程"]
        Whisper["whisper-cli 子进程"]
        LLM["OpenAI 兼容大模型服务<br/>/chat/completions"]
        SMTP["SMTP 邮件服务器"]
        Hook["外部 Webhook 接收端"]
    end

    Vue -->|"HTTP / JSON + Cookie"| HTTP
    HTTP --> Auth --> Svc
    Svc --> DB
    Svc --> Disk
    WorkerTimer --> Svc
    Svc --> Outbox
    Outbox --> SMTP
    Outbox --> Hook
    WorkerTimer --> SherpaW
    WorkerTimer --> Whisper
    Whisper --> FFmpeg
    Svc --> LLM
```

### 3.2 线程与子进程拓扑

| 执行体 | 运行内容 | 阻塞风险与隔离措施 |
|---|---|---|
| **Node 主线程** | HTTP 请求解析、权限校验、Service 业务逻辑、同步 SQLite 读写（`DatabaseSync`）、定时器调度 | `node:sqlite` 是同步调用，单次查询在毫秒级；本地库单次锁定开销小。绝不在主线程跑 ONNX 推理或等待 `whisper-cli`（子进程异步等待事件回调） |
| **sherpa Worker 线程** | pyannote 分割推理、CAM++ 声纹向量计算、聚类（CPU 密集，C++ 层执行） | 通过 `worker_threads.Worker` 隔离；单次推理 RPC 默认超时 `600000ms`（10 分钟）；**空闲 60 秒自动销毁释放内存与模型权重**，下次请求再按需拉起；原生线程数 `numThreads` 默认 4（限制在 1–8 之间） |
| **外部子进程** | `whisper-cli`（转写）、`ffmpeg`（音频解码重采样） | `spawn` 启动独立进程，超时定时器触发 `child.kill('SIGKILL')` 强杀；stderr 仅保留末尾 2000 字节滚动缓冲（防长录音日志撑大内存） |
| **网络 IO** | OpenAI HTTP 请求、SMTP、Webhook | 全部异步 Promise + `AbortSignal.timeout` 超时控制 |

### 3.3 代码目录职责映射

```text
server/src/
├── main.ts                 # 入口：loadConfig → Core → createApp().listen() → 优雅停机
├── config.ts               # AppConfig 解析（PERFI_* 环境变量 + overrides）与目录初始化
├── core.ts                 # 依赖组装根：Db / SecretBox / Settings / 各 Service / Worker
├── cli.ts                  # 离线命令行：backup / verify / restore 备份恢复工具
├── app.ts                  # HTTP 路由注册（74 条路由）、Cookie 会话解析、全局错误映射、静态托管
├── db/
│   ├── schema.ts           # 29 张表 DDL、索引、SCHEMA_VERSION
│   └── database.ts         # Db 封装：PRAGMA、嵌套事务（BEGIN IMMEDIATE + SAVEPOINT）、迁移
├── lib/
│   ├── http.ts             # Router、busboy 上传解析、sendJson/sendFile(Range)、safeJoin、serveStatic
│   ├── crypto.ts           # scrypt 密码哈希、SecretBox（AES-256-GCM）、主密钥加载
│   ├── audio.ts            # WAV 解析/编码、ffmpeg 转 16kHz 单声道、采样裁剪
│   ├── docparse.ts         # TXT / DOCX（fflate 解 XML）/ PDF（unpdf）文本提取
│   ├── errors.ts           # AppError（HTTP 状态码+业务 code）与 ProviderError（错误分类+重试性）
│   ├── ids.ts              # 带业务前缀随机 ID（如 m_xxx, job_xxx）
│   └── time.ts             # ISO 时间、时区日期换算（dateInTz/diffDays）
├── services/               # 业务逻辑层（依赖 Core，不直接操作 HTTP 对象）
│   ├── access.ts           # 会议/事项访问控制与三级可见性判定（full / public / none）
│   ├── directory.ts        # 初始化、登录、用户/团队管理、会话签发
│   ├── meetings.ts         # 会议、议题、参会人、往期引用（含进度快照）、删除会议
│   ├── materials.ts        # 资料上传、片段编辑/改名/拆分、重试转写与提取、音频切片
│   ├── transcription.ts    # 转写任务调度与 Provider 选择、测试连接
│   ├── extraction.ts       # LLM 候选提取、分块与引文防幻觉校验、候选合并/忽略、发布后重核查
│   ├── items.ts            # 候选发布（幂等）、事项生命周期（延期/改派/撤销/重开/复核）、公开摘要与反馈
│   ├── acceptance.ts       # AI 验收证据构建、结果严格校验、重试与转人工
│   ├── voice.ts            # 声纹同意、登记质检、模板加密保存、参会人声纹匹配、撤销
│   ├── reminders.ts        # 定时催办规则计算（临期/到期/逾期分级）
│   ├── notifications.ts    # Outbox 入队（去重）、渠道发送（inapp/email/webhook）、重试与取消
│   ├── jobs.ts             # background_jobs 持久化任务队列原语
│   ├── worker.ts           # 双 setInterval 调度循环、任务执行分发与异常重试、崩溃恢复
│   ├── settings.ts         # 系统参数读写、默认值合并、密钥加密解密、公开视图脱敏
│   └── rows.ts             # 数据库行 TypeScript 类型声明
└── providers/              # AI 外部能力适配层（接口 + 多实现）
    ├── text/               # types.ts / index.ts / openai.ts / mock.ts
    ├── transcription/      # types.ts / index.ts / localWhisper.ts / externalApi.ts / placeholder.ts
    └── voice/              # types.ts / index.ts / defaults.ts / sherpa.ts / placeholder.ts
```

---

## 四、HTTP 服务、路由与接口契约设计

### 4.1 路由与上下文

- 自研 `Router` 类将路径模式（如 `/api/meetings/:id`）编译为正则 `^/api/meetings/([^/]+)$`，提取命名参数 `ctx.params.id` 并做 `decodeURIComponent`；支持 `GET / POST / PUT / PATCH / DELETE`，当前注册 **74 条路由**。
- 每个请求构造 `Ctx`：`{ req, res, params, query, path, method, user?, cookies, setCookie }`。
- Cookie 序列化默认追加 `HttpOnly; SameSite=Lax; Path=/`，会话 Cookie 名为 `perfi_session`，`maxAge` 对应会话有效期（默认 7 天）。

### 4.2 认证与权限执行点

- `app.ts` 在请求进入业务 handler 前统一从 Cookie（或兼容的 Bearer 头，用于脚本测试）解析会话 token → 计算 SHA-256 查 `sessions` 表 → 检查 `expires_at` 和 `users.active` 是否有效 → 注入 `ctx.user`。
- 受保护路由显式调用：
  - `requireAuth(ctx)`：必须登录，否则抛 401；
  - `requireAdmin(ctx)`：`isAdmin === true`，否则抛 403；
  - Service 内部调用 `requireMeetingAccess(user, meetingId, { organizerOnly })`、`canViewItemFull` 等领域权限函数，实现**对象级权限（BOLA/IDOR 防护）**：知道 ID 也不代表能操作。
- CSRF 缓解：会话 Cookie 为 `SameSite=Lax`，跨站 POST 请求不携带 Cookie；接口请求体采用 JSON（`readJson`）或显式 multipart 表单，且系统不返回任何 CORS 跨域许可头（仅同源可读写）。

### 4.3 统一响应与错误码规范

- 成功：`sendJson(res, status, payload)`，固定响应头 `Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 失败：全局捕获 `AppError`，统一输出结构：
  ```json
  { "error": { "code": "stale_state", "message": "事项状态已变化，请刷新后重试", "details": null } }
  ```
  非 `AppError` 的未预期异常记录服务端日志后返回 500（不向客户端泄漏堆栈与内部路径细节）。

| HTTP 状态 | 典型 `code` | 触发场景 |
|---|---|---|
| 400 | `bad_request` | 字段缺失/格式错误、密码不足 8 位、JSON 解析失败、空白片段文字 |
| 400 | `consent_required` | 声纹登记未显式勾选同意说明 |
| 401 | `unauthorized` | 未登录、会话过期或账号已停用 |
| 403 | `forbidden` | 非组织者执行会议管理、非负责人提交验收、非完整权限下载附件 |
| 404 | `not_found` | 会议/事项/片段不存在、接口路径不存在 |
| 409 | `conflict` / `already_reviewed` / `invalid_state` | 已发布或已撤销事项重复操作、重复审核反馈、非法状态迁移 |
| 409 | `stale_state` | 乐观并发冲突：复核时当前状态或最新提交 ID 与预期不一致（防旧页面覆盖新状态） |
| 409 | `pending_exists` | 同一事项已有未处理的延期申请 |
| 413 | `payload_too_large` | JSON 超 2MB、上传文件超单文件限制（默认 100MB 资料 / 20MB 附件）或超总大小限制 |
| 502 / 500 | `provider_error`（映射后） | 外部模型或转写引擎返回不可恢复错误 |

### 4.4 上传、下载与静态资源

- **JSON 请求体** `readJson`：累计字节数，默认超过 `2MB` 立即中止并抛 `payload_too_large`。
- **文件上传** `readMultipart`：基于 busboy 流式接收，限制 `fileSize`（单文件）、`files`（默认 10）、`fields`（50）、单字段大小 1MB，并单独累计 `total` 总字节数；文件名经 `sanitizeFilename` 清洗（剥离目录路径、过滤控制字符与 `<>:"/\|?*` 等危险字符、限长 180 字）。
- **文件下载** `sendFile`：
  - 路径防穿越：`safeJoin(baseDir, relPath)` 校验解析后的绝对路径必须以 `baseDir + path.sep` 开头；
  - 支持 HTTP `Range: bytes=start-end`（含后缀区间 `bytes=-500`），返回 `206 Partial Content` 与 `Content-Range`；非法区间返回 `416`；
  - 权限保护：下载资料/证据前均经过权限检查（如附件下载要求 `canViewItemFull`），默认 `Cache-Control: private, no-store`。
- **前端静态托管** `serveStatic`：
  - **每次请求实时从磁盘读取**（因此更新 `web/dist` 后用户刷新浏览器即可拿到新版，无需重启后端进程）；
  - `index.html` 响应 `Cache-Control: no-cache`；带内容 hash 的 `.js/.css/.svg` 等资源响应 `Cache-Control: public, max-age=31536000, immutable`；
  - 找不到物理文件且路径不含扩展名时回退 `index.html`（支撑 Vue Router history 模式直接刷新子路由）；
  - 所有响应带 `X-Content-Type-Options: nosniff`。
- **健康检查端点**：`GET /api/setup/status`（返回系统是否已完成初始化，供前端路由判断进初始化页还是登录页，以及 Docker `HEALTHCHECK` 使用）。注意：**系统没有 `/api/health`**，外部探活建议请求 `/login` 或 `/api/setup/status`。

### 4.5 ProviderError 统一错误分类（驱动重试决策）

`ProviderError` 携带 `kind`、`status`、`retryable` 三个关键属性，让上层 Worker 无需解析错误字符串就能做重试决策：

| `kind` | 产生条件 | `retryable` | Worker 行为 |
|---|---|---|---|
| `config` | 未配置路径/BaseURL、二进制不存在或无法启动 | **false** | **立即判最终失败，不消耗剩余重试次数**（配置错误重试无意义） |
| `auth` | HTTP 401 / 403，API Key 错误 | 类型属性为 false | 提示检查密钥并记录错误（`worker.ts` 当前仅对 `kind='config'` 显式立即终止重试） |
| `timeout` | `AbortSignal.timeout` 超时、HTTP 408/504、whisper 超时 | true | 延迟后重试 |
| `network` | fetch 连接失败（DNS/拒连/断网） | true | 延迟后重试 |
| `rate_limit` | HTTP 429 限流 | true | 延迟后重试（配合 `run_after` 退避） |
| `server` | HTTP 5xx、子进程非零退出码 | true | 延迟后重试 |
| `http` | 其他 4xx | true/false 按场景 | 记录摘要（截断前 160 字符防超长） |
| `invalid_response` | 返回非 JSON、缺 `choices`、引文结构非法 | true | 重试（大模型采样偶发格式错误可通过重试恢复） |

---

## 五、数据库设计与迁移机制

### 5.1 连接与 PRAGMA 配置（`db/database.ts`）

每个 `Core` 实例持有唯一一个 `DatabaseSync` 连接，启动时按顺序执行：

| PRAGMA | 值 | 设计原因 |
|---|---|---|
| `foreign_keys` | `ON` | SQLite 默认关闭外键约束，必须显式开启，保证引用完整性在底层生效 |
| `journal_mode` | 默认 `WAL`，支持 `PERFI_DB_JOURNAL_MODE=DELETE` | WAL 提升读写并发；但数据库放在外置硬盘/U盘时，系统休眠或瞬断可能导致 mmap 映射的 `-shm` 索引无法换页而触发 `SIGBUS`（Bus error: 10）进程崩溃，切 `DELETE` 可彻底避免 |
| `synchronous` | `WAL` 时为 `NORMAL`；`DELETE` 时为 `FULL` | 非 WAL 模式使用 FULL 保证断电一致性 |
| `mmap_size` | `0` | 关闭数据库文件本身的内存映射，让磁盘读写通过普通 pread/pwrite 返回错误而非信号崩溃 |
| `busy_timeout` | `5000`（毫秒） | 遇到外部只读工具（如运维脚本查询库）短暂锁库时自动等待最多 5 秒 |

### 5.2 嵌套事务设计 `Db.tx(fn)`

业务代码大量使用 `this.core.db.tx(() => { ... })` 保证多表写入原子性。为支持 Service 之间互相嵌套调用 `tx` 而不出现「事务中再 BEGIN」报错，实现了基于深度的嵌套事务：

- 顶层（`depth === 0`）：执行 `BEGIN IMMEDIATE`（立即获取写锁，把锁冲突暴露在事务开始时而非提交时）→ 执行函数 → `COMMIT`（异常则 `ROLLBACK`）。
- 嵌套层（`depth > 0`）：使用 SQLite `SAVEPOINT sp_<depth>` → `RELEASE`（异常 `ROLLBACK TO sp_<depth>; RELEASE`），保证内层失败不会破坏外层已执行且独立有效的部分（或按调用方设计整体回滚）。
- `depth` 字段通过 `try...finally` 严格递减复位，杜绝异常后深度计数泄漏导致后续事务错误走 SAVEPOINT 分支。

### 5.3 Schema 版本与无损迁移

- Schema 元数据存于 `meta` 表（`key = 'schema_version'`，当前 `SCHEMA_VERSION = 4`）。
- 迁移策略（兼容全新安装与旧库升级）：
  1. 新库版本视为 `0`，直接执行完整 `SCHEMA_SQL`（`CREATE TABLE IF NOT EXISTS`）；
  2. **老库加列不能靠 `CREATE TABLE IF NOT EXISTS`**（它不会给已存在的表加列），因此代码里对新增列做了显式幂等迁移：先用 `PRAGMA table_info(表名)` 查出已有列名数组，若不含新列则执行 `ALTER TABLE ... ADD COLUMN`（例如 `transcript_segments` 在版本 2 新增的 `original_text TEXT` 原文保留列；版本 3 新增 `meeting_minutes` 表；版本 4 为 `meeting_series` 增加 `redhead_title / issue_dept / doc_no_prefix / default_attendees_note / leader_titles / series_prompt / default_template_id / is_preset` 等列、新增 `minutes_templates` 表，并为 `meeting_minutes` 增加 `template_id / doc_json / review_status / quality_json`），最后把 `meta.schema_version` 更新到最新版本；
  3. 服务启动时自动执行 `ensureMinutesPresets()`：幂等写入 8 个预置会议系列、10 个预置模板与 1 个通用兜底模板（母版 `.docx` 随 `server/assets/minutes-templates/` 分发，首次启动时写入 `minutes_templates.master_docx` BLOB）。

### 5.4 数据模型分组与索引（31 张表）

| 业务域 | 表名 | 核心职责与关键设计 |
|---|---|---|
| 系统与账号（4） | `meta` | Schema 版本号与全局元信息 |
| | `settings` | 按 section 存 JSON 配置（组织、文本模型、转写、邮件、Webhook、提醒、声纹参数、会议纪要提示词），敏感值加密后写入 |
| | `users` | 账号、姓名、邮箱、`password_hash`（scrypt）、`is_admin`、`active`（停用标记，软删除账号） |
| | `sessions` | 会话令牌 `token_hash`（SHA-256）、用户 ID、`expires_at` |
| 组织与会议（8） | `teams` / `team_members` | 团队与成员多对多关系 |
| | `meeting_series` | 周期性例会序列（固定系列下的多场会议）；v4 扩展红头名称、印发单位、文号前缀、默认出席范围、领导职务规范表、系列提示词、默认模板与 `is_preset` |
| | `meetings` | 会议标题、`started_at`、`team_id`、`series_id`、`organizer_id`（组织者核心字段） |
| | `meeting_participants` | 参会人名单，决定谁能访问会议、谁参与声纹匹配 |
| | `agenda_topics` | 会议议题列表 |
| | `meeting_minutes` | 每场会议的正式纪要：`template_id`、`doc_json`（段落流 MinutesDoc）、`review_status`（draft/confirmed）、`quality_json`（机器质检与 AI 复核报告）、`edited`、`version`、`content_json`（兼容 v3 旧数据）、`markdown`、`provider` 等 |
| | `minutes_templates` | 纪要模板：`series_id`、`spec_json`（结构规则）、`layout_json`（版式字体字号边距）、`prompt_text`（模板编写提示词）、`master_docx`（Word 母版 BLOB）、`master_meta_json`（红头/印发单位/文号前缀/骨架摘要）、`is_default / is_builtin / is_general / enabled` |
| 资料与转写（3） | `materials` | 上传文件元数据、`kind`（`audio`/`minutes`）、`stored_path`（相对路径）、`status`（processing/ready/retrying/failed）、`progress`、`engine`、错误信息 |
| | `transcript_segments` | 逐句片段：`seq`（序号）、`start_ms`/`end_ms`、`speaker_key`（聚类编号）、`speaker_label`、`assigned_user_id`（人工指定人）、`suggested_user_id`（声纹建议人）、`display_name`、`solo`（是否单人非重叠）、`text`、`original_text`（校对前首次原文） |
| | `extraction_runs` | 每次提取批次的运行记录（状态 pending/running/done/failed、尝试次数、Provider 与错误信息） |
| 候选与督办（9） | `candidates` | 草稿候选：`title`、`requirement`、`owner_user_id`、`owner_raw`/`owner_ambiguous`/`owner_note`/`owner_warning`、`due_date`、`acceptance_criteria`（JSON 数组）、`field_sources`（字段级出处）、`source_quotes`（原文引用）、`status`（draft/published/discarded）、`merged_into`、`published_item_id` |
| | `items` | 正式事项：标题、要求、`owner_id`、`organizer_id`、`reviewer_id`、`original_due_date`（原始承诺截止日）、`due_date`（当前截止日）、`acceptance_criteria`、状态、`public_summary`、`progress_confirmed_at`、`version`（版本号）、`cycle`（重开周期）、`reopen_count`、`blocked` 及 `close_reason` |
| | `item_events` | **只增不改**的事项事件流水（发布、进展、受阻、求助、延期、改派、提交、复核、重开等），支撑完整时间线追溯 |
| | `due_extension_requests` | 延期申请：`new_due_date`、理由、状态（pending/approved/rejected）、审批人与审批意见 |
| | `submissions` | 每次验收提交：`version`（递增）、`is_latest`（最新标记）、`status`（pending_acceptance/pending_review/accepted/returned/superseded/cancelled）、`is_late`（是否逾期提交）、`ai_result`、`ai_attempts` |
| | `submission_evidence` | 提交对应的证明材料元数据与提取出的文本（`text_content` 供 AI 核对定位） |
| | `item_feedback` | 参会人反馈：`content`、`suggested_summary`、审核状态（pending/approved/rejected）与审核人 |
| | `item_public_summaries` | 公开进度摘要版本表（`version` 递增、`summary`、`progress_confirmed_at`、`approved_by`） |
| | `meeting_item_refs` | 跨会引用关联表：会议 ID、事项 ID、关联摘要版本 `summary_id`、**进度快照文本 `summary_snapshot`**、`progress_confirmed_at` |
| 声纹与通知（5） | `voice_consents` | 用户授权同意记录（同意版本 `consent_version`、同意时间） |
| | `voice_enrollments` | 声纹登记批次会话（mode、状态、样本清单 JSON） |
| | `voiceprint_templates` | 生效声纹模板：引擎名 `engine`、`model_version`、**加密后的特征向量**、`status`（active/revoked） |
| | `notifications` | 站内通知消息（已落库的收件箱消息） |
| | `notification_outbox` | 通知发件箱（渠道、事件类型、去重键 `dedupe_key`、接收人、状态、尝试次数、`next_attempt_at`） |
| 后台与审计（2） | `background_jobs` | 持久化任务队列（type、payload、dedupe_key、status、attempts、run_after、locked_at） |
| | `audit_log` | 安全审计日志（操作者、动作 action、实体类型与 ID、详情 JSON、时间；系统动作记录为 `'ai'` 或 `null`） |

> 注：以上六个业务域括号内数量相加正好为 **4 + 8 + 3 + 9 + 5 + 2 = 31 张表**（其中 `teams` 与 `team_members` 合并在一行展示），与 `schema.ts` 中 `CREATE TABLE IF NOT EXISTS` 语句的实际数量一致。核心高频查询均已建复合索引：
> - `jobs_pending(status, run_after)`：Worker 每秒扫描待领任务走索引；
> - `outbox_pending(status, next_attempt_at)`：Outbox 到期派发扫描走索引；
> - `idx_items_owner(owner_id, status)`、`idx_items_organizer(organizer_id, status)`：工作台「我负责的/我督办的」快速查询；
> - `idx_candidates_meeting(meeting_id, status)`：会议草稿候选列表；
> - `idx_segments_material(material_id, seq)`、`idx_segments_meeting(meeting_id)`：按顺序拉取片段与说话人分组；
> - `meeting_participants(user_id)`：反查「我参加的会议」。

### 5.5 软删除与历史不可篡改设计

业务数据极谨慎物理删除：
- **事项事件 `item_events` 与审计日志 `audit_log` 从不更新或删除**，事项的任何变化都追加新事件，天然支持完整回放与追责。
- **提交版本 `submissions`**：负责人重交时旧版本标记 `is_latest=0`、`status='superseded'` 或 `returned`，从不删除，保证「第几版因为什么被退回」可复查。
- **公开摘要 `item_public_summaries`**：每次更新插入新版本行，`version` 递增。
- **用户与声纹**：用户通过 `active=0` 停用而非删行（保留历史任务引用）；声纹撤销将模板 `status='revoked'` 并清除特征密文（或按撤销逻辑停用删除），停止一切匹配。
- **仅纯草稿类数据支持物理级清理**：例如删除会议时，在无已发布事项的强约束前提下，级联清理本会议的草稿候选、转写片段和上传文件，其他会议产生的正式 `items` 与外部事项已提交的反馈绝不连带物理删除。

---

## 六、持久化任务队列与异步 Worker 设计

### 6.1 为什么不用 BullMQ / 内存队列？

若用内存队列（`setTimeout` / `Promise` 任务链），进程一崩溃或重启，正在排队的录音转写和提取任务就会丢失。因此 Perfi 直接在 SQLite 的 `background_jobs` 表上实现了一个极简但可靠的任务队列。

### 6.2 任务结构与状态流转

任务类型 `JobType` 只有三种：`'transcribe'`（语音转写）、`'extract'`（提取候选事项）、`'acceptance'`（AI 验收初审）。

```mermaid
stateDiagram-v2
    [*] --> pending: enqueue<br/>（支持 dedupeKey 去重与 delayMs 延迟）
    pending --> running: claimDue 乐观锁领取<br/>attempts + 1, 写 locked_at
    running --> done: 业务执行成功 markDone
    running --> pending: 可重试错误且次数未满<br/>run_after = now + delayMs
    running --> failed: attempts 达上限 / 配置类错误<br/>记录 last_error（截断500字）
    pending --> cancelled: 业务取消（如删除会议）<br/>记录取消原因
    running --> pending: 进程重启 recover()<br/>复位所有残留 running 任务
```

### 6.3 并发安全领取、去重与崩溃恢复

1. **幂等入队**：`jobs.enqueue(type, payload, { dedupeKey })` 若发现已有相同 `dedupe_key` 的任务（如 `extract:${runId}`），直接返回已存在的任务 ID，不重复插行；`background_jobs.dedupe_key` 上避免重复投递。
2. **乐观锁领取** `claimDue(limit = 5)`：
   - 先查询 `status = 'pending' AND run_after <= now` 按 `run_after ASC, created_at ASC` 取前 5 条；
   - 逐条执行 `UPDATE background_jobs SET status='running', attempts=attempts+1, locked_at=now WHERE id=? AND status='pending'`，检查 `changes > 0` 才确认抢到任务。即使未来有多个进程共享同一数据库文件，也不会有两个执行者同时领到同一任务。
3. **崩溃恢复** `recover()`：服务启动时 `Worker.start()` 第一件事就是 `UPDATE background_jobs SET status='pending', locked_at=NULL, run_after=now WHERE status='running'`——把上次进程崩溃/被 SIGKILL 时遗留在 `running` 状态的任务全部退回待执行池（这些任务在业务执行函数内部也是幂等的，重跑不会产生脏数据）。
4. **失败重试**：
   - 任务执行抛错后进入 `worker.ts` 的 `catch`：
     - 若 `error instanceof ProviderError && error.kind === 'config'`（配置错误），直接置最终 `failed`；
     - 否则若 `attempts >= max_attempts`，置 `failed` 并将对应业务对象标为 `failed`（如材料 `status='failed'` 并写入 `error_message`）；
     - 否则回到 `pending`，设置 `run_after = now + delayMs` 延迟后重新调度。默认延迟：转写/提取用 `PERFI_RETRY_DELAY_MS`（5000ms），验收用 `PERFI_ACCEPTANCE_RETRY_DELAY_MS`（15000ms）。
   - 默认最大尝试次数：转写 **3** 次、提取 **2** 次、AI 验收 **3** 次（均可通过 `PERFI_*_MAX_ATTEMPTS` 环境变量覆盖）。

### 6.4 Worker 循环与防重入

`Worker` 类维护两个独立的 `setInterval`（均调用 `.unref()`，防止定时器阻止进程正常退出）：

| 循环 | 默认间隔 | 执行内容 | 防重入机制 |
|---|---|---|---|
| 任务循环 `runJobsOnce` | `PERFI_JOB_POLL_MS`（1000ms） | 领取最多 5 个到期任务逐个 `await` 执行；每轮末尾调用 `notifications.dispatchPending()` 顺带派发通知发件箱 | 实例布尔锁 `jobsRunning`：上一轮还没跑完，下一次 tick 直接返回，**绝不重叠并发执行** |
| 调度循环 `runSchedulerOnce` | `PERFI_SCHEDULER_POLL_MS`（15000ms） | `reminders.tick()` 评估催办规则入队，并触发 `dispatchPending()` 派发催办通知 | 独立布尔锁 `schedulerRunning` |

- **执行特性**：同一时刻后台最多执行 **1 个业务任务**（串行消费队列），这保证了 CPU 不会被多个 whisper 或 sherpa 任务同时打满（单机轻量部署的最优解）。
- **测试模式**：环境变量 `PERFI_AUTO_WORKER=0` 关闭自动定时轮询，测试代码用 `drainJobs(maxRounds)` 主动同步排空到期任务，保证测试确定性和极快速度。

---

## 七、语音转写与说话人分离子系统

### 7.1 Provider 接口与选择策略

`server/src/providers/transcription/` 定义统一 `TranscribeProvider` 接口（输入音频路径/文件名/语言/进度回调 `onProgress`，输出片段数组 `RawTranscriptSegment[]`）：

- `LocalWhisperProvider`（`localWhisper.ts`）：本地 `whisper-cli` + 声纹引擎组合。
- `ExternalApiTranscribeProvider`（`externalApi.ts`）：调用兼容的云端转写 API（上传文件 multipart POST，获取带时间戳文本，可结合本地声纹引擎分人）。
- `PlaceholderTranscribeProvider`（`placeholder.ts`）：只做音频能量分段并输出占位文字，用于流程演示和无模型测试环境。
- **任务提交时绑定引擎**：创建转写任务时把当前引擎选择固化在任务上下文中，避免后台排队期间管理员改了设置导致同一次重试前后引擎不一致。

### 7.2 本地 Whisper + Sherpa 转写时序

```mermaid
sequenceDiagram
    participant W as 后台 Worker
    participant T as TranscriptionService
    participant F as ffmpeg
    participant C as whisper-cli 子进程
    participant V as SherpaVoiceEngine (Worker线程)
    participant DB as SQLite

    W->>T: runJob(job)
    T->>T: 更新资料状态 processing / 进度 5%
    T->>T: 创建临时目录 perfi-whisper-*
    T->>F: 解码/重采样为 16kHz 单声道 WAV（确保 wav 格式）
    F-->>T: audio.wav 路径
    T->>C: spawn('whisper-cli', ['-m', model, '-f', wav, '-l', 'zh', '-oj', '-of', prefix])
    Note over C: 超时预算 = providerTimeoutMs × 4<br/>（默认 30000×4=120s，长录音建议配 600000→40min）
    C-->>T: 生成 prefix.json 后退出码 0
    T->>T: 解析片段（兼容 offsets.from/to 毫秒 或 start/end 秒）<br/>过滤空文本片段；进度 70%
    T->>V: analyze(samples, sampleRate)
    V-->>T: 声纹聚类片段（speakerKey, startMs, endMs, solo）+ 各说话人聚合声纹
    T->>T: alignSpeakersByOverlap 最大重叠对齐<br/>（进度 80% → 写库 100%）
    T->>DB: 事务：清空本资料旧片段，插入新 transcript_segments，更新资料 status=ready
    T->>T: 清理临时目录（finally rm）
```

### 7.3 时间重叠对齐算法 `alignSpeakersByOverlap`

因为 Whisper 只输出文本时间区间（`startMs, endMs`），不知道是谁说的；sherpa 只输出说话人区间（`speakerKey, startMs, endMs, solo`），不知道文字内容。两者在 `alignSpeakersByOverlap` 函数中对齐：

- 对每个 ASR 文本片段，遍历所有 diarization 说话人区间，计算时间交集长度：
  $$\text{overlap} = \max\bigl(0,\ \min(\text{seg.endMs}, d.\text{endMs}) - \max(\text{seg.startMs}, d.\text{startMs})\bigr)$$
- 取 **overlap 最大且 $>0$** 的区间所属 `speakerKey` 赋给该文本片段，同时继承该区间的 `solo`（是否单人重叠）标志；若没有任何重叠区间，兜底分配 `'P1'`。
- 这种设计的优点是**解耦且鲁棒**：更换 ASR 引擎或说话人分离引擎都不影响彼此内部实现，只依赖时间戳做对齐。

### 7.4 Sherpa 说话人分离与声纹引擎内部实现（`providers/voice/sherpa.ts`）

- **Worker 封装方式**：Worker 代码是一段字符串常量 `WORKER_SCRIPT`，通过 `new Worker(WORKER_SCRIPT, { eval: true, workerData })` 启动。这样设计彻底避免了「开发源码路径 / `tsc` 编译后 `dist` 路径 / zip 安装包路径」三套环境下找不到 Worker 脚本文件的常见坑。Worker 内通过 `createRequire(workerData.requireBase)('sherpa-onnx-node')` 基于主程序入口解析原生模块，保证打包安装后也能正确加载 `.node` 二进制。
- **请求协议**：主线程与 Worker 通过 `postMessage({ id, op, ...payload })` 通信（`op` 支持 `'analyze'` / `'embed'` / `'probe'`），`pending: Map<number, PendingRequest>` 管理未决请求的 Promise resolve/reject 与超时定时器（默认超时 600s）。
- **内存回收**：每次请求完成调用 `scheduleIdle()`，若连续 **60 秒**无请求且 `pending.size === 0`，自动 `dispose()` 终止 Worker（释放模型占用的内存与原生线程）；Worker 意外退出时触发所有未完成请求失败回调，由上层任务重试机制兜底。
- **模型配置**：
  - 分割模型：pyannote segmentation 3.0（`sherpa-onnx-pyannote-segmentation-3-0/model.onnx`）；
  - 嵌入模型：3D-Speaker CAM++ 中文声纹模型（`3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`）；
  - 聚类阈值 `clusterThreshold` 默认 `0.6`，说话人数量 `numClusters` 默认 `-1`（自动估计人数，可手动指定人数提高准确度）。
- **音频预处理**：非 16kHz 输入在 Worker 内使用线性插值重采样到 16kHz。
- **`solo` 单人片段判定**：对每个说话人分段，累加它与其他说话人分段的时域重叠毫秒数 `overlap`；若 `overlap <= Math.max(400, durationMs * 0.35)`（即重叠不超过 0.4 秒且不超过该段时长 35%），判为 `solo = true`。该标志直接决定后续是否自动匹配真实姓名。
- **说话人级代表声纹生成**（比随机取一段更稳的算法）：
  1. 按 `speakerKey` 汇总该说话人的所有分段，优先选用 `solo=true` 的干净单人分段（若全都有重叠才退回全部）；
  2. 按时长从长到短排序，优先挑 **时长 ≥ 600ms 的前 3 段**（若凑不够 3 段长句则挑最长的 1 段）分别提取声纹向量；
  3. 将这几段声纹向量按时长加权平均（均值聚合），得到代表该说话人在本场会议里的高信噪比声纹向量。
- **默认引擎与回退策略**：
  - `DEFAULT_TRANSCRIPTION.local.diarizationEngine` 默认为 `'sherpa'`；
  - `createVoiceEngine` 在模型文件不存在或初始化异常时自动回退到占位 DSP 引擎保证主流程可用，并在管理接口 `settings.voiceEngine` 中返回 `{ configured, active, fallbackReason }` 告知管理员真实生效引擎及回退原因（不静默欺骗）；
  - 环境变量 `PERFI_VOICE_ENGINE=placeholder|sherpa` 可强制覆盖引擎选择（测试套件默认强制 `placeholder` 以秒级跑完）。

---

## 八、声纹注册、匹配与隐私保护设计

1. **授权前置**：`startEnrollment` 强制校验 `input.consent === true` 且数据库中已记录当前版本号的 `voice_consents` 记录；后端硬编码原则：邀请入会与手工标注姓名绝不自动触发声纹模板创建。
2. **录音质量门控 `checkSample`**：
   - 利用声纹引擎本身对每段样本跑分析：检测是否静音、是否削波爆音、是否只有一个说话人且无多人重叠；
   - 时长门控按模式区分：麦克风 3 段模式（`mic`）每段 `6000–20000ms`；文件上传模式（`upload`）为 `3000–180000ms`；历史本人片段模式（`history`）从历史转写片段中定位截取；
   - `mic` 模式提交（`submitEnrollment`）额外检查 3 段样本两两声纹余弦相似度均不低于 `consistencyThreshold`（默认 **0.75**），防止混入非本人声音。
3. **加密存储与引擎绑定**：
   - 声纹向量是生物特征敏感数据，入库前通过 `SecretBox.encryptBuffer` 使用 AES-256-GCM 加密，数据库中只存密文；记录生成模板时的 `engine` 与 `model_version`。
   - 声纹引擎切换到不同向量空间的实现（例如从占位 DSP 换到 sherpa-onnx）后，旧模板 `engineCompatible` 计算为 `false`，声纹页与管理接口提示需重新登记，绝不拿不兼容的向量硬算相似度。
4. **匹配流程（参会人白名单 + 三区间判定）**：
   - 只对**本会议参会人（`meeting_participants`）且拥有当前引擎 `active` 模板**的用户做比对，不在参会名单里的人即使声音再像也不匹配；
   - 利用 sherpa 提取出的说话人代表向量与候选人模板算余弦相似度：
     - 得分 $\ge$ `matchThreshold`（默认 **0.82**）：确定匹配，写入 `suggested_user_id` / 匹配状态；
     - 得分介于 `uncertainThreshold`（默认 **0.6**）与 0.82 之间：标记为**存疑建议**（仅展示「可能是谁」，等待人工确认）；
     - 得分 $< 0.6$：不匹配，保留编号。
   - 片段 `solo === false`（多人重叠）时不参与自动匹配；一旦组织者手工 `assigned_user_id` 指定或改名，以人工标注为最高优先级。

---

## 九、文本模型适配层与防幻觉工程设计

### 9.1 文本模型接口与 OpenAI 客户端细节（`providers/text/openai.ts`）

- 接口定义在 `types.ts`：业务系统通过 `TextProvider` 调用文本提取（`extract`）、验收核对（`verify`）、摘要生成（`summarize`）等高层语义方法，而不是让业务代码自己拼 prompt。Mock 实现 `mock.ts` 实现同一接口供离线确定性测试。
- `OpenAICompatibleTextProvider` HTTP 请求实现：
  - URL 拼接：若 `baseUrl` 去掉末尾斜杠后已以 `/chat/completions` 结尾则直接使用，否则自动追加 `/chat/completions`；
  - 请求头：`Content-Type: application/json`、`Authorization: Bearer ${apiKey}`；
  - 采样参数：默认 `temperature: 0`（强确定性，减少同样输入每次提取结果飘忽不定）、`max_tokens: 2000`；
  - 超时：`AbortSignal.timeout(timeoutMs)`（`timeoutMs` 来自 `providerTimeoutMs`，用户已将运行实例设为 600000ms）；
  - 非 2xx 响应按状态码精确映射为 `ProviderError`（见 4.5 节），读取原始响应前 160 字符作为诊断信息防止超长报错刷屏。

### 9.2 模型输出的容错 JSON 解析

大模型经常在 JSON 外面包一层 Markdown 代码块（```` ```json ... ``` ````）或在前后加一句解释性寒暄。`extractJsonObject(content)` 的处理顺序：
1. 正则匹配并剥离整体 Markdown 代码围栏；
2. 定位字符串中**第一个 `{` 和最后一个 `}`**，截取该子串（自动丢弃首尾多余的解释文字）；
3. `JSON.parse` 解析，失败则抛 `ProviderError('invalid_response', ...)`，交由后台任务队列按策略重试。

### 9.3 提取管线：分块、引文溯源与防幻觉（`extraction.ts`）

这是 Perfi 保证「AI 说的每句话都有出处」的核心算法管线：

1. **按字符预算装箱分块（`buildChunks`）**：
   - 常量 `CHUNK_CHARS = 1800`（每块约 1800 字符），避免超长会议一次性塞爆上下文窗口或超过 `max_tokens`；
   - 以片段为单位累积装箱，累计长度超过 1800 就另起一块；单个超长片段（>1800 字）按长度二次切分；每个分片附带 `id`、`seq`、`startMs/endMs`、说话人标签/姓名等元数据。
2. **强制原文引文校验（`validQuotesFor`）——防幻觉核心**：
   - 模型返回的每条候选必须附带 `source_quotes`（含 `quote` 文本、`segmentSeq` 片段序号）；
   - 程序对每条引文做「**子串定位验证**」：引文去空白后长度须 $\ge 2$；优先在 `segmentSeq` 指定的片段文本中检查 `text.includes(quote)`；找不到则在本次输入的全部真实片段里搜索；仍找不到则做**归一化匹配**（`normalizeKey` 去除标点/空白等干扰后比对）；
   - 定位成功后才生成可信 `StoredSourceQuote`（截断到 300 字、按 `(quote, segmentId)` 去重，并回填真实数据库 `segmentId` 和 `segmentSeq`）；
   - **一票否决**：如果一条候选经过所有降级匹配后 `quotes.length === 0`（找不到任何一句原文支撑），代码直接执行 `continue` **丢弃该候选**——从根上杜绝「模型脑补出一条会上根本没人提过的工作任务」进入候选池。
3. **字段级来源标记 `field_sources` 与人工补全提示**：
   - 每个关键字段（`title`、`requirement`、`owner`、`due_date`、`acceptance_criteria`）都在 `field_sources` 里记录其 `origin`：`original`（原文直接提及）、`ai`（模型推断/补全）或 `manual`（人工修改），并记录对应的引文与片段序号，前端「核对并发布」弹窗可据此向组织者展示哪些字段是 AI 推出来的；
   - **负责人匹配兜底**：模型给的负责人姓名若在系统成员表里找不到精确匹配，则保留原始姓名 `owner_raw`，设提示 `owner_note = '原文提到的“X”未匹配到系统成员，请手动指定负责人'`，绝不随便拉一个名字相近的人顶上；
   - **缺失字段不瞎编**：模型没提取到明确截止时间或验收标准时，程序显式将字段 `origin` 标为 `'ai'` 并写入提示 `'缺少截止时间，请手动填写'` / `'缺少验收标准，请手动补齐'`，引导组织者在发布前补齐。
4. **候选去重与合并**：
   - 新提取结果会与当前会议已有的 `draft` / `published` 状态候选做相似度/标题键比对，减少重复生成；
   - 支持组织者手工「合并」（被合并项 `status='discarded'`、`merged_into` 指向目标候选 ID）与「忽略」（`status='discarded'`）。
5. **片段校对后的草稿负责人自动重核查（`recheckDraftCandidatesAfterSegmentChange`）**：
   - 触发时机：组织者对片段执行「改名（指定成员）」或「拆分」后，由 `materials.ts` 调用；
   - 只处理 `status='draft'` 的候选，且该候选**尚未人工指定负责人**（`owner_user_id` 为空、`owner_ambiguous=0`、`field_sources.owner.origin !== 'manual'`）；
   - 如果候选的来源引用片段与被修改的片段有关联，并且被修改后的片段已经由组织者标定了 `assigned_user_id`，系统将该成员设为候选的建议负责人，但**同时强制写入警告提示**：
     `owner_warning = "根据更正后的发言人姓名推断负责人为 X，请核对后确认"`，并将 `field_sources.owner` 标记为 `origin: 'ai'`；
   - **已发布的候选与正式事项完全不在处理范围内**，杜绝改发言人名字悄悄篡改已派发任务的责任人。

### 9.4 候选发布的原子性与幂等（`items.ts: publishCandidate`）

发布动作在一个 `db.tx` 事务内完成，并做三重防重保护：
1. 进入方法先查候选：若已是 `status === 'published'` 且 `published_item_id` 存在，直接返回 `{ itemId, idempotent: true }`（不报错、不重复建任务）；
2. 事务内插入 `items`（生成新 ID、记录 `source_meeting_id`、`source_candidate_id`、`original_due_date = due_date`、冻结 `acceptance_criteria`）、插入初始公开摘要版本（`item_public_summaries` 版本 1）、插入 `item_events` 事件流水；
3. 执行条件更新：`UPDATE candidates SET status='published', published_item_id=?, published_at=?, ... WHERE id=? AND status='draft'`，借助受影响行数与事务锁防止并发双写；事务提交后通过 Outbox 发送负责人通知与可选邮件。

---

### 9.5 正式会议纪要与模板体系（v4 新增）

正式纪要不再使用“占位符字符串替换”，而是采用**统一段落流模型 + 模板结构规则 + Word 母版壳**的管线，核心模块：

| 模块 | 文件 | 职责 |
|---|---|---|
| 段落流模型 | `server/src/lib/minutes-doc.ts` | 定义 `MinutesDoc` / `MinutesBlock`（`kind` 为 `redhead/redheadMeta/docNo/title/subtitle/meta/lead/h1/speakerHead/item/paragraph/attendees/closingNote/imprint/table`）、模板结构规则 `MinutesTemplateSpec` 与版式 `MinutesLayoutSpec`；`sanitizeSpec/sanitizeLayout/sanitizeMinutesDoc` 做白名单清洗；`decorateBlocks` 由系统确定性生成 `一、`、`（一）`、`1.` 等序号；`docToMarkdown` 导出 Markdown；`legacyContentToDoc` 把 v3 `content_json` 兼容转为段落流 |
| Word 母版与渲染 | `server/src/lib/minutes-docx.ts` | `readTemplateSource` 支持 `.docx` 与 `.doc/.wps`（通过本机 LibreOffice `soffice` 转 `.docx`）；`analyzeMasterDocx` 解析母版段落字体/字号/边距与骨架；`renderMinutesDocx` 有母版时走 **母版壳 1:1 还原**（保留母版 `document.xml` 的红头艺术字/文本框、页眉页脚、`sectPr` 与样式表，原位替换旧文号与红头副行日期，仅替换正文），无母版时按版式代码生成公文排版；页脚自动保留/补全 PAGE 页码域 |
| 模板管理 | `server/src/services/minutes-templates.ts`、`minutes-presets.ts` | 模板/系列访问控制（预置系列全员可见、仅管理员可管理、不可删除；通用兜底模板仅管理员可编辑、不可删除；系列模板由系列创建者或管理员管理）；`resolveTemplateForMeeting` 按 **手动 templateId ＞ 系列默认模板（或系列首个启用模板）＞ 通用兜底 `tpl-general`** 解析；`ensureMinutesPresets` 幂等写入 8 系列 + 10 预置模板 + 1 通用模板，母版资产位于 `server/assets/minutes-templates/*.docx` |
| 生成与质检引擎 | `server/src/services/minutes-engine.ts`、`minutes.ts` | 离线规则 `buildRuleMinutesDoc` 按 `spec.groupMode`（`leader/leaderInline/unit/decisionThenLeader/taskListThenLeader/none`）生成段落流，并含“讲话整理稿”（无导语、`subtitle` 署名、自然段保留第一人称）与“会议认为/会议要求”审查会两种特殊分支；在线走 `generateWithAi`（初稿 + 一轮 AI 复核修订），AI 输出经 `normalizeAiBlocks` 白名单过滤、`refs` 片段序号校验、分工表责任人/期限/验收标准强制取服务端数据；`runQualityCheck` 机器质检覆盖结构缺失、未替换占位符 `{{}}`/`${}`（error）、“待定”/空责任人、口语赘词、否定语义反转、出席名单人名核验（warn）、第一人称、半角标点（info） |
| 样例提炼 | `server/src/services/minutes-template-extract.ts` | 上传/粘贴一篇新纪要样例，规则分析结构（红头、文号前缀、印发单位、分组方式、条目编号、小标题角色、出席名单样式、印发栏、骨架摘要）与母版；若开启在线文本模型再调用一次模型提炼模板名称/说明/结构摘要/编写提示词，失败时保留规则结果 |
| 预置与前端 | `minutes-presets.ts`、`web/src/views/TemplatesView.vue`、`web/src/components/MeetingMinutesCard.vue` | 预置系列内填样例中的领导职务规范表（纠正语音同音错字）；前端提供系列/模板管理工坊、样例提炼面板、模板选择下拉、A4 预览、修改稿上传入口与四步流程指引、质检问题定位、定稿/重新打开与下载导出 |

**四层提示词 + 代码锁定 Schema**：全局系统提示词（管理员可在「组织与系统设置 → 会议纪要生成与系统提示词」编辑或恢复默认）→ `specToStructureInstructions` 按模板结构规则生成硬性格式要求 → 模板 `prompt_text` → 系列 `series_prompt` → 末尾固定拼接 `buildLockedSchemaPrompt()`（JSON Schema 与防幻觉铁律，不可被模板覆盖）。

**生成状态与导出**：生成完成写 `meeting_minutes`（`status='ready'`、`review_status='draft'`、`doc_json`、`quality_json`、`template_id`，并清空 `revised_docx/revised_filename/revised_text`）；旧的 `PUT /api/meetings/:id/minutes` 在线编辑接口已移除，改为 `POST /api/meetings/:id/minutes/upload`（multipart 字段 `file`，仅组织者，10MB 上限）：.docx 原样存库，.doc/.wps 经 LibreOffice 转 docx，.txt 封装为 docx，同时提取纯文本生成段落预览并标 `edited=1`、重跑文本规则质检（跳过导语结构硬校验）、`review_status` 重置为 `draft`、`version+1` 并写审计 `minutes.uploaded_revision`。有上传稿时 `exportBuffer` 的 docx 导出直接返回 `revised_docx` 原字节；`confirm` 置 `confirmed`、`reopen` 回到 `draft`；草稿导出文件名带“（草稿）”，定稿导出正式文件名。文号默认留空待填（如 `〔2026〕  号`，年份按会议年份动态替换），印发/成文日期默认取会议日期，均可在下载后的本地修改稿中调整。

**接口**：`GET/POST/PUT/DELETE /api/series`；`GET/POST/PUT/DELETE /api/minutes-templates`、`POST /api/minutes-templates/extract`、`POST /api/minutes-templates/:id/master`；`GET /api/meetings/:id/minutes`、`POST /api/meetings/:id/minutes/generate`（`{templateId?, extraInstruction?, engine?}`）、`PUT /api/meetings/:id/minutes`（`{doc, confirm?}`）、`POST /api/meetings/:id/minutes/confirm|reopen`、`GET /api/meetings/:id/minutes/export?format=docx|md`；`PUT /api/admin/settings/minutes`（系统提示词、自动生成、AI 复核开关与恢复默认）。

---

## 十、AI 辅助验收子系统

`services/acceptance.ts` 的设计贯彻了一个核心思想：**大模型只是陪审团，校验代码才是法官。**

### 10.1 证据准备（`VerifyEvidenceDoc`）

- 收集本次提交的文字说明（`kind: 'text'`）与全部关联附件（`kind: 'file'`）：
  - `.txt` 直接读 UTF-8；`.docx` 用 `fflate` 解压读取 XML 节点文本；`.pdf` 用 `unpdf` 提取文本层；
  - 提取成功且非空 → `readable: true`；扫描图片型 PDF（无文字层）或损坏文件提取失败/为空 → `readable: false`。

### 10.2 验收结果的五重程序校验（`validateResult`）

模型返回 JSON 后，代码依次执行以下校验，**任何一关不过都会改变最终结果**：

1. **标准快照一致性校验（防模型篡改题目）**：
   - `raw.criteria` 必须是数组，且**长度必须严格等于提交时冻结的 `criteriaSnapshot.length`**；
   - 逐条检查 `raw.criteria[i].criterion.trim() === criteriaSnapshot[i].trim()`；少一条、多一条或擅自改写标准文字，直接抛 `ProviderError('invalid_response', ...)` 触发任务重试。
2. **不可读附件强制记疑点**：只要存在 `readable === false` 的附件，立即向 `doubts` 中加入 `附件无法读取：xxx`，并向 `validationNotes` 写入「存在不可读附件，强制转人工复核」。
3. **证据引文可定位校验（`locatable`）**：
   - 对模型给出的每一条证据 `ev.quote`，在合并的全部提交材料文本（文字说明 + 各附件提取文字）中查找原文子串；支持忽略横向空格/制表符数量的容错比对；
   - 找不到原文匹配的证据引用被**直接剔除**，并向该条标准添加疑点：`验收证据引用无法在材料中定位：「...」`。
4. **`met=true` 必须有证据支撑**：
   - 如果模型判某条标准 `met = true`，但经过程序定位后 `locatedEvidence.length === 0`（没有一条站得住脚的原文证据），程序**强制把 `met` 改写为 `false`** 并追加疑点「缺少可定位的证据支持」；`met=false` 且无疑点的补充默认疑点「未满足」。
5. **最终放行决定（双重否决权）**：
   $$\text{decision} = \begin{cases} \text{'pass'} & \text{iff } \text{raw.decision}=\text{'pass'} \land \forall i\ (c_i.\text{met}=\text{true} \land |c_i.\text{evidence}|>0) \land |\text{uniqueDoubts}|=0 \\ \text{'review'} & \text{otherwise} \end{cases}$$
   只要存在哪怕 1 条疑点或 1 条标准缺证据，最终结论强制为 `'review'`。

### 10.3 结果落库、状态联动与服务中断兜底

- `runAcceptance` 在一个事务中执行乐观条件更新（仅当提交仍是 `is_latest = 1` 且 `status = 'pending_acceptance'` 时才更新，防止旧版本验收结果覆盖负责人刚交的新版本）：
  - `decision = 'pass'`：提交 `status='accepted'`、`decided_by='ai'`；事项 `status='done'`、`close_reason='ai_accepted'`；通知负责人已自动办结。
  - `decision = 'review'`：提交 `status='pending_review'`、写入完整 `ai_result`（含逐条标准 met/evidence/doubts 与总结）；事项 `status='pending_review'`；提醒复核人处理。
- **重试与降级容错**：若模型调用抛 `ProviderError`（网络超时、500 等），捕获后将 `ai_attempts + 1` 并在 `ai_result` 写入 `status: 'retrying'` 与错误摘要（前端页面会显示「正在重试第 N 次」），然后重新抛出由任务队列按 `acceptanceRetryDelayMs` 退避重排。当达到 `max_attempts` 仍失败时，写入 `model_version: 'unavailable'`、`decision: 'review'`，将事项转入 `pending_review`（待人工复核），**保证 AI 服务彻底宕机也不会把事项卡死在验收环节**。

---

## 十一、提醒调度与通知发件箱模式（Outbox）

### 11.1 Outbox 模式结构

业务事务中不直接发邮件/HTTP（外部 IO 慢且可能失败，会导致数据库事务长时间挂起甚至回滚丢数据），而是采用经典的**事务性发件箱模式（Transactional Outbox）**：

- **入队阶段（同步事务内）**：业务变更（如发布事项）提交时，同时往 `notification_outbox` 插入记录（`status='pending'`、`channel` 为 `inapp` / `email` / `webhook`、带 `dedupe_key` 去重）。
  - **站内信恒发**：`inapp` 渠道始终启用；只有开启邮件通知且接收人填了邮箱才生成 `email` 渠道记录。
- **派发阶段（异步 Worker）**：`dispatchPending()` 查询 `status='pending' AND next_attempt_at <= now`（走 `outbox_pending` 索引）的待发记录：
  - `inapp` → 写入 `notifications` 收件箱表并标记 outbox 为已发送；
  - `email` → 调用 `nodemailer`（SMTP 密码从密文解密，支持 SSL/STARTTLS 端口配置与超时设置），主题为 `[Perfi] <通知标题>`，正文为纯文本通知内容 + 链接（以 `PERFI_PUBLIC_URL` 为前缀，未配置则为相对路径）；
  - `webhook` → `fetch POST` JSON 载荷，超时 `webhook.timeoutMs`（默认 5000ms），自定义请求头：
    - `X-Perfi-Event: <事件类型>`、`X-Perfi-Event-Id: <发件箱记录ID>`、`User-Agent: Perfi-Webhook/0.1`；
    - 若配置了 Webhook Secret（加密存库），计算 HMAC-SHA256 写入签名头：
      `X-Perfi-Signature: sha256=<hex(hmac_sha256(secret, rawBody))>`，接收方可据此验真。
  - 非 2xx 响应抛出带状态码的错误（截断响应体前 200 字），进入失败重试：最多尝试 `max_attempts`（默认 3 次），按递增延迟设置 `next_attempt_at`，耗尽后记为 `failed`（管理端可查看与手动重试）。

### 11.2 催办提醒计算与去重键设计（`reminders.ts`）

`tick()` 按组织时区（`org.timezone`）取今天日期 `today`，只查询 `status = 'in_progress'` 的事项，计算 `daysLeft = diffDays(due_date, today)`：

- 临期提醒：`dueBeforeDays > 0` 且 `1 <= daysLeft <= dueBeforeDays` → 发负责人；
- 当天截止：`dueToday` 且 `daysLeft === 0` → 发负责人；
- 逾期询问 `overdueAsk` / 逾期升级 `overdueEscalate`：若 `overdueDays >= afterDays`，按 `repeatEveryDays` 计算周期桶 `bucket`（`repeatEveryDays > 0` 时每过 N 天换一个新桶，实现周期复催；为 0 时 `bucket=0` 只发一次）。

**防重与失效取消机制**：
- **去重标识**：`version` 参数携带周期标识 `c${item.cycle}:${item.due_date}` 并配合 `dedupeSuffix = b${bucket}` 生成 `dedupe_key`——同一执行周期（cycle）、同一截止日期、同一规则桶的通知只会入队一次；延期改变 `due_date` 或重开改变 `cycle` 后标识自然更新，开启新一轮提醒。
- **智能取消**：`notifications.cancelPendingReminders(itemId)` 在事项状态变化（提交验收、办结）、延期批准、负责人改派等事件发生时执行：
  ```sql
  UPDATE notification_outbox SET status='cancelled', last_error='事项状态已变化，暂停或停止催办'
  WHERE status='pending' AND item_id=? AND (event_type LIKE 'reminder_%' OR event_type = 'overdue_%')
  ```
  把那些「已经排进队列但还没发出去」的过时催办一键取消；改派时还会单独调用取消原负责人的待发通知。

---

## 十二、安全与密钥管理体系

### 12.1 密码与会话安全

- **密码哈希**：`scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })`，随机 16 字节盐，存储格式为自描述字符串 `scrypt$<salt_hex>$<hash_hex>`；校验时使用 `crypto.timingSafeEqual` 做**常量时间比较**，抵御时序侧信道攻击。密码最少 8 位。
- **会话令牌**：32 字节以上随机字符串作为原始 token 发给浏览器 Cookie，数据库 `sessions.token_hash` 只存 **SHA-256 摘要**（即使数据库文件泄露，攻击者也无法拿库里的哈希直接登录）。会话默认有效期 7 天（`PERFI_SESSION_TTL_DAYS`），过期自动拒绝。

### 12.2 主密钥与 `SecretBox` 信封加密（`lib/crypto.ts`）

- **主密钥文件**：默认 `data/master.secret`（可通过 `PERFI_MASTER_KEY_PATH` 指定其他路径）。首次启动若不存在，生成 **32 字节随机数**（AES-256 密钥），以 hex 编码写入文件并立即执行 `chmod 0o600`（仅文件属主可读写）。读取时兼容 hex 或 base64 格式，非 32 字节报错拒绝启动。
- **加密格式**：`SecretBox` 使用 **AES-256-GCM**（认证加密，自带完整性校验防篡改），每次加密生成全新 12 字节随机 IV，输出格式：
  ```text
  v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>
  ```
  带 `v1:` 版本前缀，方便未来密钥轮换与算法升级。`encryptBuffer/decryptBuffer` 在字符串与二进制 Buffer 间桥接，使声纹向量等二进制结构也能加密落库。
- **应用范围**：文本模型 API Key（`apiKeyEnc`）、SMTP 密码（`passwordEnc`）、Webhook 密钥（`secretEnc`）、声纹特征向量全部走 `SecretBox` 加密；`settings.publicSettings()` 对外输出设置时只返回脱敏/是否有值标记，绝不把解密后的密钥回传给前端页面。

### 12.3 文件与输入安全

- **路径穿越防护**：`safeJoin` 校验所有相对路径解析结果不逃出基准目录；`serveStatic` 同样校验文件绝对路径前缀必须在 `webDir` 内；上传文件名经过 `path.basename` 与正则清洗。
- **注入防护**：所有 SQLite 查询使用参数化占位符 `?`（`db.get(sql, ...params)`），不存在字符串拼接用户输入生成 SQL 的写法（仅内部常量枚举如 `journal_mode` 经过白名单校验后才拼入 PRAGMA）。

---

## 十三、前端工程设计

- **架构**：纯客户端 SPA（Vue 3 + vue-router），无 SSR，构建产物完全静态，可由任意静态服务器或 Perfi 自身的 `serveStatic` 托管。
- **目录结构**（`web/src/`）：
  - `main.ts`：挂载应用与路由；
  - `App.vue`：整体布局骨架（左侧品牌 Logo `Perfi · 会议智能督办` / `让每次会议都闭环`、导航菜单、用户信息与退出、全局消息 Toast 容器）；
  - `store.ts`：轻量级 `reactive` 全局认证状态（当前用户、初始化状态、登录/登出/拉取个人信息方法），未引入 Pinia 以减少依赖；
  - `api.ts`：统一 `fetch` 封装（自动带同源 Cookie、`Content-Type` 处理、遇到 `error.code` 抛出带中文提示的 Error、401 统一跳登录页）；
  - `router.ts`：路由表与前置守卫（未初始化 → `/setup`；未登录 → `/login`；非管理员访问 `/admin` 拦截），并在路由切换时更新面包屑/页面标题；
  - `styles.css`：全局 CSS 自定义属性（主题色、边框、背景、圆角）与组件类（`.card`、`.btn-primary`、`.btn-danger`、`.tag-*`、`.banner-*`、`.form-grid`、`.input` 等），自带响应式断点适配移动端窄屏（侧边栏折叠为顶部横排导航）；
  - `views/`（9 个页面）与 `components/`（1 个核心弹窗组件）：

| 视图文件 | 业务页面职责 |
|---|---|
| `SetupView.vue` | 首次使用初始化：设置组织名、时区、管理员账号密码 |
| `LoginView.vue` | 登录页（展示 `Perfi · 会议智能督办` / `让每次会议都闭环`） |
| `DashboardView.vue` | 工作台首页（首屏「让每次会议都闭环」，我负责的/待我复核的/我督办的统计与列表） |
| `MeetingsView.vue` | 会议列表、新建会议弹窗、行内删除会议按钮（组织者可见） |
| `MeetingDetailView.vue` | 会议详情核心页：议题/参会人、资料上传与重试/重新提取、转写片段校对（改名/批量标注/拆分/**编辑文字含原文恢复**）、候选事项核对、手工补项、跨会引用、已发布事项、删除会议 |
| `ItemDetailView.vue` | 督办事项详情：按 `detail.permissions` 渲染操作区（更新进展/受阻求助/延期/提交验收 vs 复核办结/退回/改派/重开）、时间线、提交版本与 AI 验收结果展示；区分完整视图与公开摘要视图 |
| `VoiceprintView.vue` | 我的声纹：授权说明与同意勾选、三种登记模式（麦克风/上传/历史片段）引导、当前声纹模板信息与引擎兼容性提示 |
| `AdminView.vue` | 组织与系统设置：用户管理、组织信息、文本模型配置与测试、转写与声纹引擎配置（展示当前真实生效引擎和回退原因）、SMTP 与测试连接、Webhook、提醒规则与声纹阈值配置、通知发件箱失败重试 |
| `ProfileView.vue` | 个人资料（姓名、邮箱、密码修改等） |
| `components/PublishReview.vue` | 「发布前核对」弹窗：编辑标题/要求/负责人/时限/验收标准（增删多条）/复核人/公开摘要，支持「仅保存草稿」或「确认发布并派发」 |

- **权限渲染契约**：前端不自行猜权限，而是消费后端在 `getItemDetail` 中计算的 `permissions` 对象（`canOrganize`、`canUpdateProgress`、`canSubmit`、`canReview`、`canReassign`、`canRevoke`、`canReopen` 等）与片段上的 `editable` 布尔值，保证 UI 可点按钮与后端鉴权 100% 一致。

---

## 十四、部署拓扑、打包与配置管理

### 14.1 三种部署/运行形态

| 形态 | 入口与启动方式 | 目录与存储 | 适用场景 |
|---|---|---|---|
| **源码开发模式** | `npm run dev:server`（直接跑 TS 源码）+ `npm run dev:web`（Vite 开发服务器端口 `5173`，`vite.config.ts` 将 `/api` 代理到 `127.0.0.1:8787`） | 项目根目录 `data/` | 日常二次开发，前后端分离热更新 |
| **本地电脑应用包（macOS / Windows / Linux）** | `npm run package` 产出 `perfi-0.1.0.zip` / `.tar.gz`（输出在 `dist-package/`）。解压后 macOS 双击 **`start.command`** 或执行 `./start.sh`，Windows 双击 `start.bat` | 包内 `data/`（含 `perfi.db`、`uploads/`、`backups/`、`master.secret`）、`config.env`、`models/README.txt` | 本机演示、部门内单机部署、无外网环境 |
| **Docker / Docker Compose** | 根目录 `Dockerfile`（多阶段构建）+ `docker-compose.yml` | 容器内非 root `node` 用户运行，挂载卷 `/data`，监听 `0.0.0.0:8787` | 服务器标准化容器部署 |

### 14.2 应用包启动脚本（`start.sh` / `start.command`）工程细节

打包脚本 `scripts/package.mjs` 动态生成启动脚本，解决了 macOS 双击运行时的几个典型痛点：

1. **配置文件自动加载**：若同目录存在 `config.env`，先去除 `\r`（防 Windows 换行符污染变量值）写入临时文件，`set -a` 自动 export 所有键值对后 source，用完即删。
2. **Node 版本与路径自查找**：macOS 双击 `.command` 时图形界面 `PATH` 不包含 Homebrew 或 nvm，因此脚本依次探测 `command -v node`、`/opt/homebrew/bin/node`、`/usr/local/bin/node`、`~/.nvm`、`~/.volta`、`~/.fnm`、`~/.workbuddy-ai/...` 等路径，并通过 `-p process.versions.node` 校验 **主版本 ≥23 或 22.13+**，找不到合格 Node 时给出明确中文指引并暂停窗口。
3. **环境变量默认值**：`PERFI_HOST`（默认 `127.0.0.1`）、`PERFI_PORT`（默认 `8787`）、`PERFI_DATA_DIR`（默认 `$PWD/data`）、`PERFI_WEB_DIR` 指向包内 `web/dist`。
4. **异常崩溃自动拉起（近期加固）**：用 `while true` 包裹 `"$NODE_BIN" server/dist/main.js`：正常退出码 `0` 或 Ctrl+C `130` 直接退出；收到信号类致命退出（退出码 $\ge 128$，如外置盘导致的 Bus error `138`）最多自动重启 **3 次**（每次间隔 3 秒），仍失败才提示退出码并暂停窗口。

### 14.3 打包防误删与平台兼容

- **运行库防覆盖硬护栏**：`scripts/package.mjs` 在清理目标目录 `dist-package/perfi-0.1.0` 前会检查目录内是否存在 `data/perfi.db`，存在则拒绝覆盖（防止重新打包时清空正在运行的正式数据），确需覆盖须显式设置 `PERFI_PACKAGE_OVERWRITE_LIVE=1`。
- **原生依赖随包分发**：打包时用 `npm install --omit=dev` 生成生产 `node_modules`（包含 `sherpa-onnx-node` 及其平台原生库），因此应用包体积约 11.5 MB（zip），解压即可直接加载 sherpa 原生库，不需要现场联网 `npm install`。
- **Unix 执行权限保留**：打 zip 时显式保留文件 Unix mode，避免解压后 `start.sh` / `start.command` 丢失 `+x` 可执行权限。
- **模型权重不随包分发**：whisper 模型（约 181MB~574MB）与 sherpa 模型（pyannote ~几 MB + 3D-Speaker ~28MB）因体积与许可证原因不进应用包，包内提供 `models/README.txt`（含下载地址、推荐路径与许可记录表），应用启动时按设置页/环境配置的绝对路径读取本机模型。

### 14.4 Docker 镜像设计（`Dockerfile`）

- **构建阶段（`node:24-bookworm-slim`）**：`npm ci` 安装依赖 → `npm run build` 生成 `server/dist` 与 `web/dist`。
- **运行阶段（`node:24-bookworm-slim`）**：
  - 环境变量预置 `PERFI_HOST=0.0.0.0`、`PERFI_PORT=8787`、`PERFI_DATA_DIR=/data`、`PERFI_WEB_DIR=/app/web/dist`；
  - apt 仅安装 `ffmpeg`（非 WAV 音频解码必需）和 `ca-certificates`（HTTPS 模型调用/邮件/Webhook 证书链必需）；
  - 仅执行 `npm ci --omit=dev` 安装生产依赖；
  - 以非特权 `node` 用户运行，`VOLUME ["/data"]` 持久化全部数据；
  - 内置容器健康检查：`HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:8787/api/setup/status')..."`。

### 14.5 配置项汇总

所有运行参数通过 `PERFI_*` 环境变量注入（应用包内放 `config.env` 自动加载，也可直接在后台设置页修改业务参数，后台设置持久化于 `settings` 表且优先级对应业务项）。核心键包括：
`PERFI_HOST`、`PERFI_PORT`、`PERFI_DATA_DIR`、`PERFI_WEB_DIR`、`PERFI_MASTER_KEY_PATH`、`PERFI_PUBLIC_URL`、`PERFI_SESSION_TTL_DAYS`、`PERFI_MAX_UPLOAD_MB`、`PERFI_MAX_EVIDENCE_MB`、`PERFI_PROVIDER_TIMEOUT_MS`（本地 whisper 实际超时 = 该值 × 4）、`PERFI_JOB_POLL_MS`、`PERFI_SCHEDULER_POLL_MS`、`PERFI_RETRY_DELAY_MS`、`PERFI_ACCEPTANCE_RETRY_DELAY_MS`、三个 `*_MAX_ATTEMPTS`、`PERFI_AUTO_WORKER`、`PERFI_FFMPEG_PATH`、`PERFI_VOICE_ENGINE`（强制指定 `sherpa`/`placeholder`）、`PERFI_DB_JOURNAL_MODE`（外置盘建议 `DELETE`）、`PERFI_TMP_DIR`。

---

## 十五、备份、校验与恢复设计

命令行入口 `server/src/cli.ts` 提供三个子命令（`npm run backup` / `npm run verify-backup` / `npm run restore`，支持参数 `--data-dir`、`--out`、`--key`）：

1. **备份（`backup`）**：
   - 将数据库与上传附件打包为 `.zip`（使用 `fflate`），压缩包内包含：
     - 数据库快照文件；
     - 所有上传的附件原文件（保持相对路径）；
     - **`manifest.json` 清单文件**：记录备份格式版本 `format`、`schemaVersion`（数据库 schema 版本）、附件清单 `uploads`、各核心业务表的行数统计 `counts`、一致性检查计数 `checks`（待执行任务数 `pendingJobs`、待发送通知数 `pendingOutbox`、失败通知数 `failedOutbox`、有效声纹模板数 `activeVoiceTemplates`）、数据库文件 SHA-256 校验和 `dbSha256`、是否包含主密钥 `includesMasterKey`；
   - `--key` 参数控制是否把 `master.secret` 一并打入归档（`includesMasterKey`）。**若归档不含主密钥而跨机恢复到新机器，原加密数据（API Key、声纹向量等）无法解密，因此跨机恢复时务必连同主密钥一起保管。**
2. **校验（`verify`）**——不只是看压缩包能不能打开：
   - 解包读取 `manifest.json`，校验 `format` 格式版本合法；
   - 重新计算数据库文件的 SHA-256 与 `manifest.dbSha256` 比对，检测归档是否损坏；
   - 把数据库解压到独立临时目录（`perfi-verify-*`），用 SQLite 打开实际查询：校验库内 `schema_version` 与清单一致，并重新统计各表行数、`checks` 计数（待执行任务、待发通知、有效声纹数）与 `manifest` 中的数值一一比对；
   - 核对归档内附件路径与 `manifest.uploads` 清单一致，输出结构化 `{ ok, errors, warnings }`。
3. **恢复（`restore`）**：
   - 恢复前同样执行校验与文件安全检查，避免将损坏或路径非法的归档写回运行目录；恢复过程覆盖目标数据目录中的数据库与附件（按参数决定是否恢复主密钥），使系统回到备份时点状态。

---

## 十六、测试与质量保障体系

### 16.1 三层质量门禁

| 命令 | 作用 | 覆盖内容 |
|---|---|---|
| `npm run typecheck` | 编译期静态检查（不产出文件） | `tsc -p server/tsconfig.json --noEmit` + `vue-tsc -p web/tsconfig.json --noEmit` 前端模板与类型检查 |
| `npm test` | 运行全量集成/单元测试 | `node --test --test-concurrency=1 tests/*.test.ts`（当前 **23 个顶层测试通过**，按文件组织） |
| `npm run build` | 验证生产构建可完成 | 后端 `tsc` 编译至 `server/dist` + 前端 Vite 构建至 `web/dist` |

### 16.2 测试隔离设计（为什么测试既快又稳？）

1. **环境变量隔离**：测试辅助 `tests/helpers.ts` 中默认强制 `PERFI_VOICE_ENGINE=placeholder`，避免常规功能测试去加载几百 MB 的 ONNX 模型拖慢速度；语音模型真实精度测试单独放在专项测试文件里按需加载。
2. **端口与目录隔离**：每个测试套件使用独立的临时数据目录（`os.tmpdir()` 下 `mkdtempSync`），端口使用系统随机分配的空闲端口（`port: 0`），测试结束 `close()` 关闭 HTTP 服务与 SQLite 连接并清理临时目录。
3. **同步时钟与 Worker 控制**：测试通过 `PERFI_AUTO_WORKER=0` 关闭定时器，调用 `drainJobs()` 确定性推进任务队列；`Core` 支持注入 `now()` 时钟函数，可在测试中「快进时间」验证逾期催办、会话过期、任务延迟重试逻辑。
4. **本地 Mock 外部服务**：针对 OpenAI API 与 Webhook 的测试，直接在测试进程内起一个临时的 `node:http` Mock 服务器，精确模拟 HTTP 401 鉴权失败、429 限流、500 服务器错误、超时、返回带 Markdown 代码块的 JSON、返回格式非法内容等异常分支——**不依赖任何真实外部网络即可测试所有容错路径**。
5. **串行执行**：`--test-concurrency=1` 防止不同测试文件对进程级环境变量（如 `process.env.PERFI_VOICE_ENGINE`）产生竞争。

### 16.3 测试文件覆盖矩阵

| 测试文件 | 主要覆盖的设计点 |
|---|---|
| `tests/phase1-core.test.ts` | 初始化与登录会话、角色权限矩阵（401/403/404）、会议与参会人、基础候选到事项流程 |
| `tests/phase1-openai.test.ts` | 本地 Mock HTTP 服务模拟 OpenAI 端点：鉴权头、JSON 代码围栏剥离、401/429/500/超时分类与重试 |
| `tests/phase2-audio-voice.test.ts` | 音频解码与上传、转写流程、声纹同意/登记/质检/比对与改名作用域隔离 |
| `tests/phase2-segment-edit.test.ts` | 片段文字编辑保留首次原文（`original_text`）、恢复原文、权限与边界校验、旧版本数据库加列迁移（`ALTER TABLE`） |
| `tests/phase2-sherpa-voice.test.ts` | sherpa 引擎集成、模型缺失回退与 `fallbackReason` 上报、引擎状态接口 |
| `tests/phase3-meeting-delete.test.ts` | 删除会议权限、已发布事项与进行中任务保护（409）、文件/片段/待发邮件/后台任务/通知的清理与外键安全 |
| `tests/phase3-refs-series.test.ts` | 周期性会议系列、往期事项引用权限与去重、进度快照一致性、反馈归属会议逻辑 |
| `tests/phase3-reminders-notify.test.ts` | 临期/到期/逾期提醒规则计算、时区边界、非进行中停催、延期/改派后待发催办取消、通知发件箱去重与重试 |
| `tests/phase4-backup-restore.test.ts` | 备份归档生成、SHA-256 与清单校验（损坏文件检出）、恢复到新目录后数据一致性验证 |
| `tests/phase5-minutes.test.ts` | 音频转写后自动生成通用模板纪要并导出真实 DOCX（含系统自动编号、质检报告、草稿文件名）；自定义段落流模板创建/指定生成/旧 PUT 接口 404/上传修改稿后导出原字节与权限校验/txt 兼容与重生成清空上传稿/定稿确认/重新打开；旧版 `content_json` 兼容；权限隔离、系统提示词编辑与恢复默认、OpenAI Mock 初稿+AI 复核与 `refs` 幻觉过滤、关闭 AI 复核只调用一次、关闭自动生成与级联删除 |
| `tests/phase6-series-templates.test.ts` | 8 个预置系列与 10+1 个预置模板种子、系列/模板 CRUD 与权限隔离、默认模板联动与校验、删除系列解绑；多模板选择优先级与通用兜底回落；母版壳 1:1 导出（页眉/样式等部件字节一致、旧文号与旧正文不残留、年份动态替换、印发日期取会议日期）；粘贴/上传 docx 样例提炼、上传母版、提炼后生成导出；机器质检命中占位符 error 与“待定” warn 并在修订后清零 |

---

## 十七、已知限制与未来扩展方向

### 17.1 当前架构的已知边界（诚实清单）

1. **单机单写者规模上限**：`node:sqlite` 同步驱动 + 单进程 Worker 串行消费队列，决定了它适合**几十到几百人规模的部门/企业内网单机部署**。不适合跨机房多实例共享同一个 SQLite 文件做水平扩容。
2. **任务并发度为 1**：`Worker.runJobsOnce` 每次领最多 5 个任务但用 `for` 循环逐个 `await` 串行执行，长录音转写期间排在后面的提取任务需要等待前一个转写完成（可用独立 worker 进程横向拆分，但当前未实现）。
3. **登录接口未内置限流/验证码**：`authenticate` 直接执行 scrypt 校验，无失败次数锁定。内网环境风险较低；若要暴露到公网，必须在前面挂 Nginx/Caddy 反代做 HTTPS 终止与请求限流，并配置 `PERFI_PUBLIC_URL=https://...`。
4. **HTTPS 下 Cookie 策略**：会话 Cookie 设置了 `HttpOnly` 与 `SameSite=Lax`，但未动态设置 `Secure` 标志（因为默认允许纯 HTTP 内网访问）；若启用 HTTPS 公网访问，建议在反代层追加或后续在代码里按 `PERFI_PUBLIC_URL` 协议自动加 `Secure`。
5. **Whisper 未启用热词提示参数**：当前 `whisper-cli` 调用未传 `--prompt` 初始提示词参数，且默认演示模型 `small-q5_1` 对专业术语和英文混说错字率偏高——目前系统通过「人工编辑片段文字 + 保留原文」在业务层兜底，后续可在 Provider 配置中增加热词 prompt 或默认换 `large-v3-turbo` 模型进一步降低错字率。
6. **无细粒度数据权限继承层级**：会议权限严格绑定「组织者 + 参会人」，事项权限严格绑定「负责人 + 组织者 + 复核人 + 关联会议公开级」。没有「上级领导自动查看下属所有督办事项」的全局视察角色（管理员也不天然拥有完整事项视图）。
7. **验收流为单层复核**：目前只有「AI 初审 → 指定复核人终审」一层人工节点，没有多级会签（如先安全员再审再分管领导批）工作流。
8. **跨平台原生库与模型架构匹配**：应用包内打包的是构建/打包机的平台原生库（例如 macOS arm64 的 `sherpa-onnx-darwin-arm64`）。将应用包拷到另一架构电脑（如 Windows x64 或 Linux x64）时，需在新机器上重新执行 `npm install --omit=dev` 安装对应平台原生二进制，或直接使用 Docker 镜像。
9. **模型权重许可证需按部署方核对**：sherpa-onnx 运行时与 3D-Speaker 模型为 Apache-2.0，pyannote segmentation 模型权重遵循其 HuggingFace 模型卡许可（pyannote 3.0 权重许可与商用条款需使用者自行确认），因此 Perfi 安装包默认不捆绑模型权重。

### 17.2 未来扩展的清晰切入点

得益于当前的模块化边界，以下扩展不需要推翻重构，只需在既定接口处增加实现：

| 扩展需求 | 技术切入点 |
|---|---|
| 更换/新增大模型（如通义、Claude、Gemini、本地 Ollama） | 实现 `providers/text/types.ts` 的 `TextProvider` 接口并在 `index.ts` 注册，后台设置页选模型类型即可 |
| 接入云端高精度 ASR（如火山引擎/阿里云听悟/Deepgram） | 实现 `providers/transcription/types.ts` 的 `TranscribeProvider`，直接输出带时间戳片段，`alignSpeakersByOverlap` 可继续复用做说话人对齐 |
| 提高转写准确度 | 在 `LocalWhisperProvider` 参数数组增加 `--prompt`（从组织名称、行业热词、参会人姓名自动生成初始提示词）并支持 `whisperModelPath` 指向 `ggml-large-v3-turbo` |
| 提升队列吞吐（转写与提取并行） | `worker.ts` 按 `job.type` 拆分为不同队列并发槽位，或对独立资源使用多 Worker 领取（底层 `claimDue` 的乐观锁 UPDATE 已支持多消费者安全领取） |
| 多复核节点/审批流 | 在 `items` 增加当前审批节点表与状态枚举，扩展 `items.ts` 的 `reviewSubmission` 状态机 |
| 全局领导驾驶舱只读视图 | 在 `access.ts` 新增一种访问级别（如 `supervisor` 只读视图），在 `itemAccessLevel` 中扩展判定 |

---

> 结语：Perfi 的技术设计没有把复杂性推给运维（不堆中间件），而是把复杂性收敛在**业务状态机、事务一致性、AI 输出的程序级校验**这三件事上。理解了本文的「Provider 适配层 + SQLite 持久化队列 + 引文/证据双重校验 + Outbox 发件箱」四大支柱，就掌握了整套系统的实现精髓。
