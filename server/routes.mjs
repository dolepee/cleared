// HTTP routes shared by the local server and the deployed preview.
import { randomBytes } from "node:crypto";
import { reserve, commit, release, countIssuance, Refused } from "./budget.mjs";
import {
  CONFIG, checkPurchase, readOffer, readGrant, grantIsOurs, readWalletNonce,
  newSessionId, sessionIsUsable, sessionAllows, submitPurchase, finalizeIntent, sameToken,
  reconcileUnknown, intentKey, intentAddress, UncertainOutcome,
} from "./core.mjs";

/** Chain and signing dependencies, injectable so the state machine is testable. */
export const DEPS = {
  readOffer,
  readWalletNonce,
  clipHash: CONFIG.clipHash,
  checkPurchase,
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

/**
 * Read a wallet nonce without ever throwing. The real reader already refuses
 * instead of throwing, but an injected or future dependency must not turn one
 * unavailable registry into a 500 that aborts a whole pool operation.
 */
async function readNonce(deps, tokenId) {
  try {
    return (await deps.readWalletNonce(tokenId)) ?? { ok: false, reason: "no nonce response" };
  } catch (e) {
    return { ok: false, reason: e?.message ?? String(e) };
  }
}

export async function issueSession(store, { ip = "unknown", now = Date.now(), sessionId = null } = {}) {
  // A browser that already holds a server-issued session keeps it: the intent a
  // purchase is recorded under is keyed by that session, so replacing the cookie
  // on reload would strand a payment that is still being reconciled.
  if (sessionId) {
    const existing = await store.getSession(sessionId);
    if (sessionIsUsable(existing, now)) {
      return json(200, {
        sessionId: existing.id, capMicroCcd: existing.capMicroCcd, resumed: true,
        contract: CONFIG.contract.toString(), priceMicroCcd: String(CONFIG.priceMicroCcd),
      }, {
        "set-cookie": `${BUYER_SESSION_COOKIE}=${existing.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=21600`,
      });
    }
  }

  // Session issuance is budgeted and rate-limited, not free: a fresh session
  // must not reset the service's overall ability to spend.
  const bucket = Math.floor(now / 3_600_000);
  const counted = await countIssuance(store, { ip, bucket, limit: CONFIG.sessionsPerHour });
  if (!counted.ok) return json(429, { error: counted.reason });

  const global = (await store.get("global:budget")) ?? { spentMicroCcd: 0, reservedMicroCcd: 0 };
  const committedSpend = BigInt(global.spentMicroCcd ?? 0) + BigInt(global.reservedMicroCcd ?? 0);
  if (committedSpend + BigInt(CONFIG.maxSpendPerSession) > BigInt(CONFIG.globalCapMicroCcd)) {
    return json(429, { error: "this service has reached its testnet budget; no new sessions" });
  }

  const id = newSessionId();
  const session = {
    id, createdAt: now, capMicroCcd: Number(CONFIG.maxSpendPerSession),
    spentMicroCcd: 0, reservedMicroCcd: 0, reservations: {}, purchases: [],
  };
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

// A claim on an intent is only a claim: if the process dies before it records a
// signed identity, the claim goes stale and the purchase may proceed again.
const CLAIM_TTL_MS = 120_000;
const RECLAIMABLE = new Set(["rejected", "rejected-request", "expired-attempt"]);

/** The offer this session currently holds a claim on, if any. */
async function claimHeldOffer(store, sessionId, hint = null) {
  if (hint !== undefined && hint !== null && (await store.get(`offer-claim:${hint}`))?.sessionId === sessionId) {
    return Number(hint);
  }
  return null;
}

const claimExpired = (doc, now = Date.now()) => {
  if (doc?.state !== "signing") return false;
  const at = Date.parse(doc.at ?? "");
  return !Number.isFinite(at) || now - at > CLAIM_TTL_MS;
};

// Only a claim that recorded no signed identity may be taken again: once an
// identity exists, the bytes may be with the node and must be reconciled.
const claimRetakable = (doc, now = Date.now()) => claimExpired(doc, now) && !doc.nonce;

async function purchaseLocked(store, deps, { sessionId, key, brief, offerId }) {
  // Re-read inside the lock: the snapshot taken before queueing may already be
  // stale, and the spend check must see the latest one.
  const session = await store.getSession(sessionId);
  if (!session || !sessionIsUsable(session)) return json(401, { error: "session expired; start a new one" });

  // Serialise the whole session, not just the intent: two different offers in
  // one session must not both pass the spend check on a stale snapshot.
  // Duplicate requests, including ones racing each other, land on one intent.
  let existing = await store.get(key);

  if (existing?.state === "signing") {
    // Only the request holding this claim may sign. A claim that has expired
    // without recording an identity is not a transaction and can be retaken.
    if (!claimExpired(existing)) {
      return json(202, { pending: true, state: "signing", message: "this purchase is already being submitted; nothing new will be sent" });
    }
    if (existing.nonce) {
      // Identity was written before broadcast: the outcome is unknown, and the
      // branch below reconciles it rather than signing again.
      await store.set(key, { ...existing, state: "unknown", at: new Date().toISOString() });
      existing = await store.get(key);
    }
  }

  if (existing?.state === "finalized" && deps.grantIsOurs(existing.grant, { offerId, config: { ...CONFIG, clipHash: deps.clipHash } })) {
    await commit(store, { sessionId: existing.sessionId ?? session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId, transaction: existing.transaction });
    return json(200, { recovered: true, transaction: existing.transaction, finality: "finalized", grant: existing.grant });
  }
  if (existing?.state === "signed" && !existing.transaction) {
    // Survived the write of the signed identity but not the write of the hash:
    // the outcome is unknown, so reconcile it. It is not pending for ever.
    const result = await deps.reconcileUnknown({ store, key, offerId, price: CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await commit(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "no transaction hash was recorded; the outcome is being reconciled and nothing new will be sent" });
  }
  if (existing?.state === "sent" || existing?.state === "pending") {
    const result = existing.transaction ? await deps.finalizeIntent({ store, key, offerId }) : { state: "pending" };
    if (result.state === "finalized") {
      await commit(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
    }
    if (result.state === "rejected") {
      // Rejection is definitive: no licence was bought, so the held budget goes
      // back exactly once, keyed by this intent, whichever path learned of it.
      await release(store, {
        sessionId: existing.sessionId ?? session.id, intentKey: key,
        price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd),
      });
      return json(409, { error: "the purchase transaction was rejected", transaction: result.transaction, reject: result.reject });
    }
    return json(202, { pending: true, transaction: existing.transaction ?? null, message: "submitted; not finalized yet" });
  }
  if (existing?.state === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await commit(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "a transaction was signed and its fate is being reconciled; nothing new will be sent" });
  }
  if (existing?.state === "not-landed") {
    // Keep looking: an accepted transaction can finalize later. Never re-sign
    // while it still could land; only release it once its signed expiry is past.
    const result = await deps.reconcileUnknown({ store, key, offerId, price: existing.priceMicroCcd ?? CONFIG.priceMicroCcd });
    if (result.state === "finalized") {
      await commit(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    if (!attemptExpired(existing)) {
      return json(409, { error: "a previous attempt may still be in flight; not buying again", state: result.state });
    }
    // The signed transaction can no longer land, so its budget is released and a
    // fresh attempt is allowed.
    if (!existing.released) {
      await release(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd) });
      await store.set(key, { ...existing, state: "expired-attempt", released: true, at: new Date().toISOString() });
    }
    existing = null;
  }
  if (existing?.state === "finalized-unlinked" || existing?.state === "consumed-no-grant") {
    // Re-read the chain: an unlinked state can be a transient read, not a verdict.
    if (existing.transaction && existing.offerId !== undefined) {
      const retry = await deps.finalizeIntent({ store, key, offerId: existing.offerId });
      if (retry.state === "finalized") {
        await commit(store, { sessionId: session.id, intentKey: key, price: Number(existing.priceMicroCcd ?? CONFIG.priceMicroCcd), offerId: existing.offerId, transaction: retry.transaction });
        return json(200, { transaction: retry.transaction, finality: "finalized", grant: retry.grant, reconciled: true });
      }
    }
    return json(409, { error: "a previous attempt finalized but no matching grant exists; not buying again", state: existing.state });
  }

  // The claim is the only authority for an allocation; `session.offerId` is a
  // cache the page reads, not a grant. A cached copy can outlive the claim that
  // justified it (a failed write, an abandoned allocation recovered elsewhere),
  // and honouring it would let two sessions be handed the same one-offer purchase.
  const offerClaim = await store.get(`offer-claim:${offerId}`);
  if (!offerClaim || offerClaim.sessionId !== sessionId) {
    return json(409, {
      error: "this session was allocated a different offer",
      allocatedOfferId: await claimHeldOffer(store, sessionId, session.offerId),
    });
  }

  const offer = await deps.readOffer(offerId);
  const verdict = deps.checkPurchase({ brief, offerId, offer, clipHash: deps.clipHash });

  // Refuse a stale pin here too: allocation already filters, but a stale offer
  // must never reach signing even if it got this far.
  if (verdict.ok && offer) {
    const live = await readNonce(deps, offer.tokenId);
    if (!live.ok) return json(409, { error: `cannot confirm the wallet nonce: ${live.reason}` });
    if (BigInt(live.nonce) !== BigInt(offer.expectedNonce)) {
      return json(409, {
        error: `offer is pinned to a stale wallet nonce: offer ${offer.expectedNonce}, registry ${live.nonce}`,
      });
    }
  }

  if (!verdict.ok) {
    if (!existing) await store.set(key, { sessionId: session.id, offerId, brief, state: "rejected-request", reason: verdict.reason, at: new Date().toISOString() });
    return json(409, { error: verdict.reason });
  }
  // Attempts are counted atomically too: the cap must hold across instances.
  const attempts = await store.update(`session:${session.id}`, (doc) => {
    if (!doc) return undefined;
    const used = Number(doc.attempts ?? 0);
    if (used >= 3) throw new Refused("session attempt limit reached");
    return { ...doc, attempts: used + 1 };
  }).catch((e) => { if (e instanceof Refused) return { ok: false, reason: e.reason }; throw e; });
  if (attempts?.ok === false) return json(429, { error: attempts.reason });

  // Hold the price against both caps before anything is signed. The reservation
  // is keyed by intent, so a retry of this intent finds it already held.
  const reservation = await reserve(store, { sessionId: session.id, intentKey: key, price: Number(offer.price), offerId, globalCap: Number(CONFIG.globalCapMicroCcd) });
  if (!reservation.ok) return json(429, { error: reservation.reason });

  const intent = {
    sessionId: session.id, offerId, brief, scope: verdict.scope,
    priceMicroCcd: String(offer.price), clipHash: CONFIG.clipHash,
    state: "signing", at: new Date().toISOString(),
  };
  await store.set(intentAddress({ sessionId: session.id, offerId }), {
    key, offerId: Number(offerId), sessionId: session.id, brief, at: intent.at,
  });

  // Take the intent before signing. Two instances can both reach this point on
  // a duplicate; only the one that wins the claim may put bytes on the chain.
  const claim = await store.update(key, (doc) => {
    if (!doc) return intent;
    if (RECLAIMABLE.has(doc.state)) return intent;
    if (claimRetakable(doc)) return intent;
    return undefined;
  });
  if (!claim?.ok) {
    const current = claim?.value ?? (await store.get(key));
    if (current?.state === "signing") {
      return json(202, { pending: true, state: "signing", message: "this purchase is already being submitted; nothing new will be sent" });
    }
    return json(409, { error: "this purchase is already in progress; nothing new will be sent", state: current?.state ?? null });
  }

  let submitted;
  try {
    submitted = await deps.submitPurchase({ store, key, intent, offerId, price: offer.price });
  } catch (e) {
    if (e instanceof UncertainOutcome) {
      // The bytes may already be with the node; only our record of them failed.
      // Keep the reservation held and let the stored signed identity reconcile
      // on its own nonce and expiry. Never re-sign and never say "not sent".
      return json(202, {
        pending: true, transaction: e.transaction ?? null, outcome: "uncertain",
        message: "the purchase was submitted but its record could not be saved; the outcome is being reconciled and nothing new will be sent",
      });
    }
    // Definitively pre-broadcast: nothing was signed or sent, so release.
    await release(store, { sessionId: session.id, intentKey: key, price: Number(offer.price) });
    return json(502, { error: `no transaction was sent: ${e.message}` });
  }
  if (submitted.outcome === "unknown") {
    const result = await deps.reconcileUnknown({ store, key, offerId, price: offer.price });
    if (result.state === "finalized") {
      await commit(store, { sessionId: session.id, intentKey: key, price: Number(offer.price), offerId, transaction: result.transaction });
      return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant, reconciled: true });
    }
    return json(202, { pending: true, state: result.state, message: "broadcast reply was lost; reconciling without sending another payment" });
  }

  const result = await deps.finalizeIntent({ store, key, offerId });
  if (result.state === "finalized") {
    // The reservation becomes spend exactly once, keyed by intent.
    await commit(store, { sessionId: session.id, intentKey: key, price: Number(offer.price), offerId, transaction: result.transaction });
    return json(200, { transaction: result.transaction, finality: "finalized", grant: result.grant });
  }
  if (result.state === "rejected") {
    // No licence was bought, so give the reservation back. Gas is burnt, but the
    // budget guards licences, not fees.
    await release(store, { sessionId: session.id, intentKey: key, price: Number(offer.price) });
    return json(409, { error: "the purchase transaction was rejected; the licence was not bought", transaction: result.transaction, reject: result.reject });
  }
  return json(202, { pending: true, transaction: submitted.transaction, message: "submitted; not finalized yet" });
}

/**
 * One place that turns an intent into an answer: finality commits the price to
 * the intent's own session exactly once, rejection releases it exactly once.
 */
async function settleGrant(store, deps, { entry, key, sessionId, tx, knownHash = null }) {
  const price = Number(entry.priceMicroCcd ?? CONFIG.priceMicroCcd);

  // A hash that this intent's own marker names is the exact accepted
  // transaction, even when the fuller record never got it. Adopt it: reading
  // finality from the hash tells a rejection from a purchase, whereas the
  // account-nonce scan can only report that something was consumed.
  if (!entry.transaction && knownHash) {
    const patched = {
      ...entry,
      transaction: knownHash,
      state: entry.state === "signed" ? "sent" : entry.state,
      at: new Date().toISOString(),
    };
    try {
      await store.set(key, patched);
    } catch {
      // In-flight copy still carries the hash for this answer.
    }
    entry = patched;
  }

  // Only a hash this intent's own records name is trusted. A caller can put any
  // `tx` on the query string, so an unverified one is never persisted or used to
  // decide finality; without a proven hash the intent is reconciled instead.
  const known = entry.transaction ?? knownHash ?? null;
  const hashless = !known;
  const reconcilable = hashless && (entry.state === "signed" || entry.state === "unknown" || entry.state === "not-landed");

  const result = reconcilable
    ? await deps.reconcileUnknown({ store, key, offerId: entry.offerId, price })
    : known
      ? await deps.finalizeIntent({ store, key, offerId: entry.offerId, transaction: known })
      : { state: entry.state };

  // A reconciliation can discover the hash that was lost; a hash finalization
  // returns the one it was given.
  const transaction = result.transaction ?? known;

  if (result.state === "finalized") {
    await commit(store, {
      sessionId: entry.sessionId ?? sessionId,
      intentKey: key,
      price,
      offerId: entry.offerId,
      transaction,
    });
    return json(200, { transaction, finality: "finalized", grant: result.grant, recovered: true });
  }
  if (result.state === "rejected") {
    // Polling can be the first place rejection is learned; the reservation is
    // still owed back, and the intent's own session is the one to credit.
    await release(store, { sessionId: entry.sessionId ?? sessionId ?? null, intentKey: key, price });
    return json(409, { error: "that transaction was rejected; nothing was bought", transaction, reject: result.reject });
  }
  if (result.state === "consumed-no-grant" || result.state === "finalized-unlinked" || result.state === "unlinked") {
    // Something was submitted but no grant links it to this purchase. Never
    // present it as bought, and never sign again on top of it.
    return json(409, { error: "a transaction was submitted but no matching grant exists; nothing new will be sent", transaction, state: result.state });
  }
  return json(202, { pending: true, transaction, state: result.state });
}

export async function handleGrant(store, { tx, offerId, brief, sessionId }, deps = DEPS) {
  if (!tx && (offerId === undefined || offerId === null)) {
    return json(400, { error: "tx, or offer, is required" });
  }
  let entry = null;
  let key = null;
  // Set only when the hash is proven to belong to this intent: the recorded
  // transaction, or a marker this intent itself wrote before the fuller record
  // failed. An arbitrary caller-supplied hash never qualifies.
  let knownHash = null;

  if (tx) {
    const found = await store.findByTransaction(tx);
    entry = found?.value ?? null;
    key = found?.key ?? null;
    if (entry) {
      knownHash = tx;
    } else {
      // The hash got its own marker before the fuller record failed, so a hash
      // lookup still reaches the intent that authorised the payment.
      const marker = await store.get(`tx:${tx}`);
      // The marker is written at `tx:<hash>` pointing at the intent, so the key
      // itself binds the hash to it; an explicit hash field must agree if present.
      if (marker?.intentKey && (marker.hash == null || marker.hash === tx)) {
        entry = await store.get(marker.intentKey);
        key = entry ? marker.intentKey : null;
        if (entry) knownHash = tx;
      }
    }
  }

  // An accepted submission whose hash never reached the store is still findable
  // through the server-issued session and offer that authorised it. This is the
  // route the page polls, so a lost record is recoverable without re-signing.
  if (!entry && offerId !== undefined && offerId !== null) {
    if (sessionId) {
      const marker = await store.get(intentAddress({ sessionId, offerId }));
      if (marker?.key) {
        entry = await store.get(marker.key);
        key = entry ? marker.key : null;
      }
      if (!entry && brief) {
        const candidate = intentKey({ sessionId, offerId, brief });
        const stored = await store.get(candidate);
        if (stored) {
          entry = stored;
          key = candidate;
        }
      }
    }
  }

  if (!entry) return json(404, { error: "no intent recorded for that transaction, or for this session and offer" });
  if (offerId !== undefined && offerId !== null && Number(offerId) !== Number(entry.offerId)) {
    return json(409, { error: "that transaction bought a different offer" });
  }

  if (entry.state === "rejected" || entry.state === "finalized-reject") {
    return json(409, { error: "that transaction was rejected; nothing was bought", transaction: entry.transaction ?? tx ?? null });
  }
  if (entry.state === "rejected-request") {
    return json(409, { error: "no purchase was authorised for this intent", reason: entry.reason ?? null });
  }
  if (entry.state === "expired-attempt") {
    // Its signed transaction can no longer land, so nothing is owed and nothing
    // was bought: the budget went back and a fresh purchase is allowed.
    return json(409, { error: "the previous attempt expired without landing; nothing was bought", state: entry.state });
  }
  if (entry.state === "finalized") {
    if (!deps.grantIsOurs(entry.grant, { offerId: entry.offerId, config: { ...CONFIG, clipHash: deps.clipHash } })) {
      return json(409, { error: "that transaction is not a finalized purchase of this offer by this buyer", state: entry.state });
    }
    return json(200, { transaction: entry.transaction ?? tx ?? null, finality: "finalized", grant: entry.grant, recovered: true });
  }

  return settleGrant(store, deps, { entry, key, sessionId, tx, knownHash });
}

/**
 * The pool is one row: its offers and their state. Capacity is derived from that
 * row, never from a separate counter, so a crash can neither strand a slot nor
 * hand out more offers than the target: registration is a single atomic update
 * of this row, and marking an offer dead is a single atomic update of this row.
 */
const POOL_KEY = "pool:offers";

function poolRow(doc, target) {
  const offers = (doc?.offers ?? []).map((e) =>
    typeof e === "number" ? { id: Number(e), state: "live", at: null } : e,
  );
  return { target: Number(doc?.target ?? target), offers };
}

const liveOffers = (row) => row.offers.filter((o) => o.state === "live");

/** Mark an offer dead in the pool row: one write, idempotent, no counter. */
async function markOffersDead(store, ids) {
  const wanted = new Set(ids.map(Number));
  if (!wanted.size) return;
  await store.update(POOL_KEY, (doc) => {
    const row = poolRow(doc, Number(process.env.CLEARED_POOL_TARGET ?? 3));
    let changed = false;
    const offers = row.offers.map((o) => {
      if (wanted.has(Number(o.id)) && o.state !== "dead") {
        changed = true;
        return { ...o, state: "dead", at: new Date().toISOString() };
      }
      return o;
    });
    return changed ? { ...row, offers } : undefined;
  });
}

export async function handleOffer(store, { sessionId }, deps = DEPS) {
  const session = sessionId ? await store.getSession(sessionId) : null;
  if (!session || !sessionIsUsable(session)) {
    return json(401, { error: "no valid session; start one with POST /api/session" });
  }

  // A session that already bought its licence holds no further allocation: the
  // page reloads into its grant, and scarce offers stay available to new judges.
  if ((session.purchases ?? []).length > 0) {
    const bought = session.purchases[0];
    return json(409, { alreadyPurchased: true, offerId: bought.offerId ?? session.offerId ?? null, transaction: bought.transaction ?? null });
  }

  const poolDoc = poolRow(await store.get(POOL_KEY), Number(process.env.CLEARED_POOL_TARGET ?? 3));
  const pool = liveOffers(poolDoc).map((o) => Number(o.id));
  const allocated = session.offerId;

  /** A claim is the authority for who holds an offer; the session copy is a cache. */
  const claimHeldBy = async (candidate) => (await store.get(`offer-claim:${candidate}`))?.sessionId ?? null;
  const claimFresh = (claim) => Boolean(claim?.at) && Date.now() - Date.parse(claim.at) < CONFIG.sessionTtlMs;

  const describe = (offerId, offer) => ({
    offerId: Number(offerId),
    priceMicroCcd: String(offer.price),
    scope: offer.scope,
    expiry: new Date(Number(offer.expiryMs)).toISOString(),
  });

  const tried = [];
  const usable = async (offerId) => {
    let offer;
    try {
      offer = await deps.readOffer(offerId);
    } catch {
      // An ambiguous read says nothing about the offer: skip it, never bury it.
      tried.push({ id: Number(offerId), why: "not readable right now" });
      return null;
    }
    if (!offer) {
      // The contract itself answered that this offer does not exist, so it stops
      // occupying capacity in the row that bounds the pool.
      tried.push({ id: Number(offerId), why: "not on chain" });
      await markOffersDead(store, [offerId]);
      return null;
    }
    const verdict = deps.checkPurchase({ brief: { use: "paid", market: "EU", termDays: 30 }, offerId, offer, clipHash: deps.clipHash });
    if (!verdict.ok) {
      tried.push({ id: Number(offerId), why: verdict.reason });
      // Sold, expired or revoked: mark it dead in the same row that bounds the pool.
      await markOffersDead(store, [offerId]);
      return null;
    }
    // An offer pinned to a wallet nonce that has since moved can never be bought:
    // it fails on chain with NonceMismatch after the buyer has paid gas. Refuse it
    // before it is claimed, and hand back its capacity.
    const live = await readNonce(deps, offer.tokenId);
    if (!live?.ok) {
      // A nonce we cannot read says nothing about the offer itself.
      tried.push({ id: Number(offerId), why: `wallet nonce unavailable: ${live?.reason ?? "no response"}` });
      return null;
    }
    if (BigInt(live.nonce) !== BigInt(offer.expectedNonce)) {
      tried.push({ id: Number(offerId), why: `stale wallet nonce: offer pins ${offer.expectedNonce}, registry says ${live.nonce}` });
      await markOffersDead(store, [offerId]);
      return null;
    }
    return { offer, verdict };
  };

  // Reuse the cached allocation only while this session still actually holds
  // it: the cache alone never hands an offer back after its claim has moved on.
  if (allocated !== undefined && allocated !== null && (await claimHeldBy(allocated)) === sessionId) {
    const again = await usable(allocated);
    if (again) return json(200, { ...describe(allocated, again.offer), reused: true });
  }

  // Reuse an offer this session already claimed, even if the session write never
  // landed. This is what makes a half-finished allocation recoverable.
  for (const candidate of pool) {
    if ((await claimHeldBy(candidate)) !== sessionId) continue;
    const found = await usable(candidate);
    if (found) return json(200, { ...describe(candidate, found.offer), reused: true });
  }

  for (const candidate of pool) {
    // Validate first: a claim must never outlive a candidate that could not be
    // handed out, or the offer is stranded for every later session.
    const found = await usable(candidate);
    if (!found) continue;

    const claimKey = `offer-claim:${candidate}`;
    let claimed = await store.create(claimKey, { sessionId, at: new Date().toISOString() });

    if (!claimed) {
      const claim = await store.get(claimKey);
      if (claim?.sessionId === sessionId) {
        claimed = true;
      } else {
        // Only a claim that is expired, orphaned, or held by a session that no
        // longer exists may be taken over. "The holder has not written its
        // session yet" is a live allocation in progress, not a stale claim: that
        // distinction is the whole point, because the session write happens after
        // the claim and another session can arrive in between.
        const holderDoc = claim?.sessionId ? await store.getSession(claim.sessionId) : null;
        // "Alive" means usable, not merely present: a session past its TTL keeps
        // its document, and its claim must not hold an offer hostage for a
        // second TTL on top of the first.
        const holderAlive = Boolean(holderDoc) && sessionIsUsable(holderDoc);
        const reclaimable = !claim || !claimFresh(claim) || !holderAlive;
        if (!reclaimable) continue;
        // Takeover is a compare-and-set on the claim itself, so two instances
        // cannot both decide it is stale and then overwrite each other's claim.
        const seenAt = claim?.at ?? null;
        const seenHolder = claim?.sessionId ?? null;
        const taken = await store.update(claimKey, (doc) => {
          if (!doc) return { sessionId, at: new Date().toISOString() };
          // Only take over the exact claim we judged stale; if another instance
          // replaced it in the meantime, this write must lose.
          if ((doc.sessionId ?? null) !== seenHolder || (doc.at ?? null) !== seenAt) return undefined;
          return { sessionId, at: new Date().toISOString() };
        });
        if (!taken?.ok) continue;
        claimed = true;
      }
    }

    // Best-effort cache; correctness never depends on this write succeeding.
    await store.update(`session:${sessionId}`, (doc) =>
      doc ? { ...doc, offerId: Number(candidate), allocatedAt: new Date().toISOString() } : undefined,
    );
    return json(200, { ...describe(candidate, found.offer), allocated: true });
  }

  return json(409, {
    depleted: true,
    pool: pool.length,
    tried,
    error: "no unsold creator-approved offer is available right now; nothing will be charged",
  });
}

/** Pool status for the refill script: what is registered and what is still unsold. */
export async function handlePoolStatus(store, { token }, deps = DEPS) {
  if (!process.env.CLEARED_ADMIN_TOKEN) return json(503, { error: "pool administration is not configured" });
  if (!sameToken(token, process.env.CLEARED_ADMIN_TOKEN)) return json(403, { error: "not authorised" });

  const target = Number(process.env.CLEARED_POOL_TARGET ?? 3);
  const row = poolRow(await store.get(POOL_KEY), target);
  const unsold = [];
  const dead = [];
  const unreadable = [];
  for (const entry of row.offers) {
    if (entry.state === "dead") { dead.push(Number(entry.id)); continue; }
    let offer = null;
    try {
      offer = await deps.readOffer(entry.id);
    } catch {
      // A transport failure tells us nothing: neither dead nor sellable.
      unreadable.push(Number(entry.id));
      continue;
    }
    // A definitive "no such offer" is dead: keeping it live would hold capacity
    // for a licence that can never be sold.
    if (!offer) { dead.push(Number(entry.id)); continue; }
    const verdict = deps.checkPurchase({ brief: { use: "paid", market: "EU", termDays: 30 }, offerId: entry.id, offer, clipHash: deps.clipHash });
    if (!verdict.ok) { dead.push(Number(entry.id)); continue; }
    // The same nonce gate allocation applies. Without it a pin that went stale
    // after registration still reads as unsold here, so the scan reports a full
    // pool with no free slot and the refill flow cannot admit a replacement
    // until some browser happens to try the dead offer.
    const nonce = await readNonce(deps, offer.tokenId);
    if (!nonce.ok) {
      // Unreadable is not stale: the offer keeps its capacity.
      unreadable.push(Number(entry.id));
      continue;
    }
    if (BigInt(nonce.nonce) !== BigInt(offer.expectedNonce)) { dead.push(Number(entry.id)); continue; }
    const claim = await store.get(`offer-claim:${entry.id}`);
    unsold.push({ id: Number(entry.id), expiry: new Date(Number(offer.expiryMs)).toISOString(), claimedBy: claim?.sessionId ?? null });
  }

  // Mark what this scan found dead in the same row that bounds the pool, then
  // report capacity from the row as it now stands: a full pool of sold or
  // expired offers refills from this call alone, with no browser traffic.
  if (dead.length) await markOffersDead(store, dead);
  const after = poolRow(await store.get(POOL_KEY), target);
  const live = liveOffers(after).length;
  return json(200, {
    pool: after.offers.map((o) => Number(o.id)),
    unsold, dead, unreadable, target, live,
    slots: Math.max(0, target - live),
  });
}

/** Register freshly created offers. Operator-only, bounded by the refill script. */
export async function handlePoolAdmin(store, { token, offers }, deps = DEPS) {
  if (!process.env.CLEARED_ADMIN_TOKEN) return json(503, { error: "pool administration is not configured" });
  if (!sameToken(token, process.env.CLEARED_ADMIN_TOKEN)) return json(403, { error: "not authorised" });
  if (!Array.isArray(offers) || offers.length === 0) return json(400, { error: "offers must be a non-empty array of offer ids" });

  const target = Number(process.env.CLEARED_POOL_TARGET ?? 3);
  const wanted = [...new Set(offers.map(Number))];

  const accepted = [];
  const rejected = [];
  for (const id of wanted) {
    let offer;
    try {
      offer = await deps.readOffer(id);
    } catch (e) {
      rejected.push({ id, reason: `could not be read: ${e.message}` });
      continue;
    }
    if (!offer) { rejected.push({ id, reason: "not found on chain" }); continue; }
    // The same gate a browser allocation uses. Registering an offer that
    // allocation would refuse would spend live capacity on something no judge can
    // be handed, and the pool would read as full while the page said depleted.
    const verdict = deps.checkPurchase({ brief: { use: "paid", market: "EU", termDays: 30 }, offerId: id, offer, clipHash: deps.clipHash });
    if (!verdict.ok) { rejected.push({ id, reason: verdict.reason }); continue; }
    const live = await readNonce(deps, offer.tokenId);
    if (!live.ok) { rejected.push({ id, reason: `wallet nonce unavailable: ${live.reason}` }); continue; }
    if (BigInt(live.nonce) !== BigInt(offer.expectedNonce)) {
      rejected.push({ id, reason: `stale wallet nonce: pins ${offer.expectedNonce}, registry says ${live.nonce}` });
      continue;
    }
    accepted.push(Number(id));
  }

  // Registration is ONE update of the pool row: the bound and the write cannot
  // disagree, and a crash leaves either the old row or the new one. What was
  // admitted is only ever what that update actually wrote: a compare-and-set
  // that ran out of retries admits nothing, whatever the last attempt computed.
  let admitted = [];
  const written = await store.update(POOL_KEY, (doc) => {
    const row = poolRow(doc, target);
    const known = new Set(row.offers.map((o) => Number(o.id)));
    const room = Math.max(0, target - liveOffers(row).length);
    const take = accepted.filter((id) => !known.has(id)).slice(0, room);
    admitted = take;
    if (!take.length) return undefined;
    return {
      ...row,
      target,
      offers: [...row.offers, ...take.map((id) => ({ id, state: "live", at: new Date().toISOString() }))],
    };
  });
  if (!written?.ok) admitted = [];

  for (const id of accepted) {
    if (!admitted.includes(id)) rejected.push({ id, reason: "pool is at its target size" });
  }

  const row = poolRow(await store.get(POOL_KEY), target);
  return json(200, {
    accepted: admitted,
    rejected,
    pool: row.offers.map((o) => Number(o.id)),
    live: liveOffers(row).length,
    slots: Math.max(0, target - liveOffers(row).length),
  });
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
