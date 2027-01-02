import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  loadConfig,
  maskApiKey,
  saveConfig,
  setActiveProvider,
  updateProviderConfig,
} from "../src/config-store.mjs";
import { resolveProviders } from "../src/providers.mjs";

function tempConfig() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "codex-adapter-config-"));
  return {
    file: path.join(directory, "config.json"),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("配置文件的保存、读取与脱敏", () => {
  const { file, cleanup } = tempConfig();
  try {
    assert.deepEqual(loadConfig(file), { version: 1, providers: {} });

    updateProviderConfig(
      "zai",
      {
        apiKey: "sk-test-1234567890abcd",
        baseUrl: "https://example.test/v1",
        model: "glm-real",
        thinking: "disabled",
        vision: true,
      },
      file,
    );

    const loaded = loadConfig(file);
    assert.equal(loaded.providers.zai.apiKey, "sk-test-1234567890abcd");
    assert.equal(loaded.providers.zai.baseUrl, "https://example.test/v1");
    assert.equal(loaded.providers.zai.model, "glm-real");
    assert.equal(loaded.providers.zai.thinking, "disabled");
    assert.equal(loaded.providers.zai.vision, true);

    assert.equal(maskApiKey("sk-test-1234567890abcd"), "sk-t...abcd");
    assert.equal(maskApiKey("short"), "****");
  } finally {
    cleanup();
  }
});

test("更新一个 provider 不会影响另一个，空值会删除字段", () => {
  const { file, cleanup } = tempConfig();
  try {
    updateProviderConfig("zai", { apiKey: "zai-key" }, file);
    updateProviderConfig("deepseek", { apiKey: "deepseek-key" }, file);
    updateProviderConfig("zai", { apiKey: null, model: "glm-x" }, file);

    const loaded = loadConfig(file);
    assert.equal(loaded.providers.zai.apiKey, undefined);
    assert.equal(loaded.providers.zai.model, "glm-x");
    assert.equal(loaded.providers.deepseek.apiKey, "deepseek-key");
  } finally {
    cleanup();
  }
});

test("损坏的配置阻止偏好或密钥更新，并保留原文件", () => {
  const { file, cleanup } = tempConfig();
  try {
    for (const raw of ['{not json', '[]', '{"providers":[]}', '{"providers":{"zai":{"apiKey":42}}}']) {
      writeFileSync(file, raw);
      assert.throws(() => loadConfig(file), /配置文件格式错误/);
      assert.throws(() => setActiveProvider("zai", file), /配置文件格式错误/);
      assert.throws(() => updateProviderConfig("zai", { apiKey: "new" }, file));
      assert.equal(readFileSync(file, "utf8"), raw);
    }
  } finally {
    cleanup();
  }
});

test("保存的配置优先于环境变量，缺失时回退环境变量", () => {
  const stored = {
    providers: {
      zai: {
        apiKey: "saved-key",
        baseUrl: "https://saved.test/v1",
        model: "saved-model",
        thinking: "disabled",
        vision: true,
      },
    },
  };

  const withStored = resolveProviders(
    {
      ZAI_API_KEY: "env-key",
      ZAI_BASE_URL: "https://env.test/v1",
      ZAI_MODEL: "env-model",
      ZAI_THINKING: "enabled",
      ADAPTER_ZAI_VISION: "0",
    },
    stored,
  );
  assert.equal(withStored.zai.apiKey, "saved-key");
  assert.equal(withStored.zai.apiKeySource, "saved");
  assert.equal(withStored.zai.baseUrl, "https://saved.test/v1");
  assert.equal(withStored.zai.defaultModel, "saved-model");
  assert.equal(withStored.zai.modelOverride, "env-model");
  assert.equal(withStored.zai.thinking, "disabled");
  assert.equal(withStored.zai.vision, true);

  const envOnly = resolveProviders({ ZAI_API_KEY: "env-key" });
  assert.equal(envOnly.zai.apiKey, "env-key");
  assert.equal(envOnly.zai.apiKeySource, "env");

  const none = resolveProviders({});
  assert.equal(none.zai.apiKey, "");
  assert.equal(none.zai.apiKeySource, "none");
});

test("saveConfig 会忽略未知字段并规范化空 provider", () => {
  const { file, cleanup } = tempConfig();
  try {
    saveConfig(
      {
        providers: {
          zai: { apiKey: "  key  ", unknown: "drop-me" },
          deepseek: {},
        },
      },
      file,
    );
    const loaded = loadConfig(file);
    assert.equal(loaded.providers.zai.apiKey, "key");
    assert.equal(loaded.providers.zai.unknown, undefined);
    assert.equal(loaded.providers.deepseek, undefined);
  } finally {
    cleanup();
  }
});

test("记住上次使用的 provider，并忽略非法值", () => {
  const { file, cleanup } = tempConfig();
  try {
    assert.equal(loadConfig(file).activeProvider, undefined);

    setActiveProvider("deepseek", file);
    assert.equal(loadConfig(file).activeProvider, "deepseek");

    // 更新 provider 设置不应丢掉 activeProvider。
    updateProviderConfig("zai", { apiKey: "zai-key" }, file);
    assert.equal(loadConfig(file).activeProvider, "deepseek");

    // 保存模型偏好同样保留。
    updateProviderConfig("deepseek", { model: "deepseek-test" }, file);
    assert.equal(loadConfig(file).activeProvider, "deepseek");
    assert.equal(loadConfig(file).providers.deepseek.model, "deepseek-test");

    // 传空值清除。
    setActiveProvider("   ", file);
    assert.equal(loadConfig(file).activeProvider, undefined);

    // 非字符串按未设置处理。
    writeFileSync(file, JSON.stringify({ version: 1, activeProvider: 42, providers: {} }));
    assert.equal(loadConfig(file).activeProvider, undefined);

    // saveConfig 保留 activeProvider。
    saveConfig({ activeProvider: "zai", providers: { zai: { apiKey: "k" } } }, file);
    assert.equal(loadConfig(file).activeProvider, "zai");
  } finally {
    cleanup();
  }
});
