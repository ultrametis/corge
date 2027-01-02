// 端到端验证：真实 Codex CLI -> codex-adapter -> mock Chat Completions 上游。
//
// 运行：
//   node test/e2e-codex.mjs
//
// 该脚本不会访问真实 z.ai / DeepSeek，也不会写用户 CODEX_HOME。

import { spawn, execSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { buildProviderTable, listRecentSessions } from "../src/cli.mjs";
import { codexEnvironment } from "../src/codex-runner.mjs";
import { createAdapterServer } from "../src/adapter.mjs";
import { resolveProviders } from "../src/providers.mjs";

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function resolveCodexEntry() {
  const root = execSync("npm root -g", { encoding: "utf8" }).trim();
  const entry = path.join(root, "@openai", "codex", "bin", "codex.js");
  return entry;
}

function runCodex(entry, args, options) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry, ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
  });
}

const upstreamRequests = [];
let truncated = false;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  upstreamRequests.push({ method: req.method, url: req.url, body });

  // 模拟上游 /models：模型名和尺寸都由这里动态提供。
  if (req.method === "GET" && req.url.includes("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [
          {
            id: "mock-glm-1",
            display_name: "Mock GLM 1",
            description: "e2e mock model",
            context_length: 123_456,
            max_output_tokens: 7_890,
          },
        ],
      }),
    );
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream" });
  const hasToolResult = (body?.messages ?? []).some((message) => message.role === "tool");
  const events = hasToolResult
    ? [
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "MOCK-TOOL-OK" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        },
      ]
    : [
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                reasoning_content: "mock reasoning",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_exec_1",
                    type: "function",
                    function: { name: "exec_command", arguments: '{"cmd":"echo TOOL-OK"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        },
        {
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: truncated ? "length" : "tool_calls" }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        },
      ];
  res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
});

const upstreamPort = await listen(upstream);
const providers = resolveProviders({
  ZAI_API_KEY: "test-key",
  ZAI_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
  ZAI_THINKING: "auto",
  DEEPSEEK_API_KEY: "test-key",
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
});
const adapter = createAdapterServer({
  token: "local-test",
  providers,
  defaultProvider: "zai",
  verbose: true,
  log: (message) => process.stderr.write(`[adapter] ${message}\n`),
});
const adapterPort = await listen(adapter);

const workdir = await mkdtemp(path.join(os.tmpdir(), "codex-adapter-e2e-"));
const codexHome = await mkdtemp(path.join(os.tmpdir(), "codex-adapter-home-"));

let exitCode = 0;
try {
  const entry = resolveCodexEntry();
  console.log(`codex entry: ${entry}`);
  console.log(`adapter: http://127.0.0.1:${adapterPort}/deepseek/v1`);

  const run = (providerId, resumeId) => runCodex(
    entry,
    [
      "exec",
      "--skip-git-repo-check",
      "--ignore-user-config",
      ...(providerId === "deepseek" ? [] : ["--ephemeral"]),
      "--dangerously-bypass-approvals-and-sandbox",
      "-C",
      workdir,
      "-c",
      buildProviderTable({ port: adapterPort, providerId }),
      "-c",
      'model_provider = "codex_adapter"',
      "-c",
      'model_reasoning_effort = "high"',
      ...(resumeId ? ["resume", resumeId, "RESUME-CHECK"] : ["请运行 echo TOOL-OK 并汇报结果"]),
    ],
    {
      cwd: workdir,
      env: {
        ...codexEnvironment("local-test"),
        CODEX_HOME: codexHome,
        NO_COLOR: "1",
        RUST_LOG: "error",
      },
    },
  );

  const result = await run("deepseek");
  console.log("\n=== codex stdout ===");
  console.log(result.stdout.trim());
  if (result.stderr.trim()) {
    console.log("\n=== codex stderr（截断）===");
    console.log(result.stderr.trim().slice(-3000));
  }

  const chatRequests = upstreamRequests.filter((request) => request.method === "POST");
  const modelFetches = upstreamRequests.filter(
    (request) => request.method === "GET" && request.url.includes("/models"),
  );

  console.log(`\n=== 上游 /models 拉取次数: ${modelFetches.length} ===`);
  console.log("\n=== upstream chat requests ===");
  for (const [index, request] of chatRequests.entries()) {
    const body = request.body ?? {};
    console.log(
      JSON.stringify(
        {
          index,
          model: body.model,
          stream: body.stream,
          stream_options: body.stream_options,
          thinking: body.thinking,
          instructionsLength: typeof body.instructions === "string" ? body.instructions.length : 0,
          maxTokens: body.max_tokens,
          messageRoles: (body.messages ?? []).map((message) => message.role),
          toolCount: body.tools?.length ?? 0,
        },
        null,
        2,
      ),
    );
  }

  if (result.code !== 0) {
    console.error(`\nCodex 退出码 ${result.code}`);
    exitCode = 1;
  } else if (!/MOCK-TOOL-OK/.test(result.stdout)) {
    console.error("\n未在 Codex 输出中找到 MOCK-TOOL-OK");
    exitCode = 1;
  } else if (chatRequests.length < 2) {
    console.error("\n应至少有两次上游 chat 请求（工具调用 + 工具结果回传）");
    exitCode = 1;
  } else if (chatRequests[1].body.messages.find(m => m.tool_calls)?.reasoning_content !== "mock reasoning") {
    console.error("DeepSeek 工具轮次丢失 reasoning_content");
    exitCode = 1;
  } else if (modelFetches.length === 0) {
    console.error("\n上游 /models 未被调用，模型名与尺寸未自动获取");
    exitCode = 1;
  } else if (chatRequests[0].body.model !== "mock-glm-1") {
    console.error(`\n模型未自动对齐到上游模型：${chatRequests[0].body.model}`);
    exitCode = 1;
  } else {
    console.log("\nPASS: Codex CLI 自动发现上游模型并完成「工具调用 -> 执行 -> 结果回传 -> 最终回复」闭环。");
  }
  const [session] = listRecentSessions(1, codexHome);
  if (!session || session.cwd !== workdir) throw new Error("临时会话未找到");
  const resumed = await run("deepseek", session.id);
  const history = upstreamRequests.at(-1)?.body?.messages ?? [];
  if (resumed.code !== 0 || !resumed.stdout.includes("MOCK-TOOL-OK") ||
      !history.some(m => m.role === "tool" && m.content.includes("TOOL-OK")) ||
      !history.some(m => m.tool_calls && m.reasoning_content === "mock reasoning") ||
      !history.some(m => m.role === "user" && m.content.includes("RESUME-CHECK"))) {
    throw new Error("恢复会话未保留历史工具与推理内容：" + resumed.stderr.slice(-600));
  }
  console.log("PASS: 通过会话列表恢复真实 Codex 会话，保留历史工具与推理。");
  const zai = await run("zai");
  if (zai.code !== 0 || !zai.stdout.includes("MOCK-TOOL-OK")) {
    throw new Error("Z.ai 工具调用回归失败：" + zai.stderr.slice(-500));
  }
  truncated = true;
  const incomplete = await run("zai");
  if (incomplete.code === 0 || !/max_output_tokens/.test(incomplete.stderr) ||
      /^exec\s*$/m.test(incomplete.stderr) || /^TOOL-OK\s*$/m.test(incomplete.stderr)) {
    throw new Error("截断响应未正确阻止工具执行：" + incomplete.stderr.slice(-500));
  }
  console.log("PASS: Z.ai 正常工具调用成功，截断时没有执行工具。");
} finally {
  await close(adapter);
  await close(upstream);
  // Codex 退出后仍可能短暂持有 CODEX_HOME 下的文件句柄，清理失败不影响结论。
  await rm(workdir, { recursive: true, force: true }).catch(() => {});
  await rm(codexHome, { recursive: true, force: true }).catch(() => {});
}

process.exit(exitCode);
