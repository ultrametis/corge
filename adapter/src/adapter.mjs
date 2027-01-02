#!/usr/bin/env node
// Codex CLI 转接层：对外暴露 OpenAI Responses API，对内调用
// z.ai Coding Plan / DeepSeek 的 OpenAI 兼容 Chat Completions API。

import { VERSION } from "./version.mjs";
import { postChatCompletions, readUpstreamText, upstreamErrorPayload } from "./upstream.mjs";
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  PROVIDER_IDS,
  chatCompletionsUrl,
  modelsUrl,
  providerStatus,
  resolveProviders,
} from "./providers.mjs";
import { buildCodexCatalog } from "./catalog.mjs";
import { loadConfig } from "./config-store.mjs";
import { createCatalogs, resolveModelVision, resolveRequestedModel } from "./models.mjs";
import { buildChatRequest } from "./request.mjs";
import { encodeSseEvent, parseSseStream } from "./sse.mjs";
import { ResponsesTranslator, createResponseId, translateChatCompletion } from "./stream.mjs";

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export function clientHost(host) {
  const value = typeof host === "string" ? host.trim() : "";
  // 通配监听地址不能直接作为客户端连接地址。
  if (value === "" || value === "0.0.0.0" || value === "::" || value === "[::]") {
    return "127.0.0.1";
  }
  if (value.includes(":") && !value.startsWith("[")) {
    return `[${value}]`;
  }
  return value;
}

function defaultLog(message) {
  process.stderr.write(`${message}\n`);
}

function jsonResponse(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function errorResponse(res, status, message, type = "invalid_request_error") {
  jsonResponse(res, status, { error: { message, type } });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("请求体过大（超过 64MB）");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function matchRoute(pathname, defaultProvider) {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  let providerId = null;
  if (segments.length > 0 && PROVIDER_IDS.includes(segments[0])) {
    providerId = segments.shift();
  }
  return {
    providerId: providerId ?? defaultProvider,
    route: segments.join("/"),
  };
}

function dumpPayload(dumpDir, providerId, kind, payload) {
  if (!dumpDir) {
    return;
  }
  mkdirSync(dumpDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dumpDir, `${stamp}-${providerId}-${kind}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
}

async function handleResponses(req, res, { provider, catalog, verbose, dumpDir, log }) {
  if (!provider.apiKey) {
    errorResponse(
      res,
      401,
      `未配置 ${provider.apiKeyEnv}。请先设置该环境变量并重启适配器（provider: ${provider.id}）。`,
      "authentication_error",
    );
    return;
  }

  const controller = new AbortController();
  let finished = false;
  res.on("close", () => {
    if (!finished) {
      controller.abort();
    }
  });
  res.on("error", () => {
    if (!finished) {
      controller.abort();
    }
  });

  let body;
  const raw = await readBody(req);
  try {
    body = JSON.parse(raw);
  } catch {
    errorResponse(res, 400, "请求体不是合法 JSON");
    return;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    errorResponse(res, 400, "请求体必须是 JSON 对象");
    return;
  }

  // 模型名以输入 key 后从上游 /models 自动获取的列表为准。
  // 使用 staleOk：缓存过期时先响应请求，模型列表在后台刷新，避免阻塞对话。
  const catalogState = await catalog.get({ staleOk: true });
  if (controller.signal.aborted || res.destroyed) return;
  if (catalogState.error && verbose) {
    log(`[models] ${provider.id} 使用${catalogState.source === "upstream" ? "缓存" : "兜底"}模型列表：${catalogState.error}`);
  }
  const resolution = resolveRequestedModel(body.model, catalogState.models, {
    modelOverride: provider.modelOverride,
    defaultModel: provider.defaultModel,
  });
  if (resolution.substituted && resolution.model !== body.model) {
    log(
      `[model] ${provider.id} 请求模型 ${body.model ?? "(未指定)"}，改用 ${resolution.model}（${resolution.reason}）`,
    );
  }
  body.model = resolution.model;

  const catalogModel =
    catalogState.models.find((item) => item.id === resolution.model) ??
    catalogState.models.find((item) => item.id === resolution.model.replace(/\[1m\]$/i, ""));
  const effectiveVision = resolveModelVision(provider, catalogModel);
  const { chat, registry, model } = buildChatRequest(body, { ...provider, vision: effectiveVision });
  if (verbose) {
    log(
      `-> ${provider.id} model=${model} messages=${chat.messages.length} tools=${chat.tools?.length ?? 0} stream=${chat.stream}`,
    );
  }
  dumpPayload(dumpDir, provider.id, "responses-request", body);
  dumpPayload(dumpDir, provider.id, "chat-request", chat);

  if (res.destroyed || controller.signal.aborted) return;
  let upstream;
  try {
    upstream = await postChatCompletions(provider, chat, controller.signal, log);
  } catch (error) {
    finished = true;
    if (!controller.signal.aborted && !res.writableEnded && !res.destroyed) {
      const status = error?.status ?? 502;
      log(`<- ${provider.id} ${error?.message ?? error}`);
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          upstreamErrorPayload(provider, error?.message ?? String(error), status, error?.code ?? "upstream_fetch_failed"),
        ),
      );
    }
    return;
  }
  if (!upstream.ok) {
    const errorText = await readUpstreamText(upstream, 1024 * 1024);
    finished = true;
    log(`<- ${provider.id} HTTP ${upstream.status}: ${errorText.slice(0, 400)}`);
    const headers = { "content-type": "application/json; charset=utf-8" };
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) {
      headers["retry-after"] = retryAfter;
    }
    res.writeHead(upstream.status, headers);
    res.end(JSON.stringify(upstreamErrorPayload(provider, errorText, upstream.status)));
    return;
  }

  if (!chat.stream) {
    const text = await readUpstreamText(upstream);
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      finished = true;
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(upstreamErrorPayload(provider, "上游返回的不是合法 JSON", 502)));
      return;
    }
    dumpPayload(dumpDir, provider.id, "chat-response", payload);
    if (!Array.isArray(payload?.choices) || payload.choices.length === 0 || payload?.error) {
      // 上游有时用 200 + error JSON 表示失败，不能让 Codex 收到“空回复”。
      finished = true;
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(upstreamErrorPayload(provider, JSON.stringify(payload), 502)));
      return;
    }
    const translated = translateChatCompletion(payload, {
      responseId: createResponseId(),
      model,
      registry,
    });
    if (translated.status === "completed" && translated.output.length === 0) {
      finished = true;
      res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(upstreamErrorPayload(provider, "上游返回了空回复", 502)));
      return;
    }
    finished = true;
    jsonResponse(res, 200, translated, { "openai-model": model });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "openai-model": model,
  });

  const translator = new ResponsesTranslator({
    responseId: createResponseId(),
    model,
    registry,
    emit: (type, payload) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(encodeSseEvent(type, payload));
      }
    },
  });
  translator.start();

  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    // 明确是 JSON 时按错误处理；缺少 content-type 的 SSE 仍尝试解析。
    const text = await readUpstreamText(upstream, 1024 * 1024).catch(error => {
      translator.fail(error.message, error.code);
      return "";
    });
    translator.fail(`上游未返回 SSE 流（Content-Type: ${contentType}）：${text.slice(0, 500)}`);
    finished = true;
    res.end();
    return;
  }

  let failed = false;
  let sawChunk = false;
  let sawDone = false;
  const configured = Number(process.env.ADAPTER_STREAM_IDLE_TIMEOUT_MS || 120_000);
  const idleMs = Number.isFinite(configured) && configured >= 0 ? configured : 120_000;
  let timer;
  let timedOut = false;
  function resetIdleTimer() {
    clearTimeout(timer);
    if (!idleMs) return;
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
    timer.unref?.();
  }
  resetIdleTimer();
  try {
    for await (const event of parseSseStream(upstream.body)) {
      if (event.data.trim() === "[DONE]") {
        sawDone = true;
        break;
      }
      if (event.event === "error") {
        let message = event.data;
        try {
          const parsed = JSON.parse(event.data);
          message = parsed?.error?.message ?? parsed?.message ?? message;
        } catch {
          // 保持原文。
        }
        translator.fail(message);
        failed = true;
        break;
      }
      let chunk;
      try {
        chunk = JSON.parse(event.data);
      } catch {
        throw new Error("上游 SSE 数据不是合法 JSON");
      }
      resetIdleTimer();
      sawChunk = true;
      if (chunk?.error) {
        translator.fail(chunk.error.message ?? JSON.stringify(chunk.error), chunk.error.code);
        failed = true;
        break;
      }
      translator.onChatChunk(chunk);
      if (res.writableNeedDrain) {
        clearTimeout(timer);
        await once(res, "drain", { signal: controller.signal });
        resetIdleTimer();
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      translator.fail(error?.message ?? String(error));
      failed = true;
    }
  }

  clearTimeout(timer);
  if (timedOut) {
    translator.fail("上游流式响应超时（" + idleMs + "ms）", "upstream_idle_timeout");
  } else if (!failed && !controller.signal.aborted) {
    if (sawChunk && !sawDone && !translator.finishReason) {
      translator.fail("上游流提前结束，未收到结束标记", "upstream_truncated");
    } else if (sawChunk) {
      translator.finish();
    } else {
      translator.fail("上游流结束但没有返回任何数据");
    }
  }
  finished = true;
  res.end();
}
function catalogSummary(state) {
  if (!state) {
    return { source: "pending", count: 0 };
  }
  const first = state.models?.[0];
  return {
    source: state.source,
    count: state.models?.length ?? 0,
    fetchedAt: state.fetchedAt,
    error: state.error,
    recommended: first?.id ?? null,
    recommendedContextWindow: first?.contextWindow,
    recommendedMaxOutputTokens: first?.maxOutputTokens,
  };
}

export function createAdapterServer(options = {}) {
  const token = options.token ?? process.env.ADAPTER_TOKEN;
  if (typeof token !== "string" || !/^[!-~]+$/.test(token)) {
    throw new Error("独立启动请设置 ADAPTER_TOKEN（独立随机令牌，不含空格），或使用 codex-adapter run");
  }
  const expected = Buffer.from("Bearer " + token);
  const providers = options.providers ?? resolveProviders();
  const defaultProvider = options.defaultProvider ?? "zai";
  const verbose = Boolean(options.verbose);
  const dumpDir = options.dumpDir;
  const log = options.log ?? defaultLog;

  if (!providers[defaultProvider]) {
    throw new Error(`未知 provider: ${defaultProvider}`);
  }

  const catalogs =
    options.catalogs ?? createCatalogs(providers, { log, ttlMs: options.modelsTtlMs, fetchImpl: options.fetchImpl });

  return http.createServer(async (req, res) => {
    try {
      const supplied = Buffer.from(req.headers.authorization ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.setHeader("www-authenticate", "Bearer");
        errorResponse(res, 401, "需要有效的 ADAPTER_TOKEN", "authentication_error");
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const { providerId, route } = matchRoute(url.pathname, defaultProvider);
      const provider = providers[providerId];
      if (!provider) {
        errorResponse(res, 404, `未知 provider: ${providerId}`, "not_found");
        return;
      }
      const catalog = catalogs[providerId];

      if (req.method === "GET" && route === "healthz") {
        jsonResponse(res, 200, {
          ok: true,
          version: VERSION,
          defaultProvider,
          providers: Object.values(providers).map((item) => ({
            ...providerStatus(item),
            models: catalogSummary(catalogs[item.id]?.cached),
          })),
        });
        return;
      }

      // Codex 的 model_catalog_url 指向这里，返回 Codex ModelInfo 目录。
      if (req.method === "GET" && route === "v1/models") {
        const state = await catalog.get();
        jsonResponse(res, 200, { models: buildCodexCatalog(state.models, provider) });
        return;
      }

      // 诊断端点：返回归一化后的模型名与输入/输出上限。
      if (req.method === "GET" && route === "v1/adapter/models") {
        const state = await catalog.get({ force: url.searchParams.has("refresh") });
        jsonResponse(res, 200, {
          provider: provider.id,
          source: state.source,
          fetchedAt: state.fetchedAt,
          error: state.error,
          recommended: state.models[0]?.id ?? null,
          models: state.models,
        });
        return;
      }

      if (req.method === "POST" && route === "v1/responses") {
        await handleResponses(req, res, { provider, catalog, verbose, dumpDir, log });
        return;
      }

      if (req.method === "GET" && route === "") {
        jsonResponse(res, 200, {
          name: "codex-adapter",
          version: VERSION,
          defaultProvider,
          endpoints: [
            "/zai/v1/responses",
            "/deepseek/v1/responses",
            "/zai/v1/models",
            "/zai/v1/adapter/models",
            "/healthz",
          ],
          upstreams: Object.values(providers).map((item) => ({
            id: item.id,
            baseUrl: item.baseUrl,
            chat: chatCompletionsUrl(item),
            models: modelsUrl(item),
          })),
        });
        return;
      }

      errorResponse(res, 404, `未找到路由: ${req.method} ${url.pathname}`, "not_found");
    } catch (error) {
      if (res.writableEnded || res.destroyed) {
        return;
      }
      if (res.headersSent) {
        // 流式响应已经发出，无法再改状态码，直接中断连接。
        res.destroy();
        return;
      }
      const status = error?.status ?? 500;
      log(`adapter error: ${error?.stack ?? error}`);
      jsonResponse(res, status, { error: { message: error?.message ?? "适配器内部错误", type: "adapter_error", code: error.code } });
    }
  });
}

function printHelp() {
  process.stdout.write(`codex-adapter ${VERSION}

把 Codex CLI 的 Responses API 转接到 z.ai Coding Plan / DeepSeek。

用法:
  node src/adapter.mjs [选项]

选项:
  --host <host>        监听地址，默认 127.0.0.1
  --port <port>        监听端口，默认 8787
  --provider <id>      /v1/* 路由使用的默认 provider: zai | deepseek
  --dump-dir <dir>     把请求/响应落盘，便于排查
  --verbose            打印每次请求摘要
  --check              填入 key 后拉取上游模型列表，打印模型名与输入/输出上限
  -h, --help           显示帮助

环境变量:
  ZAI_API_KEY            z.ai API Key
  ZAI_BASE_URL           默认 https://api.z.ai/api/coding/paas/v4
                         国内智谱入口可用 https://open.bigmodel.cn/api/coding/paas/v4
  ZAI_MODEL              强制指定模型（默认使用上游 /models 返回的首个模型）
  ZAI_THINKING           auto | enabled | disabled | off，默认 auto
  ADAPTER_ZAI_VISION     设为 1/0 强制开启或关闭图片转发；不设置则跟随上游 input_modalities
  DEEPSEEK_API_KEY       DeepSeek API Key
  DEEPSEEK_BASE_URL      默认 https://api.deepseek.com
  DEEPSEEK_MODEL         强制指定模型（默认使用上游 /models 返回的首个模型）
  DEEPSEEK_THINKING      auto | enabled | disabled | off，默认 auto
  ADAPTER_DEEPSEEK_VISION 设为 1/0 强制开启或关闭图片转发；不设置则跟随上游 input_modalities
  ADAPTER_DEFAULT_PROVIDER 未显式传 --provider 时使用的默认 provider
  ADAPTER_TOKEN                    独立服务必填，客户端使用相同的 Bearer 令牌，run 和菜单自动生成
  ADAPTER_BODY_TIMEOUT_MS          读取非 SSE 响应体的超时毫秒数（默认 120000，0 禁用）
  ADAPTER_UPSTREAM_TIMEOUT_MS 等待上游响应头的超时毫秒数，默认 60000，0 表示禁用
  ADAPTER_STREAM_IDLE_TIMEOUT_MS   等待下一个 SSE 数据事件的超时毫秒数（默认 120000，0 禁用）
  ADAPTER_MODEL_TEMPLATE 覆盖内置的模型目录模板文件路径
  ADAPTER_MODEL_PROMPT   覆盖内置的 instructions 模板文件路径

模型发现:
  GET /<provider>/v1/models           Codex 目录格式（含模型名与 context_window）
  GET /<provider>/v1/adapter/models   诊断格式（含 contextWindow / maxOutputTokens）

Codex 端把 base_url 与 model_catalog_url 指向:
  http://127.0.0.1:<port>/zai/v1
  http://127.0.0.1:<port>/zai/v1/models
  http://127.0.0.1:<port>/deepseek/v1
  http://127.0.0.1:<port>/deepseek/v1/models
`);
}

function parseArgs(argv) {
  const options = {
    host: "127.0.0.1",
    port: 8787,
    provider: process.env.ADAPTER_DEFAULT_PROVIDER ?? "zai",
    verbose: false,
    dumpDir: undefined,
    check: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--host":
        options.host = argv[++index];
        break;
      case "--port":
        options.port = Number(argv[++index]);
        break;
      case "--provider":
      case "--default-provider":
        options.provider = argv[++index];
        break;
      case "--dump-dir":
        options.dumpDir = argv[++index];
        break;
      case "--verbose":
        options.verbose = true;
        break;
      case "--check":
        options.check = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数: ${arg}`);
    }
  }

  if (!PROVIDER_IDS.includes(options.provider)) {
    throw new Error(`--provider 只能是 ${PROVIDER_IDS.join(" / ")}`);
  }
  if (typeof options.host !== "string" || options.host.trim().length === 0) {
    // host 为 undefined 时 Node 会监听所有网卡，可能把带 key 的适配器暴露到局域网。
    throw new Error("--host 需要非空值");
  }
  options.host = options.host.trim();
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error("--port 必须是 0-65535 的整数");
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }

  const providers = resolveProviders(process.env, loadConfig());
  const catalogs = createCatalogs(providers, { log: defaultLog });

  if (options.check) {
    for (const provider of Object.values(providers)) {
      const status = providerStatus(provider);
      const key = status.apiKeyConfigured ? "已配置" : "未配置";
      process.stdout.write(
        `${status.id.padEnd(8)} ${status.label.padEnd(18)} ${status.baseUrl}  ${status.apiKeyEnv}=${key}（来源: ${status.apiKeySource}）\n`,
      );
      const state = await catalogs[provider.id].get({ force: true });
      process.stdout.write(`  来源: ${state.source}${state.error ? `（${state.error}）` : ""}\n`);
      for (const model of state.models) {
        process.stdout.write(
          `  - ${model.id.padEnd(28)} context=${model.contextWindow}  max_output=${model.maxOutputTokens}\n`,
        );
      }
    }
    return;
  }

  const server = createAdapterServer({
    providers,
    catalogs,
    defaultProvider: options.provider,
    verbose: options.verbose,
    dumpDir: options.dumpDir,
  });

  server.on("error", (error) => {
    process.stderr.write(`适配器启动失败: ${error.message}\n`);
    process.exit(1);
  });

  server.listen(options.port, options.host, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : options.port;
    const connectHost = clientHost(options.host);
    process.stdout.write(`codex-adapter ${VERSION} 已启动: http://${options.host}:${port}\n`);
    for (const provider of Object.values(providers)) {
      const status = providerStatus(provider);
      const key = status.apiKeyConfigured ? "已配置" : "未配置";
      process.stdout.write(
        `  ${status.id.padEnd(8)} -> ${status.baseUrl}  (${status.apiKeyEnv}=${key}, 来源: ${status.apiKeySource})\n`,
      );
    }
    process.stdout.write(`  Codex base_url: http://${connectHost}:${port}/${options.provider}/v1\n`);
    process.stdout.write(`  Codex model_catalog_url: http://${connectHost}:${port}/${options.provider}/v1/models\n`);

    // 后台拉取模型列表；失败时请求路径会自动使用兜底模型。
    for (const provider of Object.values(providers)) {
      void catalogs[provider.id]
        .get()
        .then((state) => {
          const first = state.models[0];
          if (first) {
            process.stdout.write(
              `  ${provider.id} 推荐模型: ${first.id}（context=${first.contextWindow}, max_output=${first.maxOutputTokens}, 来源=${state.source}）\n`,
            );
          }
        })
        .catch(() => {});
    }
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
