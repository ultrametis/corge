import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { createAdapterServer } from "../src/adapter.mjs";
import { resolveProviders } from "../src/providers.mjs";

function adapterFetch(url, options = {}) {
  return fetch(url, { ...options, headers: { ...options.headers, authorization: "Bearer local-test" } });
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function startMockUpstream(handler, options = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method, url: req.url, body });

    if (req.method === "GET" && req.url.includes("/models")) {
      const models = options.models ?? [{ id: "glm-5.4", context_length: 1_048_576, max_output_tokens: 131_072 }];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }

    handler(req, res, body, requests);
  });
  const port = await listen(server);
  return {
    port,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

function startAdapter(upstreamPort, options = {}) {
  const providers = resolveProviders({
    ZAI_API_KEY: "test-key",
    ZAI_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
    DEEPSEEK_API_KEY: "test-key",
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
    ZAI_THINKING: "auto",
  });
  const server = createAdapterServer({ token: "local-test",
    providers,
    defaultProvider: "zai",
    log: () => {},
    ...options,
  });
  return server;
}

function sseText(chunks) {
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

test("适配器把 Chat Completions 流转换成 Codex 可消费的 Responses SSE", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      sseText([
        { choices: [{ delta: { content: "收到" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: '{"command":["pwd"]}' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
        },
      ]),
    );
  });

  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-4.6",
        stream: true,
        tool_choice: "auto",
        parallel_tool_calls: true,
        reasoning: { effort: "medium" },
        tools: [
          {
            type: "namespace",
            name: "functions",
            description: "",
            tools: [
              {
                type: "function",
                name: "shell",
                description: "run",
                parameters: { type: "object", properties: { command: { type: "array" } } },
              },
            ],
          },
        ],
        input: [
          { type: "message", role: "developer", content: [{ type: "input_text", text: "系统说明" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "执行 pwd" }] },
        ],
      }),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.equal(response.headers.get("openai-model"), "glm-4.6");

    const text = await response.text();
    const events = text
      .split("\n\n")
      .filter((block) => block.trim().length > 0)
      .map((block) => {
        const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
        return JSON.parse(dataLine.slice(6));
      });

    const types = events.map((event) => event.type);
    assert.equal(types[0], "response.created");
    assert.ok(types.includes("response.output_text.delta"));
    assert.equal(types.at(-1), "response.completed");

    const callDone = events.find(
      (event) => event.type === "response.output_item.done" && event.item?.type === "function_call",
    );
    assert.equal(callDone.item.call_id, "call_1");
    assert.equal(callDone.item.arguments, '{"command":["pwd"]}');

    const upstreamBody = upstream.requests.find((request) => request.method === "POST").body;
    assert.equal(upstreamBody.messages[0].role, "system");
    assert.equal(upstreamBody.tools[0].function.name, "shell");
    assert.deepEqual(upstreamBody.stream_options, { include_usage: true });
    assert.equal(upstreamBody.thinking.type, "enabled");
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("上游 400 提示 stream_options 时自动去掉该字段重试", async () => {
  const upstream = await startMockUpstream((req, res, body, requests) => {
    const chatRequests = requests.filter((request) => request.method === "POST");
    if (chatRequests.length === 1) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "Unrecognized request argument supplied: stream_options" } }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseText([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]));
  });

  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-4.6",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /response\.completed/);

    const chatRequests = upstream.requests.filter((request) => request.method === "POST");
    assert.equal(chatRequests.length, 2);
    assert.equal(chatRequests[0].body.stream_options.include_usage, true);
    assert.equal(chatRequests[1].body.stream_options, undefined);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("非流式请求返回标准 Responses 对象", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "完成" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }),
    );
  });

  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/deepseek/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-chat",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.object, "response");
    assert.equal(payload.output[0].type, "message");
    assert.equal(payload.output[0].content[0].text, "完成");
    assert.equal(payload.usage.total_tokens, 3);
    assert.equal(upstream.requests.find((request) => request.method === "POST").body.stream, false);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("健康检查与模型目录可用", async () => {
  const upstream = await startMockUpstream(
    (req, res) => {
      res.writeHead(500);
      res.end("should not be called");
    },
    { models: [{ id: "glm-dynamic", context_length: 123_456, max_output_tokens: 7_890 }] },
  );
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const health = await adapterFetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    const healthPayload = await health.json();
    assert.equal(healthPayload.ok, true);
    assert.deepEqual(
      healthPayload.providers.map((provider) => provider.id),
      ["zai", "deepseek"],
    );

    // Codex 的 model_catalog_url 读取这里：必须是 ModelInfo 目录格式。
    const models = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/models`);
    const modelsPayload = await models.json();
    assert.ok(Array.isArray(modelsPayload.models));
    const first = modelsPayload.models[0];
    assert.equal(first.slug, "glm-dynamic");
    assert.equal(first.context_window, 123_456);
    assert.equal(first.visibility, "list");
    assert.equal(first.supported_in_api, true);
    assert.equal(first.shell_type, "unified_exec");
    assert.equal(first.apply_patch_tool_type, "freeform");
    assert.equal(first.available_in_plans, undefined);
    assert.ok(first.model_messages.instructions_template.length > 1000);

    // 诊断端点同时返回输入/输出上限。
    const info = await (await adapterFetch(`http://127.0.0.1:${port}/zai/v1/adapter/models`)).json();
    assert.equal(info.source, "upstream");
    assert.equal(info.models[0].id, "glm-dynamic");
    assert.equal(info.models[0].contextWindow, 123_456);
    assert.equal(info.models[0].maxOutputTokens, 7_890);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("非流式空回复返回 502", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: null } }] }));
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.match(payload.error.message, /空回复/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("非流式上游 200 + error JSON 返回 502 而不是空回复", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "non-stream boom" } }));
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.match(payload.error.message, /non-stream boom/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("上游返回 200 但非 SSE 时产生 response.failed", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "upstream boom" } }));
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /response\.failed/);
    assert.match(text, /upstream boom/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("非对象请求体返回 400 而不是 500", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(500);
    res.end("should not be called");
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.match(payload.error.message, /JSON 对象/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("Codex 默认模型会被自动替换为上游可用模型", async () => {
  const upstream = await startMockUpstream(
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    },
    { models: [{ id: "glm-dynamic", context_length: 123_456, max_output_tokens: 7_890 }] },
  );
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.3-astra",
        stream: false,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 200);
    const chatRequest = upstream.requests.find((request) => request.method === "POST");
    assert.equal(chatRequest.body.model, "glm-dynamic");
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("缺少 API Key 时返回 401", async () => {
  const providers = resolveProviders({ ZAI_API_KEY: "", ZAI_BASE_URL: "http://127.0.0.1:1/v1" });
  const adapter = createAdapterServer({ token: "local-test", providers, log: () => {} });
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-4.6", stream: true, input: [] }),
    });
    assert.equal(response.status, 401);
    const payload = await response.json();
    assert.match(payload.error.message, /ZAI_API_KEY/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
  }
});

test("上游迟迟不返回响应头时超时返回 504", async () => {
  const upstream = await startMockUpstream(() => {
    // 故意不写响应头，模拟上游挂起。
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);
  const previous = process.env.ADAPTER_UPSTREAM_TIMEOUT_MS;
  process.env.ADAPTER_UPSTREAM_TIMEOUT_MS = "120";

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });
    assert.equal(response.status, 504);
    const payload = await response.json();
    assert.equal(payload.error.code, "upstream_timeout");
    assert.match(payload.error.message, /未返回响应头/);
  } finally {
    if (previous === undefined) {
      delete process.env.ADAPTER_UPSTREAM_TIMEOUT_MS;
    } else {
      process.env.ADAPTER_UPSTREAM_TIMEOUT_MS = previous;
    }
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("连接上游失败时返回 502 并保留底层原因", async () => {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const providers = resolveProviders({
    ZAI_API_KEY: "test-key",
    ZAI_BASE_URL: `http://127.0.0.1:${deadPort}/v1`,
    DEEPSEEK_API_KEY: "test-key",
  });
  const adapter = createAdapterServer({ token: "local-test", providers, log: () => {} });
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });
    assert.equal(response.status, 502);
    const payload = await response.json();
    assert.equal(payload.error.code, "upstream_fetch_failed");
    assert.match(payload.error.message, /请求上游失败/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
  }
});

test("流式上游只返回 finish_reason 时产生 response.failed", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      sseText([
        {
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 },
        },
      ]),
    );
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /response\.failed/);
    assert.match(text, /空回复/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("上游不支持 response_format 时保留结构化约束并返回错误", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Unsupported parameter: response_format" } }));
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        text: {
          format: {
            type: "json_schema",
            strict: true,
            name: "out",
            schema: { type: "object", properties: { ok: { type: "boolean" } } },
          },
        },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });

    assert.equal(response.status, 400);
    assert.match(await response.text(), /response_format/);
    const posts = upstream.requests.filter(request => request.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.response_format.type, "json_schema");
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("上游返回 429 时转发 Retry-After", async () => {
  const upstream = await startMockUpstream((req, res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "7",
    });
    res.end(JSON.stringify({ error: { message: "rate limited" } }));
  });
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const response = await adapterFetch(`http://127.0.0.1:${port}/zai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      }),
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "7");
    const payload = await response.json();
    assert.match(payload.error.message, /rate limited/);
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

test("上游模型声明 image 模态时自动转发图片并以 model catalog 暴露视觉能力", async () => {
  const upstream = await startMockUpstream(
    (req, res, body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "看到了图片" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
      );
    },
    {
      models: [
        {
          id: "deepseek-flash",
          display_name: "DeepSeek-V4.1-Flash",
          context_length: 1_048_576,
          max_output_tokens: 393_216,
          input_modalities: ["text", "image"],
        },
        {
          id: "deepseek-v4-pro",
          display_name: "DeepSeek-V4-Pro",
          context_length: 1_048_576,
          max_output_tokens: 393_216,
          input_modalities: ["text"],
        },
      ],
    },
  );
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);

  try {
    const catalog = await (await adapterFetch(`http://127.0.0.1:${port}/deepseek/v1/models`)).json();
    const flash = catalog.models.find((item) => item.slug === "deepseek-flash");
    const pro = catalog.models.find((item) => item.slug === "deepseek-v4-pro");
    assert.deepEqual(flash.input_modalities, ["text", "image"]);
    assert.deepEqual(pro.input_modalities, ["text"]);

    const response = await adapterFetch(`http://127.0.0.1:${port}/deepseek/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-flash",
        stream: false,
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
      }),
    });
    assert.equal(response.status, 200);

    const chatBody = upstream.requests.find((request) => request.method === "POST").body;
    const userContent = chatBody.messages[0].content;
    assert.ok(Array.isArray(userContent));
    assert.deepEqual(userContent[1], {
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA" },
    });

    // 纯文本模型仍应降级为文本占位。
    const proResponse = await adapterFetch(`http://127.0.0.1:${port}/deepseek/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-pro",
        stream: false,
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
      }),
    });
    assert.equal(proResponse.status, 200);
    const proChat = upstream.requests.filter((request) => request.method === "POST")[1].body;
    assert.equal(proChat.messages[0].content, "看图\n[图片已省略：当前上游模型不支持图片输入]");
  } finally {
    await new Promise((resolve) => adapter.close(resolve));
    await upstream.close();
  }
});

async function exerciseProxy(t, handler, body, stored = {}) {
  const upstream = await startMockUpstream(handler);
  const providers = resolveProviders({
    ZAI_API_KEY: "mock", ZAI_BASE_URL: "http://127.0.0.1:" + upstream.port,
  }, stored);
  const server = startAdapter(upstream.port, { providers });
  const port = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await upstream.close();
  });
  const response = await adapterFetch("http://127.0.0.1:" + port + "/zai/v1/responses", {
    method: "POST", body: JSON.stringify({ input: "hi", stream: true, ...body }),
    signal: AbortSignal.timeout(5000),
  });
  return { text: await response.text(), status: response.status,
    posts: upstream.requests.filter(r => r.method === "POST") };
}

const partial = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';

test("长历史经过 HTTP 转接后保留首尾消息和跨轮次工具结果", async t => {
  const input = [{ type: "message", role: "user", content: "first" }];
  for (let i = 0; i < 128; i++) {
    input.push(
      { type: "function_call", call_id: "c" + i, name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "c" + i, output: i + "：" + "文".repeat(4096) },
      { type: "message", role: "assistant", content: "ok" },
    );
  }
  input.push({ type: "message", role: "user", content: "last" });
  const { status, posts } = await exerciseProxy(t, (req, res) => res.end(
    sseText([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
  ), { input });
  assert.equal(status, 200);
  const messages = posts[0].body.messages;
  assert.equal(messages[0].content, "first");
  assert.equal(messages.at(-1).content, "last");
  const results = messages.filter(m => m.role === "tool");
  assert.equal(results.length, 128);
  results.forEach((m, i) => {
    assert.equal(m.tool_call_id, "c" + i);
    assert.equal(m.content, input[2 + 3 * i].output);
  });
});

test("提前 EOF 或损坏的 SSE 事件不能变成成功回复", async t => {
  for (const tail of ["", "data: {bad}\n\ndata: [DONE]\n\n"]) {
    const { text } = await exerciseProxy(t, (req, res) => res.end(partial + tail));
    assert.match(text, /response\.failed/);
    assert.doesNotMatch(text, /response\.completed/);
  }
});

test("只有 DONE 标记时可结束文本流，显式切换模型优先于保存偏好", async t => {
  const { text, posts } = await exerciseProxy(t, (req, res) => res.end(partial + "data: [DONE]\n\n"),
    { model: "glm-5.4" }, { providers: { zai: { model: "old" } } });
  assert.match(text, /response\.completed/);
  assert.equal(posts[0].body.model, "glm-5.4");
});

test("上游停止发送事件时终止等待并返回超时事件", async t => {
  const old = process.env.ADAPTER_STREAM_IDLE_TIMEOUT_MS;
  process.env.ADAPTER_STREAM_IDLE_TIMEOUT_MS = "80";
  t.after(() => {
    if (old === undefined) delete process.env.ADAPTER_STREAM_IDLE_TIMEOUT_MS;
    else process.env.ADAPTER_STREAM_IDLE_TIMEOUT_MS = old;
  });
  const { text } = await exerciseProxy(t, (req, res) => res.write(partial));
  assert.match(text, /upstream_idle_timeout/);
  assert.doesNotMatch(text, /response\.completed/);
});

test("max_tokens 越界时不删除用户限制重试", async t => {
  const { status, posts } = await exerciseProxy(t, (req, res) => {
    res.writeHead(400);
    res.end("max_tokens must be less than 100");
  }, { max_output_tokens: 200 });
  assert.equal(status, 400);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.max_tokens, 200);
});

test("未认证请求不会触发模型发现或上游调用", async t => {
  assert.throws(() => createAdapterServer({ token: "" }), /ADAPTER_TOKEN/);
  const upstream = await startMockUpstream((req, res) => res.end());
  const adapter = startAdapter(upstream.port);
  const port = await listen(adapter);
  t.after(async () => {
    await new Promise(resolve => adapter.close(resolve));
    await upstream.close();
  });
  for (const route of ["healthz", "v1/models", "deepseek/v1/adapter/models", "zai/v1/responses"]) {
    const response = await fetch("http://127.0.0.1:" + port + "/" + route, {
      method: route.endsWith("responses") ? "POST" : "GET",
      headers: route === "healthz" ? {} : { authorization: "Bearer wrong-test" },
    });
    assert.equal(response.status, 401);
  }
  assert.equal(upstream.requests.length, 0);
});

test("客户端在模型发现期间断开后不再调用上游", { timeout: 5000 }, async t => {
  let ready, release;
  const started = new Promise(resolve => { ready = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const upstream = await startMockUpstream((req, res) => res.end("{}"));
  const adapter = startAdapter(upstream.port, {
    catalogs: { zai: { get() { ready(); return pending; } } },
  });
  const port = await listen(adapter);
  t.after(async () => {
    await new Promise(resolve => adapter.close(resolve));
    await upstream.close();
  });
  const closed = new Promise(resolve => adapter.once("request", (req, res) => res.once("close", resolve)));
  const req = http.request({ host: "127.0.0.1", port, path: "/v1/responses", method: "POST",
    headers: { authorization: "Bearer local-test" } });
  req.on("error", () => {});
  req.end('{"input":"hello"}');
  await started;
  req.destroy();
  await closed;
  let accessed = false;
  release({ get models() { accessed = true; return [{ id: "mock" }]; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(accessed, false);
  assert.equal(upstream.requests.length, 0);
});

test("JSON、错误响应和 400 重试检查均受响应体超时限制", async t => {
  const old = process.env.ADAPTER_BODY_TIMEOUT_MS;
  process.env.ADAPTER_BODY_TIMEOUT_MS = "60";
  t.after(() => {
    if (old === undefined) delete process.env.ADAPTER_BODY_TIMEOUT_MS;
    else process.env.ADAPTER_BODY_TIMEOUT_MS = old;
  });
  for (const code of [200, 400, 503]) {
    const { status, text, posts } = await exerciseProxy(t, (req, res) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.write("{");
    }, { stream: code !== 200 });
    assert.equal(status, 504);
    assert.match(text, /upstream_body_timeout/);
    assert.equal(posts.length, 1);
  }
});

test("仅含被截断工具的非流式响应保留 incomplete 状态", async t => {
  const { status, text } = await exerciseProxy(t, (req, res) => res.end(JSON.stringify({
    choices: [{ finish_reason: "length", message: { tool_calls: [
      { id: "x", function: { name: "shell", arguments: "{}" } },
    ] } }],
  })), { stream: false });
  assert.equal(status, 200);
  assert.equal(JSON.parse(text).status, "incomplete");
  assert.deepEqual(JSON.parse(text).output, []);
});
