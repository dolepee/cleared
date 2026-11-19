// Local preview server: static demo + the shared API routes, file-backed state.
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG } from "./core.mjs";
import { fileStore } from "./store-file.mjs";
import { issueSession, handlePurchase, handleGrant, handleHealth, handleOffer, handlePoolAdmin, handlePoolStatus } from "./routes.mjs";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const store = fileStore(process.env.CLEARED_STORE ?? join(ROOT, "var/intents.json"));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".mp4": "video/mp4", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

function send(res, out) {
  res.writeHead(out.status, out.headers);
  res.end(out.body);
}

function reply(res, out) {
  res.writeHead(out.status, { ...out.headers, "content-type": "application/json" });
  res.end(out.body);
}

function cookie(req, name) {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function briefParam(raw) {
  if (!raw) return null;
  try {
    const brief = JSON.parse(raw);
    return brief && typeof brief === "object" ? brief : null;
  } catch {
    return null;
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : null); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
  try {
    if (req.method === "POST" && url.pathname === "/api/session") {
      const ip = req.socket.remoteAddress ?? "local";
      return send(res, await issueSession(store, { ip, sessionId: cookie(req, "cleared_session") }));
    }
    if (req.method === "POST" && url.pathname === "/api/purchase") {
      const body = (await readJson(req)) ?? {};
      return send(res, await handlePurchase(store, { ...body, sessionId: cookie(req, "cleared_session") ?? body.sessionId }));
    }
    if (req.method === "GET" && url.pathname === "/api/grant") {
      return send(res, await handleGrant(store, {
        tx: url.searchParams.get("tx"),
        offerId: url.searchParams.get("offer"),
        brief: briefParam(url.searchParams.get("brief")),
        sessionId: cookie(req, "cleared_session"),
      }));
    }
    if (req.method === "GET" && url.pathname === "/api/offer") {
      return send(res, await handleOffer(store, { sessionId: cookie(req, "cleared_session") }));
    }
    if (req.method === "GET" && url.pathname === "/api/admin/pool") {
      return send(res, await handlePoolStatus(store, { token: req.headers["x-cleared-admin"] }));
    }
    if (req.method === "POST" && url.pathname === "/api/admin/pool") {
      const body = (await readJson(req)) ?? {};
      return send(res, await handlePoolAdmin(store, { token: req.headers["x-cleared-admin"], offers: body.offers, release: body.release }));
    }
    if (url.pathname === "/api/health") return send(res, await handleHealth());

    const rel = url.pathname === "/" ? "/demo/index.html" : url.pathname.startsWith("/demo/") ? url.pathname : `/demo${url.pathname}`;
    const file = join(ROOT, normalize(rel));
    if (!file.startsWith(join(ROOT, "demo"))) return reply(res, { status: 403, headers: {}, body: JSON.stringify({ error: "forbidden" }) });
    if (existsSync(file)) {
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      return res.end(readFileSync(file));
    }
    return reply(res, { status: 404, headers: {}, body: JSON.stringify({ error: "not found" }) });
  } catch (e) {
    return reply(res, { status: 500, headers: {}, body: JSON.stringify({ error: e.message }) });
  }
});

server.listen(CONFIG.port ?? Number(process.env.PORT ?? 8787), () => {
  console.log(`cleared purchase service on http://localhost:${process.env.PORT ?? 8787}`);
  console.log(`contract ${CONFIG.contract} · buyer ${CONFIG.buyer} · clip ${CONFIG.clipHash}`);
});
