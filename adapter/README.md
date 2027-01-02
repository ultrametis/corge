# Codex Adapter

[中文](#中文) | [English](#english)

把 Codex CLI 的 Responses API 请求转接给 **z.ai Coding Plan** 或 **DeepSeek** 的 Chat Completions API。不修改 Codex 源码，也不影响已登录的 ChatGPT 账号。

Bridge Codex CLI's Responses API to **z.ai Coding Plan** or **DeepSeek** Chat Completions without patching Codex or touching your ChatGPT login.

---

## 中文

### 仓库说明

本仓库只包含 adapter 本体与构建所需的两份模型资源：

```text
adapter/                        源码、测试、配置、构建脚本
codex-rs/models-manager/        prompt.md、models.json（构建时内嵌进 exe）
scripts/push-snapshot.ps1       维护本仓库快照的推送脚本
```

原始 Codex CLI 源码与上游提交历史**不包含**在内。除特别说明，命令都在 `adapter/` 目录执行。

### 环境要求

- Node.js 20.19 或以上
- 已安装 Codex CLI（`codex` 在 PATH 中，或用 `CODEX_BIN` 指定）
- 可选：Windows 单文件 `dist\codex-adapter.exe`，由 `npm run build` 生成

### 快速开始

```powershell
node src/cli.mjs                    # 交互菜单（默认）
node src/cli.mjs check              # 检查 Key、上游连通性和模型列表
node src/cli.mjs run --profile zai  # 一条命令直接进 Codex
```

首次使用在菜单按 `5` 填入 API Key，也可以设置环境变量 `ZAI_API_KEY` / `DEEPSEEK_API_KEY`。
Key 与偏好保存在 `~/.codex-adapter/config.json`（明文，权限尽量 0600），可用 `CODEX_ADAPTER_CONFIG` 指向其他路径。

模型名、上下文窗口和最大输出在填入 Key 后自动从上游 `/models` 读取；上游不可用时回退到内置兜底，并保留上一次成功的结果。

### 交互菜单

| 按键 | 操作 |
| --- | --- |
| 1、2 | 启动交互式 Codex、一次性提问（`codex exec`） |
| 3、4、5、6 | 切换模型、切换服务商、设置 API Key、查看连接信息 |
| 7 | 恢复 Codex 会话：最近一次、会话列表、手动输入 ID |
| ↑ ↓、j k、PgUp PgDn | 移动选择、翻页 |
| / | 在模型或会话列表中搜索（支持中文、目录、会话 ID） |
| Esc | 清除搜索或编号，再按一次返回上级 |
| r、q | 刷新模型目录、退出 |

菜单里选择的**服务商和每个服务商的模型都会被记住**，下次启动（含 `models` / `run`）沿用；显式 `--provider` / `--profile` / `--model` 始终优先。
保存的模型如果已不在上游列表中，会自动回退到推荐模型。

### 命令行

| 命令 | 说明 |
| --- | --- |
| `codex-adapter` / `interactive` | 交互式菜单（默认） |
| `codex-adapter start` | 常驻服务，可配 `--host`、`--port`、`--provider`、`--verbose`、`--dump-dir` |
| `codex-adapter models` | 列出模型与输入/输出上限，支持 `--json` |
| `codex-adapter check` | 检查 Key、上游连通性与模型列表，支持 `--json` |
| `codex-adapter run` | 自动选模型并启动 Codex，支持 `--profile`、`--model`、`-- <codex 参数>` |
| `codex-adapter help` / `version` | 帮助、版本 |

```powershell
node src/cli.mjs run --profile deepseek
node src/cli.mjs run --profile zai -- exec "概括当前目录的结构"
node src/cli.mjs models --provider deepseek --json
```

### 独立服务

菜单和 `run` 会自动生成临时令牌。独立服务要求客户端与服务端使用同一个 `ADAPTER_TOKEN`，不要复用上游密钥：

```powershell
$env:ADAPTER_TOKEN = [guid]::NewGuid().ToString("N")
$server = Start-Process node -ArgumentList "src/cli.mjs","start","--port","8787" -PassThru -WindowStyle Hidden
Invoke-RestMethod http://127.0.0.1:8787/healthz -Headers @{Authorization = "Bearer $env:ADAPTER_TOKEN"}
Stop-Process -Id $server.Id
```

使用 [配置示例](config/config.toml) 时，把 `env_key` 更新为 `"ADAPTER_TOKEN"`。默认只监听本机，请勿把未加密的服务暴露到公网。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `ZAI_API_KEY` / `DEEPSEEK_API_KEY` | 上游密钥；保存到配置文件后优先于环境变量 |
| `ZAI_BASE_URL` / `DEEPSEEK_BASE_URL` | 覆盖上游地址 |
| `ZAI_MODEL` / `DEEPSEEK_MODEL` | 强制固定模型（优先于 `--model`） |
| `CODEX_BIN` | 指定 Codex 可执行文件 |
| `CODEX_ADAPTER_CONFIG` | 自定义配置文件路径 |
| `ADAPTER_TOKEN` | 独立服务必填的 Bearer 令牌 |
| `ADAPTER_DEFAULT_PROVIDER` | 未显式指定时的默认 provider |
| `ADAPTER_ZAI_VISION` / `ADAPTER_DEEPSEEK_VISION` | `1`/`0` 强制开关图片转发，未设置时跟随上游 `input_modalities` |
| `ADAPTER_*_TIMEOUT_MS` | 上游/读体/SSE 空闲超时，默认 60000 / 120000 / 120000 |
| `ADAPTER_MODEL_TEMPLATE` / `ADAPTER_MODEL_PROMPT` | 覆盖内置模型模板与 instructions 模板 |

### 构建与测试

```powershell
npm ci
npm test              # 单元与本地 HTTP 测试
npm run test:e2e      # 用真实 Codex CLI + 模拟上游跑端到端
npm run build         # 生成 dist/codex-adapter(.exe)
npm run test:bundle   # 验证单文件产物
```

构建会把 `codex-rs/models-manager/prompt.md` 与 `models.json` 内嵌进可执行文件，因此这两个文件必须存在（本仓库根目录已保留）。
`npm run test:e2e` 会关闭 Codex 审批与沙箱，只使用固定的本地模拟工具指令。

### 推送快照

远端仓库是**单提交快照**，不包含上游历史：

```powershell
# 只生成并检查，不推送
pwsh scripts/push-snapshot.ps1 -DryRun

# 覆盖远端旧快照
pwsh scripts/push-snapshot.ps1 -Force -Message "Snapshot: 2026-01-02"

# 指定远端/分支
pwsh scripts/push-snapshot.ps1 -Remote ultrametis -Branch main -Force
```

脚本依次执行：运行测试 → 生成只含 `adapter/` 与两份模型资源的单提交 → 扫描疑似密钥 → 推送。
仓库根目录的 `README.md` 由本文件复制生成，请直接修改 `adapter/README.md`。

### 安全提示

- API Key 以明文保存在 `~/.codex-adapter/config.json`，不要提交到仓库
- `ADAPTER_TOKEN` 与上游密钥分开使用
- `--dump-dir` 会把完整对话与工具内容落盘，仅在排查问题时开启
- 独立服务默认只监听 `127.0.0.1`

---

## English

### What this is

A local adapter that exposes the OpenAI **Responses API** expected by Codex CLI and translates it to **Chat Completions** for z.ai Coding Plan or DeepSeek. Codex itself is not modified and your existing ChatGPT login keeps working.

### Repository layout

```text
adapter/                        source, tests, config presets, build scripts
codex-rs/models-manager/        prompt.md + models.json (embedded into the bundle)
scripts/push-snapshot.ps1       publishes this repository as a single-commit snapshot
```

The original Codex CLI source and its upstream history are intentionally **not** included. Unless stated otherwise, run commands inside `adapter/`.

### Requirements

- Node.js 20.19+
- Codex CLI installed (`codex` on PATH, or set `CODEX_BIN`)
- Optional: single-file `dist/codex-adapter.exe` produced by `npm run build`

### Quick start

```powershell
node src/cli.mjs                    # interactive menu (default)
node src/cli.mjs check              # verify key, connectivity and model list
node src/cli.mjs run --profile zai  # launch Codex directly
```

On first run press `5` in the menu to store an API key, or set `ZAI_API_KEY` / `DEEPSEEK_API_KEY`.
Keys and preferences live in `~/.codex-adapter/config.json` (plain text, mode 0600 when supported); override with `CODEX_ADAPTER_CONFIG`.

Model names, context window and max output are discovered from the upstream `/models` endpoint after a key is configured. When discovery fails, the last successful result or built-in fallback is used.

### Interactive menu

| Key | Action |
| --- | --- |
| 1, 2 | Start interactive Codex; one-shot question (`codex exec`) |
| 3, 4, 5, 6 | Switch model, switch provider, set API key, connection info |
| 7 | Resume a Codex session: latest, picker from `~/.codex/sessions`, or manual ID |
| ↑ ↓, j k, PgUp PgDn | Move selection, page |
| / | Search models or sessions (Chinese, directory, session ID) |
| Esc | Clear search/number, press again to go back |
| r, q | Refresh model catalog, quit |

The selected **provider and its model are remembered** across restarts (also for `models` / `run`); explicit `--provider` / `--profile` / `--model` always win. A saved model that disappeared upstream falls back to the recommended one.

### CLI

| Command | Description |
| --- | --- |
| `codex-adapter` / `interactive` | Interactive menu (default) |
| `codex-adapter start` | Long-running service (`--host`, `--port`, `--provider`, `--verbose`, `--dump-dir`) |
| `codex-adapter models` | List models with context/output limits (`--json`) |
| `codex-adapter check` | Check key, upstream connectivity and model list (`--json`) |
| `codex-adapter run` | Pick a model and launch Codex (`--profile`, `--model`, `-- <codex args>`) |
| `codex-adapter help` / `version` | Help, version |

### Standalone service

The menu and `run` generate a temporary token automatically. A standalone service requires the client and server to share `ADAPTER_TOKEN` (never reuse an upstream key):

```powershell
$env:ADAPTER_TOKEN = [guid]::NewGuid().ToString("N")
$server = Start-Process node -ArgumentList "src/cli.mjs","start","--port","8787" -PassThru -WindowStyle Hidden
Invoke-RestMethod http://127.0.0.1:8787/healthz -Headers @{Authorization = "Bearer $env:ADAPTER_TOKEN"}
Stop-Process -Id $server.Id
```

When using [config/config.toml](config/config.toml), set `env_key` to `"ADAPTER_TOKEN"`. The service listens on localhost by default; never expose it without TLS.

### Environment variables

| Variable | Description |
| --- | --- |
| `ZAI_API_KEY` / `DEEPSEEK_API_KEY` | Upstream keys (saved config takes precedence) |
| `ZAI_BASE_URL` / `DEEPSEEK_BASE_URL` | Override upstream endpoints |
| `ZAI_MODEL` / `DEEPSEEK_MODEL` | Pin a model (overrides `--model`) |
| `CODEX_BIN` | Path to the Codex executable |
| `CODEX_ADAPTER_CONFIG` | Alternative config file path |
| `ADAPTER_TOKEN` | Bearer token required by the standalone service |
| `ADAPTER_DEFAULT_PROVIDER` | Default provider when none is specified |
| `ADAPTER_ZAI_VISION` / `ADAPTER_DEEPSEEK_VISION` | Force image forwarding on/off (`1`/`0`) |
| `ADAPTER_*_TIMEOUT_MS` | Upstream / body / SSE idle timeouts (60000 / 120000 / 120000) |
| `ADAPTER_MODEL_TEMPLATE` / `ADAPTER_MODEL_PROMPT` | Override built-in model and instructions templates |

### Build and test

```powershell
npm ci
npm test              # unit and local HTTP tests
npm run test:e2e      # real Codex CLI against a mock upstream
npm run build         # produce dist/codex-adapter(.exe)
npm run test:bundle   # verify the single-file bundle
```

The build embeds `codex-rs/models-manager/prompt.md` and `models.json`, so both files must exist (kept at the repository root).
`npm run test:e2e` disables Codex approvals/sandbox and only runs fixed local mock tools.

### Publishing the snapshot

The remote repository is a **single-commit snapshot** without upstream history:

```powershell
pwsh scripts/push-snapshot.ps1 -DryRun                       # build & inspect only
pwsh scripts/push-snapshot.ps1 -Force -Message "Snapshot: 2026-01-02"
pwsh scripts/push-snapshot.ps1 -Remote ultrametis -Branch main -Force
```

The script runs tests, builds a root commit containing `adapter/` plus the two model assets, scans for leaked keys, then pushes.
The repository root `README.md` is generated from this file — edit `adapter/README.md` instead.

### Security notes

- API keys are stored in plain text in `~/.codex-adapter/config.json`; never commit that file
- Keep `ADAPTER_TOKEN` separate from upstream keys
- `--dump-dir` persists full conversations and tool output; enable only for debugging
- The standalone service binds to `127.0.0.1` by default
