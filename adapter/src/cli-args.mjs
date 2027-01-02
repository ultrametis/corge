import { clientHost } from "./adapter.mjs";
import { PROVIDER_IDS } from "./providers.mjs";

const PRESETS = {
  zai: { provider: "zai", prefer: [/glm-5\.4/i, /glm-(?!.*flash)/i] },
  deepseek: { provider: "deepseek", prefer: [/flash/i] },
  "deepseek-pro": { provider: "deepseek", prefer: [/v4-pro/i] },
};

const COMMANDS = new Set(["interactive", "start", "models", "check", "run", "help", "version"]);

export function parseCliArgs(argv) {
  const options = {
    // 不带子命令时进入交互模式；启动常驻服务用显式的 start。
    command: "interactive",
    host: "127.0.0.1",
    port: 8787,
    provider: undefined,
    profile: undefined,
    model: undefined,
    dumpDir: undefined,
    verbose: false,
    json: false,
    help: false,
    version: false,
    passthrough: [],
  };

  let index = 0;
  if (argv[0] && COMMANDS.has(argv[0])) {
    options.command = argv[0];
    index = 1;
  }

  for (; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      options.passthrough.push(...argv.slice(index + 1));
      break;
    }
    if (options.command === "run" && !arg.startsWith("-")) {
      // run 之后第一个非选项参数起，全部转交给 codex。
      options.passthrough.push(...argv.slice(index));
      break;
    }
    if (["--host", "--port", "--provider", "--profile", "-p", "--model", "-m", "--dump-dir"].includes(arg)) {
      const value = argv[index + 1];
      if (!value?.trim() || value.startsWith("--")) throw new Error(arg + " 需要非空值");
    }
    switch (arg) {
      case "--host":
        options.host = argv[++index];
        break;
      case "--port":
        options.port = Number(argv[++index]);
        break;
      case "--provider":
        options.provider = argv[++index];
        break;
      case "--profile":
      case "-p":
        options.profile = argv[++index];
        break;
      case "--model":
      case "-m":
        options.model = argv[++index];
        break;
      case "--dump-dir":
        options.dumpDir = argv[++index];
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--version":
      case "-v":
        options.version = true;
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (options.provider && !PROVIDER_IDS.includes(options.provider)) {
    throw new Error(`--provider 只能是 ${PROVIDER_IDS.join(" / ")}`);
  }
  if (options.profile && !Object.hasOwn(PRESETS, options.profile)) {
    throw new Error(`--profile 只能是 ${Object.keys(PRESETS).join(" / ")}`);
  }
  if (typeof options.host !== "string" || options.host.trim().length === 0) {
    // host 为空时 Node 会监听所有网卡，可能暴露带 key 的本地服务。
    throw new Error("--host 需要非空值");
  }
  options.host = options.host.trim();
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error("--port 必须是 0-65535 的整数");
  }
  return options;
}

function escapeTomlString(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, " ");
}

export function buildProviderTable({ port, providerId, host = "127.0.0.1" }) {
  const baseUrl = `http://${clientHost(host)}:${port}/${providerId}/v1`;
  const table = [
    "model_providers.codex_adapter={",
    ' name = "codex-adapter",',
    ` base_url = "${escapeTomlString(baseUrl)}",`,
    ` model_catalog_url = "${escapeTomlString(`${baseUrl}/models`)}",`,
    ' env_key = "ADAPTER_TOKEN",',
    ' wire_api = "responses",',
    " request_max_retries = 1,",
    " stream_max_retries = 1",
    " }",
  ].join("");
  return table;
}

export function buildCodexArgs({ providerTable, model, contextWindow, passthrough = [] }) {
  const args = [
    "-c",
    providerTable,
    "-c",
    'model_provider = "codex_adapter"',
    "-c",
    `model = "${escapeTomlString(model)}"`,
  ];
  if (Number.isFinite(contextWindow) && contextWindow > 0) {
    args.push("-c", `model_context_window = ${contextWindow}`);
  }
  args.push(...passthrough);
  return args;
}

export function pickModel(models, { model, prefer } = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    return undefined;
  }
  if (model) {
    const exact = models.find((entry) => entry.id === model);
    if (exact) {
      return exact;
    }
    const base = model.replace(/\[1m\]$/i, "");
    const baseMatch = models.find((entry) => entry.id === base);
    return baseMatch ? { ...baseMatch, id: model } : { id: model };
  }
  if (prefer) {
    const patterns = Array.isArray(prefer) ? prefer : [prefer];
    for (const pattern of patterns) {
      const preferred = models.find((entry) => pattern.test(entry.id));
      if (preferred) {
        return preferred;
      }
    }
  }
  return models[0];
}

export function resolveProviderSelection(options, savedProvider) {
  const preset = options.profile ? PRESETS[options.profile] : undefined;
  // 优先显式参数，其次 --profile，再其次上次在交互菜单里选的 provider。
  const stored = PROVIDER_IDS.includes(savedProvider) ? savedProvider : undefined;
  const providerId = options.provider ?? preset?.provider ?? stored ?? "zai";
  return {
    providerId,
    // 只有 preset 与最终 provider 一致时才应用它的偏好，避免 --provider 与 --profile 冲突。
    prefer: preset && preset.provider === providerId ? preset.prefer : undefined,
  };
}

export function presetModel(provider, catalog, requested, preferOverride, { usePresetFallback = true } = {}) {
  if (provider.modelOverride) return pickModel(catalog.models, { model: provider.modelOverride });
  // 显式 --model 严格照用；保存的偏好若已不在上游列表里则回退到推荐模型。
  if (requested) {
    return pickModel(catalog.models, { model: requested });
  }
  const saved = provider.defaultModel;
  if (saved) {
    const base = saved.replace(/\[1m\]$/i, "");
    if (catalog.models.some(entry => entry.id === saved || entry.id === base)) {
      return pickModel(catalog.models, { model: saved });
    }
  }
  return pickModel(catalog.models, {
    prefer: preferOverride ?? (usePresetFallback ? PRESETS[provider.id]?.prefer : undefined),
  });
}

export function buildSessionCodexArgs({ model, providerId }, port, passthrough = [], host = "127.0.0.1") {
  const providerTable = buildProviderTable({
    port,
    providerId,
    host,
  });
  return buildCodexArgs({
    providerTable,
    model: model.id,
    contextWindow: model.contextWindow,
    passthrough,
  });
}

