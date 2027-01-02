// 构建单文件可执行程序（Node SEA）。
//
// 流程：esbuild 把 ESM 源码打成单个 CJS -> Node SEA 生成 blob ->
// postject 注入到当前平台的 node 可执行文件 -> dist/codex-adapter[.exe]
//
// 说明：可执行文件内嵌 models.json 模板与 prompt.md，运行时不依赖仓库文件；
// 仍然需要本机安装 Codex CLI（实际对话由 codex 子进程完成）。

import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(root, "..");
const distDir = path.join(root, "dist");
const promptPath = path.join(repoRoot, "codex-rs", "models-manager", "prompt.md");
const modelsPath = path.join(repoRoot, "codex-rs", "models-manager", "models.json");
const generatedAssets = path.join(distDir, "embedded-assets.generated.mjs");
const bundledCli = path.join(distDir, "cli.cjs");
const seaConfigPath = path.join(distDir, "sea-config.json");
const blobPath = path.join(distDir, "sea-prep.blob");
const exeName = process.platform === "win32" ? "codex-adapter.exe" : "codex-adapter";
const exePath = path.join(distDir, exeName);
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

mkdirSync(distDir, { recursive: true });

if (!existsSync(promptPath) || !existsSync(modelsPath)) {
  throw new Error("找不到 codex-rs/models-manager 下的 prompt.md 或 models.json");
}

const prompt = readFileSync(promptPath, "utf8");
const models = JSON.parse(readFileSync(modelsPath, "utf8"));
const modelList = Array.isArray(models?.models) ? models.models : [];
const template = modelList.find((model) => model && typeof model === "object" && model.model_messages) ?? modelList[0];
if (!template) {
  throw new Error("models.json 里没有可用的模板模型");
}

writeFileSync(
  generatedAssets,
  `export const embeddedPrompt = ${JSON.stringify(prompt)};\n` +
    `export const embeddedTemplate = ${JSON.stringify(template)};\n`,
  "utf8",
);

await build({
  entryPoints: [path.join(root, "src", "cli.mjs")],
  outfile: bundledCli,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  sourcemap: false,
  minify: false,
  define: { __ADAPTER_BUNDLED__: "true", "import.meta.url": "undefined" },
  plugins: [
    {
      name: "embedded-assets",
      setup(buildApi) {
        buildApi.onResolve({ filter: /^\.\/embedded-assets\.mjs$/ }, () => ({ path: generatedAssets }));
      },
    },
  ],
  logLevel: "info",
});

writeFileSync(
  seaConfigPath,
  JSON.stringify({ main: "cli.cjs", output: "sea-prep.blob", disableExperimentalSEAWarning: true }, null, 2),
  "utf8",
);

try {
  execFileSync(process.execPath, ["--experimental-sea-config", seaConfigPath], {
    cwd: distDir,
    stdio: "inherit",
  });

  copyFileSync(process.execPath, exePath);

  if (process.platform === "darwin") {
    try {
      execFileSync("codesign", ["--remove-signature", exePath], { stdio: "ignore" });
    } catch {
      // 未签名时忽略。
    }
  }

  const postjectArgs = [
    require.resolve("postject/dist/cli.js"),
    exePath,
    "NODE_SEA_BLOB",
    blobPath,
    "--sentinel-fuse",
    SEA_FUSE,
  ];
  if (process.platform === "darwin") {
    postjectArgs.push("--macho-segment-name", "NODE_SEA");
  }
  execFileSync(process.execPath, postjectArgs, { stdio: "inherit" });

  if (process.platform !== "win32") {
    chmodSync(exePath, 0o755);
  }

  const sizeMb = (statSync(exePath).size / 1024 / 1024).toFixed(1);
  process.stdout.write(`已生成 ${path.relative(root, exePath)}（${sizeMb} MB）\n`);
} finally {
  for (const file of [generatedAssets, bundledCli, seaConfigPath, blobPath]) {
    rmSync(file, { force: true });
  }
}
