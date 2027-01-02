// 极简 SSE 编解码：只依赖 Web Streams，可直接跑在 Node 20+ 的 fetch 响应上。

export function encodeSseEvent(type, payload) {
  const body = { type, ...payload };
  return `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
}

function parseBlock(block) {
  let event = "message";
  const dataLines = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) {
    return null;
  }
  return { event, data: dataLines.join("\n") };
}

/**
 * 逐块解析 SSE 流。
 * @param {AsyncIterable<Uint8Array>} body
 * @returns {AsyncGenerator<{event: string, data: string}>}
 */
export async function* parseSseStream(body) {
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of body) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    buffer += text;
    buffer = buffer.replace(/\r\n/g, "\n");

    let index = buffer.indexOf("\n\n");
    while (index !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const event = parseBlock(block);
      if (event) {
        yield event;
      }
      index = buffer.indexOf("\n\n");
    }
  }

  buffer += decoder.decode();
  buffer = buffer.replace(/\r\n/g, "\n");
  if (buffer.trim().length > 0) {
    for (const block of buffer.split("\n\n")) {
      const event = parseBlock(block);
      if (event) {
        yield event;
      }
    }
  }
}
