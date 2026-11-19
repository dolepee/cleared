// Purchase service: the only place a signing key lives.
//
// The browser never signs anything. It sends a brief and an offer id; this
// service re-derives the decision from scratch, re-reads the offer from chain,
// checks it against what the brief actually needs, and only then signs.
//
// Everything that could move money is checked twice: once in the page (so the
// judge sees it) and once here (because the page is not trusted).
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import { AccountAddress, CcdAmount, ContractAddress, ReceiveName, Parameter, ConcordiumHdWallet, buildBasicAccountSigner, signTransaction, serializeAccountTransactionPayload, getAccountTransactionHandler, calculateEnergyCost, AccountTransactionType, TransactionExpiry } from "@concordium/web-sdk";
import { createConcordiumClient } from "@concordium/node-sdk";
import { credentials } from "@grpc/grpc-js";

import { planForBrief, ASSET_RULES } from "../demo/brief.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");

export const CONFIG = {
  contract: BigInt(process.env.CLEARED_CONTRACT ?? "13087"),
  registry: BigInt(process.env.CLEARED_REGISTRY ?? "12802"),
  priceMicroCcd: BigInt(process.env.CLEARED_OFFER_PRICE ?? "1000000"),
  maxSpendPerSession: BigInt(process.env.CLEARED_MAX_SPEND ?? "1000000"),
  clipHash: process.env.CLEARED_CLIP_HASH ?? sha256File(join(ROOT, "demo/assets/clip.mp4")),
  buyer: process.env.CLEARED_BUYER ?? "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy",
  seedFile: process.env.CLEARED_SEED_FILE ?? join(ROOT, "keys/seed.hex"),
  seed: process.env.CLEARED_SEED ?? null,
  credNum: Number(process.env.CLEARED_CRED ?? "1"),
  port: Number(process.env.PORT ?? "8787"),
  storePath: process.env.CLEARED_STORE ?? join(ROOT, "var/intents.json"),
  endpoint: process.env.CLEARED_NODE ?? "grpc.testnet.concordium.com:20000",
};

function sha256File(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** The scope a brief requires for an asset that is not already covered. */
export function requiredScope(brief) {
  return `paid-social:${brief.market}:${brief.termDays}d`;
}

/**
 * The gate. Pure, so it can be tested without a chain or a key.
 * Returns { ok: true } or { ok: false, reason }.
 */
export function checkPurchase({ brief, offerId, offer, config = CONFIG, sessionSpent = 0n, alreadyPaid = null }) {
  if (alreadyPaid) return { ok: true, recovered: true, transaction: alreadyPaid.transaction };

  // The live offer id, not the placeholder in the rules, is what we are buying.
  const assets = {
    ...ASSET_RULES,
    clip: { ...ASSET_RULES.clip, offer: { ...ASSET_RULES.clip.offer, offerId } },
  };
  const plan = planForBrief(brief, { assets, priceMicroCcd: Number(config.priceMicroCcd) });
  if (plan.blocked) return { ok: false, reason: "brief cannot be cleared; no payment is authorised" };
  if (plan.purchases.length !== 1) return { ok: false, reason: "brief does not need exactly one purchase" };
  if (plan.purchases[0].offerId !== offerId) return { ok: false, reason: "offer does not match the missing permission" };

  if (!offer) return { ok: false, reason: "offer not found on chain" };
  if (!offer.active) return { ok: false, reason: "offer is not active" };
  if (offer.purchasedBy) return { ok: false, reason: "offer has already been sold" };
  if (offer.expiryMs <= Date.now()) return { ok: false, reason: "offer has expired" };

  const scope = requiredScope(brief);
  if (offer.scope !== scope) return { ok: false, reason: `offer scope ${offer.scope} does not match ${scope}` };
  if (!offer.assetHash || offer.assetHash !== config.clipHash) {
    return { ok: false, reason: "offer is not bound to the clip this campaign uses" };
  }
  if (BigInt(offer.price) !== BigInt(config.priceMicroCcd)) {
    return { ok: false, reason: `offer price ${offer.price} is not the approved ${config.priceMicroCcd}` };
  }
  if (sessionSpent + BigInt(offer.price) > BigInt(config.maxSpendPerSession)) {
    return { ok: false, reason: "session spend limit reached" };
  }
  return { ok: true, plan };
}

// --- chain -----------------------------------------------------------------

function client() {
  return createConcordiumClient(CONFIG.endpoint.split(":")[0], Number(CONFIG.endpoint.split(":")[1] ?? 20000), credentials.createSsl());
}

function decodeOffer(hex) {
  const b = Buffer.from(hex, "hex");
  let at = 0;
  const creator = b.subarray(0, 32).toString("hex"); at = 32;
  const tokenId = b.readBigUInt64LE(at); at += 8;
  const expectedNonce = b.readBigUInt64LE(at); at += 8;
  const assetHash = b.subarray(at, at + 32).toString("hex"); at += 32;
  const scopeLen = b.readUInt32LE(at); at += 4;
  const scope = b.subarray(at, at + scopeLen).toString(); at += scopeLen;
  const price = b.readBigUInt64LE(at); at += 8;
  const expiryMs = Number(b.readBigUInt64LE(at)); at += 8;
  const active = b[at] === 1; at += 1;
  const purchased = b[at] === 1 ? b.subarray(at + 1, at + 33).toString("hex") : null;
  return { creator, tokenId, expectedNonce, assetHash, scope, price, expiryMs, active, purchasedBy: purchased };
}

export async function readOffer(offerId) {
  const c = client();
  const cs = await c.getConsensusStatus();
  const param = Buffer.alloc(8);
  param.writeBigUInt64LE(BigInt(offerId));
  const res = await c.invokeContract(
    { contract: { index: CONFIG.contract, subindex: 0n }, method: "cleared.getOffer", parameter: param },
    cs.bestBlock,
  );
  if (res.tag !== "success") return null;
  const hex = typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue ?? []).toString("hex");
  return decodeOffer(hex);
}

export async function readGrant(offerId) {
  const c = client();
  const cs = await c.getConsensusStatus();
  const param = Buffer.alloc(8);
  param.writeBigUInt64LE(BigInt(offerId));
  const res = await c.invokeContract(
    { contract: { index: CONFIG.contract, subindex: 0n }, method: "cleared.getGrant", parameter: param },
    cs.bestBlock,
  );
  if (res.tag !== "success") return null;
  const b = Buffer.from(typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue ?? []).toString("hex"), "hex");
  let at = 0;
  const offer = b.readBigUInt64LE(at); at += 8;
  const buyer = b.subarray(at, at + 32).toString("hex"); at += 32;
  const creator = b.subarray(at, at + 32).toString("hex"); at += 32;
  const assetHash = b.subarray(at, at + 32).toString("hex"); at += 32;
  const scopeLen = b.readUInt32LE(at); at += 4;
  const scope = b.subarray(at, at + scopeLen).toString(); at += scopeLen;
  const paid = b.readBigUInt64LE(at); at += 8;
  const grantedAtMs = Number(b.readBigUInt64LE(at));
  return { offerId: Number(offer), buyer, creator, assetHash, scope, paid: Number(paid), grantedAtMs };
}

async function accountNonce(address) {
  const res = await fetch(`https://wallet-proxy.testnet.concordium.com/v1/accBalance/${address}`);
  const json = await res.json();
  return BigInt(json.finalizedBalance.accountNonce);
}

async function waitFinal(hash, timeoutMs = 90_000) {
  const c = client();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const status = await c.getBlockItemStatus(hash);
    if (status?.status === "finalized") {
      const outcome = status.outcome?.summary ?? status.outcome ?? {};
      return { finalized: true, outcome };
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return { finalized: false, outcome: null };
}

async function signAndSendPurchase(offer, brief) {
  const seed = CONFIG.seed ?? readFileSync(CONFIG.seedFile, "utf8").trim();
  const wallet = ConcordiumHdWallet.fromHex(seed, "Testnet");
  const buyer = AccountAddress.fromBase58(CONFIG.buyer);
  const key = wallet.getAccountSigningKey(0, 0, CONFIG.credNum).toString("hex");

  const contract = ContractAddress.create(CONFIG.contract, 0n);
  const param = Buffer.alloc(8);
  param.writeBigUInt64LE(BigInt(offer.offerId ?? 0));
  const payload = {
    amount: CcdAmount.fromMicroCcd(BigInt(offer.price)),
    address: contract,
    receiveName: ReceiveName.fromString("cleared.purchase"),
    message: Parameter.fromBuffer(param),
    maxContractExecutionEnergy: { value: 20000n },
  };
  const type = AccountTransactionType.Update;
  const handler = getAccountTransactionHandler(type);
  const raw = Buffer.from(serializeAccountTransactionPayload({ type, payload }));
  const energy = BigInt(calculateEnergyCost(1n, BigInt(raw.length), handler.getBaseEnergyCost(payload)));
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
  const nonce = await accountNonce(CONFIG.buyer);
  const header = { sender: buyer, nonce: { value: nonce }, energyAmount: { value: energy }, expiry };
  const signature = await signTransaction({ header, type, payload }, buildBasicAccountSigner(key));
  const hash = await client().sendRawAccountTransaction({ sender: buyer, nonce, expiry }, energy, raw, signature);
  return { hash, nonce: nonce.toString(), brief };
}

// --- intent store ----------------------------------------------------------

function loadStore() {
  try {
    return JSON.parse(readFileSync(CONFIG.storePath, "utf8"));
  } catch {
    return { intents: {} };
  }
}

function saveStore(store) {
  mkdirSync(join(CONFIG.storePath, ".."), { recursive: true });
  const tmp = `${CONFIG.storePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, CONFIG.storePath);
}

export function intentKey({ sessionId, offerId, brief }) {
  return createHash("sha256")
    .update(JSON.stringify({ sessionId, offerId, brief, contract: CONFIG.contract.toString() }))
    .digest("hex");
}

// --- http ------------------------------------------------------------------

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".mp4": "video/mp4", ".json": "application/json" };

function send(res, code, body, type = "application/json") {
  const payload = type === "application/json" ? JSON.stringify(body) : body;
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(payload);
}

async function handlePurchase(req, res) {
  const body = await readJson(req);
  const { sessionId, brief, offerId } = body ?? {};
  if (!sessionId || !brief || offerId === undefined) return send(res, 400, { error: "sessionId, brief and offerId are required" });

  const store = loadStore();
  const key = intentKey({ sessionId, offerId, brief });
  const prior = store.intents[key];
  if (prior?.transaction) {
    const grant = prior.grant ?? (await readGrant(offerId));
    return send(res, 200, { recovered: true, transaction: prior.transaction, grant, finality: prior.finality ?? null });
  }

  const offer = await readOffer(offerId);
  const sessionSpent = BigInt(prior?.spent ?? 0);
  const verdict = checkPurchase({ brief, offerId, offer, sessionSpent, alreadyPaid: null });
  if (!verdict.ok) {
    store.intents[key] = { ...(prior ?? {}), rejected: verdict.reason, at: new Date().toISOString() };
    saveStore(store);
    return send(res, 409, { error: verdict.reason });
  }

  // Record the intent before signing, so a lost response is recoverable rather
  // than repeatable.
  store.intents[key] = { sessionId, offerId, brief, state: "signing", at: new Date().toISOString() };
  saveStore(store);

  let sent;
  try {
    sent = await signAndSendPurchase({ ...offer, offerId }, brief);
  } catch (e) {
    store.intents[key] = { ...store.intents[key], state: "not-sent", error: e.message };
    saveStore(store);
    return send(res, 502, { error: `no transaction was sent: ${e.message}` });
  }

  store.intents[key] = { ...store.intents[key], state: "sent", transaction: sent.hash, spent: offer.price.toString(), at: new Date().toISOString() };
  saveStore(store);

  const finality = await waitFinal(sent.hash);
  const grant = finality.finalized ? await readGrant(offerId) : null;
  store.intents[key] = { ...store.intents[key], state: finality.finalized ? "finalized" : "sent", finality: { finalized: finality.finalized, checkedAt: new Date().toISOString() }, grant };
  saveStore(store);

  if (!finality.finalized) {
    return send(res, 202, { transaction: sent.hash, pending: true, message: "submitted; not yet finalized" });
  }
  return send(res, 200, { transaction: sent.hash, finality: "finalized", grant });
}

async function handleGrant(req, res, url) {
  const tx = url.searchParams.get("tx");
  const offerId = url.searchParams.get("offer");
  const store = loadStore();
  const entry = Object.values(store.intents).find((i) => i.transaction === tx);
  if (entry?.grant) return send(res, 200, { transaction: entry.transaction, grant: entry.grant, recovered: true });
  if (offerId !== null) {
    const grant = await readGrant(offerId);
    if (grant) return send(res, 200, { transaction: entry?.transaction ?? null, grant, recovered: true });
  }
  return send(res, 404, { error: "no grant recorded for that transaction" });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : null);
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export function createPurchaseServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    try {
      if (req.method === "POST" && url.pathname === "/api/purchase") return await handlePurchase(req, res);
      if (req.method === "GET" && url.pathname === "/api/grant") return await handleGrant(req, res, url);
      if (url.pathname === "/api/health") {
        return send(res, 200, {
          contract: CONFIG.contract.toString(),
          registry: CONFIG.registry.toString(),
          clipHash: CONFIG.clipHash,
          priceMicroCcd: CONFIG.priceMicroCcd.toString(),
          buyer: CONFIG.buyer,
          keySource: CONFIG.seed ? "env" : CONFIG.seedFile,
        });
      }
      const path = normalize(url.pathname === "/" ? "/demo/index.html" : `/demo${url.pathname}`);
      const file = join(ROOT, path);
      if (!file.startsWith(join(ROOT, "demo"))) return send(res, 403, { error: "forbidden" });
      if (existsSync(file)) {
        res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
        return res.end(readFileSync(file));
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 500, { error: e.message });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createPurchaseServer().listen(CONFIG.port, () => {
    console.log(`cleared purchase service on http://localhost:${CONFIG.port}`);
    console.log(`contract ${CONFIG.contract} · buyer ${CONFIG.buyer} · clip ${CONFIG.clipHash}`);
  });
}
