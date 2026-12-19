import http from "node:http";
import path from "node:path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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

import { inspectPngBuffer } from "./vision.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7860);
const HOST = "0.0.0.0";
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || "";
const SESSION_TTL_MS = 30 * 60 * 1000;
const ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 16;
const MAX_ARTIFACTS = 200;
const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_IMAGE_B64 = 1_500_000;
const SCULTA_BIN = path.join(__dirname, "node_modules", ".bin", "sculta-mcp");
const ARTIFACT_DIR = path.join(tmpdir(), "sculta-artifacts");
const TOKEN_RE = /^[a-f0-9]{32}$/;

mkdirSync(ARTIFACT_DIR, { recursive: true });

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".stl": "model/stl",
  ".3mf": "model/3mf",
  ".step": "application/step",
  ".stp": "application/step",
  ".obj": "text/plain; charset=utf-8",
  ".blend": "application/octet-stream",
  ".json": "application/json",
};

/** @type {Map<string, { id: string, transport: StreamableHTTPServerTransport, server: Server, client: Client, dir: string, baseUrl: string, lastActive: number }>} */
const sessions = new Map();

/** @type {Map<string, { token: string, name: string, filepath: string, mime: string, size: number, createdAt: number }>} */
const artifacts = new Map();
let totalArtifactBytes = 0;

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

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || "output"));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned || "output";
}

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function getBaseUrl(req) {
  const explicit = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (explicit) return explicit.replace(/\/+$/, "");

  const protoHeader = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || "http")
    .split(",")[0]
    .trim();
  const hostHeader = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(",")[0].trim();
  return `${proto}://${host}`;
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

function sha256File(filepath) {
  const data = readFileSync(filepath);
  return createHash("sha256").update(data).digest("hex");
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Walk a session's root directory safely (no symlinks, bounded depth) and record file fingerprints.
 */
function snapshotDir(rootDir, maxDepth = 3) {
  /** @type {Map<string, { fullPath: string, size: number, mtimeMs: number, sha256: string }>} */
  const map = new Map();

  function walk(dir, depth) {
    if (depth > maxDepth || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const fullPath = path.join(dir, entry);
      let lst;
      try {
        lst = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (lst.isFile() && lst.size <= MAX_SINGLE_FILE_BYTES) {
        const rel = path.relative(rootDir, fullPath);
        let hash = "";
        try {
          if (lst.size <= 8 * 1024 * 1024) hash = sha256File(fullPath);
        } catch {
          continue;
        }
        map.set(rel, { fullPath, size: lst.size, mtimeMs: lst.mtimeMs, sha256: hash });
      }
    }
  }

  walk(rootDir, 0);
  return map;
}

function removeArtifact(token) {
  const art = artifacts.get(token);
  if (!art) return;
  artifacts.delete(token);
  totalArtifactBytes = Math.max(0, totalArtifactBytes - art.size);
  rmSync(path.dirname(art.filepath), { recursive: true, force: true });
}

function pruneArtifacts() {
  const cutoff = Date.now() - ARTIFACT_TTL_MS;
  for (const [token, art] of artifacts) {
    if (art.createdAt < cutoff) removeArtifact(token);
  }
  while (artifacts.size > MAX_ARTIFACTS || totalArtifactBytes > MAX_ARTIFACT_BYTES) {
    const oldestKey = artifacts.keys().next().value;
    if (!oldestKey) break;
    removeArtifact(oldestKey);
  }
}

function saveArtifactFromPath(srcPath, originalName) {
  const st = statSync(srcPath);
  if (st.size > MAX_SINGLE_FILE_BYTES) return null;

  const token = randomBytes(16).toString("hex");
  const name = sanitizeFilename(originalName);
  const dir = path.join(ARTIFACT_DIR, token);
  mkdirSync(dir, { recursive: true });
  const filepath = path.join(dir, name);
  copyFileSync(srcPath, filepath);

  const mime = getMimeType(name);
  const rec = { token, name, filepath, mime, size: st.size, createdAt: Date.now() };
  artifacts.set(token, rec);
  totalArtifactBytes += st.size;
  pruneArtifacts();
  return rec;
}

function saveArtifactFromBuffer(buf, originalName, mimeOverride) {
  if (buf.length > MAX_SINGLE_FILE_BYTES) return null;

  const token = randomBytes(16).toString("hex");
  const name = sanitizeFilename(originalName);
  const dir = path.join(ARTIFACT_DIR, token);
  mkdirSync(dir, { recursive: true });
  const filepath = path.join(dir, name);
  writeFileSync(filepath, buf);

  const mime = mimeOverride || getMimeType(name);
  const rec = { token, name, filepath, mime, size: buf.length, createdAt: Date.now() };
  artifacts.set(token, rec);
  totalArtifactBytes += buf.length;
  pruneArtifacts();
  return rec;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function renderViewerHtml(title, glbUrl, downloadUrl) {
  const safeTitle = escapeHtml(title);
  const safeGlb = escapeHtml(glbUrl);
  const safeDl = escapeHtml(downloadUrl);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <title>${safeTitle} — Sculta 3D Viewer</title>
  <script type="module" src="https://ajax.googleapis.com/ajax/libs/model-viewer/4.4.0/model-viewer.min.js"></script>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: #0d1117; color: #e6edf3; font-family: system-ui, -apple-system, sans-serif; overflow: hidden; }
    header { position: fixed; top: 0; left: 0; right: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 14px; background: rgba(13, 17, 23, 0.85); backdrop-filter: blur(8px); border-bottom: 1px solid rgba(255,255,255,0.1); }
    .title { font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .actions { display: flex; gap: 8px; flex-shrink: 0; }
    button, a.btn { background: #21262d; color: #e6edf3; border: 1px solid #30363d; border-radius: 8px; padding: 6px 11px; font-size: 12px; font-weight: 500; text-decoration: none; cursor: pointer; }
    a.btn.primary { background: #238636; border-color: #2ea043; }
    model-viewer { width: 100vw; height: 100vh; background: radial-gradient(circle at 50% 42%, #1f2937 0%, #0d1117 75%); --poster-color: transparent; }
    .hint { position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%); background: rgba(13,17,23,0.75); border: 1px solid rgba(255,255,255,0.12); border-radius: 999px; padding: 6px 14px; font-size: 12px; color: #9ca3af; pointer-events: none; white-space: nowrap; }
    .err { position: fixed; inset: 0; display: none; align-items: center; justify-content: center; padding: 24px; text-align: center; background: #0d1117; color: #f87171; }
  </style>
</head>
<body>
  <header>
    <div class="title">${safeTitle}</div>
    <div class="actions">
      <button id="spinBtn" type="button">Pause</button>
      <button id="resetBtn" type="button">Reset</button>
      <a class="btn primary" href="${safeDl}" download="${safeTitle}">Download</a>
    </div>
  </header>
  <model-viewer
    id="mv"
    src="${safeGlb}"
    alt="${safeTitle}"
    camera-controls
    touch-action="pan-y"
    auto-rotate
    shadow-intensity="0.8"
    exposure="1.05"
    ar
  ></model-viewer>
  <div class="hint">Drag to orbit · Pinch / scroll to zoom · Two-finger pan</div>
  <div class="err" id="err">Could not load 3D model. If Render spun down after inactivity, re-run export to generate a fresh link.</div>
  <script>
    const mv = document.getElementById("mv");
    const spinBtn = document.getElementById("spinBtn");
    const resetBtn = document.getElementById("resetBtn");
    spinBtn.addEventListener("click", () => {
      const on = mv.hasAttribute("auto-rotate");
      if (on) { mv.removeAttribute("auto-rotate"); spinBtn.textContent = "Rotate"; }
      else { mv.setAttribute("auto-rotate", ""); spinBtn.textContent = "Pause"; }
    });
    resetBtn.addEventListener("click", () => {
      mv.cameraOrbit = "auto auto auto";
      mv.cameraTarget = "auto auto auto";
      mv.fieldOfView = "auto";
    });
    mv.addEventListener("error", () => {
      document.getElementById("err").style.display = "flex";
    });
  </script>
</body>
</html>`;
}

function enrichToolResult(result, reqArgs, beforeSnap, afterSnap, baseUrl) {
  const saved = [];
  const seenHashes = new Set();
  const isQuadHint = reqArgs?.view === "quad";

  // 1. Collect newly created or modified files written inside session.dir
  for (const [rel, after] of afterSnap) {
    const before = beforeSnap.get(rel);
    const changed =
      !before ||
      before.size !== after.size ||
      (after.sha256 && before.sha256 && after.sha256 !== before.sha256) ||
      (!after.sha256 && before.mtimeMs !== after.mtimeMs);
    if (!changed) continue;

    const rec = saveArtifactFromPath(after.fullPath, rel);
    if (!rec) continue;
    saved.push(rec);
    if (after.sha256) seenHashes.add(after.sha256);
  }

  // 2. Capture any inline MCP image blocks returned by sculta-mcp (even if Gemini drops them!)
  const origContent = Array.isArray(result?.content) ? result.content : [];
  const outContent = [];
  let inlineImgIdx = 0;

  for (const item of origContent) {
    if (item?.type === "image" && typeof item.data === "string") {
      inlineImgIdx++;
      let buf = null;
      try {
        buf = Buffer.from(item.data, "base64");
      } catch {
        buf = null;
      }
      if (buf && buf.length > 0) {
        const hash = sha256Buffer(buf);
        if (!seenHashes.has(hash)) {
          const ext = item.mimeType === "image/jpeg" ? ".jpg" : ".png";
          const fallbackName =
            typeof reqArgs?.path === "string" && reqArgs.path.toLowerCase().endsWith(ext)
              ? reqArgs.path
              : `render_${inlineImgIdx}${ext}`;
          const rec = saveArtifactFromBuffer(buf, fallbackName, item.mimeType || "image/png");
          if (rec) {
            saved.push(rec);
            seenHashes.add(hash);
          }
        }
      }
      // Keep native image block for compatible clients, unless absurdly huge
      if (item.data.length <= MAX_INLINE_IMAGE_B64) {
        outContent.push(item);
      }
    } else {
      outContent.push(item);
    }
  }

  if (saved.length === 0) return result;

  // 3. Build clickable HTTPS links + visual inspection report as TEXT
  //    (so both user and LLM receive outputs even when ImageContent is stripped!)
  const sections = ["", "=== Output Files (HTTPS) ==="];
  const pngReports = [];

  for (const rec of saved) {
    const fileUrl = `${baseUrl}/files/${rec.token}/${encodeURIComponent(rec.name)}`;
    const ext = path.extname(rec.name).toLowerCase();
    sections.push(`- ${rec.name} (${formatBytes(rec.size)}): ${fileUrl}`);
    if (ext === ".glb" || ext === ".gltf") {
      const viewerUrl = `${baseUrl}/view/${rec.token}/${encodeURIComponent(rec.name)}`;
      sections.push(`  3D Viewer: ${viewerUrl}`);
      sections.push(`  Download: ${fileUrl}?download=1`);
    } else if (ext === ".png") {
      sections.push(`  Download: ${fileUrl}?download=1`);
      try {
        const pngBuf = readFileSync(rec.filepath);
        const report = inspectPngBuffer(pngBuf, { isQuadHint });
        pngReports.push(`--- ${rec.name} ---\n${report}`);
      } catch (err) {
        pngReports.push(`--- ${rec.name} ---\nVisual inspect error: ${err.message}`);
      }
    } else {
      sections.push(`  Download: ${fileUrl}?download=1`);
    }
  }

  sections.push(
    "(Links stay live while this Render instance remains awake; up to 24h TTL.)"
  );

  if (pngReports.length > 0) {
    sections.push("", "=== Visual Inspection ===", ...pngReports);
  }

  const supplement = sections.join("\n");
  const textIdx = outContent.findIndex((c) => c?.type === "text" && typeof c.text === "string");
  if (textIdx >= 0) {
    outContent[textIdx] = { ...outContent[textIdx], text: outContent[textIdx].text + "\n" + supplement };
  } else {
    outContent.unshift({ type: "text", text: supplement.trim() });
  }

  return { ...result, content: outContent };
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

async function createSession(initialBaseUrl) {
  const dir = mkdtempSync(path.join(tmpdir(), "sculta-"));
  const client = new Client({ name: "sculta-http-bridge", version: "1.1.0" });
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

  const session = {
    id: "",
    transport: /** @type {StreamableHTTPServerTransport} */ (null),
    server,
    client,
    dir,
    baseUrl: initialBaseUrl,
    lastActive: Date.now(),
  };

  server.setRequestHandler(ListToolsRequestSchema, async (req) => client.listTools(req.params));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const toolName = req.params?.name || "";
    const shouldCapture = toolName === "eval" || toolName === "export";
    if (!shouldCapture) {
      return client.callTool(req.params);
    }

    const beforeSnap = snapshotDir(dir);
    const result = await client.callTool(req.params);
    const afterSnap = snapshotDir(dir);

    try {
      return enrichToolResult(result, req.params?.arguments || {}, beforeSnap, afterSnap, session.baseUrl);
    } catch (err) {
      console.error("Artifact enrichment failed:", err);
      return result;
    }
  });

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
  pruneArtifacts();
}, 60_000).unref();

const httpServer = http.createServer(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const baseUrl = getBaseUrl(req);
  const url = new URL(req.url || "/", baseUrl);

  if (url.pathname === "/" || url.pathname === "/health") {
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end();
      return;
    }
    return sendJson(res, 200, {
      ok: true,
      server: "sculta-mcp-http",
      version: "1.1.0",
      mcp_endpoint: "/mcp",
      features: ["artifact_urls", "glb_viewer", "png_visual_inspect"],
      active_sessions: sessions.size,
      stored_artifacts: artifacts.size,
      auth_required: Boolean(AUTH_TOKEN),
    });
  }

  // Public capability-token artifact serving: /files/<32-hex-token>/<filename>
  if (url.pathname.startsWith("/files/")) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD, OPTIONS" });
      res.end();
      return;
    }
    const parts = url.pathname.slice("/files/".length).split("/");
    if (parts.length !== 2) return sendJson(res, 404, { error: "Not found" });
    const [token, rawName] = parts;
    let name;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return sendJson(res, 400, { error: "Bad filename" });
    }
    if (!TOKEN_RE.test(token)) return sendJson(res, 404, { error: "Not found" });
    const art = artifacts.get(token);
    if (!art || art.name !== name || !existsSync(art.filepath)) {
      return sendJson(res, 404, { error: "Artifact not found or expired" });
    }
    const forceDownload = url.searchParams.get("download") === "1";
    const headers = {
      "Content-Type": art.mime,
      "Content-Length": String(art.size),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `${forceDownload ? "attachment" : "inline"}; filename="${art.name.replace(/"/g, "")}"`,
    };
    if (path.extname(art.name).toLowerCase() === ".svg") {
      headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'";
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    return res.end(readFileSync(art.filepath));
  }

  // Interactive 3D GLB/GLTF viewer: /view/<32-hex-token>/<filename>
  if (url.pathname.startsWith("/view/")) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD, OPTIONS" });
      res.end();
      return;
    }
    const parts = url.pathname.slice("/view/".length).split("/");
    if (parts.length !== 2) return sendJson(res, 404, { error: "Not found" });
    const [token, rawName] = parts;
    let name;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return sendJson(res, 400, { error: "Bad filename" });
    }
    if (!TOKEN_RE.test(token)) return sendJson(res, 404, { error: "Not found" });
    const art = artifacts.get(token);
    if (!art || art.name !== name || !existsSync(art.filepath)) {
      return sendJson(res, 404, { error: "Model not found or expired" });
    }
    const glbUrl = `${baseUrl}/files/${token}/${encodeURIComponent(art.name)}`;
    const html = renderViewerHtml(art.name, glbUrl, `${glbUrl}?download=1`);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") return res.end();
    return res.end(html);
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
      existing.baseUrl = baseUrl;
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
      created = await createSession(baseUrl);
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
    existing.baseUrl = baseUrl;
    return existing.transport.handleRequest(req, res);
  }

  res.writeHead(405, { Allow: "GET, POST, DELETE, OPTIONS, HEAD" });
  res.end();
});

httpServer.listen(PORT, HOST, () => {
  console.log(`sculta-mcp Streamable HTTP v1.1.0 listening on http://${HOST}:${PORT}/mcp`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    await Promise.allSettled([...sessions.keys()].map((id) => destroySession(id)));
    httpServer.close(() => process.exit(0));
  });
}
