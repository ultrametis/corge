import test from "node:test";
import assert from "node:assert/strict";

import { parseSseStream } from "../src/sse.mjs";
import { ResponsesTranslator, mapUsage, translateChatCompletion } from "../src/stream.mjs";
import { ToolRegistry } from "../src/tools.mjs";

function registryWithShellAndPatch() {
  const registry = new ToolRegistry();
  registry.addRaw({
    type: "function",
    name: "shell",
    description: "",
    parameters: { type: "object", properties: {} },
  });
  registry.addRaw({
    type: "custom",
    name: "apply_patch",
    description: "",
    format: { type: "grammar", syntax: "lark", definition: "start: patch" },
  });
  return registry;
}

test("parseSseStream 支持跨块分割与 CRLF", async () => {
  const encoder = new TextEncoder();
  const body = {
    async *[Symbol.asyncIterator]() {
      yield encoder.encode('event: response.output_text.delta\r\ndata: {"type":"response.');
      yield encoder.encode('output_text.delta","delta":"你好"}\r\n\r\n');
      yield encoder.encode('data: {"type":"response.completed","response":{"id":"r"}}\n\n');
    },
  };

  const events = [];
  for await (const event of parseSseStream(body)) {
    events.push(event);
  }

  assert.equal(events.length, 2);
  assert.equal(events[0].data, '{"type":"response.output_text.delta","delta":"你好"}');
  assert.equal(events[1].event, "message");
  assert.match(events[1].data, /response\.completed/);
});

function collectTranslatorEvents(registry, chunks) {
  const events = [];
  const translator = new ResponsesTranslator({
    responseId: "resp_test",
    model: "glm-4.6",
    registry,
    emit: (type, payload) => events.push({ type, ...payload }),
  });
  translator.start();
  for (const chunk of chunks) {
    translator.onChatChunk(chunk);
  }
  translator.finish();
  return events;
}

test("文本 + 推理 + 工具调用转换成 Responses 事件序列", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    { choices: [{ delta: { reasoning_content: "先思考" } }] },
    { choices: [{ delta: { content: "你好" } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_9", type: "function", function: { name: "shell", arguments: '{"comm' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: 'and":["ls"]}' } }] }, finish_reason: "tool_calls" },
      ],
    },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]);

  const types = events.map((event) => event.type);
  assert.equal(types[0], "response.created");
  assert.ok(types.includes("response.reasoning_summary_text.delta"));
  assert.ok(types.includes("response.output_text.delta"));
  assert.ok(types.includes("response.output_item.added"));
  assert.ok(types.includes("response.output_item.done"));
  assert.equal(types.at(-1), "response.completed");

  const messageDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "message",
  );
  assert.equal(messageDone.item.content[0].text, "你好");

  const reasoningDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "reasoning",
  );
  assert.equal(reasoningDone.item.summary[0].text, "先思考");

  const callDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "function_call",
  );
  assert.equal(callDone.item.call_id, "call_9");
  assert.equal(callDone.item.name, "shell");
  assert.equal(callDone.item.arguments, '{"command":["ls"]}');

  const completed = events.at(-1);
  assert.equal(completed.response.usage.input_tokens, 10);
  assert.equal(completed.response.usage.output_tokens, 5);
  assert.equal(completed.response.usage.total_tokens, 15);
});

test("工具调用参数先于名称到达时不丢失", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    {
      choices: [
        { delta: { tool_calls: [{ index: 0, id: "call_late", function: { arguments: '{"comm' } }] } },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_late", function: { name: "shell", arguments: 'and":["pwd"]}' } },
            ],
          },
        },
      ],
    },
  ]);

  const calls = events.filter(
    (event) => event.type === "response.output_item.done" && event.item?.type === "function_call",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].item.arguments, '{"command":["pwd"]}');
});

test("缺少 index 时按 id 区分并行工具调用", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { id: "call_a", function: { name: "shell", arguments: '{"command":["a"]}' } },
              { id: "call_b", function: { name: "shell", arguments: '{"command":["b"]}' } },
            ],
          },
        },
      ],
    },
  ]);

  const calls = events.filter(
    (event) => event.type === "response.output_item.done" && event.item?.type === "function_call",
  );
  assert.deepEqual(
    calls.map((event) => event.item.call_id),
    ["call_a", "call_b"],
  );
});

test("custom 工具输出还原为原始 freeform 输入", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_patch",
                type: "function",
                function: { name: "apply_patch", arguments: '{"input":"*** Begin Patch' },
              },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '\\n*** End Patch"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  ]);

  const callDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "custom_tool_call",
  );
  assert.equal(callDone.item.name, "apply_patch");
  assert.equal(callDone.item.input, "*** Begin Patch\n*** End Patch");
});

test("非流式响应也能转换为 Responses 对象", () => {
  const registry = registryWithShellAndPatch();
  const payload = translateChatCompletion(
    {
      choices: [
        {
          message: {
            content: "完成了",
            reasoning_content: "推理",
            tool_calls: [
              { id: "call_1", type: "function", function: { name: "shell", arguments: '{"command":["pwd"]}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    },
    { responseId: "resp_x", model: "glm-4.6", registry },
  );

  assert.equal(payload.object, "response");
  assert.equal(payload.status, "completed");
  assert.deepEqual(
    payload.output.map((item) => item.type),
    ["reasoning", "message", "function_call"],
  );
  assert.equal(payload.usage.total_tokens, 3);
});

test("finish_reason=length 产生 response.incomplete", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    { choices: [{ delta: { content: "被截断的回复" }, finish_reason: "length" }] },
  ]);

  const terminal = events.at(-1);
  assert.equal(terminal.type, "response.incomplete");
  assert.equal(terminal.response.status, "incomplete");
  assert.deepEqual(terminal.response.incomplete_details, { reason: "max_output_tokens" });
  const messageDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "message",
  );
  assert.equal(messageDone.item.status, "incomplete");
});

test("finish_reason=content_filter 映射为 incomplete", () => {
  const registry = registryWithShellAndPatch();
  const payload = translateChatCompletion(
    {
      choices: [{ message: { content: "部分内容" }, finish_reason: "content_filter" }],
    },
    { responseId: "resp_filter", model: "glm-4.6", registry },
  );
  assert.equal(payload.status, "incomplete");
  assert.deepEqual(payload.incomplete_details, { reason: "content_filter" });
  assert.equal(payload.output[0].status, "incomplete");
});

test("没有任何输出项时 finish 产生 response.failed", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } },
  ]);

  const terminal = events.at(-1);
  assert.equal(terminal.type, "response.failed");
  assert.match(terminal.response.error.message, /空回复/);
  assert.equal(terminal.response.status, "failed");
});

test("助手消息按 finish_reason 标注 phase", () => {
  const registry = registryWithShellAndPatch();
  const withTool = collectTranslatorEvents(registry, [
    { choices: [{ delta: { content: "我先查一下" }, finish_reason: "tool_calls" }] },
  ]);
  const toolMessage = withTool.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "message",
  );
  assert.equal(toolMessage.item.phase, "commentary");

  const finalReply = collectTranslatorEvents(registry, [
    { choices: [{ delta: { content: "完成了" }, finish_reason: "stop" }] },
  ]);
  const finalMessage = finalReply.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "message",
  );
  assert.equal(finalMessage.item.phase, "final_answer");

  const nonStream = translateChatCompletion(
    { choices: [{ message: { content: "调用工具" }, finish_reason: "tool_calls" }] },
    { responseId: "resp_phase", model: "glm-4.6", registry },
  );
  assert.equal(nonStream.output[0].phase, "commentary");
});

test("存在工具调用时即使 finish_reason=stop 也标注为 commentary", () => {
  const registry = registryWithShellAndPatch();
  const events = collectTranslatorEvents(registry, [
    { choices: [{ delta: { content: "先执行命令" } }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_x", function: { name: "shell", arguments: '{"command":["ls"]}' } },
            ],
          },
          finish_reason: "stop",
        },
      ],
    },
  ]);
  const messageDone = events.find(
    (event) => event.type === "response.output_item.done" && event.item?.type === "message",
  );
  assert.equal(messageDone.item.phase, "commentary");

  const nonStream = translateChatCompletion(
    {
      choices: [
        {
          message: {
            content: "先执行命令",
            tool_calls: [
              { id: "call_y", type: "function", function: { name: "shell", arguments: "{}" } },
            ],
          },
          finish_reason: "stop",
        },
      ],
    },
    { responseId: "resp_phase2", model: "glm-4.6", registry },
  );
  const message = nonStream.output.find((item) => item.type === "message");
  assert.equal(message.phase, "commentary");
});

test("mapUsage 对非法数值回退 0 而不是产生 NaN", () => {
  const usage = mapUsage({
    prompt_tokens: "not-a-number",
    completion_tokens: "12",
    total_tokens: "bad",
    prompt_tokens_details: { cached_tokens: "oops" },
    completion_tokens_details: { reasoning_tokens: "3" },
  });
  assert.deepEqual(usage, {
    input_tokens: 0,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 12,
    output_tokens_details: { reasoning_tokens: 3 },
    total_tokens: 12,
  });
});

test("并行工具名称和参数分片支持延迟返回 ID", () => {
  const chunks = [
    [{ index: 0, function: { name: "sh", arguments: "{" } },
     { index: 1, id: "b", function: { name: "apply_", arguments: '{"input":' } }],
    [{ index: 1, function: { name: "patch", arguments: '"patch"}' } },
     { index: 0, id: "a", function: { name: "ell", arguments: "}" } }],
  ].map(tool_calls => ({ choices: [{ delta: { tool_calls } }] }));
  const events = collectTranslatorEvents(registryWithShellAndPatch(), chunks);
  const added = events.filter(e => e.type === "response.output_item.added");
  assert.deepEqual(added.map(e => [e.item.name, e.item.call_id]), [["shell", "a"], ["apply_patch", "b"]]);
  assert.equal(events.at(-1).response.output[1].input, "patch");
});

test("并行调用中有残缺参数时不发布任何工具", () => {
  for (const fn of [{ name: "shell", arguments: "{" }, { name: "apply_patch", arguments: "{}" },
                    { arguments: "{}" }, { name: "shell", arguments: "null" }]) {
    const tool_calls = [{ index: 0, function: { name: "shell", arguments: "{}" } }, { index: 1, function: fn }];
    const events = collectTranslatorEvents(registryWithShellAndPatch(), [
      { choices: [{ delta: { tool_calls }, finish_reason: "tool_calls" }] },
    ]);
    assert.equal(events.at(-1).type, "response.failed");
    assert.ok(!events.some(e => e.type.startsWith("response.output_item.")));
    assert.throws(() => translateChatCompletion({ choices: [{ message: { tool_calls } }] },
      { registry: registryWithShellAndPatch() }), { status: 502 });
  }
});
for (const finish_reason of ["length", "content_filter"]) {
  test(finish_reason + " 不发布可执行的工具，即使并行调用参数完整", () => {
    const registry = registryWithShellAndPatch();
    const message = { tool_calls: [
      { index: 0, function: { name: "shell", arguments: "{}" } },
      { index: 1, function: { name: "apply_patch", arguments: '{"input":"patch"}' } },
    ] };
    const events = collectTranslatorEvents(registry, [{ choices: [{ delta: message, finish_reason }] }]);
    assert.equal(events.at(-1).type, "response.incomplete");
    assert.deepEqual(events.at(-1).response.output, []);
    assert.ok(!events.some(e => e.type.startsWith("response.output_item.")));
    const result = translateChatCompletion({ choices: [{ message, finish_reason }] }, { registry });
    assert.equal(result.status, "incomplete");
    assert.deepEqual(result.output, []);
  });
}
