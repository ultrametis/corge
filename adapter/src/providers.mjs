// 上游 provider 注册表：z.ai Coding Plan 与 DeepSeek 都提供 OpenAI 兼容的
// Chat Completions 接口，但都不支持 Codex 所需的 Responses API，
// 因此需要由本适配层完成协议转换。

export const PROVIDER_IDS = ["zai", "deepseek"];

const THINKING_MODES = ["auto", "enabled", "disabled", "off"];

function readEnv(env, key, fallback) {
  const value = env[key];
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function readFlag(env, key, fallback) {
  const value = readEnv(env, key, undefined);
  if (value === undefined) {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function readThinking(env, key) {
  const value = readEnv(env, key, "auto").toLowerCase();
  return THINKING_MODES.includes(value) ? value : "auto";
}

function storedEntry(stored, providerId) {
  const entry = stored?.providers?.[providerId];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
}

// 已保存的设置优先于环境变量；没有保存值时回退到环境变量。
function pickString(env, envKey, saved, fallback) {
  if (typeof saved === "string" && saved.trim().length > 0) {
    return saved.trim();
  }
  return readEnv(env, envKey, fallback);
}

function pickBool(env, envKey, saved, fallback) {
  if (typeof saved === "boolean") {
    return saved;
  }
  return readFlag(env, envKey, fallback);
}

// 未配置时返回 undefined，表示自动跟随上游 /models 返回的 input_modalities。
function pickOptionalBool(env, envKey, saved) {
  if (typeof saved === "boolean") {
    return saved;
  }
  return readFlag(env, envKey, undefined);
}

function pickThinking(env, envKey, saved) {
  if (typeof saved === "string") {
    const value = saved.toLowerCase();
    if (THINKING_MODES.includes(value)) {
      return value;
    }
  }
  return readThinking(env, envKey);
}

function pickApiKey(env, envKey, saved) {
  const savedKey = typeof saved === "string" ? saved.trim() : "";
  if (savedKey.length > 0) {
    return { apiKey: savedKey, apiKeySource: "saved" };
  }
  const envKeyValue = readEnv(env, envKey, "");
  if (envKeyValue.length > 0) {
    return { apiKey: envKeyValue, apiKeySource: "env" };
  }
  return { apiKey: "", apiKeySource: "none" };
}

export function resolveProviders(env = process.env, stored = null) {
  const zaiStored = storedEntry(stored, "zai");
  const deepseekStored = storedEntry(stored, "deepseek");
  const zaiKey = pickApiKey(env, "ZAI_API_KEY", zaiStored.apiKey);
  const deepseekKey = pickApiKey(env, "DEEPSEEK_API_KEY", deepseekStored.apiKey);

  return {
    zai: {
      id: "zai",
      label: "Z.ai Coding Plan",
      // Coding Plan 专用入口；可通过 ZAI_BASE_URL 指向 open.bigmodel.cn 等兼容入口。
      baseUrl: pickString(
        env,
        "ZAI_BASE_URL",
        zaiStored.baseUrl,
        "https://api.z.ai/api/coding/paas/v4",
      ),
      apiKey: zaiKey.apiKey,
      apiKeySource: zaiKey.apiKeySource,
      apiKeyEnv: "ZAI_API_KEY",
      modelOverride: readEnv(env, "ZAI_MODEL"),
      defaultModel: readEnv(zaiStored, "model"),
      // 仅在 /models 拉取失败时用于兜底展示；正常运行时以接口返回为准。
      fallbackModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash"],
      // 图片能力默认跟随上游 /models 的 input_modalities；显式设置可强制开启/关闭。
      vision: pickOptionalBool(env, "ADAPTER_ZAI_VISION", zaiStored.vision),
      includeUsage: true,
      sendParallelToolCalls: true,
      // auto: 仅当 Codex 请求里带 reasoning 时才附加 thinking 开关。
      thinking: pickThinking(env, "ZAI_THINKING", zaiStored.thinking),
      extraHeaders: {},
    },
    deepseek: {
      id: "deepseek",
      label: "DeepSeek",
      baseUrl: pickString(
        env,
        "DEEPSEEK_BASE_URL",
        deepseekStored.baseUrl,
        "https://api.deepseek.com",
      ),
      apiKey: deepseekKey.apiKey,
      apiKeySource: deepseekKey.apiKeySource,
      apiKeyEnv: "DEEPSEEK_API_KEY",
      modelOverride: readEnv(env, "DEEPSEEK_MODEL"),
      defaultModel: readEnv(deepseekStored, "model"),
      fallbackModels: ["deepseek-flash", "deepseek-v4-pro"],
      vision: pickOptionalBool(env, "ADAPTER_DEEPSEEK_VISION", deepseekStored.vision),
      includeUsage: true,
      // DeepSeek Chat Completions 未文档化 parallel_tool_calls，默认不下发。
      sendParallelToolCalls: false,
      thinking: pickThinking(env, "DEEPSEEK_THINKING", deepseekStored.thinking),
      extraHeaders: {},
    },
  };
}

export function chatCompletionsUrl(provider) {
  return `${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

export function modelsUrl(provider) {
  return `${provider.baseUrl.replace(/\/+$/, "")}/models`;
}

export function providerStatus(provider) {
  return {
    id: provider.id,
    label: provider.label,
    baseUrl: provider.baseUrl,
    model: provider.modelOverride ?? provider.defaultModel ?? provider.fallbackModels?.[0] ?? "auto",
    apiKeyEnv: provider.apiKeyEnv,
    apiKeyConfigured: Boolean(provider.apiKey),
    apiKeySource: provider.apiKeySource ?? (provider.apiKey ? "env" : "none"),
  };
}
