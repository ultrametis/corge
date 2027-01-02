// Chat Completions 流式增量 -> Codex 可消费的 Responses SSE 事件。
//
// 关键事件（Codex 只依赖这些）：
//   response.created
//   response.output_item.added / response.output_item.done
//   response.output_text.delta
//   response.reasoning_summary_text.delta
//   response.completed

import { randomUUID } from "node:crypto";

function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function mapUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return undefined;
  }
  const inputTokens = finiteNumber(usage.prompt_tokens);
  const outputTokens = finiteNumber(usage.completion_tokens);
  return {
    input_tokens: inputTokens,
    input_tokens_details: {
      cached_tokens: finiteNumber(
        usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens,
      ),
      cache_write_tokens: 0,
    },
    output_tokens: outputTokens,
    output_tokens_details: {
      reasoning_tokens: finiteNumber(usage.completion_tokens_details?.reasoning_tokens),
    },
    total_tokens: finiteNumber(usage.total_tokens, inputTokens + outputTokens),
  };
}

function invalidTool(message) {
  return Object.assign(new Error(message), { status: 502 });
}

function validateArguments(args, kind) {
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    throw invalidTool("上游工具参数不是完整的 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidTool("上游工具参数必须是 JSON 对象");
  }
  if (kind === "custom" && typeof parsed.input !== "string") {
    throw invalidTool("自定义工具缺少 input 字符串");
  }
  return parsed;
}

function incompleteReasonForFinish(finishReason) {
  if (finishReason === "length") {
    return "max_output_tokens";
  }
  if (finishReason === "content_filter") {
    return "content_filter";
  }
  return null;
}

function messagePhaseForFinish(finishReason, hasToolCalls) {
  if (hasToolCalls || finishReason === "tool_calls") {
    return "commentary";
  }
  if (finishReason === "stop") {
    return "final_answer";
  }
  return null;
}

export class ResponsesTranslator {
  constructor({ responseId, model, registry, emit }) {
    this.responseId = responseId;
    this.model = model;
    this.registry = registry;
    this.emit = emit;
    this.createdAt = Math.floor(Date.now() / 1000);
    /** @type {Array<object>} 按创建顺序保存输出项 */
    this.items = [];
    this.textItem = null;
    this.reasoningItem = null;
    /** @type {Map<string, object>} Chat 工具调用 key（index/id）-> 输出项 */
    this.toolCalls = new Map();
    this.usage = undefined;
    this.finishReason = undefined;
    this.completed = false;
  }

  start() {
    this.emit("response.created", {
      response: {
        id: this.responseId,
        object: "response",
        created_at: this.createdAt,
        status: "in_progress",
        model: this.model,
        output: [],
      },
    });
  }

  onChatChunk(chunk) {
    if (!chunk || typeof chunk !== "object") {
      return;
    }
    if (chunk.usage) {
      this.usage = chunk.usage;
    }
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!choice) {
      return;
    }
    if (choice.finish_reason) {
      this.finishReason = choice.finish_reason;
    }
    const delta = choice.delta ?? {};
    const reasoning = this.reasoningText(delta);
    if (reasoning) {
      this.appendReasoning(reasoning);
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      this.appendText(delta.content);
    }
    for (const toolCall of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      this.appendToolCall(toolCall);
    }
  }

  reasoningText(delta) {
    // z.ai / GLM 与 DeepSeek 使用 reasoning_content；少数实现使用 reasoning。
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
      return delta.reasoning_content;
    }
    if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) {
      return delta.reasoning;
    }
    return "";
  }

  appendReasoning(delta) {
    if (!this.reasoningItem) {
      const item = {
        kind: "reasoning",
        id: newId("rs"),
        outputIndex: this.items.length,
        text: "",
        open: true,
      };
      this.items.push(item);
      this.reasoningItem = item;
      this.emit("response.output_item.added", {
        output_index: item.outputIndex,
        item: {
          type: "reasoning",
          id: item.id,
          summary: [],
          content: [],
          encrypted_content: null,
        },
      });
    }
    this.reasoningItem.text += delta;
    this.emit("response.reasoning_summary_text.delta", {
      item_id: this.reasoningItem.id,
      output_index: this.reasoningItem.outputIndex,
      summary_index: 0,
      delta,
    });
  }

  appendText(delta) {
    if (!this.textItem) {
      const item = {
        kind: "message",
        id: newId("msg"),
        outputIndex: this.items.length,
        text: "",
        open: true,
      };
      this.items.push(item);
      this.textItem = item;
      this.emit("response.output_item.added", {
        output_index: item.outputIndex,
        item: {
          type: "message",
          id: item.id,
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      });
    }
    this.textItem.text += delta;
    this.emit("response.output_text.delta", {
      item_id: this.textItem.id,
      output_index: this.textItem.outputIndex,
      content_index: 0,
      delta,
    });
  }

  appendToolCall(toolCall) {
    if (!toolCall || typeof toolCall !== "object") {
      throw invalidTool("无效的工具调用分片");
    }
    const keys = [];
    if (Number.isInteger(toolCall.index)) {
      keys.push(`i:${toolCall.index}`);
    }
    if (typeof toolCall.id === "string" && toolCall.id.length > 0) {
      keys.push(`id:${toolCall.id}`);
    }
    if (keys.length === 0) {
      keys.push("i:0");
    }

    const name = toolCall.function?.name ?? toolCall.name ?? "";
    const args = toolCall.function?.arguments ?? toolCall.arguments ?? "";
    if (typeof name !== "string" || typeof args !== "string") {
      throw invalidTool("上游工具分片格式错误");
    }
    const matches = new Set(keys.map(key => this.toolCalls.get(key)).filter(Boolean));
    if (matches.size > 1) throw invalidTool("上游工具索引与 ID 冲突");
    const item = matches.values().next().value ?? { chatName: "", args: "" };
    if (toolCall.id) {
      if (item.callId && item.callId !== toolCall.id) throw invalidTool("上游工具 ID 发生变化");
      item.callId = toolCall.id;
    }
    for (const key of keys) this.toolCalls.set(key, item);
    item.chatName += name;
    item.args += args;
  }

  // 所有并行调用校验通过后再发布，避免提前执行残缺的调用。
  flushTools() {
    const calls = [...new Set(this.toolCalls.values())].map(({ chatName, callId, args }) => {
      if (!chatName.trim()) throw invalidTool("上游工具缺少名称");
      const entry = this.registry.resolveCall(chatName);
      const kind = entry.kind === "custom" ? "custom" : "function";
      const parsed = validateArguments(args, kind);
      return {
        kind, args, input: parsed.input, callId: callId ?? newId("call"),
        id: newId(kind === "custom" ? "ctc" : "fc"),
        name: entry.name, namespace: entry.namespace, open: true,
      };
    });
    for (const item of calls) {
      item.outputIndex = this.items.length;
      this.items.push(item);
      const payload = this.itemPayload(item, "in_progress");
      if (item.kind === "custom") payload.input = "";
      else payload.arguments = "";
      this.emit("response.output_item.added", { output_index: item.outputIndex, item: payload });
    }
  }

  itemPayload(item, status = "completed") {
    if (item.kind === "message") {
      const payload = {
        type: "message",
        id: item.id,
        role: "assistant",
        status,
        content: [{ type: "output_text", text: item.text, annotations: [] }],
      };
      // 只要本轮存在工具调用，正文就是过程说明而非最终答案；
      // 部分兼容上游即使在返回 tool_calls 时也会给出 finish_reason=stop。
      const hasToolCalls = this.items.some(
        (entry) => entry.kind === "function" || entry.kind === "custom",
      );
      const phase = messagePhaseForFinish(this.finishReason, hasToolCalls);
      if (phase) {
        payload.phase = phase;
      }
      return payload;
    }
    if (item.kind === "reasoning") {
      return {
        type: "reasoning",
        id: item.id,
        summary: [{ type: "summary_text", text: item.text }],
        content: [],
        encrypted_content: null,
      };
    }
    const base = {
      id: item.id,
      call_id: item.callId,
      name: item.name,
      status,
    };
    if (item.namespace) {
      base.namespace = item.namespace;
    }
    if (item.kind === "custom") {
      return {
        type: "custom_tool_call",
        ...base,
        input: item.input,
      };
    }
    return {
      type: "function_call",
      ...base,
      arguments: item.args.trim().length > 0 ? item.args : "{}",
    };
  }

  closeItem(item, status = "completed") {
    if (!item.open) {
      return;
    }
    item.open = false;
    if (item.kind === "message") {
      this.emit("response.output_text.done", {
        item_id: item.id,
        output_index: item.outputIndex,
        content_index: 0,
        text: item.text,
      });
    } else if (item.kind === "reasoning") {
      this.emit("response.reasoning_summary_text.done", {
        item_id: item.id,
        output_index: item.outputIndex,
        summary_index: 0,
        text: item.text,
      });
    }
    this.emit("response.output_item.done", {
      output_index: item.outputIndex,
      item: this.itemPayload(item, status),
    });
  }

  finish() {
    if (this.completed) {
      return;
    }
    const incompleteReason = incompleteReasonForFinish(this.finishReason);
    // Codex 在收到 output_item.done 时就能执行工具。
    try {
      if (!incompleteReason) this.flushTools();
    } catch (error) {
      this.fail(error.message, "invalid_tool_call");
      return;
    }
    if (!incompleteReason && this.items.length === 0) {
      this.fail("上游返回了空回复");
      return;
    }
    const itemStatus = incompleteReason ? "incomplete" : "completed";
    this.completed = true;
    for (const item of this.items) {
      this.closeItem(item, itemStatus);
    }
    const response = {
      id: this.responseId,
      object: "response",
      created_at: this.createdAt,
      status: incompleteReason ? "incomplete" : "completed",
      model: this.model,
      output: this.items.map((item) => this.itemPayload(item, itemStatus)),
      usage: mapUsage(this.usage),
    };
    if (incompleteReason) {
      response.incomplete_details = { reason: incompleteReason };
    }
    this.emit(incompleteReason ? "response.incomplete" : "response.completed", { response });
  }

  fail(message, code = "upstream_error") {
    if (this.completed) {
      return;
    }
    this.completed = true;
    this.emit("response.failed", {
      response: {
        id: this.responseId,
        object: "response",
        status: "failed",
        model: this.model,
        error: { code, message: String(message ?? "upstream error") },
      },
    });
  }
}

export function createResponseId() {
  return newId("resp");
}

/** 非流式请求：把一次完整的 Chat Completions 响应转换成 Responses 响应对象。 */
export function translateChatCompletion(json, { responseId, model, registry }) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined;
  const message = choice?.message ?? {};
  const output = [];
  const incompleteReason = incompleteReasonForFinish(choice?.finish_reason);
  const itemStatus = incompleteReason ? "incomplete" : "completed";

  if (
    typeof message.reasoning_content === "string" &&
    message.reasoning_content.length > 0
  ) {
    output.push({
      type: "reasoning",
      id: newId("rs"),
      summary: [{ type: "summary_text", text: message.reasoning_content }],
      content: [],
      encrypted_content: null,
    });
  } else if (typeof message.reasoning === "string" && message.reasoning.length > 0) {
    output.push({
      type: "reasoning",
      id: newId("rs"),
      summary: [{ type: "summary_text", text: message.reasoning }],
      content: [],
      encrypted_content: null,
    });
  }

  if (typeof message.content === "string" && message.content.length > 0) {
    const payload = {
      type: "message",
      id: newId("msg"),
      role: "assistant",
      status: itemStatus,
      content: [{ type: "output_text", text: message.content, annotations: [] }],
    };
    const hasToolCalls =
      Array.isArray(message.tool_calls) &&
      message.tool_calls.some(
        (toolCall) =>
          typeof toolCall?.function?.name === "string" && toolCall.function.name.length > 0,
      );
    const phase = messagePhaseForFinish(choice?.finish_reason, hasToolCalls);
    if (phase) {
      payload.phase = phase;
    }
    output.push(payload);
  }

  for (const toolCall of !incompleteReason && Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const name = toolCall?.function?.name;
    if (typeof name !== "string" || name.length === 0) {
      throw invalidTool("上游工具缺少名称");
    }
    const entry = registry.resolveCall(name);
    const kind = entry.kind === "custom" ? "custom" : "function";
    const base = {
      id: newId(kind === "custom" ? "ctc" : "fc"),
      call_id: toolCall.id ?? newId("call"),
      name: entry.name,
      status: itemStatus,
    };
    if (entry.namespace) {
      base.namespace = entry.namespace;
    }
    const rawArguments = toolCall.function?.arguments;
    const args =
      typeof rawArguments === "string"
        ? rawArguments
        : JSON.stringify(rawArguments ?? null);
    const parsed = validateArguments(args, kind);
    if (kind === "custom") {
      output.push({
        type: "custom_tool_call",
        ...base,
        input: parsed.input,
      });
    } else {
      output.push({
        type: "function_call",
        ...base,
        arguments: args.trim().length > 0 ? args : "{}",
      });
    }
  }

  const response = {
    id: responseId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: incompleteReason ? "incomplete" : "completed",
    model,
    output,
    usage: mapUsage(json?.usage),
  };
  if (incompleteReason) {
    response.incomplete_details = { reason: incompleteReason };
  }
  return response;
}
