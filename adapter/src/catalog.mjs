// 把上游模型元数据转换成 Codex 的 /models 目录格式（ModelsResponse）。
//
// Codex 需要一个完整的 ModelInfo 结构。这里以仓库自带的模型目录为模板，
// 只覆盖与第三方模型相关的字段，避免字段缺失导致反序列化失败。

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { embeddedPrompt, embeddedTemplate } from "./embedded-assets.mjs";
import { resolveModelVision } from "./models.mjs";

const currentDir = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // 单文件可执行程序里没有 import.meta.url，磁盘资源也不存在。
    return process.cwd();
  }
})();
const REPO_MODELS_JSON = path.resolve(currentDir, "../../codex-rs/models-manager/models.json");
const REPO_PROMPT_MD = path.resolve(currentDir, "../../codex-rs/models-manager/prompt.md");

const BUILTIN_PROMPT = `You are a coding agent running in the Codex CLI.
Work directly in the user's workspace, inspect files before changing them, and prefer small, focused edits.
Use the available shell and file tools to verify your work. Keep responses concise and report what you changed.`;

const BUILTIN_TEMPLATE = {
  slug: "model",
  display_name: "model",
  description: null,
  default_reasoning_level: "medium",
  supported_reasoning_levels: [
    { effort: "low", description: "Fast" },
    { effort: "medium", description: "Balanced" },
    { effort: "high", description: "Deep" },
  ],
  shell_type: "unified_exec",
  visibility: "list",
  minimal_client_version: "0.0.0",
  supported_in_api: true,
  priority: 1,
  availability_nux: null,
  upgrade: null,
  support_verbosity: false,
  default_verbosity: null,
  apply_patch_tool_type: null,
  web_search_tool_type: "text",
  truncation_policy: { mode: "bytes", limit: 10_000 },
  supports_image_detail_original: false,
  experimental_supported_tools: [],
  model_messages: { instructions_template: BUILTIN_PROMPT },
};

const THINKING_OFF = { effort: "none", description: "关闭思考" };
const THINKING_ON = { effort: "high", description: "开启思考" };

let cachedTemplate;

function readTemplateFromDisk() {
  const customPath = process.env.ADAPTER_MODEL_TEMPLATE;
  const templatePath = customPath && existsSync(customPath) ? customPath : REPO_MODELS_JSON;
  if (!existsSync(templatePath)) {
    return embeddedTemplate ? structuredClone(embeddedTemplate) : null;
  }
  try {
    const parsed = JSON.parse(readFileSync(templatePath, "utf8"));
    const models = Array.isArray(parsed?.models) ? parsed.models : [];
    const template = models.find((model) => model && typeof model === "object" && model.model_messages) ?? models[0];
    return template ? structuredClone(template) : embeddedTemplate ? structuredClone(embeddedTemplate) : null;
  } catch {
    return embeddedTemplate ? structuredClone(embeddedTemplate) : null;
  }
}

function readPromptFromDisk() {
  const customPath = process.env.ADAPTER_MODEL_PROMPT;
  const promptPath = customPath && existsSync(customPath) ? customPath : REPO_PROMPT_MD;
  if (!existsSync(promptPath)) {
    return embeddedPrompt;
  }
  try {
    const prompt = readFileSync(promptPath, "utf8");
    return prompt.trim().length > 0 ? prompt : embeddedPrompt;
  } catch {
    return embeddedPrompt;
  }
}

export function loadCatalogTemplate() {
  if (!cachedTemplate) {
    cachedTemplate = {
      template: readTemplateFromDisk() ?? structuredClone(BUILTIN_TEMPLATE),
      prompt: readPromptFromDisk(),
    };
  }
  return cachedTemplate;
}

function clearOptionalRestrictions(info) {
  // 模板里的套餐/客户端限制只适用于 OpenAI 官方模型，第三方模型必须去掉。
  delete info.available_in_plans;
  info.minimal_client_version = "0.0.0";
  info.visibility = "list";
  info.supported_in_api = true;
  info.prefer_websockets = false;
  info.use_responses_lite = false;
  info.tool_mode = null;
  info.multi_agent_version = null;
  info.multi_agent_reasoning_effort = null;
  info.multi_agent_tools_in_code_mode = null;
  info.code_mode_all_tools_schema = null;
  info.node_repl_auto_review_required = false;
  info.node_repl_disabled = false;
  info.requires_sandboxed_review = false;
  info.allow_only_codex_cloud_agent_orchestrator = false;
  info.allow_only_chatgpt_workspace_executor = false;
  info.auto_review_model_override = null;
  info.guardian = null;
  info.model_specialty = null;
  info.comp_hash = null;
  info.auto_compact_token_limit = null;
  info.default_service_tier = null;
  info.service_tiers = [];
  info.additional_speed_tiers = [];
  info.availability_nux = null;
  info.upgrade = null;
  info.include_skills_usage_instructions = false;
  info.include_apps_usage_instructions = false;
  info.include_plugin_usage_instructions = false;
  info.supports_search_tool = false;
  info.experimental_supported_tools = [];
}

export function buildModelInfo(model, provider, index, templateInfo = loadCatalogTemplate()) {
  const info = structuredClone(templateInfo.template);
  clearOptionalRestrictions(info);

  info.slug = model.id;
  info.display_name = model.displayName || model.id;
  info.description =
    model.description || `${model.displayName || model.id} · ${provider.label} · 通过 codex-adapter 接入`;
  info.priority = index + 1;

  info.shell_type = "unified_exec";
  // 让 Codex 注册 apply_patch 自定义工具；adapter 会把 freeform 调用包装成
  // 普通 function（input 字段）再还原，避免模型只能通过 shell 改文件。
  info.apply_patch_tool_type = "freeform";
  info.web_search_tool_type = "text";
  info.supports_image_detail_original = false;
  info.input_modalities = resolveModelVision(provider, model) ? ["text", "image"] : ["text"];
  info.supports_parallel_tool_calls = Boolean(provider.sendParallelToolCalls);

  const disabled = ["disabled", "off"].includes(provider.thinking);
  info.default_reasoning_level = disabled ? "none" : "high";
  info.supported_reasoning_levels = disabled ? [THINKING_OFF]
    : provider.thinking === "enabled" ? [THINKING_ON] : [THINKING_OFF, THINKING_ON];
  info.supports_reasoning_summary_parameter = true;
  info.supports_reasoning_summaries = true;
  info.default_reasoning_summary = "auto";
  info.supports_reasoning_effort_updates = false;
  info.supports_experimental_context = false;

  info.context_window = model.contextWindow;
  info.max_context_window = model.contextWindow;
  info.effective_context_window_percent = 90;
  // Codex 的 ModelInfo 没有独立的输出上限字段；带出原始值便于排查。
  info.adapter_max_output_tokens = model.maxOutputTokens;

  info.model_messages = {
    instructions_template:
      templateInfo.prompt ?? info.model_messages?.instructions_template ?? BUILTIN_PROMPT,
  };

  return info;
}

export function buildCodexCatalog(models, provider, templateInfo = loadCatalogTemplate()) {
  return models.map((model, index) => buildModelInfo(model, provider, index, templateInfo));
}
