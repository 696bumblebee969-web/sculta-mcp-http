import http from "node:http";
import path from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7860);
const HOST = "0.0.0.0";
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || "";
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 16;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SCULTA_BIN = path.join(__dirname, "node_modules", ".bin", "sculta-mcp");

/** @type {Map<string, { id: string, transport: StreamableHTTPServerTransport, server: Server, client: Client, dir: string, lastActive: number }>} */
const sessions = new Map();

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS, HEAD");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID, MCP-Protocol-Version"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(AUTH_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function destroySession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  await Promise.allSettled([
    session.transport.close(),
    session.server.close(),
    session.client.close(),
  ]);
  rmSync(session.dir, { recursive: true, force: true });
}

async function createSession() {
  const dir = mkdtempSync(path.join(tmpdir(), "sculta-"));
  const client = new Client({ name: "sculta-http-bridge", version: "1.0.0" });
  const stdio = new StdioClientTransport({
    command: SCULTA_BIN,
    args: ["--root", dir],
    cwd: dir,
    stderr: "inherit",
  });

  const server = new Server(
    { name: "sculta-mcp", version: "0.4.7" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async (req) => client.listTools(req.params));
  server.setRequestHandler(CallToolRequestSchema, async (req) => client.callTool(req.params));

  const session = {
    id: "",
    transport: /** @type {StreamableHTTPServerTransport} */ (null),
    server,
    client,
    dir,
    lastActive: Date.now(),
  };

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sid) => {
      session.id = sid;
      sessions.set(sid, session);
    },
  });
  session.transport = transport;

  transport.onclose = () => {
    if (session.id) destroySession(session.id);
  };

  try {
    await client.connect(stdio);
    await server.connect(transport);
    return session;
  } catch (err) {
    await Promise.allSettled([transport.close(), server.close(), client.close()]);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (session.lastActive < cutoff) destroySession(id);
  }
}, 60_000).unref();

const httpServer = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/" || url.pathname === "/health") {
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end();
      return;
    }
    return sendJson(res, 200, {
      ok: true,
      server: "sculta-mcp-http",
      mcp_endpoint: "/mcp",
      active_sessions: sessions.size,
      auth_required: Boolean(AUTH_TOKEN),
    });
  }

  if (url.pathname !== "/mcp") {
    return sendJson(res, 404, { error: "Not found" });
  }

  if (!isAuthorized(req)) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="sculta-mcp"');
    return sendJson(res, 401, { error: "Unauthorized" });
  }

  const rawSessionId = req.headers["mcp-session-id"];
  const sessionId = Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;

  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: err.message },
        id: null,
      });
    }

    if (sessionId) {
      const existing = sessions.get(sessionId);
      if (!existing) {
        return sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
      }
      existing.lastActive = Date.now();
      return existing.transport.handleRequest(req, res, body);
    }

    if (!isInitializeRequest(body)) {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: expected initialize request" },
        id: null,
      });
    }

    if (sessions.size >= MAX_SESSIONS) {
      return sendJson(res, 503, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Server at max session capacity" },
        id: null,
      });
    }

    let created;
    try {
      created = await createSession();
      await created.transport.handleRequest(req, res, body);
      if (!created.id) {
        await Promise.allSettled([
          created.transport.close(),
          created.server.close(),
          created.client.close(),
        ]);
        rmSync(created.dir, { recursive: true, force: true });
      }
    } catch (err) {
      console.error("Session init failed:", err);
      if (created?.id) await destroySession(created.id);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal error starting sculta-mcp" },
          id: null,
        });
      }
    }
    return;
  }

  if (req.method === "GET" || req.method === "DELETE") {
    if (!sessionId) {
      return sendJson(res, 400, { error: "Missing Mcp-Session-Id header" });
    }
    const existing = sessions.get(sessionId);
    if (!existing) {
      return sendJson(res, 404, { error: "Session not found" });
    }
    existing.lastActive = Date.now();
    return existing.transport.handleRequest(req, res);
  }

  res.writeHead(405, { Allow: "GET, POST, DELETE, OPTIONS, HEAD" });
  res.end();
});

httpServer.listen(PORT, HOST, () => {
  console.log(`sculta-mcp Streamable HTTP listening on http://${HOST}:${PORT}/mcp`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    await Promise.allSettled([...sessions.keys()].map((id) => destroySession(id)));
    httpServer.close(() => process.exit(0));
  });
}
