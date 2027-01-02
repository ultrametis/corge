// 保存用户在本机输入的 API Key 与 provider 设置。
// 默认位置：~/.codex-adapter/config.json（可用 CODEX_ADAPTER_CONFIG 覆盖）。
// 注意：这是明文 JSON，权限会尽量收紧到当前用户（POSIX 0600）。

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ALLOWED_FIELDS = ["apiKey", "baseUrl", "model", "thinking"];

export function defaultConfigPath() {
  return path.join(os.homedir(), ".codex-adapter", "config.json");
}

export function configPath() {
  const override = process.env.CODEX_ADAPTER_CONFIG;
  return typeof override === "string" && override.trim().length > 0
    ? override.trim()
    : defaultConfigPath();
}

export function emptyConfig() {
  return { version: 1, providers: {} };
}

function normalizeProvider(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }
  const normalized = {};
  for (const field of ALLOWED_FIELDS) {
    const value = entry[field];
    if (typeof value === "string" && value.trim().length > 0) {
      normalized[field] = value.trim();
    }
  }
  if (typeof entry.vision === "boolean") {
    normalized.vision = entry.vision;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function loadConfig(file = configPath()) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return emptyConfig();
    throw error;
  }
  // 不输出 JSON 解析器的原文，避免错误消息带出密钥。
  const invalid = new Error("配置文件格式错误，请修复后重试，原文件已保留：" + file);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid;
  }
  if (!isRecord(parsed) || (parsed.version !== undefined && parsed.version !== 1) ||
      (parsed.providers !== undefined && !isRecord(parsed.providers))) throw invalid;
  const config = emptyConfig();
  for (const [id, entry] of Object.entries(parsed.providers ?? {})) {
    if (!isRecord(entry) ||
        ALLOWED_FIELDS.some(key => key in entry && typeof entry[key] !== "string") ||
        ("vision" in entry && typeof entry.vision !== "boolean")) throw invalid;
    const normalized = normalizeProvider(entry);
    if (normalized) config.providers[id] = normalized;
  }
  if (typeof parsed.activeProvider === "string" && parsed.activeProvider.trim()) {
    config.activeProvider = parsed.activeProvider.trim();
  }
  return config;
}

export function saveConfig(config, file = configPath()) {
  const providers = {};
  for (const [id, entry] of Object.entries(config?.providers ?? {})) {
    const normalized = normalizeProvider(entry);
    if (normalized) {
      providers[id] = normalized;
    }
  }
  const payload = { version: 1, providers };
  if (typeof config?.activeProvider === "string" && config.activeProvider.trim().length > 0) {
    payload.activeProvider = config.activeProvider.trim();
  }

  const directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 上 chmod 能力有限，忽略。
  }
  return payload;
}

// 记住上次使用的 provider；传空值则清除。
export function setActiveProvider(providerId, file = configPath()) {
  const config = loadConfig(file);
  const value = typeof providerId === "string" ? providerId.trim() : "";
  if (value) {
    config.activeProvider = value;
  } else {
    delete config.activeProvider;
  }
  return saveConfig(config, file);
}

export function updateProviderConfig(providerId, patch, file = configPath()) {
  const config = loadConfig(file);
  const entry = { ...(config.providers[providerId] ?? {}) };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
      delete entry[key];
    } else {
      entry[key] = value;
    }
  }
  if (Object.keys(entry).length > 0) {
    config.providers[providerId] = entry;
  } else {
    delete config.providers[providerId];
  }
  return saveConfig(config, file);
}

export function maskApiKey(apiKey) {
  const value = typeof apiKey === "string" ? apiKey.trim() : "";
  if (value.length === 0) {
    return "";
  }
  if (value.length <= 10) {
    return "****";
  }
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}
