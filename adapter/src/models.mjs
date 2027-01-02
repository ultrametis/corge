import { VERSION } from "./version.mjs";
// 通过上游 /models 接口自动发现模型与上下文/输出上限。
//
// 上游可能返回三种形态：
//   Codex 目录：{ "models": [ { "slug", "context_window", ... } ] }
//   OpenAI 列表：{ "data": [ { "id" }, ... ] }
//   DeepSeek 富字段：{ "data": [ { "id", "max_output_tokens", "input_modalities" } ] }
// 统一归一化后供 /v1/models（Codex 目录）与 /v1/adapter/models（诊断）使用。

import { modelsUrl } from "./providers.mjs";

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15_000;
const NON_CHAT_MODEL = /(embedding|rerank|moderation|whisper|tts|speech)/i;

// 上游没有返回尺寸时的兜底知识；只按模型族匹配，不参与“有哪些模型”的判断。
const SIZE_RULES = [
  { test: /glm-4\.6/i, contextWindow: 200_000, maxOutputTokens: 128_000 },
  { test: /^glm-5\.(?:3|4)(?:-flash)?$/i, contextWindow: 1_048_576, maxOutputTokens: 131_072 },
  { test: /deepseek-(chat|reasoner|coder)/i, contextWindow: 128_000, maxOutputTokens: 8_192 },
  { test: /^deepseek-(?:flash|v4-pro)$/i, contextWindow: 1_048_576, maxOutputTokens: 393_216 },
];
const DEFAULT_SIZE = { contextWindow: 128_000, maxOutputTokens: 16_384 };

function firstPositiveNumber(...values) {
  for (const value of values) {
    const normalized =
      typeof value === "string" ? Number(value.replace(/,/g, "").trim()) : value;
    if (typeof normalized === "number" && Number.isFinite(normalized) && normalized > 0) {
      return Math.round(normalized);
    }
  }
  return undefined;
}

function has1mSuffix(id) {
  return /\[1m\]$/i.test(id);
}

export function inferSizes(id) {
  const base = String(id).replace(/\[1m\]$/i, "");
  const rule = SIZE_RULES.find((candidate) => candidate.test.test(base));
  const size = rule ?? DEFAULT_SIZE;
  return {
    contextWindow: has1mSuffix(id) ? Math.max(size.contextWindow, 1_048_576) : size.contextWindow,
    maxOutputTokens: size.maxOutputTokens,
  };
}

const IMAGE_MODALITY = /^(image|images|image_url|vision)$/i;

export function modelSupportsImage(model) {
  const modalities = Array.isArray(model?.inputModalities) ? model.inputModalities : [];
  return modalities.some((value) => IMAGE_MODALITY.test(String(value ?? "").trim()));
}

// provider.vision 显式设置时优先；未设置（undefined）时按模型的上游 input_modalities 自动判断。
export function resolveModelVision(provider, model) {
  if (typeof provider?.vision === "boolean") {
    return provider.vision;
  }
  return modelSupportsImage(model);
}

function normalizeModalities(raw) {
  const values = Array.isArray(raw) ? raw : [];
  return values
    .map((value) => (typeof value === "string" ? value : value?.name ?? value?.type))
    .filter((value) => typeof value === "string");
}

function toModelRecord(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const id = raw.id ?? raw.slug ?? raw.model ?? raw.name;
  if (typeof id !== "string" || id.trim().length === 0 || NON_CHAT_MODEL.test(id)) {
    return null;
  }
  const inferred = inferSizes(id);
  const upstreamContext =
    firstPositiveNumber(
      raw.context_window,
      raw.context_length,
      raw.max_context_length,
      raw.max_input_tokens,
      raw.max_model_len,
      raw.input_token_limit,
      raw.limits?.context_window,
      raw.limits?.max_input_tokens,
      raw.metadata?.context_window,
      raw.metadata?.context_length,
    );
  const upstreamOutput =
    firstPositiveNumber(
      raw.max_output_tokens,
      raw.max_completion_tokens,
      raw.max_output_length,
      raw.output_token_limit,
      raw.limits?.max_output_tokens,
      raw.metadata?.max_output_tokens,
    );
  const contextWindow = upstreamContext ?? inferred.contextWindow;
  const base = id.replace(/\[1m\]$/i, "");
  const source = SIZE_RULES.some(rule => rule.test.test(base)) ? "inferred" : "default";

  return {
    id: id.trim(),
    displayName: String(raw.display_name ?? raw.displayName ?? raw.name ?? id.trim()),
    description: typeof raw.description === "string" ? raw.description : "",
    contextWindow,
    contextSource: upstreamContext ? "upstream" : has1mSuffix(id) ? "inferred" : source,
    maxOutputTokens: Math.min(upstreamOutput ?? inferred.maxOutputTokens, contextWindow),
    outputSource: upstreamOutput ? "upstream" : source,
    inputModalities: normalizeModalities(raw.input_modalities ?? raw.modalities?.input),
    created: firstPositiveNumber(raw.created, raw.created_at) ?? 0,
  };
}

function extractModelList(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  for (const key of ["models", "data", "result", "items"]) {
    if (Array.isArray(payload?.[key])) {
      return payload[key];
    }
  }
  if (Array.isArray(payload?.result?.data)) {
    return payload.result.data;
  }
  return [];
}

export function normalizeUpstreamModels(payload) {
  const seen = new Set();
  const models = [];
  for (const raw of extractModelList(payload)) {
    const record = toModelRecord(raw);
    if (!record || seen.has(record.id)) {
      continue;
    }
    seen.add(record.id);
    models.push(record);
  }
  return models;
}

function fallbackModels(provider, error) {
  const names = provider.fallbackModels ?? [];
  return {
    models: names
      .map((id) => toModelRecord({ id, display_name: id }))
      .filter((model) => model !== null),
    source: "fallback",
    fetchedAt: Date.now(),
    error: error ? String(error) : null,
  };
}

export class ProviderModelCatalog {
  constructor({ provider, fetchImpl = fetch, ttlMs = DEFAULT_TTL_MS, timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {} }) {
    this.provider = provider;
    this.fetchImpl = fetchImpl;
    this.ttlMs = ttlMs;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.state = null;
    this.inflight = null;
  }

  get cached() {
    return this.state;
  }

  async get({ force = false, staleOk = false } = {}) {
    if (!force && this.state) {
      const stale = Date.now() - this.state.fetchedAt >= this.ttlMs;
      if (!stale) {
        return this.state;
      }
      if (staleOk) {
        // 请求路径不等待刷新，避免 /models 慢时阻塞模型调用。
        void this.refresh().catch(() => {});
        return this.state;
      }
    }
    return this.refresh();
  }

  async refresh() {
    if (this.inflight) {
      return this.inflight;
    }
    this.inflight = this._fetchModels().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  async _fetchModels() {
    if (!this.provider.apiKey) {
      this.state = fallbackModels(this.provider, `未配置 ${this.provider.apiKeyEnv}`);
      return this.state;
    }

    try {
      const response = await this.fetchImpl(modelsUrl(this.provider), {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.provider.apiKey}`,
          "user-agent": "codex-adapter/" + VERSION,
          ...(this.provider.extraHeaders ?? {}),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`上游 /models 返回 ${response.status}: ${body.slice(0, 200)}`);
      }

      const models = normalizeUpstreamModels(await response.json());
      if (models.length === 0) {
        throw new Error("上游 /models 没有返回可用模型");
      }
      this.state = {
        models,
        source: "upstream",
        fetchedAt: Date.now(),
        error: null,
      };
      const first = models[0];
      this.log(
        `[models] ${this.provider.id} 获取到 ${models.length} 个模型，推荐 ${first.id}（context=${first.contextWindow}, max_output=${first.maxOutputTokens}）`,
      );
    } catch (error) {
      // 失败时保留上一次成功的结果，避免运行时突然没有模型可用；
      // 同时更新时间戳做退避，避免每个请求都触发一次 /models。
      const previous = this.state?.source === "upstream" ? this.state : null;
      const base = previous ?? fallbackModels(this.provider, error?.message ?? error);
      this.state = {
        ...base,
        fetchedAt: Date.now(),
        error: String(error?.message ?? error),
      };
      this.log(`[models] ${this.provider.id} 拉取模型失败：${this.state.error}`);
    }

    return this.state;
  }
}

export function createCatalogs(providers, options = {}) {
  return Object.fromEntries(
    Object.values(providers).map((provider) => [provider.id, new ProviderModelCatalog({ provider, ...options })]),
  );
}

function defaultIsCodexDefaultModel(model) {
  return /^(gpt-|codex-|o[1-9]|chatgpt)/i.test(model);
}

/**
 * 把请求里的模型名对齐到上游真实可用的模型。
 * 返回 { model, substituted, reason }。
 */
export function resolveRequestedModel(requestedModel, models, options = {}) {
  const list = models ?? [];
  const override = options.modelOverride;
  if (typeof override === "string" && override.length > 0) {
    return { model: override, substituted: true, reason: "env-override" };
  }

  const requested = typeof requestedModel === "string" ? requestedModel.trim() : "";
  const preferred = list.find(item => item.id === options.defaultModel) ?? list[0];
  if (requested.length === 0) {
    const fallback = preferred?.id;
    return fallback
      ? { model: fallback, substituted: true, reason: "empty" }
      : { model: requested, substituted: false, reason: "empty-no-catalog" };
  }

  const exact = list.find((model) => model.id === requested);
  if (exact) {
    return { model: exact.id, substituted: false, reason: "exact" };
  }

  const insensitive = list.find((model) => model.id.toLowerCase() === requested.toLowerCase());
  if (insensitive) {
    return { model: insensitive.id, substituted: true, reason: "case-insensitive" };
  }

  const suffix = requested.match(/^(.*)\[1m\]$/i);
  if (suffix) {
    const base = list.find((model) => model.id.toLowerCase() === suffix[1].toLowerCase());
    if (base) {
      return { model: `${base.id}[1m]`, substituted: true, reason: "1m-suffix" };
    }
  }

  const isCodexDefault = options.isCodexDefaultModel ?? defaultIsCodexDefaultModel;
  if (isCodexDefault(requested) && list.length > 0) {
    // Codex 自带的默认模型（gpt-*）在上游并不存在，自动换成推荐模型。
    return { model: preferred.id, substituted: true, reason: "codex-default" };
  }

  return { model: requested, substituted: false, reason: "passthrough" };
}
