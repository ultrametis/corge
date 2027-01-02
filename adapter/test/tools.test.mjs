import test from "node:test";
import assert from "node:assert/strict";

import { ToolRegistry, flattenToolName } from "../src/tools.mjs";

function functionTool(name, description = "") {
  return {
    type: "function",
    name,
    description,
    parameters: { type: "object", properties: { value: { type: "string" } } },
  };
}

test("resolveCall 对 functions 命名空间使用归一化 key", () => {
  const registry = new ToolRegistry();
  registry.addRaw(functionTool("foo"));

  const entry = registry.resolveCall("functions__foo");
  assert.equal(entry.name, "foo");
  assert.equal(entry.namespace, null);
});

test("chatNameFor 遇到名称冲突时返回带哈希的稳定名称", () => {
  const registry = new ToolRegistry();
  registry.addRaw(functionTool("a b"));

  const first = registry.chatNameFor(null, "a_b");
  const second = registry.chatNameFor(null, "a_b");
  assert.match(first, /^a_b_[a-z0-9]{6}$/);
  assert.equal(first, second);
});

test("namespace 工具拍平为唯一 chat 名称，并保留反向映射", () => {
  const registry = new ToolRegistry();
  registry.addRaw(functionTool("shell", "run commands"));
  registry.addRaw({
    type: "namespace",
    name: "functions",
    description: "",
    tools: [
      functionTool("update_plan", "update plan"),
      {
        type: "custom",
        name: "apply_patch",
        description: "apply a patch",
        format: { type: "grammar", syntax: "lark", definition: "start: patch" },
      },
    ],
  });
  registry.addRaw({
    type: "namespace",
    name: "mcp__demo",
    description: "",
    tools: [functionTool("lookup_order", "lookup")],
  });
  registry.addRaw({ type: "web_search" });

  assert.deepEqual(
    registry.chatTools.map((tool) => tool.function.name),
    ["shell", "update_plan", "apply_patch", "mcp__demo__lookup_order"],
  );

  const custom = registry.resolveCall("apply_patch");
  assert.equal(custom.kind, "custom");
  assert.equal(custom.name, "apply_patch");
  assert.equal(custom.namespace, null);

  const mcp = registry.resolveCall("mcp__demo__lookup_order");
  assert.equal(mcp.kind, "function");
  assert.equal(mcp.name, "lookup_order");
  assert.equal(mcp.namespace, "mcp__demo");

  assert.equal(registry.chatNameFor("mcp__demo", "lookup_order"), "mcp__demo__lookup_order");
  assert.equal(registry.chatNameFor("functions", "update_plan"), "update_plan");
  assert.deepEqual(registry.dropped, ["web_search"]);
});

test("custom 工具使用 input 字符串参数包装", () => {
  const registry = new ToolRegistry();
  registry.addRaw({
    type: "custom",
    name: "apply_patch",
    description: "apply a patch",
    format: { type: "grammar", syntax: "lark", definition: "start: patch" },
  });
  const tool = registry.chatTools[0];
  assert.deepEqual(tool.function.parameters.required, ["input"]);
  assert.equal(tool.function.parameters.properties.input.type, "string");
  assert.match(tool.function.description, /input/);
});

test("工具名非法字符会被替换且不超过 64 字符", () => {
  const registry = new ToolRegistry();
  const longName = `mcp__server.${"x".repeat(80)}`;
  registry.addRaw({
    type: "namespace",
    name: "mcp__server",
    description: "",
    tools: [functionTool(longName)],
  });
  const chatName = registry.chatTools[0].function.name;
  assert.match(chatName, /^[A-Za-z0-9_-]+$/);
  assert.ok(chatName.length <= 64);
  assert.equal(registry.resolveCall(chatName).name, longName);
});

test("flattenToolName 处理默认命名空间与 MCP 尾部分隔符", () => {
  assert.equal(flattenToolName(null, "shell"), "shell");
  assert.equal(flattenToolName("functions", "shell"), "shell");
  assert.equal(flattenToolName("mcp__demo__", "lookup"), "mcp__demo__lookup");
  assert.equal(flattenToolName("editor", "apply_patch"), "editor__apply_patch");
});

test("哈希后缀也冲突时保留全部工具", () => {
  const registry = new ToolRegistry();
  registry.addRaw(functionTool("a b"));
  const reserved = registry.chatNameFor(null, "a_b");
  registry.addRaw(functionTool(reserved));
  registry.addRaw(functionTool("a_b"));
  assert.equal(registry.chatTools.length, 3);
  assert.equal(registry.resolveCall(registry.chatNameFor(null, "a_b")).name, "a_b");
});
