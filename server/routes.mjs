// HTTP routes shared by the local server and the deployed preview.
import { randomBytes } from "node:crypto";
import {
  CONFIG, checkPurchase, readOffer, readGrant, grantIsOurs,
  newSessionId, sessionIsUsable, sessionAllows, submitPurchase, finalizeIntent,
  reconcileUnknown, intentKey,
} from "./core.mjs";

/** Chain and signing dependencies, injectable so the state machine is testable. */
export const DEPS = {
  clipHash: CONFIG.clipHash,
  checkPurchase,
  readOffer,
  readGrant,
  submitPurchase,
  finalizeIntent,
  reconcileUnknown,
  grantIsOurs,
  sessionAllows,
  now: () => Date.now(),
};

export const BUYER_SESSION_COOKIE = "cleared_session";

function json(status, body, headers = {}) {
  return { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers }, body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) };
}

export async function issueSession(store) {
  const id = newSessionId();
  const session = { id, createdAt: Date.now(), capMicroCcd: Number(CONFIG.maxSpendPerSession), spent: 0, purchases: [] };
  await store.setSession(id, session);
  return json(200, { sessionId: id, capMicroCcd: session.capMicroCcd, contract: CONFIG.contract.toString(), priceMicroCcd: String(CONFIG.priceMicroCcd) }, {
    "set-cookie": `${BUYER_SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=21600`,
  });
}

async function loadSession(store, id) {
  if (!id) return null;
  const session = await store.getSession(id);
  if (!sessionIsUsable(session)) return null;
  return session;
}

const locks = new Map();
async function withKeyLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export async function handlePurchase(store, { sessionId, brief, offerId }, deps = DEPS) {
  if (!brief || offerId === undefined || offerId === null) return json(400, { error: "brief and offerId are required" });

  const session = await loadSession(store, sessionId);
  if (!session) return json(401, { error: "no valid session; start one with POST /api/session" }, { "set-cookie": `${BUYER_SESSION_COOKIE}=; Path=/; Max-Age=0` });

  const key = intentKey({ sessionId: session.id, offerId, brief });
  // One intent per key, even when two requests arrive together: the second
  // waits and then finds the first one's transaction.
  return withKeyLock(key, () => purchaseLocked(store, deps, { session, key, brief, offerId }));
}

async function purchaseLocked(store, deps, { session, key, brief, offerId }) {

  // Duplicate requests, including ones racing each other, land on one intent.
  const existing = await store.get(key);
  if (existing?.state === "finalized" && deps.grantIsOurs(existing.grant, { offerId, config: { ...CONFIG, clipHash: deps.clipHash } })) {
    return json(200, { recovered: true, transaction: existing.transaction, finality: "finalized", grant: existing.grant });
  }
  if (existing?.state === "sent" || existing?.state === "pending" || existing?.state === "signed") {
    const result = existing.transaction ? await deps.finalizeIntent({ store, key, offerId }) : { state: "pending" };
    if (result.state === "finalized") return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
    if (result.state === "rejected") return json(409, { error: "the purchase transaction was rejected", transaction: result.transaction, reject: result.reject });
    return json(202, { pending: true, transaction: existing.transaction ?? null, message: "submitted; not finalized yet" });
  }
  if (existing?.state === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "a transaction was signed and its fate is being reconciled; nothing new will be sent" });
  }
  if (existing?.state === "finalized-unlinked" || existing?.state === "consumed-no-grant") {
    // Re-read the chain: an unlinked state can be a transient read, not a verdict.
    if (existing.transaction && existing.offerId !== undefined) {
      const retry = await deps.finalizeIntent({ store, key, offerId: existing.offerId });
      if (retry.state === "finalized") return json(200, { transaction: retry.transaction, finality: "finalized", grant: retry.grant, reconciled: true });
    }
    return json(409, { error: "a previous attempt finalized but no matching grant exists; not buying again", state: existing.state });
  }

  const offer = await deps.readOffer(offerId);
  const verdict = deps.checkPurchase({ brief, offerId, offer, clipHash: deps.clipHash });
  if (!verdict.ok) {
    if (!existing) await store.set(key, { sessionId: session.id, offerId, brief, state: "rejected-request", reason: verdict.reason, at: new Date().toISOString() });
    return json(409, { error: verdict.reason });
  }
  if ((session.attempts ?? 0) >= 3) return json(429, { error: "session attempt limit reached" });
  if (!deps.sessionAllows(session, offer.price)) return json(429, { error: "session spend limit reached" });

  const intent = {
    sessionId: session.id, offerId, brief, scope: verdict.scope,
    priceMicroCcd: String(offer.price), clipHash: CONFIG.clipHash,
    state: "signing", at: new Date().toISOString(),
  };
  await store.set(key, intent);

  session.attempts = (session.attempts ?? 0) + 1;
  await store.setSession(session.id, session);

  const submitted = await deps.submitPurchase({ store, key, intent, offerId, price: offer.price });
  if (submitted.outcome === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: offer.price });
    if (result.state === "finalized") {
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "broadcast reply was lost; reconciling without sending another payment" });
  }

  const result = await deps.finalizeIntent({ store, key, offerId });
  if (result.state === "finalized") {
    // Only a licence actually bought counts against the spend cap.
    session.spent = Number(session.spent ?? 0) + Number(offer.price);
    session.purchases = [...(session.purchases ?? []), { offerId, transaction: submitted.transaction }];
    await store.setSession(session.id, session);
    return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
  }
  if (result.state === "rejected") {
    return json(409, { error: "the purchase transaction was rejected; the licence was not bought", transaction: result.transaction, reject: result.reject });
  }
  return json(202, { pending: true, transaction: submitted.transaction, message: "submitted; not finalized yet" });
}

export async function handleGrant(store, { tx, offerId, sessionId }, deps = DEPS) {
  if (!tx) return json(400, { error: "tx is required" });

  let entry = null;
  let key = null;
  if (tx) {
    const found = await store.findByTransaction(tx);
    entry = found?.value ?? null;
    key = found?.key ?? null;
  }
  if (!entry) return json(404, { error: "no intent recorded for that transaction" });

  if (entry.state === "rejected" || entry.state === "finalized-reject") {
    return json(409, { error: "that transaction was rejected; nothing was bought", transaction: tx });
  }
  if (entry.state === "sent" || entry.state === "pending" || entry.state === "signed" || entry.state === "finalized-unlinked") {
    const result = await deps.finalizeIntent({ store, key, offerId: entry.offerId });
    if (result.state === "finalized") {
      return json(200, { transaction: tx, finality: "finalized", grant: result.grant });
    }
    if (result.state === "rejected") return json(409, { error: "that transaction was rejected; nothing was bought", transaction: tx, reject: result.reject });
    return json(202, { pending: true, transaction: tx });
  }
  if (entry.state !== "finalized" || !deps.grantIsOurs(entry.grant, { offerId: entry.offerId, config: { ...CONFIG, clipHash: deps.clipHash } })) {
    return json(409, { error: "that transaction is not a finalized purchase of this offer by this buyer", state: entry.state });
  }
  if (offerId !== undefined && offerId !== null && Number(offerId) !== Number(entry.offerId)) {
    return json(409, { error: "that transaction bought a different offer" });
  }
  return json(200, { transaction: tx, finality: "finalized", grant: entry.grant, recovered: true });
}

export async function handleHealth() {
  return json(200, {
    contract: CONFIG.contract.toString(),
    registry: CONFIG.registry.toString(),
    clipHash: CONFIG.clipHash,
    priceMicroCcd: String(CONFIG.priceMicroCcd),
    buyer: CONFIG.buyer,
    maxSpendPerSession: String(CONFIG.maxSpendPerSession),
    signer: "server-side, bounded per session",
  });
}
