import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ask, interactiveSelect, isQuit, menuHeaderLines, truncateScreen, ui } from "./menu.mjs";

// ---------- Codex 会话 ----------

const SESSION_READ_LIMIT = 1024 * 1024;

// 会话开头常被注入环境说明、插件推荐等系统文本，这些不作为标题。
function isInjectedUserText(text) {
  return /^<\/?[a-z][a-z0-9_-]*>/i.test(text) || text.startsWith("# AGENTS.md");
}

function codexHome() {
  const configured = process.env.CODEX_HOME;
  return configured && configured.trim()
    ? configured.trim()
    : path.join(os.homedir(), ".codex");
}

function sessionIdFromFile(file) {
  const match = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : "";
}

// 会话记录里第一条真实用户消息，用作列表标题。
function sessionTitleFromRecord(record) {
  if (record?.type !== "response_item") {
    return "";
  }
  const payload = record.payload;
  if (payload?.type !== "message" || payload.role !== "user" || !Array.isArray(payload.content)) {
    return "";
  }
  for (const item of payload.content) {
    if (typeof item?.text !== "string") {
      continue;
    }
    const text = item.text.trim().replace(/\s+/g, " ");
    if (!text || isInjectedUserText(text)) {
      continue;
    }
    return text;
  }
  return "";
}

function toSessionInfo(meta, title, file) {
  return {
    id: typeof meta.id === "string" && meta.id ? meta.id : sessionIdFromFile(file),
    cwd: typeof meta.cwd === "string" ? meta.cwd : "",
    createdAt: typeof meta.timestamp === "string" ? meta.timestamp : "",
    source: typeof meta.source === "string" ? meta.source : "",
    title,
    file,
  };
}

function readSessionInfo(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.alloc(64 * 1024);
    let offset = 0;
    let buffer = "";
    let meta = null;
    let title = "";

    const consider = (line) => {
      if (!line.trim()) {
        return;
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return;
      }
      if (!meta && record?.type === "session_meta") {
        meta = record.payload ?? {};
      }
      if (!title) {
        title = sessionTitleFromRecord(record);
      }
    };

    while (offset < SESSION_READ_LIMIT) {
      const bytes = readSync(fd, chunk, 0, chunk.length, offset);
      if (bytes <= 0) {
        break;
      }
      offset += bytes;
      // StringDecoder 负责跨块的多字节字符，避免中文被截断。
      let text = decoder.write(chunk.subarray(0, bytes));
      if (buffer === "") {
        text = text.replace(/^\uFEFF/, "");
      }
      buffer += text;
      let index = buffer.search(/[\r\n]/);
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + (buffer.startsWith("\r\n", index) ? 2 : 1));
        consider(line);
        if (meta && title) {
          return toSessionInfo(meta, title, file);
        }
        index = buffer.search(/[\r\n]/);
      }
      if (bytes < chunk.length) {
        break;
      }
    }

    consider(buffer);
    return meta ? toSessionInfo(meta, title, file) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略。
      }
    }
  }
}

export function listRecentSessions(limit = 12, home = codexHome()) {
  const root = path.join(home, "sessions");
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/^rollout-.*\.jsonl$/i.test(entry.name)) {
        files.push(full);
      }
    }
  };
  walk(root);

  const recent = files
    .map((file) => {
      try {
        return { file, mtime: statSync(file).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  const sessions = [];
  const seen = new Set();
  for (const { file } of recent) {
    if (sessions.length >= limit) break;
    const session = readSessionInfo(file);
    if (!session?.id || seen.has(session.id)) continue;
    seen.add(session.id);
    sessions.push(session);
  }
  return sessions;
}

function formatSessionTime(iso) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) {
    return "--";
  }
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export async function selectCodexSession(reader) {
  const menu = await interactiveSelect(reader, {
    headerLines: menuHeaderLines("Codex 会话"),
    items: [
      { label: "[1] 继续最近一次会话（--last）", value: "last" },
      { label: "[2] 从最近会话中选择", value: "list" },
      { label: "[3] 手动输入 Session ID", value: "manual" },
    ],
    initialIndex: 0,
    allowBack: true,
    numberSelect: true,
    footer: "↑↓ 移动  Enter 确认  Esc 返回  q 退出",
    fallbackPrompt: "请选择: ",
  });
  if (menu.type === "quit") {
    return { type: "quit" };
  }
  if (menu.type !== "item") {
    return { type: "back" };
  }

  const choice = menu.item.value;
  if (choice === "last") {
    return { type: "session", args: ["resume", "--last"], label: "最近一次会话" };
  }
  if (choice === "manual") {
    const id = await ask(reader, "请输入 Session ID（回车取消）: ");
    if (!id) {
      return { type: "back" };
    }
    if (isQuit(id)) {
      return { type: "quit" };
    }
    return { type: "session", args: ["resume", id], label: id };
  }

  const sessions = listRecentSessions(50);
  if (sessions.length === 0) {
    process.stdout.write(
      `${ui.warn("没有找到会话记录")} ${ui.dim(path.join(codexHome(), "sessions"))}\n`,
    );
    return { type: "back" };
  }

  const result = await interactiveSelect(reader, {
    headerLines: menuHeaderLines("最近会话"),
    searchText: ({ session }) => [session.title, session.cwd, session.id].join(" "),
    detail: ({ session }) => session.cwd || session.id,
    items: sessions.map((session, index) => {
      const title = session.title || session.id.slice(0, 8);
      const tag =
        session.source === "cli" || session.source === "" ? "" : `[${session.source}] `;
      return {
        session,
        label: "[" + (index + 1) + "] " + tag + truncateScreen(title, 40) + "  " + formatSessionTime(session.createdAt),
      };
    }),
    initialIndex: 0,
    allowBack: true,
    numberSelect: false,
    maxVisible: 12,
    footer: "↑↓ 移动  Enter 确认  Esc 返回  q 退出",
    fallbackPrompt: "选择会话编号（回车默认 1）: ",
  });
  if (result.type === "quit") {
    return { type: "quit" };
  }
  if (result.type !== "item") {
    return { type: "back" };
  }
  const session = result.item.session;
  return {
    type: "session",
    args: ["resume", session.id],
    label: session.title || session.id,
  };
}

