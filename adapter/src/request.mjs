// Responses API 请求 -> Chat Completions 请求。
//
// Codex 的 Responses 请求是无状态的：每轮都会带上完整 input 历史，
// 因此这里只需要做“历史消息 + 工具声明”的一次性翻译。

import { ToolRegistry } from "./tools.mjs";

function normalizeInput(input) {
  if (Array.isArray(input)) {
    return input;
  }
  if (typeof input === "string") {
    return [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: input }],
      },
    ];
  }
  return [];
}

function textFromContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    if (
      (part.type === "input_text" || part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function imageUrl(part) {
  const url = typeof part.image_url === "string" ? part.image_url : (part.image_url?.url ?? part.url);
  return typeof url === "string" && url.trim() ? url : null;
}

function userContent(content, provider) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }

  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    switch (part.type) {
      case "input_text":
      case "output_text":
      case "text":
        if (typeof part.text === "string" && part.text.length > 0) {
          parts.push({ type: "text", text: part.text });
        }
        break;
      case "input_image":
      case "image_url": {
        const url = imageUrl(part);
        if (provider.vision && url) {
          parts.push({ type: "image_url", image_url: { url } });
        } else {
          parts.push({ type: "text", text: "[图片已省略：当前上游模型不支持图片输入]" });
        }
        break;
      }
      case "input_audio":
        parts.push({ type: "text", text: "[音频已省略]" });
        break;
      default:
        break;
    }
  }

  if (parts.length === 0) {
    return "";
  }
  if (parts.every((part) => part.type === "text")) {
    return parts.map((part) => part.text).join("\n");
  }
  return parts;
}

function contentItemsToText(items, images) {
  const parts = [];
  for (const item of items) {
    if (!item || typeof item !== "object") {
      continue;
    }
    if (
      (item.type === "input_text" || item.type === "output_text" || item.type === "text") &&
      typeof item.text === "string"
    ) {
      parts.push(item.text);
    } else if (item.type === "input_image" || item.type === "image_url") {
      const url = imageUrl(item);
      if (images && url) {
        images.push({ type: "image_url", image_url: { url } });
        parts.push("[工具图片 " + images.length + "]");
      } else {
        parts.push("[图片输出已省略]");
      }
    } else if (item.type === "input_audio") {
      parts.push("[音频输出已省略]");
    } else if (item.type === "encrypted_content") {
      parts.push("[加密内容已省略]");
    }
  }
  return parts.join("\n");
}

export function functionOutputToText(output, provider, images) {
  if (typeof output === "string") {
    return output;
  }
  const items = Array.isArray(output) ? output : (output?.content_items ?? output?.content);
  if (Array.isArray(items)) {
    return contentItemsToText(items, provider?.vision ? images : null);
  }
  if (typeof output?.content === "string") return output.content;
  if (output === null || output === undefined) {
    return "";
  }
  return JSON.stringify(output);
}

function pushToolCall(messages, call) {
  const toolCall = {
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.arguments },
  };
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant") {
    // 连续的多个调用合并到同一条 assistant 消息里，即并行工具调用。
    if (!Array.isArray(last.tool_calls)) {
      last.tool_calls = [];
    }
    last.tool_calls.push(toolCall);
    return;
  }
  messages.push({ role: "assistant", content: "", tool_calls: [toolCall] });
}

export function mapToolChoice(toolChoice, registry) {
  if (!toolChoice) {
    return "auto";
  }
  if (typeof toolChoice === "string") {
    return ["auto", "none", "required"].includes(toolChoice) ? toolChoice : "auto";
  }
  if (typeof toolChoice === "object") {
    const name = toolChoice.name ?? toolChoice.function?.name;
    if (typeof name === "string" && name.length > 0) {
      // 带 namespace 时优先按 namespace + name 精确匹配，避免同名普通工具抢占；
      // 其余情况再兼容已拍平的 chat 名称。
      const hasNamespace = typeof toolChoice.namespace === "string" && toolChoice.namespace.length > 0;
      const chatName = hasNamespace
        ? registry.chatNameFor(toolChoice.namespace, name)
        : registry.byChatName.has(name)
          ? name
          : registry.chatNameFor(toolChoice.namespace, name);
      return { type: "function", function: { name: chatName } };
    }
  }
  return "auto";
}

function applyThinking(chat, body, provider) {
  const mode = provider.thinking;
  if (!mode) {
    return;
  }
  if (mode === "enabled") {
    chat.thinking = { type: "enabled" };
    return;
  }
  if (mode === "disabled" || mode === "off") {
    chat.thinking = { type: "disabled" };
    return;
  }
  // auto：仅当请求显式携带 reasoning 时才附加 thinking 开关；
  // effort=none 关闭思考，其余（含 high/medium 等）开启。
  if (mode === "auto") {
    if (!body?.reasoning || typeof body.reasoning !== "object") {
      return;
    }
    const effort = body.reasoning?.effort;
    chat.thinking = { type: effort === "none" ? "disabled" : "enabled" };
  }
}

// 严格的上游（如 DeepSeek）要求 assistant.tool_calls 与紧随其后的 tool 消息一一对应。
// 历史被中断或压缩时可能出现无输出的调用、孤立的 tool 消息或错位消息，
// 这里只保留每个 assistant.tool_calls 组后连续 tool 消息中确有回答的调用。
function sanitizeToolHistory(messages, attachments) {
  const cleaned = [];
  for (let index = 0; index < messages.length; ) {
    const message = messages[index];
    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      const following = [];
      let cursor = index + 1;
      while (cursor < messages.length && messages[cursor].role === "tool") {
        following.push(messages[cursor]);
        cursor += 1;
      }
      const answeredIds = new Set(
        following
          .map((tool) => tool.tool_call_id)
          .filter((id) => typeof id === "string"),
      );
      const keptCalls = message.tool_calls.filter((call) => answeredIds.has(call?.id));
      if (keptCalls.length > 0) {
        cleaned.push({ ...message, tool_calls: keptCalls });
        const keptIds = new Set(keptCalls.map((call) => call.id));
        const media = [];
        for (const tool of following) {
          if (keptIds.has(tool.tool_call_id)) {
            cleaned.push(tool);
            const images = attachments.get(tool);
            if (images) {
              media.push({ type: "text", text: "[tool output " + tool.tool_call_id + "]" }, ...images);
            }
          }
        }
        // Chat 的 tool 消息只发送文本，整组工具结果之后再附图，避免打断并行调用。
        if (media.length) cleaned.push({ role: "user", content: media });
      } else if (typeof message.content === "string" && message.content.length > 0) {
        const { tool_calls: _unused, ...rest } = message;
        cleaned.push(rest);
      }
      index = cursor;
      continue;
    }
    if (message.role === "tool") {
      // 没有紧邻的 assistant.tool_calls 可归属的孤立 tool 消息，直接丢弃。
      index += 1;
      continue;
    }
    cleaned.push(message);
    index += 1;
  }
  return cleaned;
}

/**
 * @param {object} body Responses API 请求体
 * @param {object} provider providers.mjs 中的 provider 定义
 */
export function buildChatRequest(body, provider) {
  const registry = new ToolRegistry();
  const input = normalizeInput(body?.input);

  // additional_tools 是 Codex 在历史中动态补充的工具声明，需要一并登记。
  for (const item of input) {
    if (item?.type === "additional_tools") {
      for (const tool of Array.isArray(item.tools) ? item.tools : []) {
        registry.addRaw(tool);
      }
    }
  }
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    registry.addRaw(tool);
  }

  // developer / system 指令统一提升为一条 system 消息：
  // DeepSeek 与部分兼容实现要求 system 只能出现在开头。
  // Responses 的顶层 instructions 也属于系统指令。
  const instructions =
    typeof body?.instructions === "string"
      ? body.instructions.trim()
      : Array.isArray(body?.instructions)
        ? textFromContent(body.instructions).trim()
        : "";
  const systemParts = instructions.length > 0 ? [instructions] : [];
  for (const item of input) {
    if (item?.type === "message" && (item.role === "system" || item.role === "developer")) {
      const text = textFromContent(item.content);
      if (text.trim().length > 0) {
        systemParts.push(text);
      }
    }
  }

  const messages = [];
  if (systemParts.length > 0) {
    messages.push({ role: "system", content: systemParts.join("\n\n") });
  }

  const knownCalls = new Set();
  const attachments = new Map();
  let pendingReasoning = "";
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    // adapter 将上游原始推理分片拼接为 summary_text，Codex 会随历史原样返回。
    if (item.type === "reasoning" && provider.id === "deepseek") {
      for (const part of Array.isArray(item.summary) ? item.summary : []) {
        if (part?.type === "summary_text" && typeof part.text === "string") {
          pendingReasoning += part.text;
        }
      }
      continue;
    }
    const before = messages.length;
    switch (item.type) {
      case "message": {
        if (item.role === "system" || item.role === "developer") {
          break;
        }
        if (item.role === "assistant") {
          const text = textFromContent(item.content);
          if (text.length > 0) {
            messages.push({ role: "assistant", content: text });
          }
        } else {
          messages.push({ role: "user", content: userContent(item.content, provider) });
        }
        break;
      }
      case "agent_message": {
        const text = Array.isArray(item.content)
          ? item.content
              .map((part) => (part?.type === "input_text" ? part.text ?? "" : ""))
              .filter((part) => part.length > 0)
              .join("\n")
          : "";
        if (text.length > 0) {
          messages.push({
            role: "user",
            content: `[agent message from ${item.author ?? "agent"} to ${item.recipient ?? "agent"}]\n${text}`,
          });
        }
        break;
      }
      case "function_call": {
        if (typeof item.call_id !== "string") {
          break;
        }
        knownCalls.add(item.call_id);
        pushToolCall(messages, {
          id: item.call_id,
          name: registry.chatNameFor(item.namespace, item.name),
          arguments: typeof item.arguments === "string" && item.arguments.length > 0 ? item.arguments : "{}",
        });
        break;
      }
      case "custom_tool_call": {
        if (typeof item.call_id !== "string") {
          break;
        }
        knownCalls.add(item.call_id);
        pushToolCall(messages, {
          id: item.call_id,
          name: registry.chatNameFor(item.namespace, item.name),
          arguments: JSON.stringify({ input: item.input ?? "" }),
        });
        break;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        const callId = item.call_id;
        const images = [];
        const outputText = functionOutputToText(item.output, provider, images);
        const text = outputText.length > 0 ? outputText : "(no output)";
        if (typeof callId === "string" && knownCalls.has(callId)) {
          const tool = { role: "tool", tool_call_id: callId, content: text };
          if (images.length) attachments.set(tool, images);
          messages.push(tool);
        } else {
          // 找不到对应调用（例如历史被压缩）时退化为 user 消息，避免上游 400。
          const label = `[tool output${typeof callId === "string" ? ` ${callId}` : ""}]\n${text}`;
          messages.push({
            role: "user",
            content: images.length ? [{ type: "text", text: label }, ...images] : label,
          });
        }
        break;
      }
      case "reasoning":
      case "additional_tools":
        // 工具声明已在注册阶段处理。
        break;
      default:
        // local_shell_call / web_search_call / tool_search_call / compact 等直接忽略。
        break;
    }
    if (pendingReasoning && messages.length > before) {
      const last = messages.at(-1);
      if (last.role === "assistant") last.reasoning_content = pendingReasoning;
      pendingReasoning = "";
    }
  }

  const sanitizedMessages = sanitizeToolHistory(messages, attachments);

  const model =
    typeof body?.model === "string" && body.model.length > 0
      ? body.model
      : (provider.defaultModel ?? provider.fallbackModels?.[0] ?? "auto");

  const chat = {
    model,
    messages: sanitizedMessages,
    stream: Boolean(body?.stream),
  };

  if (registry.chatTools.length > 0) {
    chat.tools = registry.chatTools;
    chat.tool_choice = mapToolChoice(body?.tool_choice, registry);
    if (provider.sendParallelToolCalls && typeof body?.parallel_tool_calls === "boolean") {
      chat.parallel_tool_calls = body.parallel_tool_calls;
    }
  }

  if (chat.stream && provider.includeUsage) {
    chat.stream_options = { include_usage: true };
  }

  const maxOutputTokens = Number(body?.max_output_tokens);
  if (Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) {
    chat.max_tokens = maxOutputTokens;
  }

  // Codex 的结构化输出通过 Responses 的 text.format 表达，这里转成 Chat Completions
  // 的 response_format（json_schema / json_object）。
  const textFormat = body?.text?.format;
  if (textFormat && typeof textFormat === "object") {
    if (textFormat.type === "json_schema" && textFormat.schema) {
      chat.response_format = {
        type: "json_schema",
        json_schema: {
          name:
            typeof textFormat.name === "string" && textFormat.name.length > 0
              ? textFormat.name
              : "codex_output_schema",
          strict: Boolean(textFormat.strict),
          schema: textFormat.schema,
        },
      };
    } else if (textFormat.type === "json_object") {
      chat.response_format = { type: "json_object" };
    }
  }

  applyThinking(chat, body ?? {}, provider);

  return { chat, registry, model };
}

/**
 * 上游 400 时，部分兼容实现不认识 stream_options；这里给出一个可重试的裁剪版本。
 */
export function chatRequestWithoutStreamOptions(chat) {
  if (!chat.stream_options) {
    return null;
  }
  const { stream_options, ...rest } = chat;
  return rest;
}
