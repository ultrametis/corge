// Codex 的 Responses 工具声明 -> Chat Completions function 工具声明。
//
// Responses 里的工具有几种形态：
//   { "type": "function", "name", "description", "parameters" }
//   { "type": "custom", "name", "description", "format": {...} }   // freeform，如 apply_patch
//   { "type": "namespace", "name", "tools": [...] }                // 命名空间分组（如 functions / mcp__xxx）
//   { "type": "web_search" } / { "type": "tool_search" }           // 上游不支持，直接丢弃
//
// Chat Completions 没有命名空间与 freeform 概念，因此这里把工具拍平成
// 唯一的 function 名称，并记录反向映射，回包时再还原 namespace/name。

const MAX_NAME_LENGTH = 64;

function sanitizeName(raw) {
  let name = String(raw ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
  if (name.length === 0) {
    name = "tool";
  }
  if (/^[0-9]/.test(name)) {
    name = `t_${name}`;
  }
  return name;
}

function shortHash(value) {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36).padStart(6, "0").slice(0, 6);
}

export function normalizeNamespace(namespace) {
  if (namespace === null || namespace === undefined || namespace === "" || namespace === "functions") {
    return null;
  }
  return String(namespace);
}

export function flattenToolName(namespace, name) {
  const ns = normalizeNamespace(namespace);
  if (ns === null) {
    return String(name);
  }
  // MCP 命名空间本身通常以 "__" 结尾，先去掉尾部下划线再拼接，避免出现三个下划线。
  const trimmedNs = ns.replace(/_+$/, "");
  const trimmedName = String(name).replace(/^_+/, "");
  return `${trimmedNs}__${trimmedName}`;
}

function customToolParameters() {
  return {
    type: "object",
    properties: {
      input: {
        type: "string",
        description: "该工具所需的完整原始输入文本。",
      },
    },
    required: ["input"],
    additionalProperties: false,
  };
}

export class ToolRegistry {
  constructor() {
    /** @type {Map<string, object>} chat function 名称 -> 工具描述 */
    this.byChatName = new Map();
    /** @type {Map<string, object>} namespace\0name -> 工具描述 */
    this.byKey = new Map();
    /** @type {Array<object>} 可直接下发给 Chat Completions 的工具 */
    this.chatTools = [];
    /** @type {string[]} 被丢弃的工具类型 */
    this.dropped = [];
  }

  keyFor(namespace, name) {
    return `${normalizeNamespace(namespace) ?? ""}\u0000${name}`;
  }

  addRaw(tool, namespace) {
    if (!tool || typeof tool !== "object") {
      return;
    }
    switch (tool.type) {
      case "namespace": {
        const childNamespace = tool.name ?? namespace;
        for (const child of Array.isArray(tool.tools) ? tool.tools : []) {
          this.addRaw(child, childNamespace);
        }
        return;
      }
      case "function":
        this.register({
          kind: "function",
          namespace: normalizeNamespace(tool.namespace ?? namespace),
          name: String(tool.name ?? "tool"),
          description: String(tool.description ?? ""),
          parameters: tool.parameters ?? { type: "object", properties: {} },
        });
        return;
      case "custom":
        this.register({
          kind: "custom",
          namespace: normalizeNamespace(tool.namespace ?? namespace),
          name: String(tool.name ?? "tool"),
          description: String(tool.description ?? ""),
          parameters: customToolParameters(),
        });
        return;
      case "web_search":
      case "tool_search":
        this.dropped.push(String(tool.type));
        return;
      default:
        this.dropped.push(String(tool.type ?? "unknown"));
    }
  }

  register(descriptor) {
    const key = this.keyFor(descriptor.namespace, descriptor.name);
    if (this.byKey.has(key)) {
      // 同一个工具被重复声明（例如 namespace 与 additional_tools 同时出现）时保留首个。
      return;
    }
    const chatName = this.availableName(key, descriptor.namespace, descriptor.name);

    const entry = {
      ...descriptor,
      key,
      chatName,
    };
    this.byKey.set(key, entry);
    this.byChatName.set(chatName, entry);
    this.chatTools.push(toChatTool(entry));
  }

  // 历史记录里的 function_call 使用的是原始 namespace + name，这里换回 chat 名称。
  chatNameFor(namespace, name) {
    const key = this.keyFor(namespace, name);
    const entry = this.byKey.get(key);
    if (entry) {
      return entry.chatName;
    }
    return this.availableName(key, namespace, name);
  }

  availableName(key, namespace, name) {
    const base = sanitizeName(flattenToolName(namespace, name)).slice(0, MAX_NAME_LENGTH);
    if (!this.byChatName.has(base)) return base;
    const hash = shortHash(key);
    for (let i = 0; ; i++) {
      const suffix = "_" + hash + (i ? "_" + i : "");
      const candidate = base.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
      if (!this.byChatName.has(candidate)) return candidate;
    }
  }

  // 模型回包里的工具名是 chat 名称，这里还原成 Codex 需要的 namespace + name。
  resolveCall(chatName) {
    const entry = this.byChatName.get(chatName);
    if (entry) {
      return entry;
    }
    const separator = chatName.indexOf("__");
    if (separator > 0) {
      const namespace = chatName.slice(0, separator);
      const name = chatName.slice(separator + 2);
      const byNamespace = this.byKey.get(this.keyFor(namespace, name));
      if (byNamespace) {
        return byNamespace;
      }
    }
    // 未知工具：按默认命名空间的普通 function 透传，让 Codex 自己报错。
    return {
      kind: "function",
      namespace: null,
      name: chatName,
      chatName,
      parameters: { type: "object", properties: {} },
    };
  }
}

function toChatTool(entry) {
  const description =
    entry.kind === "custom"
      ? `${entry.description}\n\n把该工具需要的完整原始输入放进 "input" 字符串字段。`
      : entry.description;
  return {
    type: "function",
    function: {
      name: entry.chatName,
      description,
      parameters: entry.parameters ?? { type: "object", properties: {} },
    },
  };
}
