import { WebSocket } from "ws";

const RELAY_URL = "ws://127.0.0.1:9876";
let relayWs = null;

// Keep process alive - MUST be first thing
process.stdin.resume();
process.stdin.on("error", () => {});
process.stdout.on("error", () => process.exit(0));

// Native messaging: read length-prefixed JSON from stdin
let inputBuffer = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  while (inputBuffer.length >= 4) {
    const msgLen = inputBuffer.readUInt32LE(0);
    if (inputBuffer.length < 4 + msgLen) break;
    const msgBuf = inputBuffer.slice(4, 4 + msgLen);
    inputBuffer = inputBuffer.slice(4 + msgLen);
    try {
      const msg = JSON.parse(msgBuf.toString());
      handleFromExtension(msg);
    } catch {}
  }
});

function sendToExtension(msg) {
  const json = JSON.stringify(msg);
  const len = Buffer.byteLength(json);
  const buf = Buffer.alloc(4 + len);
  buf.writeUInt32LE(len, 0);
  buf.write(json, 4);
  try {
    process.stdout.write(buf);
  } catch {}
}

function handleFromExtension(msg) {
  if (msg.type === "result") {
    if (relayWs && relayWs.readyState === WebSocket.OPEN) {
      relayWs.send(JSON.stringify(msg));
    }
  }
}

function connectRelay() {
  try {
    relayWs = new WebSocket(RELAY_URL);
  } catch {
    setTimeout(connectRelay, 2000);
    return;
  }

  relayWs.on("open", () => {
    relayWs.send(JSON.stringify({ type: "hello", agent: "opencode-chrome-bridge" }));
  });

  relayWs.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === "command") {
      sendToExtension(msg);
    }
  });

  relayWs.on("close", () => {
    relayWs = null;
    setTimeout(connectRelay, 2000);
  });

  relayWs.on("error", () => {
    try { relayWs.close(); } catch {}
  });
}

connectRelay();

// Keepalive: send ping every 20s to prevent Chrome from suspending the service worker
setInterval(() => {
  sendToExtension({ type: "ping" });
}, 20000);
