import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import WebSocket from "ws";
import { z } from "zod";

const RELAY_URL = "ws://127.0.0.1:9876";
let relayWs = null;
let pendingRequests = new Map();
let requestId = 0;

function connectRelay() {
  relayWs = new WebSocket(RELAY_URL);

  relayWs.on("open", () => {
    process.stderr.write(`[mcp-chrome] Connected to relay\n`);
    relayWs.send(JSON.stringify({ type: "hello", agent: "mcp-server" }));
  });

  relayWs.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "result" && pendingRequests.has(msg.id)) {
      const pending = pendingRequests.get(msg.id);
      pendingRequests.delete(msg.id);
      pending.resolve(msg.result);
    }
  });

  relayWs.on("close", () => {
    process.stderr.write(`[mcp-chrome] Relay disconnected, reconnecting...\n`);
    relayWs = null;
    setTimeout(connectRelay, 2000);
  });

  relayWs.on("error", () => {
    relayWs.close();
  });
}

connectRelay();

function sendCommand(command, params = {}, timeout = 30000) {
  return new Promise((resolve, reject) => {
    if (!relayWs || relayWs.readyState !== WebSocket.OPEN) {
      reject(new Error("Not connected to relay. Make sure relay.js is running."));
      return;
    }
    const id = ++requestId;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Command '${command}' timed out after ${timeout}ms`));
    }, timeout);
    pendingRequests.set(id, {
      resolve: (result) => { clearTimeout(timer); resolve(result); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    relayWs.send(JSON.stringify({ type: "command", id, command, params }));
  });
}

const server = new McpServer({
  name: "chrome-bridge",
  version: "1.0.0",
});

server.tool("tabs_context", "List all tabs in the agent browser window", {}, async () => {
  const result = await sendCommand("tabs_context");
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("tabs_create", "Create a new tab in the agent window", {
  url: z.string().optional().describe("URL to open (default: about:blank)"),
}, async ({ url }) => {
  const result = await sendCommand("tabs_create", { url });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("tabs_close", "Close a tab", {
  tabId: z.number().describe("Tab ID to close"),
}, async ({ tabId }) => {
  const result = await sendCommand("tabs_close", { tabId });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("navigate", "Navigate a tab to a URL", {
  tabId: z.number().describe("Tab ID"),
  url: z.string().describe("URL to navigate to"),
}, async ({ tabId, url }) => {
  const result = await sendCommand("navigate", { tabId, url });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("read_page", "Read the visible text content of a page", {
  tabId: z.number().describe("Tab ID"),
}, async ({ tabId }) => {
  const result = await sendCommand("read_page", { tabId });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("get_page_text", "Get full text content of a page", {
  tabId: z.number().describe("Tab ID"),
}, async ({ tabId }) => {
  const result = await sendCommand("get_page_text", { tabId });
  return { content: [{ type: "text", text: result.text || "" }] };
});

server.tool("click", "Click an element on the page", {
  tabId: z.number().describe("Tab ID"),
  selector: z.string().describe("CSS selector of the element to click"),
}, async ({ tabId, selector }) => {
  const result = await sendCommand("click", { tabId, selector });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("form_input", "Fill a form field with a value", {
  tabId: z.number().describe("Tab ID"),
  selector: z.string().describe("CSS selector of the input/textarea"),
  value: z.string().describe("Value to set"),
}, async ({ tabId, selector, value }) => {
  const result = await sendCommand("form_input", { tabId, selector, value });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("javascript", "Execute JavaScript in a tab", {
  tabId: z.number().describe("Tab ID"),
  expression: z.string().describe("JavaScript expression to evaluate"),
}, async ({ tabId, expression }) => {
  const result = await sendCommand("javascript", { tabId, expression });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("find", "Find elements on a page by selector or text", {
  tabId: z.number().describe("Tab ID"),
  selector: z.string().optional().describe("CSS selector to search for"),
  text: z.string().optional().describe("Text content to search for"),
}, async ({ tabId, selector, text }) => {
  const result = await sendCommand("find", { tabId, selector, text });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("file_upload", "Upload a file to a file input element (input[type=file])", {
  tabId: z.number().describe("Tab ID"),
  selector: z.string().describe("CSS selector of the input[type=file] element"),
  filePath: z.string().describe("Absolute path to the file to upload"),
}, async ({ tabId, selector, filePath }) => {
  const { readFileSync } = await import("fs");
  const { basename, extname } = await import("path");
  let fileData;
  try {
    fileData = readFileSync(filePath);
  } catch (e) {
    return { content: [{ type: "text", text: JSON.stringify({ error: `Cannot read file: ${e.message}` }) }] };
  }
  // Try CDP approach first (needs extension reload to work)
  const cdpResult = await sendCommand("file_upload", { tabId, selector, filePath }, 60000).catch(() => null);
  if (cdpResult && cdpResult.success) {
    return { content: [{ type: "text", text: JSON.stringify(cdpResult, null, 2) }] };
  }
  // Fallback: inject file via JavaScript DataTransfer (longer timeout for large files)
  const b64 = fileData.toString("base64");
  const fileName = basename(filePath);
  const ext = extname(filePath).toLowerCase();
  const mimeMap = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf" };
  const mime = mimeMap[ext] || "application/octet-stream";
  const expression = `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return { error: 'Element not found' };
    const b = atob(${JSON.stringify(b64)});
    const u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    const f = new File([u], ${JSON.stringify(fileName)}, { type: ${JSON.stringify(mime)} });
    const dt = new DataTransfer();
    dt.items.add(f);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { success: true, fileName: ${JSON.stringify(fileName)}, size: u.length };
  })()`;
  const jsResult = await sendCommand("javascript", { tabId, expression }, 90000);
  return { content: [{ type: "text", text: JSON.stringify(jsResult, null, 2) }] };
});

server.tool("screenshot", "Take a screenshot of a tab", {
  tabId: z.number().describe("Tab ID"),
}, async ({ tabId }) => {
  const result = await sendCommand("screenshot", { tabId });
  if (result.error) {
    return { content: [{ type: "text", text: `Error: ${result.error}` }] };
  }
  return { content: [{ type: "image", data: result.data, mimeType: "image/png" }] };
});

// --- Console & Network logs ---

server.tool("console_logs", "Read browser console messages from a tab", {
  tabId: z.number().describe("Tab ID"),
  pattern: z.string().optional().describe("Regex pattern to filter logs"),
}, async ({ tabId, pattern }) => {
  const result = await sendCommand("console_logs", { tabId, pattern });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("network_logs", "Read network requests from a tab", {
  tabId: z.number().describe("Tab ID"),
  pattern: z.string().optional().describe("Regex pattern to filter URLs"),
}, async ({ tabId, pattern }) => {
  const result = await sendCommand("network_logs", { tabId, pattern });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

// --- GIF Recording ---

server.tool("gif_start", "Start recording a GIF of browser actions on a tab", {
  tabId: z.number().describe("Tab ID"),
  interval: z.number().optional().describe("Capture interval in ms (default 500)"),
}, async ({ tabId, interval }) => {
  const result = await sendCommand("gif_start", { tabId, interval });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gif_capture", "Manually capture a frame for the GIF", {
  tabId: z.number().describe("Tab ID"),
}, async ({ tabId }) => {
  const result = await sendCommand("gif_capture", { tabId });
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
});

server.tool("gif_stop", "Stop GIF recording and return frames as base64 PNGs", {
  tabId: z.number().describe("Tab ID"),
  savePath: z.string().optional().describe("File path to save the GIF (optional)"),
}, async ({ tabId, savePath }) => {
  const result = await sendCommand("gif_stop", { tabId });
  if (result.error) {
    return { content: [{ type: "text", text: `Error: ${result.error}` }] };
  }
  const text = `GIF recording stopped. ${result.frameCount} frames captured.`;
  if (savePath && result.frames && result.frames.length > 0) {
    // Save frames as individual PNGs (full GIF encoding would need a library)
    const { writeFileSync, mkdirSync } = await import("fs");
    const dir = savePath.replace(/\.gif$/, "_frames");
    mkdirSync(dir, { recursive: true });
    result.frames.forEach((frame, i) => {
      writeFileSync(`${dir}/frame_${String(i).padStart(4, "0")}.png`, Buffer.from(frame, "base64"));
    });
    return { content: [{ type: "text", text: `${text} Frames saved to ${dir}/` }] };
  }
  return { content: [{ type: "text", text }] };
});

// --- Screenshot (enhanced: zone + multiple) ---

server.tool("screenshot_area", "Take a screenshot of a specific area of a page", {
  tabId: z.number().describe("Tab ID"),
  x: z.number().describe("X coordinate (left)"),
  y: z.number().describe("Y coordinate (top)"),
  width: z.number().describe("Width of the capture area"),
  height: z.number().describe("Height of the capture area"),
}, async ({ tabId, x, y, width, height }) => {
  const result = await sendCommand("screenshot_area", { tabId, x, y, width, height });
  if (result.error) {
    return { content: [{ type: "text", text: `Error: ${result.error}` }] };
  }
  return { content: [{ type: "image", data: result.data, mimeType: "image/png" }] };
});

// --- Computer Use (xdotool — real mouse/keyboard) ---

import { exec } from "child_process";
import { promisify } from "util";
const execAsync = promisify(exec);

server.tool("computer_mouse_move", "Move the mouse cursor to screen coordinates", {
  x: z.number().describe("X screen coordinate"),
  y: z.number().describe("Y screen coordinate"),
}, async ({ x, y }) => {
  await execAsync(`xdotool mousemove ${x} ${y}`);
  return { content: [{ type: "text", text: `Mouse moved to (${x}, ${y})` }] };
});

server.tool("computer_click", "Click at current mouse position or coordinates", {
  x: z.number().optional().describe("X coordinate (moves mouse first if provided)"),
  y: z.number().optional().describe("Y coordinate"),
  button: z.string().optional().describe("Mouse button: left, right, middle (default: left)"),
  double: z.boolean().optional().describe("Double click (default: false)"),
}, async ({ x, y, button, double }) => {
  const btn = button === "right" ? "3" : button === "middle" ? "2" : "1";
  if (x !== undefined && y !== undefined) {
    await execAsync(`xdotool mousemove ${x} ${y}`);
  }
  const clickCmd = double ? "click --repeat 2 --delay 50" : "click";
  await execAsync(`xdotool ${clickCmd} ${btn}`);
  return { content: [{ type: "text", text: `Clicked ${button || "left"}${double ? " (double)" : ""} at (${x ?? "current"}, ${y ?? "current"})` }] };
});

server.tool("computer_type", "Type text using the keyboard", {
  text: z.string().describe("Text to type"),
  delay: z.union([z.number(), z.string()]).optional().describe("Delay between keystrokes in ms (default: 12)"),
}, async ({ text, delay }) => {
  const d = Number(delay) || 12;
  await execAsync(`xdotool type --delay ${d} -- ${JSON.stringify(text)}`);
  return { content: [{ type: "text", text: `Typed: "${text.slice(0, 50)}${text.length > 50 ? "..." : ""}"` }] };
});

server.tool("computer_key", "Press a key or key combination", {
  key: z.string().describe("Key combo (e.g. 'Return', 'ctrl+a', 'alt+Tab', 'BackSpace')"),
}, async ({ key }) => {
  await execAsync(`xdotool key -- ${key}`);
  return { content: [{ type: "text", text: `Key pressed: ${key}` }] };
});

server.tool("computer_screenshot", "Take a screenshot of the entire screen or a region", {
  x: z.number().optional().describe("X coordinate of region (optional)"),
  y: z.number().optional().describe("Y coordinate of region"),
  width: z.number().optional().describe("Width of region"),
  height: z.number().optional().describe("Height of region"),
  savePath: z.string().optional().describe("Path to save the screenshot"),
}, async ({ x, y, width, height, savePath }) => {
  const path = savePath || `/tmp/screenshot_${Date.now()}.png`;
  if (x !== undefined && y !== undefined && width && height) {
    await execAsync(`grim -g "${x},${y} ${width}x${height}" ${path}`);
  } else {
    await execAsync(`grim ${path}`);
  }
  const { readFileSync } = await import("fs");
  const data = readFileSync(path).toString("base64");
  return { content: [{ type: "image", data, mimeType: "image/png" }] };
});

// --- Web tools (no browser needed) ---

server.tool("web_fetch", "Fetch a URL and return its text content (like Claude Code's WebFetch)", {
  url: z.string().describe("URL to fetch"),
  maxLength: z.number().optional().describe("Max characters to return (default 50000)"),
}, async ({ url, maxLength }) => {
  const limit = maxLength || 50000;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; OpenCodeAgent/1.0)" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      return { content: [{ type: "text", text: `HTTP ${res.status} ${res.statusText}` }] };
    }
    const contentType = res.headers.get("content-type") || "";
    const html = await res.text();

    if (contentType.includes("text/html")) {
      // Extract readable text from HTML
      const text = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "")
        .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, "")
        .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, limit);
      return { content: [{ type: "text", text }] };
    }
    return { content: [{ type: "text", text: html.slice(0, limit) }] };
  } catch (e) {
    return { content: [{ type: "text", text: `Fetch error: ${e.message}` }] };
  }
});

server.tool("web_search", "Search the web and return results (like Claude Code's WebSearch)", {
  query: z.string().describe("Search query"),
  maxResults: z.number().optional().describe("Max results to return (default 10)"),
}, async ({ query, maxResults }) => {
  const limit = maxResults || 10;
  try {
    const encoded = encodeURIComponent(query);
    const res = await fetch(`https://html.duckduckgo.com/html/?q=${encoded}`, {
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
      signal: AbortSignal.timeout(10000),
    });
    const html = await res.text();

    const results = [];
    const linkRegex = /class="result__a"[^>]+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRegex.exec(html)) && results.length < limit) {
      let url = match[1].replace(/.*uddg=/, "").replace(/&amp;.*/, "").replace(/&.*/, "");
      url = decodeURIComponent(url);
      const title = match[2].replace(/<[^>]+>/g, "").trim();
      if (title && url && !url.includes("duckduckgo.com")) {
        results.push({ title, url, snippet: "" });
      }
    }

    const snippetRegex = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|span|div)>/gi;
    let si = 0;
    while ((match = snippetRegex.exec(html)) && si < results.length) {
      results[si].snippet = match[1].replace(/<[^>]+>/g, "").trim();
      si++;
    }

    const text = results.map((r, i) =>
      `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`
    ).join("\n\n");

    return { content: [{ type: "text", text: text || "No results found." }] };
  } catch (e) {
    return { content: [{ type: "text", text: `Search error: ${e.message}` }] };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[mcp-chrome] MCP server running, connected to relay\n`);
