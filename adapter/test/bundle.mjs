// npm run build 后运行。用临时目录和本地模型服务验证实际打包入口。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "adapter-bundle-"));
const server = http.createServer((req, res) => {
  assert.equal(req.headers.authorization, "Bearer mock-key");
  res.end(JSON.stringify({ data: [{ id: "mock-model", context_length: 8192 }] }));
});
const exe = process.platform === "win32" ? "./dist/codex-adapter.exe" : "./dist/codex-adapter";
const probe = join(dir, "probe.mjs");

async function run(command, input = "", args = []) {
  const child = spawn(exe, [command, "--provider", "zai", "--port", "0", ...args], {
    timeout: 15000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      CODEX_ADAPTER_CONFIG: join(dir, "config.json"),
      CODEX_HOME: dir,
      ZAI_API_KEY: "mock-key",
      DEEPSEEK_API_KEY: "other-key",
      ZAI_BASE_URL: "http://127.0.0.1:" + server.address().port,
      NODE_BINARY: process.execPath,
      CODEX_BIN: probe,
    },
  });
  const chunks = [];
  const errors = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  child.stderr.on("data", chunk => errors.push(chunk));
  child.stdin.end(input);
  const [code] = await once(child, "close");
  const output = Buffer.concat(chunks).toString("utf8");
  assert.equal(code, 0, output + Buffer.concat(errors).toString("utf8"));
  return output;
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(probe, `
    const table = process.argv.find(arg => arg.includes("base_url"));
    const url = table.match(/base_url = "([^"]+)"/)[1];
    const { ZAI_API_KEY, DEEPSEEK_API_KEY, ADAPTER_TOKEN } = process.env;
    if (ZAI_API_KEY || DEEPSEEK_API_KEY || !ADAPTER_TOKEN) throw Error("bad environment");
    const res = await fetch(url + "/models", { headers: { authorization: "Bearer " + ADAPTER_TOKEN } });
    if (res.status !== 200) throw Error("authentication failed");
    console.log("TOKEN_OK");
    const resume = process.argv.indexOf("resume");
    if (resume !== -1) console.log("RESUMED", process.argv[resume + 1]);
  `);
  const check = JSON.parse(await run("check", "", ["--json"]));
  assert.equal(check.models[0].id, "mock-model");
  assert.match(await run("run"), /TOKEN_OK/);
  const menu = await run("interactive", "3\nb\n6\n\nq\n");
  assert.match(menu, /选择模型/);
  assert.match(menu, /mock-model/);
  assert.match(menu, /model_catalog_url/);
  const id = "11111111-1111-4111-8111-111111111111";
  await mkdir(join(dir, "sessions"));
  await writeFile(join(dir, "sessions", "rollout-test.jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id, cwd: dir } }));
  const resumed = await run("interactive", "7\n2\n1\n");
  assert.ok(resumed.includes("RESUMED " + id), resumed);
  console.log("PASS: 打包版菜单、相对路径启动和子进程认证");
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
