import test from "node:test";
import assert from "node:assert/strict";

import { buildCodexCatalog } from "../src/catalog.mjs";
import {
  inferSizes,
  modelSupportsImage,
  normalizeUpstreamModels,
  resolveModelVision,
  resolveRequestedModel,
} from "../src/models.mjs";

test("inferSizes 按模型族兜底", () => {
  assert.deepEqual(inferSizes("glm-5.4"), { contextWindow: 1_048_576, maxOutputTokens: 131_072 });
  assert.deepEqual(inferSizes("glm-5.4[1m]"), { contextWindow: 1_048_576, maxOutputTokens: 131_072 });
  assert.deepEqual(inferSizes("glm-4.6"), { contextWindow: 200_000, maxOutputTokens: 128_000 });
  assert.deepEqual(inferSizes("deepseek-flash"), { contextWindow: 1_048_576, maxOutputTokens: 393_216 });
  assert.deepEqual(inferSizes("unknown-model"), { contextWindow: 128_000, maxOutputTokens: 16_384 });
});

test("normalizeUpstreamModels 兼容 OpenAI / DeepSeek / Codex 三种形态", () => {
  const openai = normalizeUpstreamModels({
    object: "list",
    data: [{ id: "deepseek-flash", context_length: 1_000_000, max_output_tokens: 384_000 }],
  });
  assert.deepEqual(openai[0], {
    id: "deepseek-flash",
    displayName: "deepseek-flash",
    description: "",
    contextWindow: 1_000_000,
    contextSource: "upstream",
    outputSource: "upstream",
    maxOutputTokens: 384_000,
    inputModalities: [],
    created: 0,
  });

  const codex = normalizeUpstreamModels({
    models: [{ slug: "glm-5.4", display_name: "GLM 5.4", context_window: 200_000 }],
  });
  assert.equal(codex[0].id, "glm-5.4");
  assert.equal(codex[0].displayName, "GLM 5.4");
  assert.equal(codex[0].contextWindow, 200_000);
  // 上游没给 max_output_tokens 时用模型族兜底。
  assert.equal(codex[0].maxOutputTokens, 131_072);

  const filtered = normalizeUpstreamModels({
    data: [{ id: "text-embedding-3" }, { id: "glm-5.4" }],
  });
  assert.deepEqual(
    filtered.map((model) => model.id),
    ["glm-5.4"],
  );
});

test("resolveRequestedModel 对齐上游模型名", () => {
  const models = [{ id: "glm-5.4" }, { id: "glm-5.3-flash" }];

  assert.equal(resolveRequestedModel("glm-5.4", models).model, "glm-5.4");
  assert.equal(resolveRequestedModel("GLM-5.4", models).model, "glm-5.4");
  assert.equal(resolveRequestedModel("glm-5.4[1m]", models).model, "glm-5.4[1m]");
  assert.equal(resolveRequestedModel("gpt-6.3-astra", models).model, "glm-5.4");
  assert.equal(resolveRequestedModel("gpt-6.3-astra", models).reason, "codex-default");
  assert.equal(resolveRequestedModel("custom-model", models).model, "custom-model");
  assert.equal(resolveRequestedModel("", models).model, "glm-5.4");
  assert.equal(resolveRequestedModel("x", models, { modelOverride: "glm-5.3-flash" }).model, "glm-5.3-flash");
});

test("buildCodexCatalog 输出 Codex 可解析的 ModelInfo", () => {
  const provider = { label: "Z.ai Coding Plan", vision: false, sendParallelToolCalls: true };
  const models = [
    { id: "glm-5.4", displayName: "GLM-5.4", description: "", contextWindow: 1_048_576, maxOutputTokens: 131_072 },
  ];
  const [info] = buildCodexCatalog(models, provider);

  assert.equal(info.slug, "glm-5.4");
  assert.equal(info.display_name, "GLM-5.4");
  assert.equal(info.context_window, 1_048_576);
  assert.equal(info.max_context_window, 1_048_576);
  assert.equal(info.adapter_max_output_tokens, 131_072);
  assert.equal(info.shell_type, "unified_exec");
  assert.equal(info.apply_patch_tool_type, "freeform");
  assert.equal(info.visibility, "list");
  assert.equal(info.minimal_client_version, "0.0.0");
  assert.equal(info.available_in_plans, undefined);
  assert.equal(info.prefer_websockets, false);
  assert.equal(info.tool_mode, null);
  assert.equal(info.multi_agent_version, null);
  assert.deepEqual(info.supported_reasoning_levels.map((level) => level.effort), ["none", "high"]);
  assert.ok(info.model_messages.instructions_template.length > 1000);
});

test("模型级 inputModalities 自动决定图片能力，显式开关优先", () => {
  assert.equal(modelSupportsImage({ inputModalities: ["text", "image"] }), true);
  assert.equal(modelSupportsImage({ inputModalities: ["text"] }), false);
  assert.equal(modelSupportsImage({}), false);

  const flash = { id: "deepseek-flash", inputModalities: ["text", "image"] };
  const pro = { id: "deepseek-v4-pro", inputModalities: ["text"] };
  assert.equal(resolveModelVision({ vision: undefined }, flash), true);
  assert.equal(resolveModelVision({ vision: undefined }, pro), false);
  assert.equal(resolveModelVision({ vision: false }, flash), false);
  assert.equal(resolveModelVision({ vision: true }, pro), true);

  const audioProvider = { label: "DeepSeek", sendParallelToolCalls: false };
  const [flashInfo] = buildCodexCatalog(
    [{ id: "deepseek-flash", displayName: "DeepSeek-V4.1-Flash", contextWindow: 1_048_576, maxOutputTokens: 393_216, inputModalities: ["text", "image"] }],
    audioProvider,
  );
  assert.deepEqual(flashInfo.input_modalities, ["text", "image"]);

  const [forcedOff] = buildCodexCatalog(
    [{ id: "deepseek-flash", displayName: "DeepSeek-V4.1-Flash", contextWindow: 1_048_576, maxOutputTokens: 393_216, inputModalities: ["text", "image"] }],
    { ...audioProvider, vision: false },
  );
  assert.deepEqual(forcedOff.input_modalities, ["text"]);
});

test("上游明确尺寸优先于后缀推断，输出上限不超过窗口", () => {
  const [model] = normalizeUpstreamModels([{ id: "glm-5.4[1m]", context_length: 8192 }]);
  assert.equal(model.contextWindow, 8192);
  assert.equal(model.maxOutputTokens, 8192);
  assert.equal(model.contextSource, "upstream");
  assert.equal(model.outputSource, "inferred");
});

test("用户偏好仅在缺省时使用，下架后回退到推荐模型", () => {
  const models = [{ id: "first" }, { id: "saved" }];
  assert.equal(resolveRequestedModel("", models, { defaultModel: "saved" }).model, "saved");
  assert.equal(resolveRequestedModel("first", models, { defaultModel: "saved" }).model, "first");
  assert.equal(resolveRequestedModel("gpt-default", models, { defaultModel: "old" }).model, "first");
});

test("未知变体不会仅按供应商品牌推断为百万上下文", () => {
  for (const id of ["deepseek-custom", "glm-5.99"]) {
    const [record] = normalizeUpstreamModels([{ id }]);
    assert.equal(record.contextSource, "default");
    assert.equal(record.contextWindow, 128_000);
  }
});

test("固定思考模式只声明实际可用的选项", () => {
  for (const [thinking, effort] of [["enabled", "high"], ["disabled", "none"], ["off", "none"]]) {
    const [info] = buildCodexCatalog([{ id: "test", contextWindow: 8192 }], { thinking });
    assert.equal(info.default_reasoning_level, effort);
    assert.deepEqual(info.supported_reasoning_levels.map(x => x.effort), [effort]);
  }
});
