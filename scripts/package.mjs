#!/usr/bin/env node
/**
 * Build a self-contained desktop-app folder + archives for ordinary computers.
 * Usage: npm run package [-- --skip-build] [-- --no-archive]
 *
 * Output: dist-package/perfi-<version>/ with compiled server, built web, production node_modules,
 * launch scripts (start.sh / start.command / start.bat), docs and optional voice model notes.
 * Node.js 22.13+ is still required on the target computer (Perfi uses the built-in node:sqlite,
 * which is available without a flag since Node 22.13 / 23.4; Node 24 LTS recommended).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = String(pkg.version ?? '0.0.0');
const flags = new Set(process.argv.slice(2));
const skipBuild = flags.has('--skip-build');
const noArchive = flags.has('--no-archive');

function run(cmd, cmdArgs, cwd, label) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  if (res.error) throw new Error(`${label}失败：${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label}失败（退出码 ${res.status}）`);
}

function copyIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
  return true;
}

function walkFiles(rootDir, rel = '') {
  const out = [];
  for (const ent of fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFiles(rootDir, r));
    else if (ent.isFile()) out.push(r);
  }
  return out;
}

const stageRoot = path.join(root, 'dist-package');
const appName = `perfi-${version}`;
const appDir = path.join(stageRoot, appName);

console.log(`Perfi 应用包：版本 ${version}`);
if (!skipBuild) {
  console.log('1/5 构建服务端与前端…');
  run('npm', ['run', 'build'], root, '构建');
} else {
  console.log('1/5 跳过构建（--skip-build），使用已有 server/dist 与 web/dist');
}

for (const needed of ['server/dist/main.js', 'server/dist/cli.js', 'web/dist/index.html']) {
  if (!fs.existsSync(path.join(root, needed))) {
    throw new Error(`缺少构建产物 ${needed}，请先运行 npm run build（不要同时使用 --skip-build）`);
  }
}

console.log('2/5 准备应用目录…');
if (
  fs.existsSync(path.join(appDir, 'data', 'perfi.db')) &&
  process.env.PERFI_PACKAGE_OVERWRITE_LIVE !== '1'
) {
  throw new Error(
    `目标目录 ${appDir} 包含运行数据 data/perfi.db，打包脚本拒绝直接清空。请先移出/备份 data/ 和 config.env，或设置 PERFI_PACKAGE_OVERWRITE_LIVE=1 确认覆盖。`,
  );
}
fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(appDir, { recursive: true });
copyIfExists(path.join(root, 'server', 'dist'), path.join(appDir, 'server', 'dist'));
copyIfExists(path.join(root, 'web', 'dist'), path.join(appDir, 'web', 'dist'));
copyIfExists(path.join(root, 'package-lock.json'), path.join(appDir, 'package-lock.json'));

const packagedPkg = {
  name: pkg.name,
  version,
  private: true,
  description: pkg.description,
  type: 'module',
  engines: pkg.engines,
  scripts: {
    start: 'node server/dist/main.js',
    backup: 'node server/dist/cli.js backup',
    'verify-backup': 'node server/dist/cli.js verify',
    restore: 'node server/dist/cli.js restore',
  },
  dependencies: pkg.dependencies,
};
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(packagedPkg, null, 2) + '\n', 'utf8');

for (const doc of ['README.md', 'THIRD-PARTY-LICENSES.md']) {
  if (fs.existsSync(path.join(root, doc))) copyIfExists(path.join(root, doc), path.join(appDir, doc));
}

// Launch scripts for ordinary computers (macOS / Linux / Windows)
const shLauncher = `#!/bin/sh
# Perfi 启动脚本（macOS / Linux）
cd "$(dirname "$0")" || exit 1

pause_on_error() {
  if [ -t 0 ]; then
    printf "\\n按回车键关闭窗口…"
    read -r _ || true
  fi
}

# 若同目录存在 config.env（KEY=VALUE），自动加载为环境变量（可由 config.env.example 复制修改）
if [ -f "$PWD/config.env" ]; then
  CONFIG_CLEAN="$(mktemp "\${TMPDIR:-/tmp}/perfi-config.XXXXXX")"
  tr -d '\\r' < "$PWD/config.env" > "$CONFIG_CLEAN"
  set -a
  . "$CONFIG_CLEAN"
  set +a
  rm -f "$CONFIG_CLEAN"
fi

# Perfi 需要 Node.js 22.13+（node:sqlite 自 22.13 起无需实验开关；推荐 24 LTS）
is_supported_node() {
  [ -n "$1" ] && [ -x "$1" ] || return 1
  v=$("$1" -p "process.versions.node" 2>/dev/null) || return 1
  major=\${v%%.*}
  rest=\${v#*.}
  minor=\${rest%%.*}
  [ "$major" -gt 22 ] 2>/dev/null && return 0
  [ "$major" -eq 22 ] 2>/dev/null && [ "$minor" -ge 13 ] && return 0
  return 1
}

# 双击启动时 PATH 可能不含 nvm / fnm / volta / Homebrew 安装的 node，这里依次查找常见位置
NODE_BIN=""
for p in \\
  "$(command -v node 2>/dev/null)" \\
  /opt/homebrew/bin/node \\
  /usr/local/bin/node \\
  /usr/bin/node \\
  "$HOME/.volta/bin/node" \\
  "$HOME/.local/bin/node" \\
  "$HOME"/.nvm/versions/node/*/bin/node \\
  "$HOME"/.fnm/node-versions/*/installation/bin/node \\
  "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \\
  "$HOME"/.workbuddy-ai/binaries/node/versions/*/bin/node
do
  if is_supported_node "$p"; then
    NODE_BIN="$p"
    break
  fi
done

if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    echo "当前 Node.js 版本为 $(node -v)，Perfi 需要 Node.js 22.13 或更高版本（推荐 24 LTS）。"
  else
    echo "未找到 Node.js。请先安装 Node.js 22.13 或更高版本（推荐 24 LTS，https://nodejs.org），再重新运行本脚本。"
  fi
  pause_on_error
  exit 1
fi

export PATH="$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:$PATH"
# 清理上层工具（IDE 内置终端/沙箱）注入的 NODE_OPTIONS 插件，避免其 fs 钩子拦截本应用的文件读取导致 500
case "\${NODE_OPTIONS:-}" in
  *sandbox-center-runtime-kit*|*node-language-shim*|*CODEBUDDY* ) unset NODE_OPTIONS ;;
esac
export PERFI_HOST="\${PERFI_HOST:-127.0.0.1}"
export PERFI_PORT="\${PERFI_PORT:-8787}"
export PERFI_DATA_DIR="\${PERFI_DATA_DIR:-$PWD/data}"
export PERFI_WEB_DIR="$PWD/web/dist"
echo "Perfi 正在启动： http://$PERFI_HOST:$PERFI_PORT"
echo "数据目录： $PERFI_DATA_DIR"
NODE_VERSION=$("$NODE_BIN" -v)
echo "Node.js： \${NODE_VERSION}（\${NODE_BIN}）"
echo "按 Ctrl+C 停止服务。"
attempt=0
while true; do
  "$NODE_BIN" server/dist/main.js
  status=$?
  # 正常退出（0）或 Ctrl+C（130）直接结束；被信号杀死（如外置盘休眠导致的 SIGBUS=138）最多自动重启 3 次
  if [ "$status" -eq 0 ] || [ "$status" -eq 130 ] || [ "$status" -lt 128 ]; then
    break
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -gt 3 ]; then
    break
  fi
  echo "检测到服务异常退出（退出码 \${status}），3 秒后自动重启（第 \${attempt}/3 次）…"
  sleep 3
done
if [ "$status" -ne 0 ]; then
  echo "Perfi 启动失败（退出码 \${status}），请查看上方错误信息。"
  pause_on_error
fi
exit "$status"
`;
fs.writeFileSync(path.join(appDir, 'start.sh'), shLauncher, { encoding: 'utf8', mode: 0o755 });
fs.writeFileSync(path.join(appDir, 'start.command'), shLauncher, { encoding: 'utf8', mode: 0o755 });

const batLauncher = `@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请先安装 Node.js 22.13 或更高版本（推荐 24 LTS，https://nodejs.org），再双击本文件。
  pause
  exit /b 1
)
for /f "tokens=1,2 delims=." %%a in ('node -p "process.versions.node"') do (
  set NODE_MAJOR=%%a
  set NODE_MINOR=%%b
)
set NODE_OK=0
if %NODE_MAJOR% GTR 22 set NODE_OK=1
if %NODE_MAJOR% EQU 22 if %NODE_MINOR% GEQ 13 set NODE_OK=1
if "%NODE_OK%"=="0" (
  echo Perfi 需要 Node.js 22.13 或更高版本（推荐 24 LTS），当前版本为 v%NODE_MAJOR%.%NODE_MINOR%，请升级后重试。
  pause
  exit /b 1
)
if exist "%~dp0config.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%~dp0config.env") do (
    if not "%%~a"=="" set "%%~a=%%~b"
  )
)
if "%PERFI_HOST%"=="" set PERFI_HOST=127.0.0.1
if "%PERFI_PORT%"=="" set PERFI_PORT=8787
if "%PERFI_DATA_DIR%"=="" set PERFI_DATA_DIR=%~dp0data
set PERFI_WEB_DIR=%~dp0web\\dist
echo Perfi 正在启动： http://%PERFI_HOST%:%PERFI_PORT%
echo 数据目录： %PERFI_DATA_DIR%
node server\\dist\\main.js
if errorlevel 1 (
  echo Perfi 启动失败，请查看上方错误信息。
  pause
)
`;
fs.writeFileSync(path.join(appDir, 'start.bat'), batLauncher.replace(/\n/g, '\r\n'), { encoding: 'utf8' });

const envExample = `# Perfi 配置示例：复制为同目录下的 config.env 后，start.sh / start.command / start.bat 会自动加载
# 也可不建文件，直接在系统环境变量中设置同名变量
# 服务监听地址与端口
PERFI_HOST=127.0.0.1
PERFI_PORT=8787
# 数据目录（数据库 perfi.db、uploads 附件、master.secret 主密钥、backups 备份）
PERFI_DATA_DIR=./data
# 数据库日志模式：默认 WAL；若数据库放在外置硬盘/U盘/移动硬盘（易休眠断连），建议改为 DELETE
# 以避免 WAL 共享内存索引 mmap 被系统总线错误（Bus error: 10）击中导致进程退出
# PERFI_DB_JOURNAL_MODE=DELETE
# 前端静态目录（默认自动查找 ./web/dist，一般无需设置）
# PERFI_WEB_DIR=./web/dist
# 对外访问地址，用于邮件通知中的链接
PERFI_PUBLIC_URL=http://localhost:8787
# 可选：主密钥文件路径（默认 <数据目录>/master.secret）
# PERFI_MASTER_KEY_PATH=/secure/perfi/master.secret
# 会话有效天数、上传/验收附件大小上限（MB）；长录音（如 1 小时 WAV 可能超过 100MB）可调大上传上限
# PERFI_SESSION_TTL_DAYS=7
# PERFI_MAX_UPLOAD_MB=100
# PERFI_MAX_EVIDENCE_MB=20
# 调用文本模型/转写 API 的超时（毫秒）；本地 whisper.cpp 的转写超时 = 该值 × 4
# 默认 30000 时 whisper 只有 120 秒，真实长录音转写建议改为 600000（约 40 分钟）或更大
# PERFI_PROVIDER_TIMEOUT_MS=600000
# 后台任务轮询与提醒调度间隔（毫秒）
# PERFI_JOB_POLL_MS=1000
# PERFI_SCHEDULER_POLL_MS=15000
# 失败重试延迟（毫秒）与验收最大尝试次数
# PERFI_RETRY_DELAY_MS=5000
# PERFI_ACCEPTANCE_RETRY_DELAY_MS=15000
# PERFI_ACCEPTANCE_MAX_ATTEMPTS=3
# 转写/提取最大尝试次数
# PERFI_TRANSCRIBE_MAX_ATTEMPTS=3
# PERFI_EXTRACT_MAX_ATTEMPTS=2
# 可选：ffmpeg 可执行文件路径（非 WAV 音频解码需要；离线安装包已内置并自动配置，源码部署可填 /opt/homebrew/bin/ffmpeg）
# PERFI_FFMPEG_PATH=/opt/homebrew/bin/ffmpeg
# 可选：临时文件目录
# PERFI_TMP_DIR=./tmp
# 可选：关闭内置后台任务处理（使用外部调度时）
# PERFI_AUTO_WORKER=0
`;
fs.writeFileSync(path.join(appDir, 'config.env.example'), envExample, 'utf8');

const modelNote = `Perfi 语音模型包（可选，不随应用包分发）
================================================

Perfi 默认使用内置「占位 DSP 引擎」：完全离线、无需下载模型，可完成分段、说话人聚类与声纹比对流程，
但在转写结果中是占位文字，不做真实语音识别。若用于正式试点，请按需自行安装以下任一方案：

A. 本地 whisper.cpp（离线真实转写）
  1. 准备与操作系统匹配的 whisper.cpp 可执行文件（如 whisper-cli）与 GGML 模型文件（例如 ggml-small.bin）。
     macOS 可用 Homebrew 安装：brew install whisper.cpp（可执行文件通常为 /opt/homebrew/bin/whisper-cli）。
     GGML 模型可从 https://huggingface.co/ggerganov/whisper.cpp 下载（如 ggml-small-q5_1.bin，约 181MB）。
  2. 建议放在本应用目录外（例如 ~/perfi-models/），或放在 ./models/whisper/ 内。
  3. 打开 Perfi「组织与系统设置 → 转写与声纹」，转写提供方选「本地转写」，引擎选「whisper.cpp」，
     填入容器/本机上的可执行文件路径与模型文件路径，点击「测试转写配置」通过后保存。
  4. 模型权重与 whisper.cpp 的许可证随你所下载的版本而定，请自行记录版本与许可证，并核对中文标点、
     人名、数字与长录音效果后再用于正式材料。
  5. 长录音转写需要调大超时：在同目录 config.env 中设置 PERFI_PROVIDER_TIMEOUT_MS（如 600000），
     本地 whisper.cpp 的实际超时 = 该值 × 4（默认 30000 时仅 120 秒）。

B. 独立转写 API（OpenAI 兼容 /audio/transcriptions）
  1. 在「转写与声纹」中选择「独立转写 API」，填写 Base URL、模型名与 API Key。
  2. 接口若返回带时间戳的分段会直接对齐说话人；若只返回纯文本，Perfi 会先按说话人分段裁剪音频再逐段转写。
  3. 系统不会自动下载或上传语音模型；API 与本地转写失败时不会自动互相切换。

C. sherpa-onnx 说话人分离与声纹（默认引擎，运行时已随应用安装）
  - 应用已内置 sherpa-onnx-node（Apache-2.0，含平台原生库），无需单独安装 CLI；模型权重不随包分发。
  - 需下载两个模型（合计约 35MB）到 ~/perfi-models/sherpa-models/：
      说话人分割模型（pyannote segmentation 3.0）：
        https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2
        解压后为 sherpa-onnx-pyannote-segmentation-3-0/model.onnx
      声纹嵌入模型（3D-Speaker CAM++ 中文）：
        https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx
  - 后台「转写与声纹 → 说话人区分引擎」默认即为 sherpa-onnx，模型路径已预填上述位置；也可改为自定义路径后保存并点击「测试转写配置」。
  - 模型文件缺失或加载失败时会自动回退到占位 DSP 引擎，并在后台与「我的声纹」页面显示原因，不会阻断录音转写。
  - 说话人数量默认 -1（自动判断）；已知参会人数时填写具体人数可提升分离准确度。更换声纹模型后已登记声纹需重新登记。
  - 许可：sherpa-onnx 与 3D-Speaker 为 Apache-2.0；pyannote 分割模型权重许可请按模型卡核对。

D. 其他音频格式
  - 录音上传支持 WAV、MP3、M4A、AAC、OGG/OPUS、FLAC、WMA、AMR、WebM、3GP、AIFF（及 MP4 音轨）。非 WAV 格式统一由 ffmpeg 解码为 16kHz 单声道 WAV。
  - 离线安装包已内置静态 ffmpeg 并在启动脚本中自动配置 PERFI_FFMPEG_PATH；源码部署需自行安装 ffmpeg 并加入 PATH 或配置 PERFI_FFMPEG_PATH。
  - 微信原生 .silk 语音文件建议先在手机/转换工具中导出为 MP3 或 M4A 再上传。

安装模型包后，请把模型名称与版本记录到本文件末尾，便于审计：
  - 模型名称/版本：
  - 来源与许可证：
  - 安装日期与机器：
`;
fs.mkdirSync(path.join(appDir, 'models'), { recursive: true });
fs.writeFileSync(path.join(appDir, 'models', 'README.txt'), modelNote, 'utf8');

console.log('3/5 安装生产依赖（仅运行时依赖）…');
const ci = spawnSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: appDir,
  stdio: 'inherit',
  env: process.env,
  shell: process.platform === 'win32',
});
if (ci.status !== 0) {
  console.warn('npm ci --omit=dev 未成功（可能离线），改为从当前 node_modules 复制生产依赖…');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const keys = Object.keys(lock.packages ?? {}).filter((k) => k.startsWith('node_modules/') && !lock.packages[k].dev);
  for (const key of keys) {
    const src = path.join(root, key);
    if (!fs.existsSync(src)) throw new Error(`缺少生产依赖目录 ${key}，无法离线打包`);
    copyIfExists(src, path.join(appDir, key));
  }
  console.log(`已复制 ${keys.length} 个生产依赖包`);
}

console.log('4/5 生成版本清单…');
const manifest = {
  name: 'perfi',
  version,
  builtAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  runtimeDependencies: pkg.dependencies,
  launchers: ['start.sh', 'start.command', 'start.bat'],
  optionalComponents: [
    'ffmpeg（非 WAV 音频解码；源码普通包未捆绑时需在 runtime/ffmpeg 放置或配置 PERFI_FFMPEG_PATH）',
    'whisper.cpp 与语音模型（可选，不随包分发）',
    'sherpa-onnx 模型（pyannote 分割 + 3D-Speaker 声纹，不随包分发；sherpa-onnx-node 运行时已随包）',
  ],
};
fs.writeFileSync(path.join(appDir, 'package-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

let zipPath = '';
let tgzPath = '';
if (!noArchive) {
  console.log('5/5 生成压缩包…');
  const files = walkFiles(appDir);
  const entries = {};
  for (const rel of files) {
    const abs = path.join(appDir, rel);
    const mode = 0o100000 | (fs.statSync(abs).mode & 0o777);
    // 保留 Unix 权限位，避免 macOS 解压后 start.command / start.sh 丢失可执行权限
    entries[`${appName}/${rel}`] = [new Uint8Array(fs.readFileSync(abs)), { os: 3, attrs: mode << 16 }];
  }
  const zipped = zipSync(entries, { level: 6 });
  zipPath = path.join(stageRoot, `${appName}.zip`);
  fs.writeFileSync(zipPath, Buffer.from(zipped));

  const tar = spawnSync('tar', ['-czf', path.join(stageRoot, `${appName}.tar.gz`), '-C', stageRoot, appName], { stdio: 'inherit' });
  if (tar.status === 0) tgzPath = path.join(stageRoot, `${appName}.tar.gz`);
  else console.warn('未生成 tar.gz（系统可能没有 tar 命令），zip 包仍可使用。');
} else {
  console.log('5/5 跳过压缩包（--no-archive）');
}

console.log('');
console.log('应用包已生成：');
console.log(`  目录：${appDir}`);
if (zipPath) console.log(`  zip ：${zipPath}（${(fs.statSync(zipPath).size / 1024 / 1024).toFixed(2)} MB）`);
if (tgzPath) console.log(`  tar.gz：${tgzPath}（${(fs.statSync(tgzPath).size / 1024 / 1024).toFixed(2)} MB）`);
console.log('');
console.log('在其他电脑上使用：');
console.log('  1. 确认已安装 Node.js 22.13+（推荐 24 LTS；本应用使用 Node 内置 SQLite，无需单独安装数据库）；可选安装 ffmpeg。');
console.log('  2. 解压后 macOS 双击 start.command（或终端执行 ./start.sh，权限丢失时可 sh start.sh）；Windows 双击 start.bat。');
console.log(`  3. 浏览器打开 http://127.0.0.1:${process.env.PERFI_PORT ?? '8787'} 完成初始化并登录。`);
console.log('  4. 数据默认保存在应用目录下 data/；升级时保留 data/ 和 master.secret 即可。');
console.log('  5. 语音模型包可选，安装说明见 models/README.txt；许可证清单见 THIRD-PARTY-LICENSES.md。');
console.log(`临时目录：${os.tmpdir()}`);
