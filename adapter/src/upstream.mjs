import { chatCompletionsUrl } from "./providers.mjs";
import { VERSION } from "./version.mjs";

const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 60_000;

// 限制解压后的字节数，避免错误页或非流式 JSON 无限增长。
export async function readUpstreamText(response, limit = 64 * 1024 * 1024) {
  if (!response.body) return "";
  const configured = Number(process.env.ADAPTER_BODY_TIMEOUT_MS || 120_000);
  const ms = Number.isFinite(configured) && configured >= 0 ? configured : 120_000;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let expired = false;
  const timer = ms ? setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, ms) : undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (expired) {
        throw Object.assign(new Error("读取上游响应体超时"), { status: 504, code: "upstream_body_timeout" });
      }
      if (done) return Buffer.concat(chunks, size).toString("utf8");
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw Object.assign(new Error("上游响应体过大"), { status: 502, code: "upstream_body_too_large" });
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error.status) throw error;
    throw Object.assign(new Error("上游响应体读取失败", { cause: error }), { status: 502 });
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

function stripKnownUnsupportedFields(chat, errorText) {
  // 仅允许降级用量统计，保留输出限制、工具选择和结构化输出等约束。
  if (!chat.stream_options || !/\bstream_options\b/i.test(errorText) ||
      !/unsupported|unrecognized|unknown (?:field|parameter|argument)|not supported|不支持|无法识别/i.test(errorText)) {
    return null;
  }
  const { stream_options, ...next } = chat;
  return next;
}

function upstreamHeadersTimeoutMs() {
  const raw = process.env.ADAPTER_UPSTREAM_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  }
  const value = Number(raw);
  // 0 表示禁用；非法值回退默认值。
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS;
  }
  return value;
}

function describeFetchError(error) {
  const message = error?.message ?? String(error);
  const cause = error?.cause;
  if (!cause) {
    return message;
  }
  const detail = cause.code ? `${cause.code}: ${cause.message ?? cause}` : (cause.message ?? String(cause));
  return `${message}（${detail}）`;
}

async function fetchUpstream(url, options, signal) {
  const timeoutMs = upstreamHeadersTimeoutMs();
  if (!timeoutMs) {
    try {
      return await fetch(url, { ...options, signal });
    } catch (error) {
      const wrapped = new Error(`请求上游失败: ${describeFetchError(error)}`, { cause: error });
      wrapped.code = "upstream_fetch_failed";
      wrapped.status = 502;
      throw wrapped;
    }
  }

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  timer.unref?.();
  try {
    // 只限制等待响应头的时间；拿到响应后清理定时器，避免打断长输出流。
    return await fetch(url, { ...options, signal: AbortSignal.any([signal, timeout.signal]) });
  } catch (error) {
    if (timeout.signal.aborted && !signal.aborted) {
      const timeoutError = new Error(`上游在 ${timeoutMs}ms 内未返回响应头`);
      timeoutError.code = "upstream_timeout";
      timeoutError.status = 504;
      throw timeoutError;
    }
    const wrapped = new Error(`请求上游失败: ${describeFetchError(error)}`, { cause: error });
    wrapped.code = "upstream_fetch_failed";
    wrapped.status = 502;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

export async function postChatCompletions(provider, payload, signal, log) {
  const url = chatCompletionsUrl(provider);
  const headers = {
    "content-type": "application/json",
    accept: payload.stream ? "text/event-stream" : "application/json",
    authorization: `Bearer ${provider.apiKey}`,
    "user-agent": `codex-adapter/${VERSION}`,
    ...(provider.extraHeaders ?? {}),
  };

  const send = body => fetchUpstream(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, signal);

  const response = await send(payload);
  if (response.status !== 400 || !payload.stream_options) return response;
  const text = await readUpstreamText(response, 1024 * 1024);
  const retryPayload = stripKnownUnsupportedFields(payload, text);
  if (!retryPayload) return new Response(text, { status: 400, headers: response.headers });
  log("上游不支持 stream_options，已去掉后重试一次");
  return send(retryPayload);
}

export function upstreamErrorPayload(provider, errorText, status, code = `upstream_http_${status}`) {
  let message = errorText?.trim() || `upstream HTTP ${status}`;
  try {
    const parsed = JSON.parse(errorText);
    const upstreamMessage = parsed?.error?.message ?? parsed?.message;
    if (typeof upstreamMessage === "string" && upstreamMessage.length > 0) {
      message = upstreamMessage;
    }
  } catch {
    // 上游返回的不是 JSON，直接使用原文。
  }
  return {
    error: {
      message: `${provider.label} 上游返回 ${status}: ${message}`,
      type: "upstream_error",
      code,
    },
  };
}

