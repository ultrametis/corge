import { spawn, execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const isBundled = typeof __ADAPTER_BUNDLED__ !== "undefined" && __ADAPTER_BUNDLED__;

export function codexEnvironment(token, source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(ZAI_API_KEY|DEEPSEEK_API_KEY|ADAPTER_TOKEN)$/i.test(key)));
  return { ...env, ADAPTER_TOKEN: token };
}

function resolveNodeBinary() {
  if (process.env.NODE_BINARY) {
    return process.env.NODE_BINARY;
  }
  if (!isBundled) {
    // 普通 Node 运行时 process.execPath 就是 node 本身。
    return process.execPath;
  }
  // 单文件可执行程序里 process.execPath 是 codex-adapter 自己，
  // 不能拿它来执行 codex.js，必须找系统里的 node。
  if (process.platform === "win32") {
    try {
      const result = execFileSync("where.exe", ["node"], { encoding: "utf8" });
      const exe = result
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /node\.exe$/i.test(line));
      if (exe) {
        return exe;
      }
    } catch {
      // 交给 PATH 解析。
    }
    return "node.exe";
  }
  return "node";
}

function resolveCodexCommand() {
  const explicit = process.env.CODEX_BIN;
  if (explicit) {
    if (process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(explicit)) {
      // .cmd/.ps1 包装脚本会把带引号的 -c 参数拆坏，优先找同一 npm 包里的 JS 入口。
      const sibling = path.join(
        path.dirname(explicit),
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      if (existsSync(sibling)) {
        return { command: resolveNodeBinary(), prefix: [sibling], shell: false };
      }
      throw new Error(
        "CODEX_BIN 指向的是 .cmd/.ps1 包装脚本，无法可靠传递带引号的参数。请改用 codex.exe 或 @openai/codex 包内的 bin/codex.js。",
      );
    }
    if (/\.m?js$/i.test(explicit)) {
      return { command: resolveNodeBinary(), prefix: [explicit], shell: false };
    }
    return { command: explicit, prefix: [], shell: false };
  }

  if (process.platform === "win32") {
    try {
      const result = execFileSync("where.exe", ["codex"], { encoding: "utf8" });
      const exe = result
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.toLowerCase().endsWith(".exe"));
      if (exe) {
        return { command: exe, prefix: [], shell: false };
      }
    } catch {
      // 没找到 exe 时继续尝试 npm 全局安装入口。
    }
  }

  try {
    // npm 在 Windows 上是 .cmd，必须通过 shell 执行才能取得全局根目录。
    const root = execSync("npm root -g", { encoding: "utf8" }).trim();
    const entry = path.join(root, "@openai", "codex", "bin", "codex.js");
    if (existsSync(entry)) {
      return { command: resolveNodeBinary(), prefix: [entry], shell: false };
    }
  } catch {
    // 交给下面的明确报错。
  }

  if (process.platform !== "win32") {
    // Unix 下 codex 通常是可直接执行的包装脚本。
    return { command: "codex", prefix: [], shell: false };
  }

  throw new Error(
    "未找到可执行的 codex。请先安装 @openai/codex，或用 CODEX_BIN 指定 codex.exe / codex.js 的完整路径。",
  );
}

export function runCodex(codexArgs, token) {
  const { command, prefix, shell } = resolveCodexCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...codexArgs], {
      stdio: "inherit",
      env: codexEnvironment(token),
      shell,
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });
}

