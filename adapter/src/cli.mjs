#!/usr/bin/env node
// codex-adapter 命令行入口。
//
//   codex-adapter start                      启动转接服务
//   codex-adapter models [--json]            列出上游模型与输入/输出上限
//   codex-adapter check                      检查 key、上游连通性与模型列表
//   codex-adapter run [--profile zai] [-- <codex 参数>]   自动选模型并启动 Codex
//
// 目标：不修改 Codex CLI 源码，也不影响已登录的 ChatGPT 账号。

import { randomBytes } from "node:crypto";
import { runCodex } from "./codex-runner.mjs";
import path from "node:path";
import { buildSessionCodexArgs, parseCliArgs,
  presetModel, resolveProviderSelection } from "./cli-args.mjs";
import { createLineReader, promptSecret, restoreTerminal, TERMINAL_RESET } from "./terminal.mjs";
import { selectCodexSession } from "./sessions.mjs";

export { buildCodexArgs, buildProviderTable, parseCliArgs, pickModel } from "./cli-args.mjs";
export { createLineReader, sanitizeLine, translateWin32Input } from "./terminal.mjs";
export { listRecentSessions } from "./sessions.mjs";
import { pathToFileURL } from "node:url";

import { clientHost, createAdapterServer } from "./adapter.mjs";
import {
  configPath,
  loadConfig,
  maskApiKey,
  setActiveProvider,
  updateProviderConfig,
} from "./config-store.mjs";
import { createCatalogs } from "./models.mjs";
import { providerStatus, resolveProviders } from "./providers.mjs";

import { ask, interactiveSelect, isQuit, menuHeaderLines, padEndScreen,
  section, truncateScreen, ui } from "./menu.mjs";
export { interactiveSelect, moveMenuIndex, parseMenuInput } from "./menu.mjs";
import { VERSION } from "./version.mjs";

function log(message) {
  process.stderr.write(`${message}\n`);
}

// adapter 日志在 Codex TUI 占用终端时不能直接写 stderr，否则会打乱 TUI 画面。
// 运行期间先把日志缓存在内存，Codex 退出并复位终端后再统一补打（保留最近若干条）。
export function createTerminalLog({
  maxBuffered = 200,
  write = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  let muted = false;
  const buffered = [];
  return {
    log(message) {
      const line = String(message ?? "");
      if (!muted) {
        write(line);
        return;
      }
      buffered.push(line);
      if (buffered.length > maxBuffered) {
        buffered.splice(0, buffered.length - maxBuffered);
      }
    },
    mute() {
      muted = true;
    },
    unmute({ flush = true } = {}) {
      muted = false;
      const lines = buffered.splice(0);
      if (flush) {
        for (const line of lines) {
          write(line);
        }
      }
    },
    isMuted() {
      return muted;
    },
    pending() {
      return buffered.length;
    },
  };
}

function printHelp() {
  process.stdout.write(`codex-adapter ${VERSION}

把 Codex CLI 的 Responses API 转接到 z.ai Coding Plan / DeepSeek。

用法:
  codex-adapter                     进入交互式菜单（默认）
  codex-adapter interactive         同上：选 provider / 模型 / 启动 Codex
  codex-adapter start   [--host 127.0.0.1] [--port 8787] [--provider zai|deepseek] [--verbose] [--dump-dir DIR]
  codex-adapter models  [--provider zai|deepseek] [--json] [--verbose]
  codex-adapter check   [--provider zai|deepseek] [--json]
  codex-adapter run     [--profile zai|deepseek|deepseek-pro] [--provider ...] [--model NAME]
                        [--port 8787] [--verbose] [-- <传给 codex 的参数>]
  codex-adapter help
  codex-adapter version

示例:
  codex-adapter                                   # 交互菜单
  codex-adapter check
  codex-adapter run --profile zai                 # 一条命令直接进 Codex
  codex-adapter run --profile deepseek -- exec "解释这段代码"

环境变量:
  ZAI_API_KEY / DEEPSEEK_API_KEY   填写后自动从上游 /models 获取模型名与尺寸
  ZAI_BASE_URL / DEEPSEEK_BASE_URL 覆盖上游地址
  ZAI_MODEL / DEEPSEEK_MODEL       强制固定模型，优先于 --model
  CODEX_BIN                        指定 Codex 可执行文件（默认从 PATH 查找）
  CODEX_ADAPTER_CONFIG             自定义配置文件路径
  ADAPTER_TOKEN                    独立服务必填，客户端使用相同的 Bearer 令牌，run 和菜单自动生成
  ADAPTER_BODY_TIMEOUT_MS          读取非 SSE 响应体的超时毫秒数（默认 120000，0 禁用）
  ADAPTER_UPSTREAM_TIMEOUT_MS      等待上游响应头的超时毫秒数（默认 60000，0 禁用）
  ADAPTER_STREAM_IDLE_TIMEOUT_MS   等待下一个 SSE 数据事件的超时毫秒数（默认 120000，0 禁用）
  ADAPTER_MODEL_TEMPLATE           覆盖模型目录模板文件路径
  ADAPTER_MODEL_PROMPT             覆盖 instructions 模板文件路径
  ADAPTER_ZAI_VISION / ADAPTER_DEEPSEEK_VISION  1/0 强制开关图片转发；未设置时跟随上游 input_modalities

配置:
  交互菜单按 [5] 输入并保存 API Key；默认保存到 ~/.codex-adapter/config.json。
  模型和最近会话列表支持 / 搜索、Esc 清除、编号 + Enter 选择。
  [3] 选择的模型和 [4] 选择的服务商也会记住，下次启动（含 models / run）沿用。
  除强制模型外，已保存的设置优先于同名环境变量，可用 CODEX_ADAPTER_CONFIG 指向临时配置。
  --dump-dir 会保存完整请求和对话内容，请妥善保护目录。
  主菜单 [7] 可继续最近一次 Codex 会话，或从 ~/.codex/sessions 里选择历史会话恢复。
`);
}

async function listenAdapter({
  providers,
  catalogs,
  host,
  port,
  providerId,
  verbose,
  dumpDir,
  token = randomBytes(32).toString("hex"),
  log: logFn = log,
}) {
  const server = createAdapterServer({
    token,
    providers,
    catalogs,
    defaultProvider: providerId,
    verbose,
    dumpDir,
    log: logFn,
  });

  const actualPort = await new Promise((resolve, reject) => {
    let retried = false;
    server.on("error", (error) => {
      if (!retried && error?.code === "EADDRINUSE" && port !== 0) {
        retried = true;
        server.listen(0, host, () => resolve(server.address().port));
        return;
      }
      reject(error);
    });
    server.listen(port, host, () => resolve(server.address().port));
  });

  return { server, port: actualPort, token };
}

function formatNumber(value) {
  return Number.isFinite(value) ? Number(value).toLocaleString("en-US") : "-";
}

function printModelTable(provider, state) {
  const source = state.source === "upstream" ? "上游接口" : "内置兜底";
  process.stdout.write(`\n${provider.label}（${provider.id}，来源: ${source}）\n`);
  process.stdout.write(`  ${"模型".padEnd(30)}${"上下文".padStart(14)}${"最大输出".padStart(14)}\n`);
  for (const model of state.models) {
    process.stdout.write(
      `  ${model.id.padEnd(30)}${formatNumber(model.contextWindow).padStart(14)}${formatNumber(model.maxOutputTokens).padStart(14)}  context=${model.contextSource} output=${model.outputSource}\n`,
    );
  }
  if (state.error) {
    process.stdout.write(`  提示: ${state.error}\n`);
  }
}

async function commandCheck(options) {
  const providers = loadProviders();
  const catalogs = createCatalogs(providers, { log });
  const { providerId } = resolveProviderSelection(options, loadConfig().activeProvider);
  const targets =
    options.provider || options.profile ? [providers[providerId]] : Object.values(providers);

  if (options.json) {
    const results = await Promise.all(targets.map(async provider => ({
      provider: provider.id, ...await catalogs[provider.id].get({ force: true }),
    })));
    process.stdout.write(JSON.stringify(results.length === 1 ? results[0] : results, null, 2) + "\n");
    return;
  }
  process.stdout.write(`配置文件: ${configPath()}\n`);
  for (const provider of targets) {
    const status = providerStatus(provider);
    process.stdout.write(`\n${status.label}  ${status.baseUrl}\n`);
    process.stdout.write(`  ${status.apiKeyEnv}  ${status.apiKeyConfigured ? "已配置" : "未配置"}（${status.apiKeySource}）\n`);
    printModelTable(provider, await catalogs[provider.id].get({ force: true }));
  }
}

async function commandModels(options) {
  const providers = loadProviders();
  const catalogs = createCatalogs(providers, { log });
  const { providerId } = resolveProviderSelection(options, loadConfig().activeProvider);
  const provider = providers[providerId];
  const state = await catalogs[providerId].get({ force: true });
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          provider: provider.id,
          baseUrl: provider.baseUrl,
          source: state.source,
          fetchedAt: state.fetchedAt,
          error: state.error,
          recommended: state.models[0]?.id ?? null,
          models: state.models,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  printModelTable(provider, state);
}

async function commandStart(options) {
  const providers = loadProviders();
  const catalogs = createCatalogs(providers, { log });
  const { providerId } = resolveProviderSelection(options, loadConfig().activeProvider);
  const { server, port } = await listenAdapter({
    token: process.env.ADAPTER_TOKEN ?? "",
    providers,
    catalogs,
    host: options.host,
    port: options.port,
    providerId,
    verbose: options.verbose,
    dumpDir: options.dumpDir,
  });

  process.stdout.write(`codex-adapter ${VERSION} 已启动: http://${options.host}:${port}\n`);
  for (const provider of Object.values(providers)) {
    const status = providerStatus(provider);
    process.stdout.write(
      `  ${status.id.padEnd(8)} -> ${status.baseUrl}  (${status.apiKeyEnv}=${status.apiKeyConfigured ? "已配置" : "未配置"}, 来源: ${status.apiKeySource})\n`,
    );
  }
  const connectHost = clientHost(options.host);
  process.stdout.write(`  Codex base_url: http://${connectHost}:${port}/${providerId}/v1\n`);
  process.stdout.write(`  Codex model_catalog_url: http://${connectHost}:${port}/${providerId}/v1/models\n`);

  for (const provider of Object.values(providers)) {
    void catalogs[provider.id].get().then((state) => {
      const first = state.models[0];
      if (first) {
        process.stdout.write(
          `  ${provider.id} 推荐模型: ${first.id}（context=${first.contextWindow}, max_output=${first.maxOutputTokens}, 来源=${state.source}）\n`,
        );
      }
    });
  }

  await new Promise((resolve) => {
    const shutdown = () => {
      server.close(() => resolve());
      setTimeout(resolve, 1000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

async function commandRun(options) {
  const providers = loadProviders();
  const terminalLog = createTerminalLog();
  const catalogs = createCatalogs(providers, { log: terminalLog.log });
  const { providerId, prefer } = resolveProviderSelection(options, loadConfig().activeProvider);
  const provider = providers[providerId];

  if (!provider.apiKey) {
    throw new Error(
      `未配置 ${provider.apiKeyEnv}。请运行 codex-adapter 交互菜单设置并保存 API Key，或设置环境变量。`,
    );
  }

  const state = await catalogs[providerId].get({ force: true });
  if (state.models.length === 0) {
    throw new Error(`上游没有返回可用模型：${state.error ?? "未知原因"}`);
  }

  // 沿用保存的模型偏好；若它已不在上游列表里则回退到推荐模型。
  const selected = presetModel(provider, state, options.model, prefer, {
    usePresetFallback: false,
  });
  if (!selected) {
    throw new Error("无法从上游模型列表中选择模型");
  }

  const { server, port, token } = await listenAdapter({
    providers,
    catalogs,
    host: options.host,
    port: options.port,
    providerId,
    verbose: options.verbose,
    dumpDir: options.dumpDir,
    log: terminalLog.log,
  });

  const source = state.source === "upstream" ? "上游接口" : "内置兜底";
  console.log(`codex-adapter ${VERSION}: http://${clientHost(options.host)}:${port}/${providerId}/v1（模型来源: ${source}）`);
  for (const model of state.models) {
    const marker = model.id === selected.id ? "*" : " ";
    console.log(
      `  ${marker} ${model.id.padEnd(28)} context=${formatNumber(model.contextWindow)}  max_output=${formatNumber(model.maxOutputTokens)}`,
    );
  }
  console.log(`使用模型: ${selected.id}`);

  const codexArgs = buildSessionCodexArgs(
    { model: selected, providerId }, port, options.passthrough, options.host,
  );

  try {
    terminalLog.mute();
    const exitCode = await runCodex(codexArgs, token);
    return exitCode;
  } finally {
    await restoreTerminal();
    terminalLog.unmute();
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 500).unref();
    });
  }
}

function loadProviders() {
  // 交互菜单/命令行入口都读取已保存的 key 与 provider 设置。
  return resolveProviders(process.env, loadConfig());
}

function keyLabel(provider) {
  if (!provider.apiKey) {
    return "未配置";
  }
  const masked = maskApiKey(provider.apiKey);
  return provider.apiKeySource === "saved" ? `已保存 ${masked}` : `环境变量 ${masked}`;
}

function saveProviderApiKey(provider, apiKey) {
  updateProviderConfig(provider.id, { apiKey });
  provider.apiKey = apiKey;
  provider.apiKeySource = "saved";
}

// ---------- 交互界面辅助 ----------

function sourceLabel(source) {
  return source === "upstream" ? ui.good("上游接口") : ui.warn("内置兜底");
}

function keyStatusPlain(provider) {
  if (!provider.apiKey) {
    return "未配置";
  }
  return `${provider.apiKeySource === "saved" ? "已保存" : "环境变量"} ${maskApiKey(provider.apiKey)}`;
}

function saveKey(provider, apiKey) {
  try {
    saveProviderApiKey(provider, apiKey);
    process.stdout.write(
      `${ui.good("已保存")} ${configPath()}（${provider.id} ${keyLabel(provider)}）\n`,
    );
    return true;
  } catch (error) {
    process.stdout.write(`${ui.warn("保存失败")}：${error?.message ?? error}\n`);
    return false;
  }
}

async function ensureKey(reader, provider) {
  if (provider.apiKey) {
    return "ok";
  }
  process.stdout.write(`\n${ui.bold(provider.label)} 还没有配置 API Key。\n`);
  process.stdout.write(`${ui.dim("没有 Key 时只能查看兜底模型，实际请求会返回 401。")}\n`);
  const entered = await promptSecret(
    reader,
    `请输入 ${provider.apiKeyEnv}（回车跳过，q 取消）: `,
  );
  if (entered === null) {
    return "quit";
  }
  if (!entered) {
    return "skipped";
  }
  return saveKey(provider, entered) ? "ok" : "skipped";
}

// 记住菜单里选择的 provider / 模型，下次启动直接沿用。
function rememberProvider(providerId) {
  try {
    setActiveProvider(providerId);
  } catch (error) {
    process.stdout.write(`${ui.warn("无法保存 provider 偏好")}：${error?.message ?? error}\n`);
  }
}

function rememberModel(provider, model) {
  try {
    updateProviderConfig(provider.id, { model: model.id });
    provider.defaultModel = model.id;
  } catch (error) {
    process.stdout.write(`${ui.warn("无法保存模型偏好")}：${error?.message ?? error}\n`);
  }
}

function printBanner(options) {
  if (options.verbose) process.stdout.write(ui.dim("详细日志已开启") + "\n");
  if (options.dumpDir) process.stdout.write(ui.warn("请求记录含对话和工具内容，保存于 " + options.dumpDir) + "\n");
}

const MAIN_MENU_ITEMS = [
  ["1", "启动 Codex", "在当前目录开始交互会话"],
  ["2", "一次性提问", "执行一次 codex exec，完成后返回菜单"],
  ["3", "切换模型", "按 / 搜索模型，查看上下文和输出上限"],
  ["4", "切换服务商", "选择 Z.ai 或 DeepSeek"],
  ["5", "设置 API Key", "密钥保存在本机配置文件中"],
  ["6", "连接信息", "查看本地地址、模型参数和配置路径"],
  ["7", "恢复会话", "继续最近的会话，或按标题和目录搜索"],
  ["r", "刷新模型列表", "从当前服务商重新获取模型目录"],
  ["q", "退出", "关闭本次启动的适配器"],
].map(([value, label, hint]) => ({ value, label: "[" + value + "] " + label, hint }));

function mainMenuHeader({ provider, model, catalog }, port, host) {
  const lines = [
    ui.title("Codex Adapter") + ui.dim("  v" + VERSION + "   " + clientHost(host) + ":" + port),
    ui.bold(provider.label) + "  ·  " + (model?.id ?? "未选择模型"),
    (provider.apiKey ? ui.good("Key 已配置") : ui.warn("未配置 Key，按 5 设置")) +
      "  ·  " + sourceLabel(catalog?.source) + "  ·  " + (catalog?.models.length ?? 0) + " 个模型",
    "上下文 " + formatNumber(model?.contextWindow) + "   最大输出 " + formatNumber(model?.maxOutputTokens),
  ];
  if (catalog?.error) lines.push(ui.warn("目录异常  " + catalog.error));
  if (provider.modelOverride) lines.push(ui.warn("环境变量已固定模型"));
  lines.push(ui.dim("─".repeat(Math.min(64, Math.max(1, (process.stdout.columns || 80) - 1)))));
  return lines;
}

async function promptMainMenu(reader, state, port, host = "127.0.0.1") {
  const result = await interactiveSelect(reader, {
    headerLines: mainMenuHeader(state, port, host),
    items: MAIN_MENU_ITEMS,
    detail: item => item.hint,
    initialIndex: 0,
    allowBack: false,
    numberSelect: true,
    extraKeys: ["r"],
    footer: "↑↓ 移动  Enter 确认  q 退出  1–7 快捷选择  r 刷新",
    fallbackPrompt: "请选择 [1]: ",
  });
  if (result.type === "item") {
    return { type: "action", value: String(result.item.value) };
  }
  if (result.type === "key") {
    return { type: "action", value: result.key };
  }
  return result;
}

async function selectProvider(reader, providers, currentId) {
  const list = Object.values(providers);
  const currentIndex = Math.max(0, list.findIndex((provider) => provider.id === currentId));
  const result = await interactiveSelect(reader, {
    headerLines: menuHeaderLines("切换服务商"),
    items: list.map((provider, index) => ({
      provider,
      label: `[${index + 1}]${provider.id === currentId ? "*" : " "} ${padEndScreen(provider.label, 20)}  ${keyStatusPlain(provider)}`,
    })),
    initialIndex: currentIndex,
    allowBack: true,
    numberSelect: true,
    footer: "↑↓ 移动  Enter 确认  Esc 返回  q 退出",
    fallbackPrompt: "请选择: ",
  });
  if (result.type === "quit") {
    return { type: "quit" };
  }
  if (result.type !== "item") {
    return { type: "back" };
  }
  return { type: "provider", provider: result.item.provider };
}

async function selectModel(reader, provider, catalog, currentId, refresh) {
  let state = catalog;
  while (true) {
    if (!Array.isArray(state.models) || state.models.length === 0) {
      process.stdout.write(`${ui.warn("没有可用模型，请先刷新或检查 API Key。")}\n`);
      return { type: "back" };
    }
    const currentIndex = Math.max(
      0,
      state.models.findIndex((model) => model.id === currentId),
    );
    const subtitleLines = ["  ● 当前模型    上下文 / 最大输出"];
    if (state.error) {
      subtitleLines.push(`  ${ui.warn(`提示: ${state.error}`)}`);
    }

    const result = await interactiveSelect(reader, {
      headerLines: menuHeaderLines(
        `选择模型 · ${provider.label}（${state.source === "upstream" ? "上游接口" : "内置兜底"}）`,
        subtitleLines,
      ),
      items: state.models,
      searchText: model => model.id,
      renderItem: (model, index, width = 80) => {
        const prefix = "[" + String(index + 1).padStart(2) + "] " + (model.id === currentId ? "● " : "  ");
        if (width < 60) return prefix + model.id;
        const name = padEndScreen(truncateScreen(model.id, width - 34), width - 34);
        return prefix + name + "  " + formatNumber(model.contextWindow).padStart(10) +
          " / " + formatNumber(model.maxOutputTokens).padStart(10);
      },
      detail: model => "上下文 " + formatNumber(model.contextWindow) + "   最大输出 " + formatNumber(model.maxOutputTokens),
      initialIndex: currentIndex,
      allowBack: true,
      numberSelect: false,
      extraKeys: ["r"],
      maxVisible: 12,
      footer: "编号 + Enter  r 刷新  Esc 返回  q 退出",
      fallbackPrompt: "请选择模型: ",
    });
    if (result.type === "quit") {
      return { type: "quit" };
    }
    if (result.type === "back") {
      return { type: "back" };
    }
    if (result.type === "key" && result.key === "r") {
      state = await refresh();
      continue;
    }
    if (result.type === "item") {
      return { type: "model", model: result.item };
    }
  }
}

async function setKeyInteractive(reader, providers, currentId) {
  const list = Object.values(providers);
  const currentIndex = Math.max(0, list.findIndex((provider) => provider.id === currentId));
  const result = await interactiveSelect(reader, {
    headerLines: menuHeaderLines("设置 API Key"),
    items: list.map((provider, index) => ({
      provider,
      label: `[${index + 1}]${provider.id === currentId ? "*" : " "} ${padEndScreen(provider.label, 20)}  ${keyStatusPlain(provider)}`,
    })),
    initialIndex: currentIndex,
    allowBack: true,
    numberSelect: true,
    footer: "↑↓ 移动  Enter 确认  Esc 返回  q 退出",
    fallbackPrompt: "选择服务商: ",
  });
  if (result.type === "quit") {
    return { type: "quit" };
  }
  if (result.type !== "item") {
    return { type: "back" };
  }
  const provider = result.item.provider;
  process.stdout.write(`\n${ui.bold(provider.label)}  ${ui.dim(`当前 ${keyLabel(provider)}`)}\n`);
  const key = await promptSecret(reader, `请输入 ${provider.apiKeyEnv}（回车取消）: `);
  if (key === null) {
    return { type: "quit" };
  }
  if (!key) {
    return { type: "back" };
  }
  if (!saveKey(provider, key)) {
    return { type: "back" };
  }
  return { type: "saved", provider };
}

function showConnectionInfo({ provider, model, catalog }, port, host = "127.0.0.1") {
  const baseUrl = `http://${clientHost(host)}:${port}/${provider.id}/v1`;
  section("连接信息");
  process.stdout.write(`  provider          ${provider.label}（${provider.id}）\n`);
  process.stdout.write(`  base_url          ${baseUrl}\n`);
  process.stdout.write(`  model_catalog_url ${baseUrl}/models\n`);
  process.stdout.write(`  当前模型          ${model?.id ?? "-"}\n`);
  process.stdout.write(
    `  模型参数          context=${formatNumber(model?.contextWindow)}  max_output=${formatNumber(model?.maxOutputTokens)}\n`,
  );
  process.stdout.write(`  模型来源          ${sourceLabel(catalog?.source)}\n`);
  process.stdout.write(`  key 环境变量      ${provider.apiKeyEnv}（${keyLabel(provider)}）\n`);
  process.stdout.write(`  配置文件          ${configPath()}\n`);
  process.stdout.write(`  常驻服务需先设置 ADAPTER_TOKEN，菜单令牌仅本次有效。\n  常驻服务          codex-adapter start --port ${port}\n`);
}

async function commandInteractive(options) {
  const providers = loadProviders();
  const terminalLog = createTerminalLog();
  const catalogOptions = { log: options.verbose ? terminalLog.log : undefined };
  const catalogs = createCatalogs(providers, catalogOptions);
  const reader = createLineReader(process.stdin, process.stdout);
  // 整个交互会话保持 raw 模式：菜单之间只切换“是否处理行输入”，
  // 避免 Windows 上反复 setRawMode 导致 tty 读取停摆、按键突然无响应。
  const ttySession = Boolean(
    process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === "function",
  );
  if (ttySession) {
    try {
      process.stdin.setRawMode(true);
    } catch {
      // 终端不支持 raw 模式时忽略。
    }
    reader.setEcho(true);
  }
  // 沿用上次在菜单里选择的 provider；显式 --provider/--profile 优先。
  const initial = resolveProviderSelection(options, loadConfig().activeProvider);
  let providerId = initial.providerId;
  let provider = providers[providerId];
  let catalog;
  let model;
  let serverInfo;
  let childRunning = false;

  const closeServer = async () => {
    if (!serverInfo) {
      return;
    }
    const { server } = serverInfo;
    serverInfo = undefined;
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 500).unref();
    });
  };

  const onSigint = () => {
    if (childRunning) {
      return;
    }
    void restoreTerminal()
      .catch(() => {})
      .finally(() => closeServer())
      .finally(() => {
        reader.close();
        if (ttySession) {
          try {
            process.stdin.setRawMode(false);
          } catch {
            // 忽略。
          }
        }
        process.exit(130);
      });
  };
  process.on("SIGINT", onSigint);

  async function refreshCatalog(force = false) {
    const loading = ttySession && provider.apiKey && (force || !catalogs[providerId].cached);
    if (loading) process.stdout.write(ui.dim("正在获取 " + provider.label + " 模型列表…"));
    try {
      return await catalogs[providerId].get({ force });
    } finally {
      if (loading) process.stdout.write("\r\x1b[2K");
    }
  }

  // 启动 Codex 子进程；退出后复位终端并恢复菜单输入。
  async function launchCodex(passthrough, label) {
    if (!model) {
      process.stdout.write(`${ui.warn("当前没有可选模型，请先设置 API Key 或刷新模型。")}\n`);
      return;
    }
    if (!provider.apiKey) {
      process.stdout.write(
        `${ui.warn("未配置 API Key，无法启动 Codex。")} 请先按 [5] 设置 API Key。\n`,
      );
      return;
    }

    const codexArgs = buildSessionCodexArgs(
      { model, providerId },
      serverInfo.port,
      passthrough,
      options.host,
    );
    const detail = label ? ` ${ui.dim(label)}` : "";
    process.stdout.write(`\n${ui.dim("正在启动 Codex")} ${ui.bold(model.id)}${detail}\n`);

    childRunning = true;
    reader.pause();
    terminalLog.mute();
    let exitCode = 1;
    try {
      exitCode = await runCodex(codexArgs, serverInfo.token);
    } finally {
      childRunning = false;
      await restoreTerminal();
      terminalLog.unmute();
      reader.clear();
      reader.resume();
    }
    process.stdout.write(`${ui.dim("Codex 已退出")}（${exitCode}）\n`);
  }

  try {
    // 上一个进程（尤其是异常退出的 Codex）可能把终端留在 Win32 输入模式等状态，
    // 进入菜单前先复位一次，避免按键被改写成转义序列。
    if (process.stdout.isTTY) {
      process.stdout.write(TERMINAL_RESET);
    }
    printBanner(options);

    const initialKey = await ensureKey(reader, provider);
    if (initialKey === "quit") {
      return;
    }

    serverInfo = await listenAdapter({
      providers,
      catalogs,
      host: options.host,
      port: options.port,
      providerId,
      verbose: options.verbose,
      dumpDir: options.dumpDir,
      log: terminalLog.log,
    });
    if (options.verbose) log("转接服务已启动，端口 " + serverInfo.port);

    catalog = await refreshCatalog();
    model = presetModel(provider, catalog, options.model, initial.prefer);

    while (true) {
      const menu = await promptMainMenu(
        reader,
        { provider, model, catalog },
        serverInfo.port,
        options.host,
      );
      if (menu.type !== "action") {
        break;
      }
      const answer = String(menu.value ?? "").toLowerCase();

      if (isQuit(answer)) {
        break;
      }

      if (answer === "3") {
        const result = await selectModel(reader, provider, catalog, model?.id, async () => {
          catalog = await refreshCatalog(true);
          return catalog;
        });
        if (result.type === "quit") {
          break;
        }
        if (result.type === "model") {
          if (provider.modelOverride) {
            process.stdout.write(ui.warn("环境变量已固定模型，请先清除对应的 *_MODEL 设置。") + "\n");
            continue;
          }
          model = result.model;
          rememberModel(provider, model);
          process.stdout.write(`${ui.good("已切换模型")} ${model.id} ${ui.dim("（已记住）")}\n`);
        }
        continue;
      }

      if (answer === "4") {
        const result = await selectProvider(reader, providers, providerId);
        if (result.type === "quit") {
          break;
        }
        if (result.type !== "provider") {
          continue;
        }

        const keyState = await ensureKey(reader, result.provider);
        if (keyState === "quit") {
          break;
        }
        provider = result.provider;
        providerId = provider.id;
        rememberProvider(providerId);
        catalog = await refreshCatalog(keyState === "ok" && catalogs[providerId].cached?.source === "fallback");
        model = presetModel(provider, catalog, providerId === initial.providerId ? options.model : undefined);
        process.stdout.write(
          `${ui.good("已切换到")} ${provider.label} ${ui.dim("（已记住）")}\n`,
        );
        continue;
      }

      if (answer === "5") {
        const result = await setKeyInteractive(reader, providers, providerId);
        if (result.type === "quit") {
          break;
        }
        if (result.type === "saved" && result.provider.id !== providerId) {
          const { id } = result.provider;
          catalogs[id] = createCatalogs({ [id]: result.provider }, catalogOptions)[id];
        }
        if (result.type === "saved" && result.provider.id === providerId) {
          catalog = await refreshCatalog(true);
          model = presetModel(provider, catalog, providerId === initial.providerId ? options.model : undefined);
          process.stdout.write(`${ui.good("已按新 Key 刷新模型")}\n`);
        }
        continue;
      }

      if (answer === "6") {
        showConnectionInfo({ provider, model, catalog }, serverInfo.port, options.host);
        await ask(reader, ui.dim("按 Enter 返回"));
        continue;
      }

      if (answer === "r") {
        catalog = await refreshCatalog(true);
        const exists = catalog.models.some((entry) => entry.id === model?.id);
        if (!exists) {
          model = presetModel(provider, catalog, providerId === initial.providerId ? options.model : undefined);
        }
        process.stdout.write(
          `${ui.dim("已刷新")} ${catalog.models.length} 个模型 · 来源 ${sourceLabel(catalog.source)}${catalog.error ? `（${catalog.error}）` : ""}\n`,
        );
        continue;
      }

      let passthrough = [];
      let label = "";
      if (answer === "2") {
        const prompt = await ask(reader, "请输入问题（q 取消）: ");
        if (!prompt || isQuit(prompt)) {
          continue;
        }
        passthrough = ["exec", "--", prompt];
      } else if (answer === "7") {
        const result = await selectCodexSession(reader);
        if (result.type === "quit") {
          break;
        }
        if (result.type !== "session") {
          continue;
        }
        passthrough = result.args;
        label = result.label ?? "";
      } else if (answer !== "1" && answer !== "") {
        process.stdout.write(`${ui.warn("输入无效，请重试。")}\n`);
        continue;
      }

      await launchCodex(passthrough, label);
    }
  } finally {
    process.off("SIGINT", onSigint);
    reader.close();
    if (ttySession) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // 忽略。
      }
    }
    await closeServer();
  }
}

async function main() {
  let options;
  try {
    options = parseCliArgs(commandLineArgs());
  } catch (error) {
    log(`参数错误: ${error.message}`);
    process.exit(2);
  }

  if (options.version) {
    process.stdout.write(`codex-adapter ${VERSION}\n`);
    return;
  }
  if (options.help || options.command === "help") {
    printHelp();
    return;
  }

  try {
    switch (options.command) {
      case "interactive":
        await commandInteractive(options);
        // HTTP keep-alive / 子进程句柄在部分环境会让事件循环一直存活，
        // 表现为按 q 退出后停在菜单、shell 不返回；这里显式结束进程。
        process.exit(0);
        break;
      case "start":
        await commandStart(options);
        process.exit(0);
        break;
      case "models":
        await commandModels(options);
        return;
      case "check":
        await commandCheck(options);
        return;
      case "run": {
        const exitCode = await commandRun(options);
        process.exit(exitCode);
        break;
      }
      case "version":
        process.stdout.write(`codex-adapter ${VERSION}\n`);
        return;
      default:
        printHelp();
    }
  } catch (error) {
    log(`错误: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

const isBundled = typeof __ADAPTER_BUNDLED__ !== "undefined" && __ADAPTER_BUNDLED__;

// 普通 Node 运行时 argv = [node, script, ...args]；
// 单文件可执行程序没有脚本路径，argv 可能是 [exe, ...args] 或 [exe, exe, ...args]。
function commandLineArgs() {
  if (!isBundled) {
    return process.argv.slice(2);
  }
  const args = process.argv.slice(1);
  if (args[0] && (path.relative(process.execPath, path.resolve(args[0])) === "" ||
      args[0] === path.basename(process.execPath))) {
    args.shift();
  }
  return args;
}

const isMain =
  isBundled ||
  Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) {
  main().catch((error) => {
    log(`错误: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
