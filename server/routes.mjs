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

export async function issueSession(store, { ip = "unknown", now = Date.now() } = {}) {
  // Session issuance is budgeted and rate-limited, not free: a fresh session
  // must not reset the service's overall ability to spend.
  const bucket = Math.floor(now / 3_600_000);
  const key = `issuance:${ip}:${bucket}`;
  const issued = Number((await store.get(key))?.count ?? 0);
  if (issued >= CONFIG.sessionsPerHour) return json(429, { error: "too many sessions from this client; try again later" });
  await store.set(key, { count: issued + 1, at: new Date(now).toISOString() });

  const global = (await store.get("global:spend")) ?? { spentMicroCcd: "0" };
  if (BigInt(global.spentMicroCcd ?? 0) + BigInt(CONFIG.maxSpendPerSession) > BigInt(CONFIG.globalCapMicroCcd)) {
    return json(429, { error: "this service has reached its testnet budget; no new sessions" });
  }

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
  // Serialise the whole session, not just the intent: two different offers in
  // one session must not both pass the spend check on a stale snapshot.
  const sessionKey = `session:${session.id}`;
  return withKeyLock(sessionKey, () => withKeyLock(key, () => purchaseLocked(store, deps, { sessionId: session.id, key, brief, offerId })));
}

// Session accounting only: the global budget is reserved before signing.
function attemptExpired(intent, now = Date.now()) {
  if (!intent?.expiry) return false;
  const until = Number(String(intent.expiry));
  if (!Number.isFinite(until)) return false;
  // Expiry may be stored in ms; if it looks like seconds, scale it.
  const ms = until < 1e12 ? until * 1000 : until;
  return ms <= now;
}

async function releaseBudget(store, price) {
  await withKeyLock("global:budget", async () => {
    const global = (await store.get("global:spend")) ?? { spentMicroCcd: "0" };
    const remaining = BigInt(global.spentMicroCcd ?? 0) - BigInt(price);
    await store.set("global:spend", { spentMicroCcd: String(remaining > 0n ? remaining : 0n) });
  });
}

// Session accounting only: the global budget is reserved before signing.
async function accountFinalized(store, session, { offerId, price, transaction }) {
  if (!transaction) return session;
  const fresh = (await store.getSession(session.id)) ?? session;
  const already = (fresh.purchases ?? []).some((p) => p.transaction === transaction);
  if (already) return fresh;
  const updated = {
    ...fresh,
    spent: Number(fresh.spent ?? 0) + Number(price),
    purchases: [...(fresh.purchases ?? []), { offerId, transaction }],
  };
  await store.setSession(fresh.id, updated);
  return updated;
}

async function purchaseLocked(store, deps, { sessionId, key, brief, offerId }) {
  // Re-read inside the lock: the snapshot taken before queueing may already be
  // stale, and the spend check must see the latest one.
  const session = await store.getSession(sessionId);
  if (!session || !sessionIsUsable(session)) return json(401, { error: "session expired; start a new one" });

  // Duplicate requests, including ones racing each other, land on one intent.
  let existing = await store.get(key);
  if (existing?.state === "finalized" && deps.grantIsOurs(existing.grant, { offerId, config: { ...CONFIG, clipHash: deps.clipHash } })) {
    await accountFinalized(store, session, { offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd, transaction: existing.transaction });
    return json(200, { recovered: true, transaction: existing.transaction, finality: "finalized", grant: existing.grant });
  }
  if (existing?.state === "signed" && !existing.transaction) {
    // Survived the write of the signed identity but not the write of the hash:
    // the outcome is unknown, so reconcile it. It is not pending for ever.
    const result = await deps.reconcileUnknown({ store, key, offerId, price: CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await accountFinalized(store, session, { offerId, price: CONFIG.priceMicroCcd, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "no transaction hash was recorded; the outcome is being reconciled and nothing new will be sent" });
  }
  if (existing?.state === "sent" || existing?.state === "pending") {
    const result = existing.transaction ? await deps.finalizeIntent({ store, key, offerId }) : { state: "pending" };
    if (result.state === "finalized") {
      await accountFinalized(store, session, { offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
    }
    if (result.state === "rejected") return json(409, { error: "the purchase transaction was rejected", transaction: result.transaction, reject: result.reject });
    return json(202, { pending: true, transaction: existing.transaction ?? null, message: "submitted; not finalized yet" });
  }
  if (existing?.state === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await accountFinalized(store, session, { offerId, price: CONFIG.priceMicroCcd, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "a transaction was signed and its fate is being reconciled; nothing new will be sent" });
  }
  if (existing?.state === "not-landed") {
    // Keep looking: an accepted transaction can finalize later. Never re-sign
    // while it still could land; only release it once its signed expiry is past.
    const result = await deps.reconcileUnknown({ store, key, offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await accountFinalized(store, session, { offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    if (!attemptExpired(existing)) {
      return json(409, { error: "a previous attempt may still be in flight; not buying again", state: result.state });
    }
    // The signed transaction can no longer land, so its budget is released and a
    // fresh attempt is allowed.
    if (!existing.released) {
      await releaseBudget(store, existing.priceMicroCcd ?? CONFIG.priceMicroCcd);
      await store.set(key, { ...existing, state: "expired-attempt", released: true, at: new Date().toISOString() });
    }
    existing = null;
  }
  if (existing?.state === "finalized-unlinked" || existing?.state === "consumed-no-grant") {
    // Re-read the chain: an unlinked state can be a transient read, not a verdict.
    if (existing.transaction && existing.offerId !== undefined) {
      const retry = await deps.finalizeIntent({ store, key, offerId: existing.offerId });
      if (retry.state === "finalized") {
        await accountFinalized(store, session, { offerId: existing.offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd, transaction: retry.transaction });
        return json(200, { transaction: retry.transaction, finality: "finalized", grant: retry.grant, reconciled: true });
      }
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

  // Reserve the global budget under a global lock: two sessions must not both
  // pass on the last remaining headroom of the same snapshot.
  const reserved = await withKeyLock("global:budget", async () => {
    const global = (await store.get("global:spend")) ?? { spentMicroCcd: "0" };
    if (BigInt(global.spentMicroCcd ?? 0) + BigInt(offer.price) > BigInt(CONFIG.globalCapMicroCcd)) return false;
    await store.set("global:spend", { spentMicroCcd: String(BigInt(global.spentMicroCcd ?? 0) + BigInt(offer.price)) });
    return true;
  });
  if (!reserved) return json(429, { error: "this service has reached its testnet budget" });

  const intent = {
    sessionId: session.id, offerId, brief, scope: verdict.scope,
    priceMicroCcd: String(offer.price), clipHash: CONFIG.clipHash,
    state: "signing", at: new Date().toISOString(),
  };
  await store.set(key, intent);

  session.attempts = (session.attempts ?? 0) + 1;
  await store.setSession(session.id, session);

  let submitted;
  try {
    submitted = await deps.submitPurchase({ store, key, intent, offerId, price: offer.price });
  } catch (e) {
    // Definitively pre-broadcast: give the reservation back so transient failures
    // cannot quietly exhaust the service's budget.
    await releaseBudget(store, offer.price);
    return json(502, { error: `no transaction was sent: ${e.message}` });
  }
  if (submitted.outcome === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: offer.price });
    if (result.state === "finalized") {
      await accountFinalized(store, session, { offerId, price: offer.price, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "broadcast reply was lost; reconciling without sending another payment" });
  }

  const result = await deps.finalizeIntent({ store, key, offerId });
  if (result.state === "finalized") {
    // Only a licence actually bought counts against the spend cap, and it is
    // charged once per transaction however many times it is observed.
    await accountFinalized(store, session, { offerId, price: offer.price, transaction: result.transaction });
    return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
  }
  if (result.state === "rejected") {
    // No licence was bought, so give the reserved budget back. Gas is burnt, but
    // the budget guards licences, not fees.
    await releaseBudget(store, offer.price);
    return json(409, { error: "the purchase transaction was rejected; the licence was not bought", transaction: result.transaction, reject: result.reject });
  }
  return json(202, { pending: true, transaction: submitted.transaction, message: "submitted; not finalized yet" });
}

export async function handleGrant(store, { tx, offerId, sessionId }, deps = DEPS) {
  if (!tx) return json(400, { error: "tx is required" });
  // The intent knows which session authorised it; a polling tab may hold a
  // different cookie, so never charge the caller's session instead.
  let session = null;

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
      session = entry.sessionId ? await store.getSession(entry.sessionId) : null;
      if (session) {
        await accountFinalized(store, session, {
          offerId: entry.offerId,
          price: entry.priceMicroCcd ?? CONFIG.priceMicroCcd,
          transaction: result.transaction,
        });
      }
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
