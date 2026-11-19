// Vercel entry point for the review preview: same core, Supabase-backed state.
import { supabaseStore } from "../server/store-supabase.mjs";
import { issueSession, handlePurchase, handleGrant, handleHealth, handleOffer, handlePoolAdmin, handlePoolStatus } from "../server/routes.mjs";

let store;
function getStore() {
  store ??= supabaseStore();
  return store;
}

function cookies(req) {
  const raw = req.headers.cookie ?? "";
  const out = {};
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k) out[k] = v.join("=");
  }
  return out;
}

async function body(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  return {};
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

export default async function handler(req, res) {
  const url = new URL(req.url, `https://${req.headers.host ?? "localhost"}`);
  const path = url.pathname.replace(/^\/api/, "");
  try {
    let out;
    if (req.method === "POST" && path === "/session") {
      const ip = (req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "unknown";
      out = await issueSession(getStore(), { ip, sessionId: cookies(req).cleared_session });
    } else if (req.method === "POST" && path === "/purchase") {
      const parsed = await body(req);
      out = await handlePurchase(getStore(), { ...parsed, sessionId: cookies(req).cleared_session ?? parsed.sessionId });
    } else if (req.method === "GET" && path === "/grant") {
      out = await handleGrant(getStore(), {
        tx: url.searchParams.get("tx"),
        offerId: url.searchParams.get("offer"),
        brief: briefParam(url.searchParams.get("brief")),
        sessionId: cookies(req).cleared_session,
      });
    } else if (req.method === "GET" && path === "/offer") {
      out = await handleOffer(getStore(), { sessionId: cookies(req).cleared_session });
    } else if (req.method === "GET" && path === "/admin/pool") {
      out = await handlePoolStatus(getStore(), { token: req.headers["x-cleared-admin"] });
    } else if (req.method === "POST" && path === "/admin/pool") {
      const payload = await body(req);
      out = await handlePoolAdmin(getStore(), { token: req.headers["x-cleared-admin"], offers: payload.offers, release: payload.release });
    } else if (path === "/health") {
      out = await handleHealth();
    } else {
      out = { status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not found" }) };
    }
    res.writeHead(out.status, out.headers);
    res.end(out.body);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: e.message }));
  }
}
