import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

export function isQuit(answer) {
  return ["q", "quit", "exit"].includes(answer.toLowerCase());
}

export function moveMenuIndex(index, delta, count) {
  if (!Number.isInteger(count) || count <= 0) {
    return 0;
  }
  const normalized = Number.isInteger(index) ? index : 0;
  return (((normalized + delta) % count) + count) % count;
}

// 把终端原始输入拆成菜单按键：方向键/PageUp/PageDown/Enter/单字符。
// 不完整的转义序列留在 rest 中，等待下一个数据块；flush 用于把单独的 ESC 视为 escape。
export function parseMenuInput(input, { flush = false } = {}) {
  const keys = [];
  let index = 0;
  while (index < input.length) {
    const char = input[index];
    if (char === "\u001b") {
      const rest = input.slice(index);
      // Win32 输入模式：CSI Vk;Sc;Uc;Kd;Cs;Rc_
      const win32 = rest.match(/^\u001b\[(\d+);(\d+);(\d+);(\d+);(\d+);(\d+)_/);
      if (win32) {
        index += win32[0].length;
        const [, vk, , uc, kd] = win32;
        if (kd === "1") {
          if (vk === "13") keys.push("enter");
          else if (vk === "8") keys.push("backspace");
          else if (vk === "38") keys.push("up");
          else if (vk === "40") keys.push("down");
          else if (vk === "33") keys.push("pageup");
          else if (vk === "34") keys.push("pagedown");
          else if (vk === "36") keys.push("home");
          else if (vk === "35") keys.push("end");
          else if (vk === "27") keys.push("escape");
          else if (uc === "3") keys.push("ctrl-c");
          else if (uc === "4") keys.push("ctrl-d");
          else if (Number(uc) >= 32) {
            try {
              const key = String.fromCodePoint(Number(uc));
              // 菜单快捷键都按小写匹配，避免 Shift 组合键失效。
              keys.push(key >= "A" && key <= "Z" ? key.toLowerCase() : key);
            } catch {
              // 非法码点直接忽略。
            }
          }
        }
        continue;
      }
      if (!flush && /^\u001b\[\d+(?:;\d+){0,5};?$/.test(rest)) {
        // 被拆开的 Win32 输入序列，等后续字节补齐。
        return { keys, rest };
      }
      const match = rest.match(/^\u001b(?:\[[0-9;?<>]*[A-Za-z~]|O[A-Za-z])/);
      if (match) {
        const seq = match[0];
        index += seq.length;
        if (seq.endsWith("A")) keys.push("up");
        else if (seq.endsWith("B")) keys.push("down");
        else if (seq.endsWith("H") || seq === "\u001b[1~" || seq === "\u001b[7~") keys.push("home");
        else if (seq.endsWith("F") || seq === "\u001b[4~" || seq === "\u001b[8~") keys.push("end");
        else if (seq === "\u001b[5~") keys.push("pageup");
        else if (seq === "\u001b[6~") keys.push("pagedown");
        continue;
      }
      if (!flush && rest.length < 3) {
        return { keys, rest };
      }
      keys.push("escape");
      index += 1;
      continue;
    }
    index += 1;
    if (char === "\r") {
      keys.push("enter");
      if (input[index] === "\n") {
        index += 1;
      }
    } else if (char === "\n") {
      keys.push("enter");
    } else if (char === "\u0003") {
      keys.push("ctrl-c");
    } else if (char === "\u0004") {
      keys.push("ctrl-d");
    } else if (char === "\b" || char === "\x7f") {
      keys.push("backspace");
    } else if (char >= " ") {
      keys.push(char >= "A" && char <= "Z" ? char.toLowerCase() : char);
    }
  }
  return { keys, rest: "" };
}

export async function ask(reader, prompt) {
  const answer = await reader.question(prompt);
  return answer === null ? "q" : answer.trim();
}

const UI_WIDTH = 60;

function supportsColor() {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

function paint(code, text) {
  return supportsColor() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const ui = {
  title: (text) => paint("1;36", text),
  bold: (text) => paint("1", text),
  dim: (text) => paint("2", text),
  good: (text) => paint("32", text),
  warn: (text) => paint("33", text),
};

// 中文/全角字符占两列，用显示宽度对齐表格。
export function screenWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char)
      ? 2
      : 1;
  }
  return width;
}

export function padEndScreen(text, width) {
  return `${text}${" ".repeat(Math.max(0, width - screenWidth(text)))}`;
}

export function truncateScreen(text, width) {
  if (width <= 0) return "";
  const value = String(text ?? "");
  if (screenWidth(value) <= width) {
    return value;
  }
  let result = "";
  let used = 1;
  for (const char of value) {
    used += screenWidth(char);
    if (used > width) {
      break;
    }
    result += char;
  }
  return `${result}…`;
}

function rule() {
  process.stdout.write(`${"-".repeat(UI_WIDTH)}\n`);
}

export function section(title) {
  process.stdout.write(`\n${ui.title(title)}\n`);
  rule();
}

function plain(text) {
  return stripVTControlCharacters(String(text)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

export function menuHeaderLines(title, extraLines = []) {
  return [ui.title(plain(title)), ui.dim("─".repeat(UI_WIDTH)), ...extraLines];
}

function fitLine(line, width) {
  const text = plain(line);
  if (screenWidth(text) > width) return truncateScreen(text, width);
  return line.replace(/\x1b\[[\d;]*m/g, "") === text ? line : text;
}

// 交互式菜单：TTY 下用 ↑/↓（或 j/k）移动、Enter 确认、b/Esc 返回、q 退出；
// 非 TTY（管道/脚本/测试）退化为按行输入编号。
export async function interactiveSelect(reader, options = {}) {
  const {
    headerLines = [],
    items = [],
    initialIndex = 0,
    footer = "",
    fallbackPrompt = "请选择: ",
    allowBack = true,
    numberSelect = true,
    searchText,
    detail,
    extraKeys = [],
    maxVisible,
    renderItem = (item) => String(item?.label ?? item ?? ""),
    input = process.stdin,
    output = process.stdout,
  } = options;

  const all = items.map((_, i) => i);
  let matches = all;
  let count = items.length;
  if (count === 0) {
    return { type: "back" };
  }
  const clampIndex = (value) => Math.min(Math.max(0, value), count - 1);
  const initial = clampIndex(initialIndex);

  const isInteractive = Boolean(
    input?.isTTY && output?.isTTY && typeof input.setRawMode === "function",
  );

  if (!isInteractive) {
    for (const line of headerLines) {
      output.write(`${plain(line)}\n`);
    }
    items.forEach((item, index) => {
      output.write(`  ${plain(renderItem(item, index))}\n`);
    });
    if (footer) {
      output.write(`  ${ui.dim("输入编号后回车" + (allowBack ? "  b 返回" : "") + "  q 退出")}\n`);
    }
    while (true) {
      const answer = (await ask(reader, fallbackPrompt)).toLowerCase();
      if (isQuit(answer)) {
        return { type: "quit" };
      }
      if (answer === "b") {
        if (allowBack) {
          return { type: "back" };
        }
        output.write(`${ui.warn("输入无效，请重试。")}\n`);
        continue;
      }
      if (extraKeys.includes(answer)) {
        return { type: "key", key: answer };
      }
      if (answer === "") {
        return { type: "item", index: initial, item: items[initial] };
      }
      if (/^\d+$/.test(answer)) {
        const candidate = Number(answer) - 1;
        if (Number.isInteger(candidate) && candidate >= 0 && candidate < count) {
          return { type: "item", index: candidate, item: items[candidate] };
        }
      }
      output.write(`${ui.warn("输入无效，请重试。")}\n`);
    }
  }

  // 菜单期间只屏蔽行读取，不暂停底层 stdin，避免反复 pause/resume 把 tty 读取弄停。
  if (typeof reader.hold === "function") {
    reader.hold();
  } else {
    reader.pause();
  }
  const wasRaw = Boolean(input.isRaw);
  let renderedLines = 0;
  let index = initial;
  let closed = false;
  let escTimer = null;
  let pending = "";

  const decoder = new StringDecoder("utf8");
  let query = null;
  let digits = "";
  const rows = () => Math.max(1, (output.rows || 24) - 1);
  const headerSize = () => Math.min(headerLines.length, Math.max(0, rows() - 4));
  const showDetail = () => detail && rows() >= 6;
  const viewportSize = () => Math.max(1, Math.min(maxVisible ?? count, count,
    rows() - headerSize() - 1 - (showDetail() ? 1 : 0)));
  const columns = () => Math.max(1, Math.min((output.columns || 80) - 1, 100));

  const erase = () => {
    if (renderedLines > 0) {
      output.write(`\x1b[${renderedLines}A\r\x1b[J`);
      renderedLines = 0;
    }
  };

  const render = () => {
    const width = columns();
    const visible = viewportSize();
    let start = 0;
    if (count > visible) {
      start = Math.min(Math.max(0, index - Math.floor(visible / 2)), count - visible);
    }
    const lines = headerLines.slice(0, headerSize()).map(line => fitLine(line, width));
    if (!count) lines.push(ui.warn(truncateScreen("  没有匹配项", width)));
    const end = Math.min(count, start + visible);
    for (let itemIndex = start; itemIndex < end; itemIndex += 1) {
      const selected = itemIndex === index;
      const prefix = selected ? "> " : "  ";
      const original = matches[itemIndex];
      const text = plain(renderItem(items[original], original, width));
      const row = truncateScreen(prefix + text, width);
      lines.push(selected ? paint("1;36", row) : row);
    }
    if (showDetail() && count) {
      lines.push(ui.dim(truncateScreen("  " + plain(detail(items[matches[index]])), width)));
    }
    if (rows() > 1) {
      const position = count > visible ? `${index + 1}/${count}  ` : "";
      const hint = query !== null ? `/ ${query}▏  ${count} 项  Esc 清除`
        : digits ? `编号 ${digits}  Enter 确认  Esc 清除`
        : position + (searchText ? "/ 搜索  " : "") + footer;
      if (hint) lines.push(ui.dim(truncateScreen(hint, width)));
    }
    const rewind = renderedLines ? `\x1b[${renderedLines}A\r` : "";
    output.write(rewind + lines.map(line => "\x1b[2K" + line).join("\n") + "\n\x1b[J");
    renderedLines = lines.length;
  };

  output.write("\x1b[?25l");
  render();

  return await new Promise((resolve) => {
    const finish = (result) => {
      if (closed) {
        return;
      }
      closed = true;
      clearTimeout(escTimer);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      output.off?.("resize", render);
      erase();
      output.write("\x1b[?25h");
      try {
        input.setRawMode(wasRaw);
      } catch {
        // 终端不支持 raw 模式时忽略。
      }
      // 不要在 data 回调里 pause stdin：Windows 上会让底层 tty 读取停在
      // “reading” 状态，后续 resume() 看似成功但再也收不到按键。
      if (typeof reader.release === "function") {
        reader.release();
      } else {
        reader.resume();
      }
      resolve(result);
    };

    const applyKey = (key) => {
      if (key === "ctrl-c" || key === "ctrl-d" || (key === "q" && query === null)) {
        finish({ type: "quit" });
        return;
      }
      if (key === "escape" && (query !== null || digits)) {
        index = matches[index] ?? initial;
        query = null;
        digits = "";
        matches = all;
        count = matches.length;
        render();
        return;
      }
      if (searchText && query === null && key === "/") {
        query = "";
        digits = "";
        render();
        return;
      }
      if (query !== null && (key.length === 1 || key === "backspace")) {
        query = key === "backspace" ? Array.from(query).slice(0, -1).join("") : query + key;
        matches = all.filter(i => searchText(items[i]).toLowerCase().includes(query.toLowerCase()));
        count = matches.length;
        index = 0;
        render();
        return;
      }
      if (!count) return;
      if (!numberSelect && query === null && (/^\d$/.test(key) || key === "backspace")) {
        const next = key === "backspace" ? digits.slice(0, -1) : digits + key;
        if (next === "" || (Number(next) >= 1 && Number(next) <= count)) {
          digits = next;
          index = digits ? Number(digits) - 1 : initial;
        }
        render();
        return;
      }
      digits = "";
      if (key === "enter") {
        const original = matches[index];
        finish({ type: "item", index: original, item: items[original] });
        return;
      }
      if (key === "up" || key === "k") {
        index = moveMenuIndex(index, -1, count);
        render();
        return;
      }
      if (key === "down" || key === "j") {
        index = moveMenuIndex(index, 1, count);
        render();
        return;
      }
      if (key === "home") {
        index = 0;
        render();
        return;
      }
      if (key === "end") {
        index = count - 1;
        render();
        return;
      }
      if (key === "pageup") {
        index = clampIndex(index - viewportSize());
        render();
        return;
      }
      if (key === "pagedown") {
        index = clampIndex(index + viewportSize());
        render();
        return;
      }
      if (key === "escape" || key === "b") {
        if (allowBack) {
          finish({ type: "back" });
        }
        return;
      }
      if (extraKeys.includes(key)) {
        finish({ type: "key", key });
        return;
      }
      if (numberSelect && /^[1-9]$/.test(key)) {
        const candidate = Number(key) - 1;
        if (candidate >= 0 && candidate < count) {
          finish({ type: "item", index: candidate, item: items[candidate] });
        }
      }
    };

    const pump = (flush = false) => {
      const parsed = parseMenuInput(pending, { flush });
      pending = parsed.rest;
      for (const key of parsed.keys) {
        if (closed) {
          break;
        }
        applyKey(key);
      }
    };

    function onData(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      clearTimeout(escTimer);
      pump(false);
      // 残留的半个转义序列（含 Win32 输入序列）也要在超时后 flush，避免菜单像“死机”。
      if (!closed && pending.length > 0 && pending.startsWith("\u001b")) {
        escTimer = setTimeout(() => {
          if (!closed) {
            pump(true);
          }
        }, 50);
        escTimer.unref?.();
      }
    }

    function onEnd() {
      finish({ type: "quit" });
    }

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    output.on?.("resize", render);
    try {
      input.setRawMode(true);
    } catch {
      // 终端不支持 raw 模式时忽略。
    }
    input.resume();
  });
}

