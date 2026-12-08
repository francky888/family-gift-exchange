/**
 * Family gift-exchange backend for Zo Computer.
 * Drop-in replacement for MantleDB free-tier /v2/xmas-fc-<room>/* paths.
 * - Persistent file store (no daily request cap)
 * - Server-side union + last-write-wins merge on state writes
 * - Never rotates loginToken / code
 * - Serves the static frontend from ../ (repo root) or ./public
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || process.env.LOCAL_PORT || 8787);
const ROOT = path.resolve(__dirname, "..");
const DATA = path.resolve(__dirname, "data");
const ROOM_RE = /^[a-zA-Z0-9_-]{8,64}$/;

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function roomDir(room) {
  return path.join(DATA, "rooms", room);
}

function statePath(room) {
  return path.join(roomDir(room), "state.json");
}

function avatarPath(room, id) {
  return path.join(roomDir(room), "avatars", `${id}.json`);
}

function imgPath(room, id) {
  return path.join(roomDir(room), "img", `${id}.json`);
}

function readJson(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

function itemTime(it) {
  if (!it) return 0;
  return Math.max(it.updatedAt || 0, it.createdAt || 0, it.claimedAt || 0);
}

function mergeItems(remoteItems, localItems) {
  const map = new Map();
  for (const it of remoteItems || []) {
    if (it && it.id) map.set(it.id, { ...it });
  }
  for (const it of localItems || []) {
    if (!it || !it.id) continue;
    const cur = map.get(it.id);
    if (!cur) map.set(it.id, { ...it });
    else if (itemTime(it) > itemTime(cur)) map.set(it.id, { ...it });
  }
  return [...map.values()];
}

function mergeMembers(remoteMembers, localMembers) {
  const map = new Map();
  for (const m of remoteMembers || []) {
    if (m && m.id) map.set(m.id, { ...m });
  }
  for (const m of localMembers || []) {
    if (!m || !m.id) continue;
    const cur = map.get(m.id);
    if (!cur) {
      map.set(m.id, { ...m });
      continue;
    }
    const merged = { ...cur };
    // Never rotate a live token/code; only fill missing.
    if (!merged.loginToken && m.loginToken) merged.loginToken = m.loginToken;
    if (!merged.code && m.code) merged.code = m.code;
    if (m.isAdmin) merged.isAdmin = true;
    if (m.name) merged.name = m.name;
    if (m.isJoint) {
      merged.isJoint = true;
      if (m.jointOwnerIds) merged.jointOwnerIds = [...m.jointOwnerIds];
    }
    map.set(m.id, merged);
  }
  return [...map.values()];
}

function mergeStates(existing, incoming) {
  if (!existing) return incoming ? structuredClone(incoming) : null;
  if (!incoming) return structuredClone(existing);
  // Base on existing (server truth), merge in client deltas with LWW per item.
  const out = structuredClone(existing);
  const removedMembers = new Set(existing.removedMemberIds || []);
  out.members = mergeMembers(existing.members, incoming.members).filter((member) => !removedMembers.has(member.id));
  const removedItems = new Set(Array.isArray(existing.removedItemIds) ? existing.removedItemIds : []);
  if (Array.isArray(incoming.removedItemIds)) {
    for (const id of incoming.removedItemIds) {
      if (typeof id === "string" && id) removedItems.add(id);
    }
  }
  out.removedItemIds = [...removedItems];
  out.items = mergeItems(existing.items, incoming.items).filter((item) => !removedItems.has(item.id));
  // Prefer newer admin only if present
  if (incoming.admin && incoming.admin.memberId) out.admin = incoming.admin;
  out.version = Math.max(existing.version || 0, incoming.version || 0, 4);
  out.seeded = true;
  out.updatedAt = Math.max(existing.updatedAt || 0, incoming.updatedAt || 0, Date.now());
  // Strip intentional JL photo/link regressions if client tries to restore them
  for (const it of out.items || []) {
    if (!it || !it.id) continue;
    if (it.id === "jl-1" || it.id === "jl-2" || it.id === "jl-3") {
      // Keep claims; strip photos / broken pants link only
      if (typeof it.photo === "string" && (it.photo.startsWith("photos/jl-") || it.photo.startsWith("mantle-img:jl-") || it.photo.startsWith("data:image"))) {
        it.photo = null;
      }
      if (it.id === "jl-2" && typeof it.link === "string" && /lululemon/i.test(it.link)) it.link = "";
    }
    // Never persist inline data URLs in state
    if (typeof it.photo === "string" && it.photo.indexOf("data:image") === 0) {
      it.photo = "mantle-img:" + it.id;
    }
  }
  // Ensure Francky backup code stays 8197 if somehow cleared
  for (const m of out.members || []) {
    if (m && m.name === "Francky") {
      if (!m.code) m.code = "8197";
      m.isAdmin = true;
    }
  }
  return out;
}

function send(res, status, body, headers = {}) {
  const data = body == null ? "" : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(status, {
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, If-None-Match",
    ...headers,
  });
  res.end(data);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8" });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX = 8 * 1024 * 1024;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX) {
        reject(Object.assign(new Error("body too large"), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".ico": "image/x-icon",
};

function safeJoin(root, reqPath) {
  const decoded = decodeURIComponent(reqPath.split("?")[0]);
  const cleaned = path.normalize(decoded).replace(/^(\.\.[/\\])+/, "");
  const full = path.join(root, cleaned);
  if (!full.startsWith(root)) return null;
  return full;
}

function serveStatic(req, res, pathname) {
  let rel = pathname;
  if (rel === "/" || rel === "") rel = "/index.html";
  // Support /family-gift-exchange/ prefix for GH-pages-like paths
  if (rel.startsWith("/family-gift-exchange/")) rel = rel.slice("/family-gift-exchange".length) || "/index.html";
  const file = safeJoin(ROOT, rel);
  if (!file) return send(res, 403, "Forbidden");
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return send(res, 404, "Not found");
  }
  const ext = path.extname(file).toLowerCase();
  const body = fs.readFileSync(file);
  send(res, 200, body, { "Content-Type": MIME[ext] || "application/octet-stream" });
}

async function handleApi(req, res, room, rest, method) {
  if (!ROOM_RE.test(room)) return sendJson(res, 400, { error: "bad room" });
  ensureDir(path.join(roomDir(room), "avatars"));
  ensureDir(path.join(roomDir(room), "img"));

  // /state
  if (rest === "/state" || rest === "/state/") {
    if (method === "GET") {
      const st = readJson(statePath(room), null);
      if (!st) return send(res, 404, "Not found");
      const etag = '"' + String(st.updatedAt || 0) + '"';
      if (req.headers["if-none-match"] === etag) return send(res, 304, "", { ETag: etag });
      return send(res, 200, JSON.stringify(st), {
        "Content-Type": "application/json; charset=utf-8",
        ETag: etag,
      });
    }
    if (method === "POST" || method === "PUT") {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        return sendJson(res, e.code === 413 ? 413 : 400, { error: String(e.message || e) });
      }
      let incoming;
      try {
        incoming = JSON.parse(raw.toString("utf8") || "null");
      } catch (_) {
        return sendJson(res, 400, { error: "invalid json" });
      }
      if (!incoming || typeof incoming !== "object") return sendJson(res, 400, { error: "invalid state" });
      const existing = readJson(statePath(room), null);
      const merged = mergeStates(existing, incoming);
      writeJson(statePath(room), merged);
      return sendJson(res, 200, { ok: true, updatedAt: merged.updatedAt });
    }
    return send(res, 405, "Method not allowed");
  }

  // /avatars combined
  if (rest === "/avatars" || rest === "/avatars/") {
    if (method === "GET") {
      const dir = path.join(roomDir(room), "avatars");
      const byId = {};
      if (fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith(".json")) continue;
          const id = name.slice(0, -5);
          const payload = readJson(path.join(dir, name), null);
          if (payload && payload.data) byId[id] = payload.data;
        }
      }
      return sendJson(res, 200, { byId, updatedAt: Date.now() });
    }
    if (method === "POST" || method === "PUT") {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        return sendJson(res, e.code === 413 ? 413 : 400, { error: String(e.message || e) });
      }
      let incoming;
      try {
        incoming = JSON.parse(raw.toString("utf8") || "{}");
      } catch (_) {
        return sendJson(res, 400, { error: "invalid json" });
      }
      const byId = (incoming && incoming.byId) || {};
      for (const [id, data] of Object.entries(byId)) {
        if (!id || !data) continue;
        writeJson(avatarPath(room, id), { data, updatedAt: Date.now() });
      }
      return sendJson(res, 200, { ok: true });
    }
    return send(res, 405, "Method not allowed");
  }

  // /ava/:id
  let m = rest.match(/^\/ava\/([^/]+)\/?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (method === "GET") {
      const payload = readJson(avatarPath(room, id), null);
      if (!payload) return send(res, 404, "Not found");
      return sendJson(res, 200, payload);
    }
    if (method === "POST" || method === "PUT") {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        return sendJson(res, e.code === 413 ? 413 : 400, { error: String(e.message || e) });
      }
      let incoming;
      try {
        incoming = JSON.parse(raw.toString("utf8") || "{}");
      } catch (_) {
        return sendJson(res, 400, { error: "invalid json" });
      }
      const data = typeof incoming.data === "string" ? incoming.data : null;
      if (!data || data.indexOf("data:image") !== 0) return sendJson(res, 400, { error: "expected data URL" });
      writeJson(avatarPath(room, id), { data, updatedAt: Date.now() });
      return sendJson(res, 200, { ok: true });
    }
    if (method === "DELETE") {
      try {
        fs.unlinkSync(avatarPath(room, id));
      } catch (_) {}
      return sendJson(res, 200, { ok: true });
    }
    return send(res, 405, "Method not allowed");
  }

  // /img/:id
  m = rest.match(/^\/img\/([^/]+)\/?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (method === "GET") {
      const payload = readJson(imgPath(room, id), null);
      if (!payload) return send(res, 404, "Not found");
      return sendJson(res, 200, payload);
    }
    if (method === "POST" || method === "PUT") {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        return sendJson(res, e.code === 413 ? 413 : 400, { error: String(e.message || e) });
      }
      let incoming;
      try {
        incoming = JSON.parse(raw.toString("utf8") || "{}");
      } catch (_) {
        return sendJson(res, 400, { error: "invalid json" });
      }
      const data = typeof incoming.data === "string" ? incoming.data : null;
      if (!data || data.indexOf("data:image") !== 0) return sendJson(res, 400, { error: "expected data URL" });
      writeJson(imgPath(room, id), { data, updatedAt: Date.now() });
      return sendJson(res, 200, { ok: true });
    }
    if (method === "DELETE") {
      try {
        fs.unlinkSync(imgPath(room, id));
      } catch (_) {}
      return sendJson(res, 200, { ok: true });
    }
    return send(res, 405, "Method not allowed");
  }

  // health
  if (rest === "/health" || rest === "") {
    return sendJson(res, 200, { ok: true, room, service: "family-gift-exchange" });
  }

  return send(res, 404, "Not found");
}

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method || "GET";
    if (method === "OPTIONS") return send(res, 204, "");

    const u = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = u.pathname;

    if (pathname === "/healthz" || pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, service: "family-gift-exchange" });
    }

    const api = pathname.match(/^\/v2\/xmas-fc-([^/]+)(\/.*)?$/);
    if (api) {
      const room = api[1];
      const rest = api[2] || "";
      return await handleApi(req, res, room, rest, method);
    }

    if (method === "GET" || method === "HEAD") {
      return serveStatic(req, res, pathname);
    }
    return send(res, 404, "Not found");
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: "internal" });
  }
});

ensureDir(DATA);
server.listen(PORT, "0.0.0.0", () => {
  console.log(`family-gift-exchange listening on 0.0.0.0:${PORT}`);
  console.log(`data dir: ${DATA}`);
  console.log(`static root: ${ROOT}`);
});
