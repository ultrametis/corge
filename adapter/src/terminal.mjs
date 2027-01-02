import { StringDecoder } from "node:string_decoder";
import { ask, isQuit, screenWidth } from "./menu.mjs";

// Codex 的 TUI（crossterm/ratatui）退出后可能仍开启鼠标上报、括号粘贴、焦点上报、
// Kitty 键盘协议、Win32 键盘输入模式等，导致后续按键被终端改写成转义序列。
// 启动菜单前和 Codex 退出后都做一次复位。
export const TERMINAL_RESET =
  "\x1b[<u" + // 退出 Kitty 键盘增强协议
  "\x1b[=0u" +
  "\x1b[>4;0m" + // 关闭 xterm modifyOtherKeys
  "\x1b[?9001l" + // 关闭 Windows Terminal 的 Win32 键盘输入模式（crossterm 会开启且常忘记关闭）
  "\x1b[?1006l\x1b[?1015l\x1b[?1003l\x1b[?1002l\x1b[?1000l" + // 关闭鼠标上报
  "\x1b[?2004l" + // 关闭括号粘贴
  "\x1b[?1004l" + // 关闭焦点上报
  "\x1b[?1l\x1b>" + // 恢复光标键与数字键盘模式
  "\x1b[?25h" + // 显示光标
  "\x1b[0m" + // 重置颜色
  "\x1b[!p"; // 软复位

// 终端若被留在 Win32 输入模式，每个按键都会变成 CSI Vk;Sc;Uc;Kd;Cs;Rc_。
// 这里把它翻译回普通字符/回车，作为复位失败时的兜底。
const WIN32_INPUT_SEQUENCE = /\u001b\[(\d+);(\d+);(\d+);(\d+);(\d+);(\d+)_/g;

export function translateWin32Input(text) {
  return String(text).replace(
    WIN32_INPUT_SEQUENCE,
    (match, vk, scope, uc, kd) => {
      if (kd !== "1") {
        // 忽略抬起事件。
        return "";
      }
      if (vk === "13") {
        return "\r";
      }
      if (vk === "8") return "\b";
      const point = Number(uc);
      if (Number.isFinite(point) && point >= 32) {
        try {
          return String.fromCodePoint(point);
        } catch {
          return "";
        }
      }
      return "";
    },
  );
}

// 清洗 ANSI/OSC/控制字符，避免终端上报序列混进菜单答案。
export function sanitizeLine(raw) {
  return String(raw)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

// 把终端从 Codex 留下的模式里恢复出来，并丢掉退出瞬间还在路上的上报数据。
export async function restoreTerminal({ drainMs = 150 } = {}) {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return;
  }
  const canRaw = typeof stdin.setRawMode === "function";
  let wasRaw = false;
  try {
    wasRaw = Boolean(stdin.isRaw);
    if (canRaw) {
      // raw 模式下终端不回显，消费残留数据时不会把乱码画到屏幕上。
      stdin.setRawMode(true);
    }
  } catch {
    // 终端不支持 raw 模式时忽略。
  }

  process.stdout.write(TERMINAL_RESET);

  if (canRaw) {
    await new Promise((resolve) => {
      let timer;
      const swallow = () => {};
      const done = () => {
        stdin.off("data", swallow);
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, drainMs);
      stdin.on("data", swallow);
      stdin.resume();
    });
  }

  try {
    if (canRaw) {
      // 子进程退出后，控制台的读取句柄可能没有重新挂起；强制切换一次
      // 终端模式再恢复，能让 Windows 重新开始投递按键。
      stdin.setRawMode(!wasRaw);
      stdin.setRawMode(wasRaw);
    }
  } catch {
    // 忽略。
  }
  // 不在这里 pause：调用方会紧接着 reader.resume()，反复 pause/resume
  // 会让 Windows 的 tty 读取停留在未重新挂起的状态。
}

// 自管理的行读取：不依赖 readline 的按键解析（它会把残留转义序列当成可编辑文本），
// 同时用队列保证粘贴/管道一次到达多行时不丢行。
export function createLineReader(input, output) {
  const queue = [];
  const waiters = [];
  let buffer = "";
  let paused = false;
  let closed = false;
  let echo = false;
  const decoder = new StringDecoder("utf8");

  function deliver(value) {
    if (waiters.length > 0) {
      waiters.shift()(value);
    } else {
      queue.push(value);
    }
  }

  // 整个交互会话保持 raw 模式时，需要自己回显行输入（终端不会回显）。
  let echoed = [];
  function echoChunk(text) {
    const cleaned = String(text)
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      .replace(/\u001b[@-Z\\-_]/g, "");
    for (const char of cleaned) {
      if (char === "\r" || char === "\n") {
        echoed = [];
        output.write("\n");
      } else if (char === "\u007f" || char === "\b") {
        output.write("\b \b".repeat(echoed.pop() ?? 0));
      } else if (char >= " ") {
        echoed.push(screenWidth(char));
        output.write(char);
      }
    }
  }

  function onData(chunk) {
    if (paused) {
      // Codex 占用 stdin 或正在隐藏输入时，数据归调用方处理。
      return;
    }
    const decoded = decoder.write(chunk);
    if (echo) {
      echoChunk(translateWin32Input(decoded));
    }
    // raw 模式下 Ctrl+C 不会产生 SIGINT，这里手动转成信号，保证能退出。
    if (decoded.includes("\u0003")) {
      buffer = "";
      process.emit("SIGINT");
      return;
    }
    // decoder 处理跨块的多字节字符；Win32 输入模式残留先翻译回普通按键。
    buffer = translateWin32Input(buffer + decoded);
    let index = buffer.search(/\r\n|[\r\n]/);
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + (buffer.startsWith("\r\n", index) ? 2 : 1));
      // raw 模式下退格也要修改实际提交的内容，按 Unicode 码点删除。
      let edited = raw;
      if (/[\b\x7f]/.test(raw)) {
        const chars = [];
        for (const char of raw) {
          if (char === "\b" || char === "\x7f") chars.pop();
          else chars.push(char);
        }
        edited = chars.join("");
      }
      const value = sanitizeLine(edited);
      // 纯转义序列产生的空行直接丢弃，避免被当成默认选项。
      if (value.length > 0 || edited.trim().length === 0) {
        deliver(value);
      }
      index = buffer.search(/\r\n|[\r\n]/);
    }
    if (buffer.length > 64 * 1024) {
      buffer = buffer.slice(-4096);
    }
  }

  function onClose() {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift()(null);
    }
  }

  input.on("data", onData);
  input.on("end", onClose);
  input.on("close", onClose);

  return {
    async question(prompt) {
      output.write(prompt);
      if (queue.length > 0) {
        return queue.shift();
      }
      if (closed) {
        return null;
      }
      return new Promise((resolve) => waiters.push(resolve));
    },
    pause() {
      paused = true;
      input.pause();
    },
    resume() {
      paused = false;
      if (!closed) {
        input.resume();
      }
    },
    // 只屏蔽行读取，不暂停 stdin：菜单之间保持流式读取，避免 Windows 上
    // 反复 pause/resume 后 tty 读取无法重新挂起（表现为按键无响应）。
    hold() {
      paused = true;
    },
    release() {
      paused = false;
      if (!closed) {
        input.resume();
      }
    },
    setEcho(value) {
      echo = Boolean(value);
    },
    clear() {
      queue.length = 0;
      echoed = [];
      buffer = "";
    },
    isClosed() {
      return closed;
    },
    close() {
      closed = true;
      input.off("data", onData);
      input.off("end", onClose);
      input.off("close", onClose);
      // 移除 data 监听不会自动停止读取；不暂停 TTY stdin 会让事件循环一直存活，
      // 表现为菜单里按 q 后进程不退出。
      input.pause();
    },
  };
}

// 隐藏输入的 API Key 提示；非 TTY（管道/测试）退化为普通行输入。
export async function promptSecret(reader, prompt) {
  const stdin = process.stdin;
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    const answer = await ask(reader, prompt);
    return answer.toLowerCase() === "q" ? null : answer;
  }

  if (typeof reader.hold === "function") {
    reader.hold();
  } else {
    reader.pause();
  }
  process.stdout.write(prompt);
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise((resolve) => {
    let value = "";

    function finish(result) {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // 终端不支持时忽略。
      }
      // 同样避免在 data 回调里 pause：由 reader 自己重新接管行读取。
      if (typeof reader.release === "function") {
        reader.release();
      } else {
        reader.resume();
      }
      process.stdout.write("\n");
      resolve(result);
    }

    function onData(buffer) {
      // 终端若被留在 Win32 输入模式，按键是 CSI 序列；先翻译再按字符处理，
      // 否则整段序列会被当成 API Key 存下来。
      for (const char of translateWin32Input(buffer.toString("utf8"))) {
        if (char === "\r" || char === "\n") {
          finish(isQuit(value.trim()) ? null : value.trim());
          return;
        }
        if (char === "\u0003") {
          finish(null);
          return;
        }
        if (char === "\u007f" || char === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (char >= " ") {
          value += char;
          process.stdout.write("*");
        }
      }
    }

    stdin.on("data", onData);
  });
}

