import test from "node:test";
import assert from "node:assert/strict";

import { resolveProviders } from "../src/providers.mjs";
import { buildChatRequest, functionOutputToText, mapToolChoice } from "../src/request.mjs";

test("视觉模型在整组并行工具结果之后收到按调用标注的图片", () => {
  const image = url => ({ type: "input_image", image_url: url });
  const first = "data:image/png;base64,AAAA";
  const second = "data:image/png;base64,BBBB";
  const input = [
    { type: "function_call", call_id: "a", name: "view", arguments: "{}" },
    { type: "custom_tool_call", call_id: "b", name: "draw", input: "test" },
    { type: "function_call_output", call_id: "a", output: [
      { type: "input_text", text: "first" }, image(first),
    ] },
    { type: "custom_tool_call_output", call_id: "b", output: {
      content: "preview", content_items: [{ type: "image_url", image_url: { url: second } }],
    } },
    { type: "message", role: "assistant", content: "done" },
  ];
  const converted = vision => buildChatRequest({ input }, { vision }).chat.messages;
  const messages = converted(true);
  assert.deepEqual(messages.map(m => m.role), ["assistant", "tool", "tool", "user", "assistant"]);
  assert.match(messages[1].content, /first/);
  assert.deepEqual(messages[3].content, [
    { type: "text", text: "[tool output a]" }, { type: "image_url", image_url: { url: first } },
    { type: "text", text: "[tool output b]" }, { type: "image_url", image_url: { url: second } },
  ]);
  const textOnly = converted(false);
  assert.deepEqual(textOnly.map(m => m.role), ["assistant", "tool", "tool", "assistant"]);
  assert.doesNotMatch(JSON.stringify(textOnly), /base64/);
  assert.match(textOnly[1].content, /图片输出已省略/);
});

test("压缩后的孤立工具图片保留在对应的用户消息中，缺失 URL 时使用占位", () => {
  const input = [{ type: "function_call_output", call_id: "old", output: { content: [
    { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    { type: "input_image" },
  ] } }];
  const { chat } = buildChatRequest({ input }, { vision: true });
  assert.equal(chat.messages[0].role, "user");
  assert.match(chat.messages[0].content[0].text, /tool output old/);
  assert.match(chat.messages[0].content[0].text, /图片输出已省略/);
  assert.equal(chat.messages[0].content[1].type, "image_url");
});
import { ToolRegistry } from "../src/tools.mjs";

const tools = [
  {
    type: "namespace",
    name: "functions",
    description: "",
    tools: [
      {
        type: "function",
        name: "shell",
        description: "执行命令",
        parameters: {
          type: "object",
          properties: { command: { type: "array", items: { type: "string" } } },
          required: ["command"],
        },
      },
      {
        type: "custom",
        name: "apply_patch",
        description: "应用补丁",
        format: { type: "grammar", syntax: "lark", definition: "start: patch" },
      },
    ],
  },
];

test("developer 指令合并为一条 system 消息，工具调用与输出转换为 chat 消息", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const body = {
    model: "glm-4.6",
    stream: true,
    parallel_tool_calls: true,
    tool_choice: { type: "function", name: "shell" },
    reasoning: { effort: "high" },
    tools,
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "系统说明 A" }],
      },
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "系统说明 B" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "帮我看看" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "我来执行" }],
      },
      {
        type: "function_call",
        name: "shell",
        call_id: "call_1",
        arguments: '{"command":["echo","hi"]}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "hi",
      },
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "内部推理" }],
        encrypted_content: "xxx",
      },
    ],
  };

  const { chat, model } = buildChatRequest(body, providers.zai);

  assert.equal(model, "glm-4.6");
  assert.equal(chat.messages[0].role, "system");
  assert.equal(chat.messages[0].content, "系统说明 A\n\n系统说明 B");
  assert.deepEqual(chat.messages[1], { role: "user", content: "帮我看看" });
  assert.equal(chat.messages[2].role, "assistant");
  assert.equal(chat.messages[2].content, "我来执行");
  assert.deepEqual(chat.messages[2].tool_calls, [
    { id: "call_1", type: "function", function: { name: "shell", arguments: '{"command":["echo","hi"]}' } },
  ]);
  assert.deepEqual(chat.messages[3], { role: "tool", tool_call_id: "call_1", content: "hi" });
  assert.equal(chat.messages.length, 4, "reasoning 不应回传给上游");

  assert.deepEqual(chat.tool_choice, { type: "function", function: { name: "shell" } });
  assert.equal(chat.parallel_tool_calls, true);
  assert.deepEqual(chat.stream_options, { include_usage: true });
  assert.deepEqual(chat.thinking, { type: "enabled" });
});

test("custom_tool_call 以 input 包装为 JSON 参数，输出按原始文本回填", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const body = {
    model: "glm-4.6",
    stream: false,
    tools,
    input: [
      {
        type: "custom_tool_call",
        name: "apply_patch",
        call_id: "call_patch",
        input: "*** Begin Patch\n*** End Patch",
      },
      {
        type: "custom_tool_call_output",
        call_id: "call_patch",
        output: [{ type: "input_text", text: "Done!" }],
      },
    ],
  };

  const { chat } = buildChatRequest(body, providers.zai);
  assert.equal(chat.stream, false);
  assert.equal(chat.messages[0].tool_calls[0].function.name, "apply_patch");
  assert.equal(
    chat.messages[0].tool_calls[0].function.arguments,
    JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
  );
  assert.deepEqual(chat.messages[1], { role: "tool", tool_call_id: "call_patch", content: "Done!" });
  assert.equal(chat.stream_options, undefined, "非流式请求不应带 stream_options");
});

test("未知 call_id 的输出降级为 user 消息，避免上游 400", () => {
  const providers = resolveProviders({});
  const body = {
    model: "deepseek-chat",
    stream: true,
    input: [
      { type: "function_call_output", call_id: "missing", output: "orphan" },
    ],
  };
  const { chat } = buildChatRequest(body, providers.deepseek);
  assert.equal(chat.messages[0].role, "user");
  assert.match(chat.messages[0].content, /missing/);
});

test("不支持视觉的 provider 把图片替换为文本占位", () => {
  const providers = resolveProviders({ DEEPSEEK_API_KEY: "k" });
  const body = {
    model: "deepseek-chat",
    stream: true,
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "看图" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ],
      },
    ],
  };
  const { chat } = buildChatRequest(body, providers.deepseek);
  assert.match(chat.messages[0].content, /图片已省略/);
});

test("function_call_output 支持字符串与内容数组", () => {
  const providers = resolveProviders({});
  assert.equal(functionOutputToText("plain"), "plain");
  assert.equal(
    functionOutputToText([{ type: "input_text", text: "a" }, { type: "input_image", image_url: "x" }], providers.zai),
    "a\n[图片输出已省略]",
  );
  assert.equal(functionOutputToText({ content: "nested" }, providers.zai), "nested");
});

test("thinking=off 显式发送 disabled，而不是依赖上游默认值", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const { chat } = buildChatRequest(
    { model: "glm-5.4", input: "hi" },
    { ...providers.zai, thinking: "off" },
  );
  assert.deepEqual(chat.thinking, { type: "disabled" });
});

test("顶层 instructions 与 developer 指令合并，max_output_tokens 映射为 max_tokens", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const body = {
    model: "glm-4.6",
    instructions: "顶层说明",
    max_output_tokens: 1234,
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "系统说明" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ],
  };

  const { chat } = buildChatRequest(body, providers.zai);
  assert.equal(chat.messages[0].role, "system");
  assert.equal(chat.messages[0].content, "顶层说明\n\n系统说明");
  assert.equal(chat.max_tokens, 1234);
});

test("tool_choice 支持带 namespace 的原始名称", () => {
  const registry = new ToolRegistry();
  registry.addRaw({
    type: "namespace",
    name: "mcp__srv",
    tools: [
      { type: "function", name: "read", description: "", parameters: { type: "object", properties: {} } },
    ],
  });

  assert.deepEqual(mapToolChoice({ type: "function", namespace: "mcp__srv", name: "read" }, registry), {
    type: "function",
    function: { name: "mcp__srv__read" },
  });
});

test("tool_choice 按注册表映射，未知值回退 auto", () => {
  const registry = new ToolRegistry();
  registry.addRaw({ type: "function", name: "shell", description: "", parameters: { type: "object", properties: {} } });
  assert.deepEqual(mapToolChoice({ type: "function", name: "shell" }, registry), {
    type: "function",
    function: { name: "shell" },
  });
  assert.equal(mapToolChoice("required", registry), "required");
  assert.equal(mapToolChoice({ type: "nonsense" }, registry), "auto");
});

test("text.format 映射为 response_format", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  const { chat } = buildChatRequest(
    {
      model: "glm-5.4",
      input: "hi",
      text: { format: { type: "json_schema", strict: true, name: "codex_output_schema", schema } },
    },
    providers.zai,
  );
  assert.deepEqual(chat.response_format, {
    type: "json_schema",
    json_schema: { name: "codex_output_schema", strict: true, schema },
  });

  const jsonObject = buildChatRequest(
    { model: "glm-5.4", input: "hi", text: { format: { type: "json_object" } } },
    providers.zai,
  ).chat;
  assert.deepEqual(jsonObject.response_format, { type: "json_object" });

  const none = buildChatRequest({ model: "glm-5.4", input: "hi" }, providers.zai).chat;
  assert.equal(none.response_format, undefined);
});

test("thinking=auto 仅在请求带 reasoning 时发送", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const plain = buildChatRequest({ model: "glm-5.4", input: "hi" }, providers.zai).chat;
  assert.equal(plain.thinking, undefined);

  const noneEffort = buildChatRequest(
    { model: "glm-5.4", input: "hi", reasoning: { effort: "none" } },
    providers.zai,
  ).chat;
  assert.deepEqual(noneEffort.thinking, { type: "disabled" });

  const highEffort = buildChatRequest(
    { model: "glm-5.4", input: "hi", reasoning: { effort: "high" } },
    providers.zai,
  ).chat;
  assert.deepEqual(highEffort.thinking, { type: "enabled" });
});

test("tool_choice 带 namespace 时优先精确匹配命名空间内工具", () => {
  const registry = new ToolRegistry();
  registry.addRaw({ type: "function", name: "read", description: "", parameters: { type: "object", properties: {} } });
  registry.addRaw({
    type: "namespace",
    name: "mcp__srv",
    tools: [
      { type: "function", name: "read", description: "", parameters: { type: "object", properties: {} } },
    ],
  });

  assert.deepEqual(mapToolChoice({ type: "function", namespace: "mcp__srv", name: "read" }, registry), {
    type: "function",
    function: { name: "mcp__srv__read" },
  });
  assert.deepEqual(mapToolChoice({ type: "function", name: "read" }, registry), {
    type: "function",
    function: { name: "read" },
  });
});

test("没有输出的悬空工具调用会从历史中移除", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const tools = [
    { type: "function", name: "shell", description: "", parameters: { type: "object", properties: {} } },
  ];
  const { chat } = buildChatRequest(
    {
      model: "glm-5.4",
      tools,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "开始" }] },
        { type: "function_call", name: "shell", call_id: "call_missing", arguments: "{}" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "继续" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "保留文本" }] },
        { type: "function_call", name: "shell", call_id: "call_missing_2", arguments: "{}" },
      ],
    },
    providers.zai,
  );

  assert.deepEqual(
    chat.messages.map((message) => message.role),
    ["user", "user", "assistant"],
  );
  assert.equal(chat.messages[2].content, "保留文本");
  assert.equal(chat.messages[2].tool_calls, undefined);

  const mixed = buildChatRequest(
    {
      model: "glm-5.4",
      tools,
      input: [
        { type: "function_call", name: "shell", call_id: "call_ok", arguments: "{}" },
        { type: "function_call", name: "shell", call_id: "call_drop", arguments: "{}" },
        { type: "function_call_output", call_id: "call_ok", output: "ok" },
      ],
    },
    providers.zai,
  ).chat;
  assert.deepEqual(
    mixed.messages[0].tool_calls.map((call) => call.id),
    ["call_ok"],
  );
});

test("错位的工具输出与孤立的 tool 消息会被清理", () => {
  const providers = resolveProviders({ ZAI_API_KEY: "k" });
  const tools = [
    { type: "function", name: "shell", description: "", parameters: { type: "object", properties: {} } },
  ];
  const { chat } = buildChatRequest(
    {
      model: "glm-5.4",
      tools,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "开始" }] },
        { type: "function_call", name: "shell", call_id: "call_1", arguments: "{}" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "插话" }] },
        { type: "function_call_output", call_id: "call_1", output: "late" },
      ],
    },
    providers.zai,
  );

  assert.deepEqual(
    chat.messages.map((message) => message.role),
    ["user", "user"],
  );
  assert.equal(
    chat.messages.some((message) => JSON.stringify(message).includes("call_1")),
    false,
  );
});
test("DeepSeek 按 assistant 轮次恢复推理，保留空白，避免跨用户消息串轮", () => {
  const reasoning = text => ({ type: "reasoning", summary: [{ type: "summary_text", text }] });
  const input = [
    reasoning("orphan"), { type: "message", role: "user", content: "hello" },
    { type: "message", role: "assistant", content: "ok" },
    { type: "message", role: "user", content: "next" },
    reasoning(" a "), reasoning("b"), { type: "message", role: "assistant", content: "checking" },
    { type: "function_call", call_id: "1", name: "x", arguments: "{}" },
    { type: "function_call", call_id: "2", name: "x", arguments: "{}" },
    { type: "function_call_output", call_id: "1", output: "ok" },
    { type: "function_call_output", call_id: "2", output: "ok" },
    reasoning("final"), { type: "message", role: "assistant", content: "done" },
  ];
  const { chat } = buildChatRequest({ input }, resolveProviders({}).deepseek);
  const assistants = chat.messages.filter(m => m.role === "assistant");
  assert.deepEqual(assistants.map(m => m.reasoning_content), [undefined, " a b", "final"]);
  assert.equal(assistants[1].tool_calls.length, 2);
});
