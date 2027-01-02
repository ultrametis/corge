import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { presetModel } from "../src/cli-args.mjs";

import {
  buildCodexArgs,
  buildProviderTable,
  createLineReader,
  createTerminalLog,
  interactiveSelect,
  listRecentSessions,
  moveMenuIndex,
  parseCliArgs,
  parseMenuInput,
  pickModel,
  sanitizeLine,
  translateWin32Input,
} from "../src/cli.mjs";

test("parseCliArgs 支持子命令与透传参数", () => {
  const run = parseCliArgs(["run", "--profile", "deepseek", "exec", "hi"]);
  assert.equal(run.command, "run");
  assert.equal(run.profile, "deepseek");
  assert.deepEqual(run.passthrough, ["exec", "hi"]);

  const passthrough = parseCliArgs(["run", "--model", "glm-5.4[1m]", "--", "--version"]);
  assert.equal(passthrough.model, "glm-5.4[1m]");
  assert.deepEqual(passthrough.passthrough, ["--version"]);

  const models = parseCliArgs(["models", "--json"]);
  assert.equal(models.command, "models");
  assert.equal(models.json, true);

  // 不带子命令时进入交互模式；启动常驻服务需要显式 start。
  const interactive = parseCliArgs(["--port", "9000"]);
  assert.equal(interactive.command, "interactive");
  assert.equal(interactive.port, 9000);

  const explicit = parseCliArgs(["start", "--port", "9001"]);
  assert.equal(explicit.command, "start");
  assert.equal(explicit.port, 9001);

  // 缺少 --host 值时不能退回监听所有网卡。
  assert.throws(() => parseCliArgs(["--host"]), /--host/);
  for (const flag of ["--host", "--port", "--profile", "--provider", "--model", "--dump-dir"]) {
    assert.throws(() => parseCliArgs([flag, "--verbose"]), /需要非空值/);
  }
  assert.throws(() => parseCliArgs(["--profile", "constructor"]), /--profile/);
});

test("恢复偏好时保留用户指定的 [1m] 后缀和基础模型元数据", () => {
  const models = [{ id: "glm-5.4", contextWindow: 1048576 }];
  const selected = presetModel({ defaultModel: "glm-5.4[1m]" }, { models });
  assert.deepEqual(selected, { id: "glm-5.4[1m]", contextWindow: 1048576 });
});

test("pickModel 支持偏好、精确匹配与 [1m] 后缀", () => {
  const models = [{ id: "glm-5.3-flash" }, { id: "glm-5.4", contextWindow: 1_048_576 }];

  assert.equal(pickModel(models, { prefer: /glm-5\.4/ }).id, "glm-5.4");
  assert.equal(pickModel(models, { model: "glm-5.3-flash" }).id, "glm-5.3-flash");
  assert.equal(pickModel(models, { model: "glm-5.4[1m]" }).id, "glm-5.4[1m]");
  assert.equal(pickModel(models, { model: "glm-5.4[1m]" }).contextWindow, 1_048_576);
  assert.equal(pickModel(models).id, "glm-5.3-flash");
});

test("buildProviderTable / buildCodexArgs 生成 Codex 可用的覆盖参数", () => {
  const table = buildProviderTable({ port: 8787, providerId: "zai" });
  assert.match(table, /base_url = "http:\/\/127\.0\.0\.1:8787\/zai\/v1"/);
  assert.match(table, /model_catalog_url = "http:\/\/127\.0\.0\.1:8787\/zai\/v1\/models"/);
  assert.match(table, /env_key = "ADAPTER_TOKEN"/);
  assert.match(table, /wire_api = "responses"/);

  const args = buildCodexArgs({
    providerTable: table,
    model: "glm-5.4",
    contextWindow: 1_048_576,
    passthrough: ["exec", "hi"],
  });
  assert.deepEqual(args.slice(-2), ["exec", "hi"]);
  assert.ok(args.includes('model = "glm-5.4"'));
  assert.ok(args.includes("model_context_window = 1048576"));
});

test("buildProviderTable 使用显式 host，通配地址回退 127.0.0.1", () => {
  const custom = buildProviderTable({ port: 8787, providerId: "zai", host: "192.168.1.20" });
  assert.match(custom, /base_url = "http:\/\/192\.168\.1\.20:8787\/zai\/v1"/);
  assert.match(custom, /model_catalog_url = "http:\/\/192\.168\.1\.20:8787\/zai\/v1\/models"/);

  const wildcard = buildProviderTable({ port: 8788, providerId: "deepseek", host: "0.0.0.0" });
  assert.match(wildcard, /base_url = "http:\/\/127\.0\.0\.1:8788\/deepseek\/v1"/);

  const ipv6 = buildProviderTable({ port: 8789, providerId: "zai", host: "::" });
  assert.match(ipv6, /base_url = "http:\/\/127\.0\.0\.1:8789\/zai\/v1"/);

  const loopback = buildProviderTable({ port: 8790, providerId: "zai", host: "::1" });
  assert.match(loopback, /base_url = "http:\/\/\[::1\]:8790\/zai\/v1"/);
});

test("buildCodexArgs 转义模型名中的引号与换行", () => {
  const table = buildProviderTable({ port: 8787, providerId: "zai" });
  const args = buildCodexArgs({
    providerTable: table,
    model: 'evil"model\nname',
    contextWindow: 1000,
  });
  assert.ok(args.includes('model = "evil\\"model name"'));
});

test("createTerminalLog 在 Codex TUI 运行期间缓存日志，退出后按序补打", () => {
  const written = [];
  const terminalLog = createTerminalLog({ maxBuffered: 3, write: (line) => written.push(line) });

  terminalLog.log("before");
  terminalLog.mute();
  terminalLog.log("one");
  terminalLog.log("two");
  terminalLog.log("three");
  terminalLog.log("four");
  assert.equal(terminalLog.isMuted(), true);
  assert.equal(terminalLog.pending(), 3);
  assert.deepEqual(written, ["before"]);

  terminalLog.unmute();
  assert.equal(terminalLog.isMuted(), false);
  assert.equal(terminalLog.pending(), 0);
  assert.deepEqual(written, ["before", "two", "three", "four"]);

  terminalLog.mute();
  terminalLog.log("dropped");
  terminalLog.unmute({ flush: false });
  assert.deepEqual(written, ["before", "two", "three", "four"]);
});

test("moveMenuIndex 支持循环移动与边界", () => {
  assert.equal(moveMenuIndex(0, -1, 3), 2);
  assert.equal(moveMenuIndex(2, 1, 3), 0);
  assert.equal(moveMenuIndex(1, 5, 3), 0);
  assert.equal(moveMenuIndex(0, 1, 0), 0);
});

test("parseMenuInput 解析方向键、翻页键、Enter 与不完整序列", () => {
  assert.deepEqual(parseMenuInput("\u001b[A\u001b[B"), { keys: ["up", "down"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001bOA\u001bOB"), { keys: ["up", "down"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[5~\u001b[6~"), { keys: ["pageup", "pagedown"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[H\u001b[F"), { keys: ["home", "end"], rest: "" });
  assert.deepEqual(parseMenuInput("\r\n"), { keys: ["enter"], rest: "" });
  assert.deepEqual(parseMenuInput("\u0003"), { keys: ["ctrl-c"], rest: "" });
  assert.deepEqual(parseMenuInput("r1q"), { keys: ["r", "1", "q"], rest: "" });

  // 被拆开的转义序列先缓存，补齐后解析。
  const partial = parseMenuInput("\u001b[");
  assert.deepEqual(partial, { keys: [], rest: "\u001b[" });
  assert.deepEqual(parseMenuInput(`${partial.rest}A`), { keys: ["up"], rest: "" });

  // 单独的 ESC：未 flush 时等待后续字节，flush 后视为 escape。
  assert.deepEqual(parseMenuInput("\u001b"), { keys: [], rest: "\u001b" });
  assert.deepEqual(parseMenuInput("\u001b", { flush: true }), { keys: ["escape"], rest: "" });
});

test("parseMenuInput 兼容终端残留的 Win32 键盘输入模式", () => {
  assert.deepEqual(parseMenuInput("\u001b[38;72;0;1;0;1_"), { keys: ["up"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[40;80;0;1;0;1_"), { keys: ["down"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[13;28;13;1;0;1_"), { keys: ["enter"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[51;4;51;1;0;1_"), { keys: ["3"], rest: "" });
  assert.deepEqual(parseMenuInput("\u001b[67;46;3;1;8;1_"), { keys: ["ctrl-c"], rest: "" });
  // 抬起事件忽略。
  assert.deepEqual(parseMenuInput("\u001b[51;4;51;0;0;1_"), { keys: [], rest: "" });
  // 被拆开的 Win32 序列先缓存，补齐后解析。
  assert.deepEqual(parseMenuInput("\u001b[38;72;0;1"), { keys: [], rest: "\u001b[38;72;0;1" });
});

test("translateWin32Input 把 Win32 输入序列翻译成普通输入", () => {
  assert.equal(translateWin32Input("\u001b[65;30;97;1;0;1_"), "a");
  assert.equal(translateWin32Input("\u001b[65;30;97;0;0;1_"), "");
  assert.equal(translateWin32Input("x\u001b[13;28;13;1;0;1_"), "x\r");
  assert.equal(translateWin32Input("plain"), "plain");
});

test("createLineReader 兼容 Win32 输入并在关闭时暂停 stdin", async () => {
  const input = new EventEmitter();
  input.paused = false;
  input.pause = () => {
    input.paused = true;
  };
  input.resume = () => {
    input.paused = false;
  };
  const output = { write() {} };
  const reader = createLineReader(input, output);

  const answer = reader.question("> ");
  input.emit("data", Buffer.from("\u001b[51;4;51;1;0;1_\u001b[13;28;13;1;0;1_"));
  assert.equal(await answer, "3");

  reader.setEcho(true);
  input.emit("data", Buffer.from("修改错\b字\r清空\x7f\x7f\r"));
  assert.equal(await reader.question("> "), "修改字");
  assert.equal(await reader.question("> "), "");
  input.emit("data", Buffer.from("abc\x1b[8;14;8;1;0;1_\r"));
  assert.equal(await reader.question("> "), "ab");

  reader.close();
  assert.equal(input.paused, true);
});

function createFakeTerminal() {
  const input = new EventEmitter();
  input.isTTY = true;
  input.isRaw = false;
  input.paused = false;
  input.setRawMode = (value) => {
    input.isRaw = value;
  };
  input.resume = () => {
    input.paused = false;
  };
  input.pause = () => {
    input.paused = true;
  };
  const chunks = [];
  const output = {
    isTTY: true,
    columns: 80,
    write: (chunk) => {
      chunks.push(chunk);
    },
  };
  const reader = {
    paused: 0,
    resumed: 0,
    pause() {
      this.paused += 1;
    },
    resume() {
      this.resumed += 1;
    },
  };
  return { input, output, chunks, reader };
}

test("interactiveSelect 支持上下键循环选择与回车确认", async () => {
  const { input, output, chunks, reader } = createFakeTerminal();
  const items = [
    { label: "第一项", value: "a" },
    { label: "第二项", value: "b" },
    { label: "第三项", value: "c" },
  ];
  const promise = interactiveSelect(reader, {
    headerLines: ["标题"],
    items,
    initialIndex: 0,
    input,
    output,
    allowBack: true,
    footer: "footer",
  });

  // 从第一项按上键循环到最后一项，再回车。
  input.emit("data", Buffer.from("\u001b[A"));
  assert.match(chunks.join(""), /> 第三项/);
  input.emit("data", Buffer.from("\r"));

  const result = await promise;
  assert.deepEqual(result, { type: "item", index: 2, item: items[2] });
  const all = chunks.join("");
  assert.match(all, /\u001b\[\?25l/);
  assert.match(all, /\u001b\[\?25h/);
  assert.equal(input.isRaw, false);
  assert.equal(reader.paused, 1);
  assert.equal(reader.resumed, 1);
});

test("interactiveSelect 处理快捷键、返回与退出", async () => {
  const items = [
    { label: "一", value: 1 },
    { label: "二", value: 2 },
  ];

  {
    const { input, output, reader } = createFakeTerminal();
    const promise = interactiveSelect(reader, {
      items,
      input,
      output,
      extraKeys: ["r"],
    });
    input.emit("data", Buffer.from("r"));
    assert.deepEqual(await promise, { type: "key", key: "r" });
  }

  {
    const { input, output, reader } = createFakeTerminal();
    const promise = interactiveSelect(reader, { items, input, output, allowBack: true });
    input.emit("data", Buffer.from("b"));
    assert.deepEqual(await promise, { type: "back" });
  }

  {
    const { input, output, reader } = createFakeTerminal();
    const promise = interactiveSelect(reader, { items, input, output, allowBack: true });
    input.emit("data", Buffer.from("\u001b"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(await promise, { type: "back" });
  }

  {
    const { input, output, reader } = createFakeTerminal();
    const promise = interactiveSelect(reader, { items, input, output });
    input.emit("data", Buffer.from("\u0003"));
    assert.deepEqual(await promise, { type: "quit" });
  }

  {
    const { input, output, reader } = createFakeTerminal();
    const promise = interactiveSelect(reader, { items, input, output, numberSelect: true });
    input.emit("data", Buffer.from("2"));
    assert.deepEqual(await promise, { type: "item", index: 1, item: items[1] });
  }
});

test("interactiveSelect 在非 TTY 环境下降级为按编号输入", async () => {
  const answers = ["9", "2"];
  const reader = {
    async question(prompt) {
      return answers.shift() ?? null;
    },
  };
  const chunks = [];
  const output = { isTTY: false, write: (chunk) => chunks.push(chunk) };
  const items = [
    { label: "[1] 甲", value: "a" },
    { label: "[2] 乙", value: "b" },
  ];
  const result = await interactiveSelect(reader, {
    headerLines: ["标题"],
    items,
    output,
    input: { isTTY: false },
    fallbackPrompt: "请选择: ",
  });
  assert.deepEqual(result, { type: "item", index: 1, item: items[1] });
  assert.match(chunks.join(""), /输入无效/);

  const defaultReader = { async question() { return ""; } };
  const defaultResult = await interactiveSelect(defaultReader, {
    items,
    initialIndex: 1,
    output,
    input: { isTTY: false },
  });
  assert.deepEqual(defaultResult, { type: "item", index: 1, item: items[1] });
});

test("sanitizeLine 清洗终端上报序列", () => {
  assert.equal(sanitizeLine("1"), "1");
  assert.equal(sanitizeLine("  3  "), "3");
  assert.equal(sanitizeLine("\u001b[<0;30;81M1"), "1");
  assert.equal(sanitizeLine("\u001b[?1;2u"), "");
  assert.equal(sanitizeLine("\u001b[<u\u001b[=0u\u001b[?1004l"), "");
  assert.equal(sanitizeLine("a\u0000b\u001b]0;title\u0007c"), "abc");
});

test("listRecentSessions 按修改时间读取会话 id、目录与首条用户消息", () => {
  const root = mkdtempSync(path.join(tmpdir(), "codex-sessions-"));
  const dir = path.join(root, "sessions", "2026", "12", "15");
  mkdirSync(dir, { recursive: true });

  const olderId = "11111111-1111-4111-8111-111111111111";
  const newerId = "22222222-2222-4222-8222-222222222222";
  const older = path.join(dir, `rollout-2026-12-15T08-00-00-${olderId}.jsonl`);
  const newer = path.join(dir, `rollout-2026-12-15T09-00-00-${newerId}.jsonl`);
  const meta = (id, timestamp) =>
    JSON.stringify({
      type: "session_meta",
      payload: { id, timestamp, cwd: "C:\\work\\demo", source: "cli" },
    });
  const user = (text) =>
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });

  writeFileSync(
    older,
    [meta(olderId, "2026-12-15T08:00:00.000Z"), user("<environment_context>\n  <cwd>x</cwd>"), user("旧会话")].join("\n"),
    "utf8",
  );
  writeFileSync(
    newer,
    [meta(newerId, "2026-12-15T09:00:00.000Z"), user("读取并分析项目")].join("\n"),
    "utf8",
  );
  utimesSync(older, new Date("2026-12-15T08:00:00Z"), new Date("2026-12-15T08:00:00Z"));
  utimesSync(newer, new Date("2026-12-15T09:00:00Z"), new Date("2026-12-15T09:00:00Z"));

  const previous = process.env.CODEX_HOME;
  writeFileSync(path.join(dir, "rollout-broken.jsonl"), "{bad");
  writeFileSync(path.join(dir, "rollout-duplicate.jsonl"),
    [meta(newerId, "2026-12-15T09:00:00.000Z"), user("读取并分析项目")].join("\n"));
  process.env.CODEX_HOME = root;
  try {
    const sessions = listRecentSessions(2);
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].id, newerId);
    assert.equal(sessions[0].title, "读取并分析项目");
    assert.equal(sessions[1].title, "旧会话");
    assert.equal(sessions[0].cwd, "C:\\work\\demo");
  } finally {
    if (previous === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previous;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("列表搜索支持中文拆包、空结果和快捷键字符，返回原始索引", async () => {
  const { input, output, chunks, reader } = createFakeTerminal();
  const items = ["model", "测试Query", "other"];
  const result = interactiveSelect(reader, { items, input, output, numberSelect: false, searchText: x => x });
  input.emit("data", Buffer.from("/x\r"));
  assert.match(chunks.join(""), /没有匹配项/);
  const bytes = Buffer.from("\x7f测试q\r");
  input.emit("data", bytes.subarray(0, 2));
  input.emit("data", bytes.subarray(2));
  assert.deepEqual(await result, { type: "item", index: 1, item: items[1] });
});

test("多位编号、窗口缩放和 Esc 清除筛选", async () => {
  const { input, output, chunks, reader } = createFakeTerminal();
  const terminal = Object.assign(new EventEmitter(), output, { columns: 32, rows: 8 });
  const items = Array.from({ length: 18 }, (_, i) => "模型" + (i + 1));
  const result = interactiveSelect(reader, {
    items, input, output: terminal, numberSelect: false, searchText: x => x,
    headerLines: ["长标题".repeat(20)], detail: x => x, footer: "操作".repeat(30),
  });
  input.emit("data", Buffer.from("/9"));
  input.emit("data", Buffer.from("\x1b[27;1;0;1;0;1_"));
  terminal.rows = 6;
  terminal.columns = 20;
  terminal.emit("resize");
  assert.ok(chunks.at(-1).split("\n").length <= terminal.rows);
  input.emit("data", Buffer.from("12\r"));
  assert.equal((await result).item, "模型12");
  assert.equal(terminal.listenerCount("resize"), 0);
});

test("Codex 子进程仅继承本地访问令牌和无关环境变量", async () => {
  const { codexEnvironment } = await import("../src/codex-runner.mjs");
  assert.deepEqual(codexEnvironment("local", {
    ZAI_API_KEY: "secret", deepseek_api_key: "key", Adapter_Token: "old", PATH: "bin",
  }), { ADAPTER_TOKEN: "local", PATH: "bin" });
});
