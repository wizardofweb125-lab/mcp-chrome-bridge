import { WebSocketServer, WebSocket } from "ws";

const PORT = 9876;
let extensionWs = null;
let pendingForExtension = [];

// Track which MCP server sent which command ID
const commandSenders = new Map(); // id -> ws
const mcpClients = new Set();

const wss = new WebSocketServer({ port: PORT, host: "0.0.0.0" });

wss.on("connection", (ws, req) => {
  const port = req.socket.remotePort;
  process.stderr.write(`[relay] New connection from ${port}\n`);

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg.type === "hello") {
      if (msg.agent === "opencode-chrome-bridge") {
        extensionWs = ws;
        process.stderr.write(`[relay] Extension registered (port ${port})\n`);
        ws.on("close", () => {
          if (extensionWs === ws) extensionWs = null;
          process.stderr.write(`[relay] Extension disconnected\n`);
        });
        for (const queued of pendingForExtension) {
          ws.send(queued);
        }
        pendingForExtension = [];
      } else if (msg.agent === "mcp-server") {
        mcpClients.add(ws);
        process.stderr.write(`[relay] MCP server registered (port ${port})\n`);
        ws.on("close", () => {
          mcpClients.delete(ws);
          process.stderr.write(`[relay] MCP server disconnected (port ${port})\n`);
        });
      }
      return;
    }

    // Command from any MCP client → forward to extension, track sender
    if (msg.type === "command" && mcpClients.has(ws)) {
      commandSenders.set(msg.id, ws);
      process.stderr.write(`[relay] CMD ${msg.command} id=${msg.id} → extension ${extensionWs ? "OK" : "QUEUED"}\n`);
      if (extensionWs && extensionWs.readyState === WebSocket.OPEN) {
        extensionWs.send(data.toString());
      } else {
        pendingForExtension.push(data.toString());
      }
    }

    // Result from extension → route back to the sender that issued the command
    if (msg.type === "result" && ws === extensionWs) {
      const sender = commandSenders.get(msg.id);
      commandSenders.delete(msg.id);
      if (sender && sender.readyState === WebSocket.OPEN) {
        sender.send(data.toString());
        process.stderr.write(`[relay] RESULT id=${msg.id} → sender OK\n`);
      } else {
        process.stderr.write(`[relay] RESULT id=${msg.id} → sender GONE\n`);
      }
    }
  });
});

process.stderr.write(`[relay] WebSocket relay listening on 0.0.0.0:${PORT}\n`);
