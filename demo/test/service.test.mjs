import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  checkPurchase, grantIsOurs, requiredScope, intentKey, sessionAllows, sessionIsUsable, buyerHex, CONFIG,
  claimNonce, returnNonce, decodeOffer,
} from "../../server/core.mjs";
import { handlePurchase, handleGrant, handleOffer, handlePoolAdmin, handlePoolStatus, DEPS } from "../../server/routes.mjs";

const clipHash = createHash("sha256").update("clip").digest("hex");
const config = { priceMicroCcd: 1_000_000n, maxSpendPerSession: 1_000_000n, clipHash, contract: 13087n };
const paidBrief = { use: "paid", market: "EU", termDays: 30 };
const OUR_BUYER = buyerHex();

const liveOffer = {
  active: true, purchasedBy: null, expiryMs: Date.now() + 60_000, expectedNonce: 2, tokenId: 1294,
  scope: "paid-social:EU:30d", assetHash: clipHash, price: 1_000_000,
};

const check = (over = {}) =>
  checkPurchase({ brief: paidBrief, offerId: 5, offer: { ...liveOffer, offerId: 5 }, config, clipHash, ...over });

function memStore(seed = {}) {
  const intents = new Map(Object.entries(seed.intents ?? {}));
  const sessions = new Map(Object.entries(seed.sessions ?? {}));
  const all = () => new Map([...sessions, ...intents]);
  return {
    intents, sessions,
    async get(k) { return all().get(k) ?? null; },
    async set(k, v) { all().set(k, v); if (k.startsWith("session:")) sessions.set(k.slice(8), v); else intents.set(k, v); },
    async update(k, mutate) {
      const map = k.startsWith("session:") ? sessions : intents;
      const key = k.startsWith("session:") ? k.slice(8) : k;
      const current = map.get(key) ?? null;
      const next = mutate(current);
      if (next === undefined) return { ok: false, value: current };
      map.set(key, next);
      return { ok: true, value: next };
    },
    async create(k, v) {
      const map = k.startsWith("session:") ? sessions : intents;
      const key = k.startsWith("session:") ? k.slice(8) : k;
      if (map.has(key)) return false;
      map.set(key, v);
      return true;
    },
    async del(k) {
      const map = k.startsWith("session:") ? sessions : intents;
      const key = k.startsWith("session:") ? k.slice(8) : k;
      map.delete(key);
      return true;
    },
    async getSession(id) { return sessions.get(id) ?? null; },
    async setSession(id, v) { sessions.set(id, v); },
    async findByTransaction(tx) {
      for (const [key, value] of intents) if (value?.transaction === tx) return { key, value };
      return null;
    },
  };
}


/**
 * Purchase as a session that was actually allocated the offer: the claim is the
 * authority, so the test seeds it the way /api/offer would.
 */
async function purchase(store, args, d) {
  const key = `offer-claim:${args.offerId}`;
  const existing = await store.get(key);
  if (!existing || existing.sessionId !== args.sessionId) {
    if (!existing) await store.create(key, { sessionId: args.sessionId, at: new Date().toISOString() });
  }
  return handlePurchase(store, args, d);
}

const grant = (over = {}) => ({
  offerId: 5, buyer: OUR_BUYER, creator: "cd".repeat(32), assetHash: clipHash,
  scope: "paid-social:EU:30d", paid: 1_000_000, grantedAtMs: Date.now(), ...over,
});
function paidSocialScope() { return "paid-social:EU:30d"; }

function deps(over = {}) {
  return {
    ...DEPS,
    clipHash,
    readOffer: async () => ({ ...liveOffer, offerId: 5 }),
    readWalletNonce: async () => ({ ok: true, nonce: 2n }),
    ...over,
  };
}

function session(cap = 1_000_000) {
  return { id: "s".repeat(32), createdAt: Date.now(), capMicroCcd: cap, spent: 0, spentMicroCcd: 0, reservedMicroCcd: 0, reservations: {}, purchases: [] };
}

test("a matching brief, offer, scope, hash and amount is authorised", () => {
  const verdict = check();
  assert.equal(verdict.ok, true);
});

test("covered, unsupported and out-of-scope briefs are refused before signing", () => {
  assert.match(check({ brief: { use: "organic", market: "EU", termDays: 30 } }).reason, /exactly one purchase/);
  assert.match(check({ brief: { use: "paid", market: "GB", termDays: 30 } }).reason, /cannot be cleared/);
  assert.match(check({ offer: { ...liveOffer, offerId: 5, scope: "paid-social:GB:30d" } }).reason, /does not match/);
});

test("wrong asset hash, wrong price, sold, inactive and expired offers are refused", () => {
  assert.match(check({ offer: { ...liveOffer, offerId: 5, assetHash: "11".repeat(32) } }).reason, /not bound to the clip/);
  assert.match(check({ offer: { ...liveOffer, offerId: 5, price: 5_000_000 } }).reason, /not the approved/);
  assert.match(check({ offer: { ...liveOffer, offerId: 5, purchasedBy: "ab".repeat(32) } }).reason, /already been sold/);
  assert.match(check({ offer: { ...liveOffer, offerId: 5, active: false } }).reason, /not active/);
  assert.match(check({ offer: { ...liveOffer, offerId: 5, expiryMs: Date.now() - 1 } }).reason, /expired/);
});

test("a grant only counts for this buyer, this offer and this clip", () => {
  assert.equal(grantIsOurs(grant(), { offerId: 5, config }), true);
  assert.equal(grantIsOurs(grant({ buyer: "aa".repeat(32) }), { offerId: 5, config }), false);
  assert.equal(grantIsOurs(grant({ offerId: 4 }), { offerId: 5, config }), false);
  assert.equal(grantIsOurs(grant({ assetHash: "bb".repeat(32) }), { offerId: 5, config }), false);
  assert.equal(grantIsOurs(null, { offerId: 5, config }), false);
});

test("sessions are server-issued, capped and time-limited", () => {
  assert.equal(sessionIsUsable(session()), true);
  assert.equal(sessionIsUsable({ ...session(), createdAt: Date.now() - 7 * 60 * 60 * 1000 }), false);
  assert.equal(sessionAllows(session(1_000_000), 1_000_000), true);
  assert.equal(sessionAllows({ ...session(1_000_000), spent: 1 }, 1_000_000), false);
});

test("the scope a brief requires is derived from the brief", () => {
  assert.equal(requiredScope({ use: "paid", market: "GB", termDays: 60 }), "paid-social:GB:60d");
});

test("the intent key is stable and distinct across offers", () => {
  assert.equal(intentKey({ sessionId: "a", offerId: 5, brief: paidBrief }), intentKey({ sessionId: "a", offerId: 5, brief: paidBrief }));
  assert.notEqual(intentKey({ sessionId: "a", offerId: 5, brief: paidBrief }), intentKey({ sessionId: "a", offerId: 6, brief: paidBrief }));
});

test("duplicate requests recover the same finalized transaction without signing again", async () => {
  const store = memStore({ sessions: { [session().id]: session() } });
  let signs = 0;
  const d = deps({
    submitPurchase: async ({ store: s, key, intent }) => {
      signs += 1;
      await s.set(key, { ...intent, state: "finalized", transaction: "tx-1", grant: grant() });
      return { outcome: "sent", transaction: "tx-1" };
    },
    finalizeIntent: async () => ({ state: "finalized", transaction: "tx-1", grant: grant() }),
  });

  const first = await purchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d);
  const second = await purchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d);

  assert.equal(first.status ?? 200, 200);
  assert.equal(JSON.parse(second.body).recovered, true);
  assert.equal(JSON.parse(second.body).transaction, "tx-1");
  assert.equal(signs, 1, "one signature for two requests");
});

test("two concurrent requests share one intent and one signing", async () => {
  const store = memStore({ sessions: { [session().id]: session() } });
  let signs = 0;
  const d = deps({
    submitPurchase: async ({ store: s, key, intent }) => {
      signs += 1;
      await new Promise((r) => setTimeout(r, 10));
      await s.set(key, { ...intent, state: "sent", transaction: "tx-2" });
      return { outcome: "sent", transaction: "tx-2" };
    },
    finalizeIntent: async ({ store: s, key }) => {
      const it = await s.get(key);
      return { state: "pending", transaction: it.transaction };
    },
  });

  const [a, b] = await Promise.all([
    purchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d),
    purchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d),
  ]);
  assert.equal(signs, 1, "one signature for two racing requests");
  assert.ok([a.body, b.body].every((x) => JSON.parse(x).transaction === "tx-2" || JSON.parse(x).pending === true));
});

test("after a restart, a sent intent is finalized and recovered, not re-signed", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  // State as it would be on disk after a restart, mid-flight.
  const store = memStore({
    sessions: { [s1.id]: { ...s1, spent: 1_000_000 } },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-3" } },
  });
  let signs = 0;
  const d = deps({
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-9" }; },
    finalizeIntent: async ({ store: s, key: k }) => {
      await s.set(k, { ...(await s.get(k)), state: "finalized", grant: grant() });
      return { state: "finalized", transaction: "tx-3", grant: grant() };
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  const body = JSON.parse(out.body);
  assert.equal(signs, 0, "no second signature after restart");
  assert.equal(out.status ?? 200, 200);
  assert.equal(body.transaction, "tx-3");
});

test("a rejected attempt is never presented as a recovered purchase", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-4" } },
  });
  const d = deps({ finalizeIntent: async () => ({ state: "rejected", transaction: "tx-4", reject: "Failed" }) });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.parse(out.body).error, /rejected/);
  assert.equal(JSON.parse(out.body).grant, undefined);
});

test("a pending attempt is reported as pending, with no grant", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-5" } },
  });
  const d = deps({ finalizeIntent: async () => ({ state: "pending", transaction: "tx-5" }) });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(out.status, 202);
  assert.equal(JSON.parse(out.body).grant, undefined);
});

test("a lost broadcast reply is reconciled, not re-sent", async () => {
  const s1 = session();
  const store = memStore({ sessions: { [s1.id]: s1 } });
  let signs = 0;
  const d = deps({
    submitPurchase: async ({ store: s, key, intent }) => {
      signs += 1;
      await s.set(key, { ...intent, state: "unknown", nonce: "7", transaction: undefined });
      return { outcome: "unknown", error: "socket hang up" };
    },
    reconcileUnknown: async ({ store: s, key }) => {
      const it = await s.get(key);
      await s.set(key, { ...it, state: "finalized", transaction: "tx-6", grant: grant() });
      return { state: "finalized", transaction: "tx-6", grant: grant() };
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 1);
  assert.equal(out.status ?? 200, 200);
  assert.equal(JSON.parse(out.body).reconciled, true);
  assert.equal(JSON.parse(out.body).transaction, "tx-6");
});

test("grant lookup refuses a transaction the store does not know", async () => {
  const store = memStore();
  const out = await handleGrant(store, { tx: "unknown-tx" }, deps());
  assert.equal(out.status, 404);
});

test("grant lookup refuses to claim a grant it cannot link", async () => {
  const key = "k".repeat(64);
  const store = memStore({ intents: { [key]: { offerId: 5, state: "finalized", transaction: "tx-7" } } });
  const out = await handleGrant(store, { tx: "tx-7" }, deps());
  assert.equal(out.status, 409);
});

test("grant lookup recovers a linked finalized purchase", async () => {
  const key = "k".repeat(64);
  const store = memStore({ intents: { [key]: { offerId: 5, state: "finalized", transaction: "tx-8", grant: grant() } } });
  const out = await handleGrant(store, { tx: "tx-8", offerId: 5 }, deps());
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.body).recovered, true);
  assert.equal(JSON.parse(out.body).grant.offerId, 5);
});

test("the configured buyer address is compared as its 32-byte address, not base58 text", () => {
  const hex = buyerHex();
  assert.equal(hex.length, 64);
  assert.match(hex, /^[0-9a-f]{64}$/);
  assert.equal(grantIsOurs({ offerId: 5, buyer: hex, assetHash: clipHash }, { offerId: 5, config }), true);
});

test("an offer from another creator or token is refused even if scope, hash and price match", () => {
  const cfg = { ...config, creator: "cd".repeat(32), tokenId: 1294, offerAllowlist: [] };
  const rogue = { ...liveOffer, offerId: 9, creator: "ee".repeat(32) };
  const verdict = checkPurchase({ brief: paidBrief, offerId: 9, offer: rogue, config: cfg, clipHash });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /creator/);

  const otherToken = { ...liveOffer, offerId: 9, creator: "cd".repeat(32), tokenId: 7 };
  assert.match(
    checkPurchase({ brief: paidBrief, offerId: 9, offer: otherToken, config: cfg, clipHash }).reason,
    /different agent token/,
  );

  const approved = checkPurchase({ brief: paidBrief, offerId: 9, offer: { ...liveOffer, offerId: 9, creator: "cd".repeat(32), tokenId: 1294 }, config: cfg, clipHash });
  assert.equal(approved.ok, true);
});

test("an offer outside the configured allowlist is refused", () => {
  const cfg = { ...config, creator: null, tokenId: null, offerAllowlist: [8] };
  assert.match(checkPurchase({ brief: paidBrief, offerId: 9, offer: { ...liveOffer, offerId: 9 }, config: cfg, clipHash }).reason, /approved list/);
  assert.equal(checkPurchase({ brief: paidBrief, offerId: 8, offer: { ...liveOffer, offerId: 8 }, config: cfg, clipHash }).ok, true);
});

test("a session cannot spend its cap twice across two different offers", async () => {
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  let signs = 0;
  const d = deps({
    readOffer: async (id) => ({ ...liveOffer, offerId: id }),
    submitPurchase: async ({ store: st, key, intent }) => {
      signs += 1;
      await new Promise((r) => setTimeout(r, 15));
      await st.set(key, { ...intent, state: "sent", transaction: `tx-${intent.offerId}` });
      return { outcome: "sent", transaction: `tx-${intent.offerId}` };
    },
    finalizeIntent: async ({ store: st, key }) => {
      const it = await st.get(key);
      await st.set(key, { ...it, state: "finalized", grant: grant({ offerId: it.offerId }) });
      return { state: "finalized", transaction: it.transaction, grant: grant({ offerId: it.offerId }) };
    },
  });

  const [a, b] = await Promise.all([
    purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d),
    purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 9 }, d),
  ]);
  const outcomes = [a, b].map((r) => r.status);
  assert.equal(signs, 1, "the second purchase must not sign once the cap is spent");
  assert.ok(outcomes.includes(429), "one request is refused by the cap");
});

test("a finalized purchase is charged to its session exactly once", async () => {
  const s1 = session(2_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const d = deps({
    submitPurchase: async ({ store: st, key, intent }) => {
      await st.set(key, { ...intent, state: "sent", transaction: "tx-once", priceMicroCcd: "1000000" });
      return { outcome: "sent", transaction: "tx-once" };
    },
    finalizeIntent: async ({ store: st, key }) => {
      const it = await st.get(key);
      await st.set(key, { ...it, state: "finalized", grant: grant() });
      return { state: "finalized", transaction: "tx-once", grant: grant() };
    },
  });

  await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  const afterFirst = await store.getSession(s1.id);
  assert.equal(afterFirst.spent, 1_000_000);

  await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  const afterSecond = await store.getSession(s1.id);
  assert.equal(afterSecond.spent, 1_000_000, "recovered finality is not charged twice");
  assert.equal(afterSecond.purchases.length, 1);
});

test("a signed intent with no recorded hash is reconciled, not left pending for ever", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signed", nonce: "3" } },
  });
  let signs = 0;
  const d = deps({
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-new" }; },
    reconcileUnknown: async ({ store: st, key: k }) => {
      const it = await st.get(k);
      await st.set(k, { ...it, state: "finalized", transaction: "tx-rec", grant: grant() });
      return { state: "finalized", transaction: "tx-rec", grant: grant() };
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 0, "no second signature");
  assert.equal(out.status ?? 200, 200);
  assert.equal(JSON.parse(out.body).reconciled, true);
  assert.equal(JSON.parse(out.body).transaction, "tx-rec");
});

test("a grant finalized by polling is charged to its session", async () => {
  const s1 = session(1_000_000);
  const key = "p".repeat(64);
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-poll", priceMicroCcd: "1000000" } },
  });
  const d = deps({ finalizeIntent: async () => ({ state: "finalized", transaction: "tx-poll", grant: grant() }) });
  const out = await handleGrant(store, { tx: "tx-poll", sessionId: s1.id }, d);
  assert.equal(out.status ?? 200, 200);
  const after = await store.getSession(s1.id);
  assert.equal(after.spent, 1_000_000, "polling must not leave the session looking unspent");
  assert.equal(after.purchases.length, 1);
});

test("a submitted purchase whose hash was never recorded is recovered through the page's own route", async () => {
  const { UncertainOutcome } = await import("../../server/core.mjs");
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const purchaseDeps = deps({
    submitPurchase: async ({ store: st, key, intent }) => {
      // Signed and accepted, then the record of it failed: the state the core
      // leaves behind is a signed identity with no hash.
      await st.set(key, { ...intent, state: "signed", nonce: "5", expiry: String(Date.now() + 7_200_000) });
      throw new UncertainOutcome("the purchase was submitted but its record could not be written: disk", "tx-accepted");
    },
  });

  const first = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, purchaseDeps);
  const submitted = JSON.parse(first.body);
  assert.equal(first.status, 202);
  assert.equal(submitted.transaction, "tx-accepted", "the caller is told the hash that may have been accepted");

  // A hash the store never indexed.
  const blind = await handleGrant(store, { tx: "tx-accepted", offerId: 5, sessionId: "other-session" }, deps());
  assert.equal(blind.status, 404, "without the marker the hash alone finds nothing");

  // This is the call the page makes: the session and the offer it tried to buy.
  let signs = 0;
  const pollDeps = deps({
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-second" }; },
    reconcileUnknown: async ({ store: st, key }) => {
      const intent = await st.get(key);
      await st.set(key, { ...intent, state: "finalized", transaction: "tx-recovered", grant: grant(), reconciled: true });
      return { state: "finalized", transaction: "tx-recovered", grant: grant(), reconciled: true };
    },
  });

  const settled = await handleGrant(store, { offerId: 5, brief: paidBrief, sessionId: s1.id }, pollDeps);
  assert.equal(settled.status, 200, "the accepted submission is recoverable while its hash is unrecorded");
  const body = JSON.parse(settled.body);
  assert.equal(body.finality, "finalized");
  assert.equal(body.grant.offerId, 5);
  assert.equal(body.transaction, "tx-recovered");

  const after = await store.getSession(s1.id);
  assert.equal(after.spentMicroCcd, 1_000_000, "the recovery is charged to the session that authorised it");
  assert.equal(Number(after.reservedMicroCcd ?? 0), 0, "the held reservation became spend, not a second hold");
  assert.equal(after.purchases.length, 1, "one purchase, one accounting entry");
  const global = await store.get("global:budget");
  assert.equal(Number(global?.spentMicroCcd ?? 0), 1_000_000);
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0);
  assert.equal(signs, 0, "recovery never signs again");

  // Polling the same route again is still one entry, not two.
  const again = await handleGrant(store, { offerId: 5, brief: paidBrief, sessionId: s1.id }, deps({
    reconcileUnknown: async () => ({ state: "finalized", transaction: "tx-recovered", grant: grant() }),
  }));
  assert.equal(again.status, 200);
  const stillOne = await store.getSession(s1.id);
  assert.equal(stillOne.spentMicroCcd, 1_000_000, "a second poll must not charge again");
  assert.equal(stillOne.purchases.length, 1);
});

test("a hash recorded only as a marker still reaches its intent", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({ sessions: { [s1.id]: s1 } });
  await store.set(`tx:tx-marked`, { intentKey: key, offerId: 5, hash: "tx-marked" });
  await store.set(key, {
    sessionId: s1.id, offerId: 5, brief: paidBrief, state: "finalized",
    transaction: "tx-marked", priceMicroCcd: "1000000", grant: grant(),
  });

  const out = await handleGrant(store, { tx: "tx-marked" }, deps());
  assert.equal(out.status ?? 200, 200);
  assert.equal(JSON.parse(out.body).grant.offerId, 5);
});

test("a hash recorded only as a marker is finalized by that exact hash, and a rejection gives the budget back once", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const held = { ...s1, reservedMicroCcd: 1_000_000, reservations: { [key]: 1_000_000 } };
  const store = memStore({ sessions: { [s1.id]: held } });
  // Signed and accepted, then the `sent` write failed: the marker survived, the
  // intent itself never learned its hash.
  await store.set(key, { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signed", nonce: "4", priceMicroCcd: "1000000" });
  await store.set("global:budget", { reservedMicroCcd: 1_000_000, spentMicroCcd: 0, reservations: { [key]: 1_000_000 } });
  await store.set("tx:tx-marker-reject", { intentKey: key, offerId: 5, hash: "tx-marker-reject", at: new Date().toISOString() });

  let scans = 0;
  const d = deps({
    finalizeIntent: async ({ store: st, key: k, transaction }) => {
      assert.equal(transaction, "tx-marker-reject", "finality is read from the hash the marker names");
      const intent = await st.get(k);
      await st.set(k, { ...intent, transaction, state: "rejected", reject: 3 });
      return { state: "rejected", transaction, reject: 3 };
    },
    reconcileUnknown: async () => { scans += 1; return { state: "consumed-no-grant" }; },
  });

  const out = await handleGrant(store, { tx: "tx-marker-reject" }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.parse(out.body).error, /rejected/);
  assert.equal(scans, 0, "a known hash is never turned into an account-nonce guess");

  const after = await store.getSession(s1.id);
  assert.equal(Number(after?.reservedMicroCcd ?? 0), 0, "the hold goes back");
  assert.deepEqual(after?.reservations, {});
  assert.equal(Number(after?.spentMicroCcd ?? 0), 0, "no licence, no charge");
  assert.equal(after?.purchases.length, 0);
  const global = await store.get("global:budget");
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0);
  assert.equal(Number(global?.spentMicroCcd ?? 0), 0);

  // The intent now names the hash, so a second poll answers from the stored
  // rejection: no second release, no second scan.
  const again = await handleGrant(store, { tx: "tx-marker-reject" }, deps());
  assert.equal(again.status, 409);
  const still = await store.getSession(s1.id);
  assert.equal(Number(still?.reservedMicroCcd ?? 0), 0);
  assert.equal(Number(still?.spentMicroCcd ?? 0), 0);
  assert.equal(still?.purchases.length, 0);
});

test("a marker-only hash that finalized is one grant, one accounting entry and no new signature", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const held = { ...s1, reservedMicroCcd: 1_000_000, reservations: { [key]: 1_000_000 } };
  const store = memStore({ sessions: { [s1.id]: held } });
  await store.set(key, { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signed", nonce: "6", priceMicroCcd: "1000000" });
  await store.set("global:budget", { reservedMicroCcd: 1_000_000, spentMicroCcd: 0, reservations: { [key]: 1_000_000 } });
  await store.set("tx:tx-marker-ok", { intentKey: key, offerId: 5, hash: "tx-marker-ok", at: new Date().toISOString() });

  let signs = 0;
  const d = deps({
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-other" }; },
    finalizeIntent: async ({ store: st, key: k, transaction }) => {
      assert.equal(transaction, "tx-marker-ok");
      const intent = await st.get(k);
      await st.set(k, { ...intent, transaction, state: "finalized", grant: grant() });
      return { state: "finalized", transaction, grant: grant() };
    },
  });

  const out = await handleGrant(store, { tx: "tx-marker-ok", sessionId: s1.id }, d);
  const body = JSON.parse(out.body);
  assert.equal(out.status ?? 200, 200);
  assert.equal(body.transaction, "tx-marker-ok");
  assert.equal(body.grant.offerId, 5);
  assert.equal(signs, 0, "recovery never signs again");

  const after = await store.getSession(s1.id);
  assert.equal(after.spentMicroCcd, 1_000_000, "charged to the session that authorised it");
  assert.equal(Number(after.reservedMicroCcd ?? 0), 0);
  assert.equal(after.purchases.length, 1);
  const global = await store.get("global:budget");
  assert.equal(Number(global?.spentMicroCcd ?? 0), 1_000_000);
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0);

  const again = await handleGrant(store, { tx: "tx-marker-ok", sessionId: s1.id }, deps());
  assert.equal(again.status ?? 200, 200);
  const still = await store.getSession(s1.id);
  assert.equal(still.spentMicroCcd, 1_000_000, "a second poll must not charge again");
  assert.equal(still.purchases.length, 1);
});

test("a caller-supplied hash the store never recorded is not adopted", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signed", nonce: "8", priceMicroCcd: "1000000" } },
  });
  await store.set(`intent:${s1.id}:5`, { key, offerId: 5, sessionId: s1.id, brief: paidBrief });

  let finalized = 0;
  const d = deps({
    finalizeIntent: async () => { finalized += 1; return { state: "finalized", transaction: "tx-foreign", grant: grant() }; },
    reconcileUnknown: async () => ({ state: "not-landed" }),
  });
  const out = await handleGrant(store, { tx: "tx-foreign", offerId: 5, sessionId: s1.id }, d);
  assert.equal(finalized, 0, "a hash no record names is never finalized");
  assert.equal(out.status, 202);
  assert.equal(JSON.parse(out.body).transaction, null, "and it is not echoed as this intent's transaction");
  const stored = await store.get(key);
  assert.equal(stored.transaction, undefined, "the arbitrary hash is not written onto the intent");
});

test("nonce claims are distinct across instances, and a failed claim is refilled instead of skipped", async () => {
  const store = memStore();
  const chain = async () => "5";
  assert.equal(await claimNonce(store, { readChainNonce: chain }), 5n);
  assert.equal(await claimNonce(store, { readChainNonce: chain }), 6n, "a second claim never reuses the first");

  // The first claim failed before signing while the second was already handed out.
  await returnNonce(store, 5n);
  assert.equal(await claimNonce(store, { readChainNonce: chain }), 5n, "the hole is filled: the chain will not accept 6 without 5");
  assert.equal(await claimNonce(store, { readChainNonce: chain }), 7n, "the outstanding claim keeps its own number");

  // A returned top claim goes straight back and is never doubled.
  await returnNonce(store, 7n);
  assert.equal(await claimNonce(store, { readChainNonce: chain }), 7n);
});

test("a second request cannot sign an intent another instance is already submitting", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: {
      [key]: {
        sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signing",
        at: new Date().toISOString(), priceMicroCcd: "1000000",
      },
    },
  });
  let signs = 0;
  const d = deps({ submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-dup" }; } });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 0, "only the claim holder may sign");
  assert.equal(out.status, 202);
  assert.equal(JSON.parse(out.body).state, "signing");
});

test("a claim left by a process that never signed is taken again and signs once", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: {
      [key]: {
        sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signing",
        at: new Date(Date.now() - 10 * 60_000).toISOString(), priceMicroCcd: "1000000",
      },
    },
    "global:budget": { reservedMicroCcd: 0, spentMicroCcd: 0, reservations: {} },
  });
  let signs = 0;
  const d = deps({
    submitPurchase: async ({ store: st, key: k, intent }) => {
      signs += 1;
      await st.set(k, { ...intent, state: "sent", transaction: "tx-taken" });
      return { outcome: "sent", transaction: "tx-taken" };
    },
    finalizeIntent: async () => ({ state: "finalized", transaction: "tx-taken", grant: grant() }),
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 1, "a stale claim that never recorded an identity may be retaken");
  assert.equal(out.status ?? 200, 200);
});

test("a stale claim that recorded a signed identity reconciles instead of signing again", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: {
      [key]: {
        sessionId: s1.id, offerId: 5, brief: paidBrief, state: "signing", nonce: "9",
        at: new Date(Date.now() - 10 * 60_000).toISOString(), priceMicroCcd: "1000000",
      },
    },
    "global:budget": { reservedMicroCcd: 1_000_000, spentMicroCcd: 0, reservations: { [key]: 1_000_000 } },
  });
  let signs = 0;
  const d = deps({
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-should-not" }; },
    reconcileUnknown: async ({ store: st, key: k }) => {
      const intent = await st.get(k);
      await st.set(k, { ...intent, state: "finalized", transaction: "tx-rec", grant: grant() });
      return { state: "finalized", transaction: "tx-rec", grant: grant() };
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 0, "a recorded identity is never re-signed");
  assert.equal(out.status ?? 200, 200);
  assert.equal(JSON.parse(out.body).reconciled, true);
});

test("recovery cannot be steered onto another session's intent", async () => {
  const mine = session(1_000_000);
  const theirs = { ...session(1_000_000), id: "z".repeat(32) };
  const key = intentKey({ sessionId: theirs.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [mine.id]: mine, [theirs.id]: theirs },
    intents: { [key]: { sessionId: theirs.id, offerId: 5, brief: paidBrief, state: "finalized", transaction: "tx-theirs", grant: grant() } },
  });
  await store.set(`intent:${theirs.id}:5`, { key, offerId: 5, sessionId: theirs.id, brief: paidBrief });

  const out = await handleGrant(store, { offerId: 5, sessionId: mine.id }, deps());
  assert.equal(out.status, 404, "no intent is recorded for this session and offer");
  assert.equal(JSON.parse(out.body).grant, undefined);
});

test("an uncertain broadcast is not resubmitted", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "not-landed", nonce: "4" } },
  });
  let signs = 0;
  const d = deps({
    // The not-landed branch reconciles rather than signs: stub the reconciliation
    // so this test never reaches a real node (it proved nothing about resubmission
    // and turned the suite red whenever the registry was unreachable).
    reconcileUnknown: async () => ({ state: "not-landed" }),
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-x" }; },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 0, "no second payment while the first may be in flight");
  assert.equal(out.status, 409);
});

test("two sessions cannot both take the last of the global budget", async () => {
  const storeFile = (() => { const intents = new Map(); return {
    async get(k) { return intents.get(k) ?? null; },
    async set(k, v) { intents.set(k, v); },
    async getSession() { return null; },
    async setSession() {},
    async findByTransaction() { return null; },
  }; })();
  const { CONFIG } = await import("../../server/core.mjs");
  const original = CONFIG.globalCapMicroCcd;
  CONFIG.globalCapMicroCcd = 1_000_000n;
  try {
    const s1 = session(1_000_000);
    const s2 = { ...session(1_000_000), id: "t".repeat(32) };
    const store = memStore({ sessions: { [s1.id]: s1, [s2.id]: s2 } });
    let signs = 0;
    const d = deps({
      readOffer: async (id) => ({ ...liveOffer, offerId: id }),
      submitPurchase: async ({ store: st, key, intent }) => {
        signs += 1;
        await new Promise((r) => setTimeout(r, 20));
        await st.set(key, { ...intent, state: "sent", transaction: `tx-${intent.sessionId.slice(0, 4)}` });
        return { outcome: "sent", transaction: `tx-${intent.sessionId.slice(0, 4)}` };
      },
      finalizeIntent: async ({ store: st, key }) => {
        const it = await st.get(key);
        return { state: "pending", transaction: it.transaction };
      },
    });
    const [a, b] = await Promise.all([
      purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d),
      purchase(store, { sessionId: s2.id, brief: paidBrief, offerId: 6 }, d),
    ]);
    assert.equal(signs, 1, "only one purchase may be signed from the last of the budget");
    assert.ok([a.status, b.status].includes(429));
  } finally {
    CONFIG.globalCapMicroCcd = original;
  }
});

test("a submission that fails before broadcast returns the global reservation", async () => {
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const d = deps({
    submitPurchase: async () => { throw new Error("nonce lookup failed"); },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(out.status, 502);
  const global = await store.get("global:budget");
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0, "no transaction was sent, so nothing is reserved");
});

test("a write failure after broadcast keeps the reservation and never claims nothing was sent", async () => {
  const { UncertainOutcome } = await import("../../server/core.mjs");
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const d = deps({
    submitPurchase: async () => {
      // Signed, broadcast, accepted — then the record of it failed to persist.
      throw new UncertainOutcome("the purchase was submitted but its record could not be written: disk", "tx-accepted");
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  const body = JSON.parse(out.body);
  assert.equal(out.status, 202, "an accepted submission is not a 502 refusal");
  assert.doesNotMatch(String(body.error ?? ""), /no transaction was sent/);
  assert.equal(body.transaction, "tx-accepted");
  const global = await store.get("global:budget");
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 1_000_000, "money that may have been spent stays held");
  const after = await store.getSession(s1.id);
  assert.equal(Number(after?.reservedMicroCcd ?? 0), 1_000_000);
  assert.equal(Number(after?.spentMicroCcd ?? 0), 0, "nothing is charged until finality");
});

test("a rejection discovered on retry releases the held reservation once", async () => {
  const s1 = session(1_000_000);
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const held = { ...s1, reservedMicroCcd: 1_000_000, reservations: { [key]: 1_000_000 } };
  const store = memStore({
    sessions: { [s1.id]: held },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-r", priceMicroCcd: "1000000" } },
    "global:budget": { reservedMicroCcd: 0, spentMicroCcd: 0, reservations: {} },
  });
  await store.set("global:budget", { reservedMicroCcd: 1_000_000, spentMicroCcd: 0, reservations: { [key]: 1_000_000 } });
  const d = deps({ finalizeIntent: async () => ({ state: "rejected", transaction: "tx-r", reject: "Failed" }) });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(out.status, 409);
  const global = await store.get("global:budget");
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0, "a rejected purchase must not consume the service budget");
  const after = await store.getSession(s1.id);
  assert.equal(Number(after?.reservedMicroCcd ?? 0), 0, "a rejected purchase must not consume the session budget");
  assert.deepEqual(after?.reservations, {});
});

test("a rejection discovered while polling the grant releases the reservation", async () => {
  const s1 = session(1_000_000);
  const key = "r".repeat(64);
  const held = { ...s1, reservedMicroCcd: 1_000_000, reservations: { [key]: 1_000_000 } };
  const store = memStore({
    sessions: { [s1.id]: held },
    intents: { [key]: { sessionId: s1.id, offerId: 5, brief: paidBrief, state: "sent", transaction: "tx-poll-r", priceMicroCcd: "1000000" } },
  });
  await store.set("global:budget", { reservedMicroCcd: 1_000_000, spentMicroCcd: 0, reservations: { [key]: 1_000_000 } });
  const d = deps({ finalizeIntent: async () => ({ state: "rejected", transaction: "tx-poll-r", reject: "Failed" }) });
  const out = await handleGrant(store, { tx: "tx-poll-r", sessionId: s1.id }, d);
  assert.equal(out.status ?? 200, 409);
  const global = await store.get("global:budget");
  assert.equal(Number(global?.reservedMicroCcd ?? 0), 0);
  const after = await store.getSession(s1.id);
  assert.equal(Number(after?.reservedMicroCcd ?? 0), 0);
  assert.equal(Number(after?.spentMicroCcd ?? 0), 0, "no licence, no charge");
});

test("an uncertain attempt becomes retryable once its signed expiry has passed", async () => {
  const s1 = session();
  const key = intentKey({ sessionId: s1.id, offerId: 5, brief: paidBrief });
  const store = memStore({
    sessions: { [s1.id]: s1 },
    intents: {
      [key]: {
        sessionId: s1.id, offerId: 5, brief: paidBrief, state: "not-landed",
        nonce: "4", expiry: String(Date.now() - 60_000), priceMicroCcd: "1000000",
      },
    },
  });
  let signs = 0;
  const d = deps({
    reconcileUnknown: async () => ({ state: "not-landed" }),
    submitPurchase: async ({ store: st, key: k, intent }) => {
      signs += 1;
      await st.set(k, { ...intent, state: "sent", transaction: "tx-fresh" });
      return { outcome: "sent", transaction: "tx-fresh" };
    },
    finalizeIntent: async ({ store: st, key: k }) => {
      const it = await st.get(k);
      await st.set(k, { ...it, state: "finalized", grant: grant() });
      return { state: "finalized", transaction: "tx-fresh", grant: grant() };
    },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 1, "an expired attempt may be retried");
  assert.equal(out.status ?? 200, 200);
});

test("a reservation lost in a write race is retried, not double spent", async () => {
  const { reserve } = await import("../../server/budget.mjs");
  const backing = new Map();
  let conflicts = 0;

  const store = {
    async get(k) { return backing.get(k) ?? null; },
    async set(k, v) { backing.set(k, v); },
    // Simulate another instance winning the write on the first attempt.
    async update(k, mutate) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const current = backing.get(k) ?? null;
        const next = mutate(current);
        if (next === undefined) return { ok: false, value: current };
        if (k === "global:budget" && conflicts === 0) {
          conflicts += 1;
          backing.set(k, { ...next, spentMicroCcd: (next.spentMicroCcd ?? 0) + 0 }); // pretend a rival wrote
          continue;
        }
        backing.set(k, next);
        return { ok: true, value: next };
      }
      return { ok: false, value: backing.get(k) ?? null };
    },
    async create(k, v) { if (backing.has(k)) return false; backing.set(k, v); return true; },
  };

  backing.set("session:a", { id: "a", capMicroCcd: 1_000_000, spentMicroCcd: 0, reservedMicroCcd: 0, reservations: {}, purchases: [] });
  const out = await reserve(store, { sessionId: "a", intentKey: "intent-1", price: 1_000_000, offerId: 5, globalCap: 1_000_000 });
  assert.equal(out.ok, true, "the retry succeeds");
  assert.equal(backing.get("global:budget").reservedMicroCcd, 1_000_000);

  const again = await reserve(store, { sessionId: "a", intentKey: "intent-1", price: 1_000_000, offerId: 5, globalCap: 1_000_000 });
  assert.equal(again.ok, true, "same intent is idempotent");
  assert.equal(backing.get("global:budget").reservedMicroCcd, 1_000_000, "not reserved twice");
});

test("a reservation is held while pending and committed once on finality", async () => {
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  let signs = 0;
  const d = deps({
    submitPurchase: async ({ store: st, key, intent }) => {
      signs += 1;
      await st.set(key, { ...intent, state: "sent", transaction: "tx-hold" });
      return { outcome: "sent", transaction: "tx-hold" };
    },
    finalizeIntent: async ({ store: st, key }) => {
      const it = await st.get(key);
      return { state: "pending", transaction: it.transaction };
    },
  });

  const first = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(signs, 1);
  const globalWhilePending = await store.get("global:budget");
  assert.equal(globalWhilePending.reservedMicroCcd, 1_000_000, "spend is held while pending, not unbooked");

  // A different offer in the same session cannot spend the held money.
  const second = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 9 }, d);
  assert.equal(signs, 1, "the held reservation blocks a second signature");
  assert.equal(second.status, 429);
});

function allocDeps(unsold = [9, 10, 11]) {
  return deps({
    readOffer: async (id) => (unsold.includes(Number(id)) ? { ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 } : null),
  });
}

function withSessions(ids) {
  const sessions = {};
  for (const id of ids) sessions[id] = { ...session(1_000_000), id };
  return memStore({ sessions, intents: { "pool:offers": { offers: [9, 10, 11] } } });
}

test("two fresh sessions are allocated distinct unsold offers", async () => {
  const store = withSessions(["a".repeat(32), "b".repeat(32)]);
  const d = allocDeps();
  const a = await handleOffer(store, { sessionId: "a".repeat(32) }, d);
  const b = await handleOffer(store, { sessionId: "b".repeat(32) }, d);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(JSON.parse(a.body).offerId, JSON.parse(b.body).offerId);
});

test("the same session keeps its offer across reloads and retries", async () => {
  const store = withSessions(["c".repeat(32)]);
  const d = allocDeps();
  const first = JSON.parse((await handleOffer(store, { sessionId: "c".repeat(32) }, d)).body);
  const second = JSON.parse((await handleOffer(store, { sessionId: "c".repeat(32) }, d)).body);
  assert.equal(first.offerId, second.offerId);
  assert.equal(second.reused, true);
});

test("a depleted pool refuses honestly instead of inventing an offer", async () => {
  const store = withSessions(["d".repeat(32)]);
  const d = allocDeps([]);
  const out = await handleOffer(store, { sessionId: "d".repeat(32) }, d);
  assert.equal(out.status, 409);
  assert.equal(JSON.parse(out.body).depleted, true);
});

test("a sold offer is skipped and the next unsold one is allocated", async () => {
  const store = withSessions(["e".repeat(32)]);
  const d = deps({
    readOffer: async (id) => {
      const n = Number(id);
      if (n === 9) return { ...liveOffer, offerId: 9, creator: "cd".repeat(32), tokenId: 1294, purchasedBy: "ab".repeat(32) };
      return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294 };
    },
  });
  const out = await handleOffer(store, { sessionId: "e".repeat(32) }, d);
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.body).offerId, 10, "the sold offer is not handed out");
});

test("a purchase for an offer this session was not allocated is refused", async () => {
  const s1 = { ...session(1_000_000), id: "f".repeat(32), offerId: 9 };
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const d = deps({ readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 10 }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.parse(out.body).error, /different offer/);
});

test("a claim whose holder session is gone is released", async () => {
  const store = withSessions(["g".repeat(32)]);
  await store.create("offer-claim:9", { sessionId: "z".repeat(32), at: new Date().toISOString() });
  const d = allocDeps();
  const out = await handleOffer(store, { sessionId: "g".repeat(32) }, d);
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.body).offerId, 9, "an orphaned claim does not strand the offer");
});

test("forced overlap: a session mid-allocation keeps its offer, and nobody else gets it", async () => {
  const store = withSessions(["a".repeat(32), "b".repeat(32)]);
  const d = allocDeps();

  // A writes its claim, then stalls before writing its session (this is the race).
  await store.create("offer-claim:9", { sessionId: "a".repeat(32), at: new Date().toISOString() });
  const aSession = await store.getSession("a".repeat(32));
  assert.equal(aSession.offerId, undefined, "the session copy has not been written yet");

  // B arrives inside that window. It must not be handed A's offer.
  const b = await handleOffer(store, { sessionId: "b".repeat(32) }, d);
  assert.equal(b.status, 200);
  assert.notEqual(JSON.parse(b.body).offerId, 9, "B cannot take an offer A already claimed");

  // A comes back: it still gets its own offer, claimed but not yet recorded.
  const a = await handleOffer(store, { sessionId: "a".repeat(32) }, d);
  assert.equal(JSON.parse(a.body).offerId, 9, "A keeps the offer it claimed");
  assert.equal(JSON.parse(a.body).reused, true);
});

test("a claim held by a session that really holds the offer is respected", async () => {
  const store = withSessions(["i".repeat(32), "j".repeat(32)]);
  await store.create("offer-claim:9", { sessionId: "j".repeat(32), at: new Date().toISOString() });
  await store.update(`session:${"j".repeat(32)}`, (doc) => (doc ? { ...doc, offerId: 9 } : undefined));
  const d = allocDeps();
  const out = await handleOffer(store, { sessionId: "i".repeat(32) }, d);
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.body).offerId, 10, "a genuinely held offer is not stolen");
});

test("the operator cannot release a live claim", async () => {
  // There is no release path: deleting a claim and clearing the holder's cache is
  // two writes with a window between them. An abandoned claim recovers on its own.
  const store = withSessions(["k".repeat(32), "l".repeat(32)]);
  await store.create("offer-claim:9", { sessionId: "k".repeat(32), at: new Date().toISOString() });
  process.env.CLEARED_ADMIN_TOKEN = "test-token";
  try {
    const out = await handlePoolAdmin(store, { token: "test-token", release: [9] });
    assert.equal(out.status, 400, "a release-only request is not a pool operation");
    assert.equal((await store.get("offer-claim:9"))?.sessionId, "k".repeat(32), "the claim survives");
    const other = await handleOffer(store, { sessionId: "l".repeat(32) }, allocDeps());
    assert.notEqual(JSON.parse(other.body).offerId, 9, "nobody else is handed the held offer");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
  }
});

test("registration validates the offer shape before it is admitted", async () => {
  const { handlePoolAdmin } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  try {
    const store = memStore({ intents: {} });
    const d = deps({
      readOffer: async (id) => {
        const n = Number(id);
        if (n === 40) return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294, scope: "paid-social:GB:30d" };
        if (n === 41) return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294, price: 5_000_000 };
        return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294 };
      },
    });
    const out = await handlePoolAdmin(store, { token: "t", offers: [40, 41, 42] }, d);
    const body = JSON.parse(out.body);
    assert.deepEqual(body.accepted, [42]);
    assert.equal(body.rejected.length, 2);
    assert.equal(body.live, 1);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("capacity is derived from the pool row, so overlapping registrations cannot overshoot", async () => {
  const { handlePoolAdmin } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "2";
  try {
    const store = memStore({ intents: {} });
    const d = deps({ readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
    await Promise.all([
      handlePoolAdmin(store, { token: "t", offers: [20, 21] }, d),
      handlePoolAdmin(store, { token: "t", offers: [22, 23] }, d),
    ]);
    const row = await store.get("pool:offers");
    const live = row.offers.filter((o) => o.state === "live");
    assert.equal(live.length, 2, "the target holds across concurrent registrations");
    assert.equal((await store.get("pool:slots")), null, "no separate counter exists to drift");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("a sold offer is marked dead in the same row and frees capacity", async () => {
  const store = memStore({ intents: { "pool:offers": { target: 2, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }] } } });
  const sid = "s".repeat(32);
  store.sessions.set(sid, { ...session(1_000_000), id: sid });
  const d = deps({
    readOffer: async (id) => (Number(id) === 9
      ? { ...liveOffer, offerId: 9, purchasedBy: "ab".repeat(32) }
      : { ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }),
  });
  await handleOffer(store, { sessionId: sid }, d);
  const row = await store.get("pool:offers");
  assert.equal(row.offers.find((o) => Number(o.id) === 9).state, "dead");
  assert.equal(row.offers.filter((o) => o.state === "live").length, 1, "one live offer remains");
});

test("a pool row from before the rewrite still works", async () => {
  const store = memStore({ intents: { "pool:offers": { offers: [9, 10] } } });
  const sid = "u".repeat(32);
  store.sessions.set(sid, { ...session(1_000_000), id: sid });
  const out = await handleOffer(store, { sessionId: sid }, allocDeps([9, 10]));
  assert.equal(out.status, 200, "a bare id list is read as live offers");
});

test("a session that already bought gets no second allocation", async () => {
  const s1 = { ...session(1_000_000), id: "m".repeat(32), offerId: 9, purchases: [{ offerId: 9, transaction: "tx-bought" }] };
  const store = memStore({ intents: { "pool:offers": { offers: [10, 11] } }, sessions: { [s1.id]: s1 } });
  const d = allocDeps([10, 11]);
  const out = await handleOffer(store, { sessionId: s1.id }, d);
  assert.equal(out.status, 409);
  assert.equal(JSON.parse(out.body).alreadyPurchased, true);
  assert.equal(await store.get("offer-claim:10"), null, "no scarce offer is claimed after a purchase");
});

test("an expired session cannot claim an offer", async () => {
  const old = { ...session(1_000_000), id: "n".repeat(32), createdAt: Date.now() - 7 * 60 * 60 * 1000 };
  const store = memStore({ intents: { "pool:offers": { offers: [9] } }, sessions: { [old.id]: old } });
  const out = await handleOffer(store, { sessionId: old.id }, allocDeps([9]));
  assert.equal(out.status, 401);
  assert.equal(await store.get("offer-claim:9"), null);
});

test("two instances cannot both take over the same stale claim", async () => {
  const store = withSessions(["p".repeat(32), "q".repeat(32)]);
  await store.create("offer-claim:9", { sessionId: "z".repeat(32), at: new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString() });
  const d = allocDeps([9, 10]);
  const [a, b] = await Promise.all([
    handleOffer(store, { sessionId: "p".repeat(32) }, d),
    handleOffer(store, { sessionId: "q".repeat(32) }, d),
  ]);
  const ids = [a, b].map((r) => (r.status === 200 ? JSON.parse(r.body).offerId : null));
  assert.notDeepEqual(ids, [9, 9], "one offer is never handed to both");
});

test("a cached offer id is not reused once another session holds the claim", async () => {
  // The session copy is a cache. Only the live claim may hand an offer back.
  const s = { ...session(1_000_000), id: "u".repeat(32), offerId: 9 };
  const other = { ...session(1_000_000), id: "v".repeat(32) };
  const store = memStore({ sessions: { [s.id]: s, [other.id]: other }, intents: { "pool:offers": { offers: [9, 10, 11] } } });
  await store.create("offer-claim:9", { sessionId: "v".repeat(32), at: new Date().toISOString() });
  const out = await handleOffer(store, { sessionId: s.id }, allocDeps());
  assert.equal(out.status, 200);
  assert.notEqual(JSON.parse(out.body).offerId, 9, "the cached id is not handed back");
  assert.equal(JSON.parse(out.body).offerId, 10);
});

test("a stale cached offer id cannot authorise a purchase", async () => {
  const s1 = { ...session(1_000_000), id: "w".repeat(32), offerId: 9 };
  const store = memStore({ sessions: { [s1.id]: s1 } });
  await store.create("offer-claim:9", { sessionId: "x".repeat(32), at: new Date().toISOString() });
  let signs = 0;
  const d = deps({
    submitPurchase: async () => { signs += 1; throw new Error("must not sign"); },
    readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }),
  });
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 9 }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.parse(out.body).error, /different offer/);
  assert.equal(signs, 0, "an offer somebody else holds is never bought from a cache");
});

test("a purchase still goes through when the session holds the live claim but lost its cache", async () => {
  const s1 = { ...session(1_000_000), id: "y".repeat(32) };
  const store = memStore({ sessions: { [s1.id]: s1 } });
  const d = deps({ readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 9 }, d);
  assert.notEqual(out.status, 409, "the claim, not the cache, authorises the purchase");
});

test("registration is bounded by pool slots across overlapping runs", async () => {
  const { handlePoolAdmin } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "2";
  try {
    const store = memStore({ intents: {} });
    const d = deps({ readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
    await Promise.all([
      handlePoolAdmin(store, { token: "t", offers: [20, 21] }, d),
      handlePoolAdmin(store, { token: "t", offers: [22, 23] }, d),
    ]);
    const pool = (await store.get("pool:offers"))?.offers ?? [];
    assert.equal(pool.length, 2, "the target holds across concurrent registrations");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});


test("a full pool of sold or expired offers refills from the status scan alone", async () => {
  // No browser, no judge, no /api/offer: the operator's own scan must return the
  // capacity of offers that can never be handed out.
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  try {
    const live = (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 });
    const store = memStore({ intents: { "pool:offers": { target: 3, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }, { id: 11, state: "live" }] } } });
    const d = deps({
      readOffer: async (id) => {
        const n = Number(id);
        if (n === 9) return { ...live(9), purchasedBy: "ab".repeat(32) };
        if (n === 10) return { ...live(10), expiryMs: Date.now() - 1_000 };
        if (n === 11) return { ...live(11), active: false };
        return live(n);
      },
    });
    const status = JSON.parse((await handlePoolStatus(store, { token: "t" }, d)).body);
    assert.deepEqual(status.unsold, [], "nothing can be handed out");
    assert.deepEqual(status.dead, [9, 10, 11]);
    assert.equal(status.slots, 3, "the scan itself returns the capacity");
    assert.deepEqual((await store.get("pool:offers")).offers.map((o) => o.state), ["dead", "dead", "dead"]);

    const reg = JSON.parse((await handlePoolAdmin(store, { token: "t", offers: [12, 13, 14] }, d)).body);
    assert.deepEqual(reg.accepted, [12, 13, 14], "a refill fits the capacity the scan reported");
    assert.equal(reg.slots, 0);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("a read that failed is neither dead nor unsold", async () => {
  // A node hiccup must not free capacity that is really taken, nor offer a
  // licence nobody can buy.
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  try {
    const store = memStore({ intents: { "pool:offers": { target: 3, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }, { id: 11, state: "live" }] } } });
    const d = deps({
      // A transport failure throws; a definitive "no such offer" returns null and
      // is handled as dead elsewhere.
      readOffer: async (id) => {
        if (Number(id) === 10) throw new Error("node timeout");
        return { ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 };
      },
    });
    const status = JSON.parse((await handlePoolStatus(store, { token: "t" }, d)).body);
    assert.deepEqual(status.unreadable, [10]);
    assert.deepEqual(status.unsold.map((u) => u.id), [9, 11]);
    assert.equal((await store.get("pool:offers")).offers.find((o) => Number(o.id) === 10).state, "live", "the row keeps it");
    assert.equal(status.slots, 0, "its capacity stays taken");

    const again = await handleOffer(store, { sessionId: "missing" }, d);
    assert.equal(again.status, 401, "and a failed read never reaches an allocation");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("a compare-and-set that runs out of retries reports no registration", async () => {
  // The row was never written, so the answer must not claim it was.
  process.env.CLEARED_ADMIN_TOKEN = "t";
  try {
    const store = memStore({ intents: {} });
    const starved = { ...store, update: async (_key, _mutate) => ({ ok: false, value: null }) };
    const d = deps({ readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
    const out = JSON.parse((await handlePoolAdmin(starved, { token: "t", offers: [30] }, d)).body);
    assert.deepEqual(out.accepted, [], "nothing was written, so nothing was admitted");
    assert.deepEqual(out.pool, []);
    assert.equal(out.slots, 3);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
  }
});

test("a claim held by an expired session is reclaimed", async () => {
  const expired = { ...session(1_000_000), id: "v".repeat(32), createdAt: Date.now() - 7 * 60 * 60 * 1000 };
  const store = memStore({ intents: { "pool:offers": { offers: [9] } }, sessions: { [expired.id]: expired } });
  await store.create("offer-claim:9", { sessionId: expired.id, at: new Date().toISOString() });
  const fresh = { ...session(1_000_000), id: "w".repeat(32) };
  await store.setSession(fresh.id, fresh);
  const out = await handleOffer(store, { sessionId: fresh.id }, allocDeps([9]));
  assert.equal(out.status, 200, "an expired holder does not keep the offer");
  assert.equal(JSON.parse(out.body).offerId, 9);
});

test("a pool entry for an offer that does not exist is marked dead", async () => {
  const { handlePoolStatus } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  try {
    const store = memStore({ intents: { "pool:offers": { target: 3, offers: [{ id: 9, state: "live" }, { id: 99, state: "live" }] } } });
    const d = deps({ readOffer: async (id) => (Number(id) === 99 ? null : { ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }) });
    const out = await handlePoolStatus(store, { token: "t" }, d);
    const body = JSON.parse(out.body);
    assert.deepEqual(body.dead, [99]);
    assert.equal(body.live, 1, "a missing offer stops holding capacity");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
  }
});

test("only the contract's own rejection counts as an absent offer", async () => {
  const { offerIsMissing } = await import("../../server/core.mjs");
  const receive = (name) => ({ tag: "RejectedReceive", contractAddress: { index: 13087n, subindex: 0n }, receiveName: name, rejectReason: -1 });
  assert.equal(offerIsMissing({ tag: "success", returnValue: "00", usedEnergy: 1n }), false);
  assert.equal(offerIsMissing({ tag: "failure", reason: receive("cleared.getOffer") }), true, "UnknownOffer is a definite absence");
  assert.equal(offerIsMissing({ tag: "failure", reason: receive("cleared.purchase") }), false, "a rejection of another entrypoint says nothing");
  assert.equal(offerIsMissing({ tag: "failure", reason: { tag: "MissingEntrypoint" } }), false, "wrong contract or old module is ambiguous");
  assert.equal(offerIsMissing({ tag: "failure", reason: { tag: "OutOfEnergy" } }), false);
  assert.equal(offerIsMissing({ tag: "failure", reason: null }), false, "an undecodable reject is ambiguous");
});

test("a definitively absent offer frees its capacity; an ambiguous read does not", async () => {
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  try {
    const store = memStore({ intents: { "pool:offers": { target: 3, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }, { id: 11, state: "live" }] } } });
    const d = deps({
      readOffer: async (id) => {
        const n = Number(id);
        if (n === 9) return null;               // the contract says it is gone
        if (n === 10) throw new Error("timeout"); // nobody knows
        return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294 };
      },
    });
    const status = JSON.parse((await handlePoolStatus(store, { token: "t" }, d)).body);
    assert.deepEqual(status.dead, [9]);
    assert.deepEqual(status.unreadable, [10]);
    assert.deepEqual(status.unsold.map((u) => u.id), [11]);
    assert.equal(status.slots, 1, "only the absent offer returns capacity");

    // Allocation follows the same rule: skip the unknown, bury the absent.
    const sid = "s".repeat(32);
    store.sessions.set(sid, { ...session(1_000_000), id: sid });
    const out = await handleOffer(store, { sessionId: sid }, d);
    assert.equal(JSON.parse(out.body).offerId, 11, "the live offer is still the one handed out");
    assert.equal((await store.get("pool:offers")).offers.find((o) => Number(o.id) === 10).state, "live", "the ambiguous one survives");
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("registration uses the same eligibility gate as allocation", async () => {
  // A revoked offer, or one from another creator, must never be registered: it
  // would spend live capacity on something no judge can be handed, and the pool
  // would read as full while the page said depleted.
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  const { CONFIG } = await import("../../server/core.mjs");
  const savedCreator = CONFIG.creator;
  try {
    CONFIG.creator = "cd".repeat(32);
    const store = memStore({ intents: {} });
    const d = deps({
      readOffer: async (id) => {
        const n = Number(id);
        if (n === 40) return { ...liveOffer, offerId: 40, active: false, creator: "cd".repeat(32), tokenId: 1294 };
        if (n === 41) return { ...liveOffer, offerId: 41, creator: "ee".repeat(32), tokenId: 1294 };
        return { ...liveOffer, offerId: n, creator: "cd".repeat(32), tokenId: 1294 };
      },
    });
    const out = JSON.parse((await handlePoolAdmin(store, { token: "t", offers: [40, 41, 42] }, d)).body);
    assert.deepEqual(out.accepted, [42], "only the eligible offer is admitted");
    assert.deepEqual(out.rejected.map((r) => r.id).sort((a, b) => a - b), [40, 41]);
    assert.match(out.rejected.find((r) => r.id === 40).reason, /not active/);
    assert.match(out.rejected.find((r) => r.id === 41).reason, /creator/);
    assert.equal(out.live, 1, "a refused offer never holds capacity");
    assert.equal(out.slots, 2);
  } finally {
    CONFIG.creator = savedCreator;
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("the registry nonce is decoded strictly: 01 + u64 only", async () => {
  const { decodeWalletNonce } = await import("../../server/core.mjs");
  const framed = "01" + Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]).toString("hex");
  const ok = decodeWalletNonce(framed);
  assert.equal(ok.ok, true);
  assert.equal(ok.nonce, 2n);

  const zero = decodeWalletNonce("00" + Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]).toString("hex"));
  assert.equal(zero.ok, false);
  assert.match(zero.reason, /tagged 00/);

  assert.equal(decodeWalletNonce("020000000000000000").ok, false, "a wrong tag is refused");
  assert.equal(decodeWalletNonce("01" + "02").ok, false, "a truncated response is refused");
  assert.equal(decodeWalletNonce("").ok, false, "an empty response is refused");
});

test("an offer pinned to a stale wallet nonce is never allocated", async () => {
  const store = withSessions(["x".repeat(32)]);
  const d = deps({
    readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294, expectedNonce: 1 }),
    readWalletNonce: async () => ({ ok: true, nonce: 2n }),
  });
  const out = await handleOffer(store, { sessionId: "x".repeat(32) }, d);
  assert.equal(out.status, 409);
  const body = JSON.parse(out.body);
  assert.equal(body.depleted, true);
  assert.match(JSON.stringify(body.tried), /stale wallet nonce/);
  assert.equal(await store.get("offer-claim:9"), null, "no claim is taken for an unbuyable offer");
});

test("a stale pin is refused before signing, not after paying gas", async () => {
  const s1 = session(1_000_000);
  const store = memStore({ sessions: { [s1.id]: s1 } });
  let signs = 0;
  const d = deps({
    readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294, expectedNonce: 1 }),
    readWalletNonce: async () => ({ ok: true, nonce: 2n }),
    submitPurchase: async () => { signs += 1; return { outcome: "sent", transaction: "tx-never" }; },
  });
  const out = await purchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.parse(out.body).error, /stale wallet nonce/);
  assert.equal(signs, 0);
});

test("registration refuses an offer pinned to a stale nonce", async () => {
  const { handlePoolAdmin } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  try {
    const store = memStore({ intents: {} });
    const d = deps({
      readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294, expectedNonce: 1 }),
      readWalletNonce: async () => ({ ok: true, nonce: 2n }),
    });
    const out = await handlePoolAdmin(store, { token: "t", offers: [9] }, d);
    const body = JSON.parse(out.body);
    assert.deepEqual(body.accepted, []);
    assert.match(body.rejected[0].reason, /stale wallet nonce/);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
  }
});

test("the nonce decoder refuses trailing junk instead of truncating it", async () => {
  const { decodeWalletNonce } = await import("../../server/core.mjs");
  const good = "01" + Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]).toString("hex");
  assert.equal(decodeWalletNonce(good).ok, true);
  // Buffer.from("…zz", "hex") would quietly stop at the bad digits and read as a
  // perfectly good nonce, so these have to be refused before decoding.
  assert.equal(decodeWalletNonce(good + "zz").ok, false, "junk after nine bytes is refused");
  assert.equal(decodeWalletNonce(good + "f").ok, false, "a half-written ninth byte is refused");
  assert.equal(decodeWalletNonce(good.slice(0, -1)).ok, false, "an odd number of hex digits is refused");
  assert.equal(decodeWalletNonce("0200000000000000").ok, false, "a bare u64 without the framing byte is refused");
  assert.equal(decodeWalletNonce("zz" + good.slice(2)).ok, false, "a non-hex tag is refused");
});

test("an unreachable registry on allocation is a refusal, not a crash", async () => {
  const store = withSessions(["q".repeat(32)]);
  const d = deps({
    readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }),
    readWalletNonce: async () => { throw new Error("node unreachable"); },
  });
  const out = await handleOffer(store, { sessionId: "q".repeat(32) }, d);
  assert.equal(out.status, 409, "a failing nonce read refuses honestly instead of 500");
  const body = JSON.parse(out.body);
  assert.equal(body.depleted, true);
  assert.match(JSON.stringify(body.tried), /wallet nonce unavailable/);
  assert.equal(await store.get("offer-claim:9"), null, "an unread nonce claims nothing");
});

test("a pin that went stale frees pool capacity without a browser visiting", async () => {
  // Codex P2 on 4ac8681: allocation marks the stale offer dead, but the operator's
  // scan still called it unsold and reported no free slot, so a refill could not
  // add a replacement until a browser happened to run the allocation branch.
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "2";
  try {
    const store = memStore({ intents: { "pool:offers": { target: 2, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }] } } });
    const d = deps({
      readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294, expectedNonce: 2 }),
      readWalletNonce: async () => ({ ok: true, nonce: 3n }),
    });
    const status = JSON.parse((await handlePoolStatus(store, { token: "t" }, d)).body);
    assert.deepEqual(status.unsold, [], "a stale pin is not unsold");
    assert.deepEqual(status.dead, [9, 10]);
    assert.equal(status.slots, 2, "the scan itself returns the capacity");
    assert.deepEqual((await store.get("pool:offers")).offers.map((o) => o.state), ["dead", "dead"]);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("a nonce the status scan cannot read is neither dead nor unsold", async () => {
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "2";
  try {
    const store = memStore({ intents: { "pool:offers": { target: 2, offers: [{ id: 9, state: "live" }, { id: 10, state: "live" }] } } });
    const d = deps({
      readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294 }),
      readWalletNonce: async () => { throw new Error("registry unreachable"); },
    });
    const status = JSON.parse((await handlePoolStatus(store, { token: "t" }, d)).body);
    assert.deepEqual(status.dead, [], "an unread nonce never marks an offer dead");
    assert.deepEqual(status.unsold, []);
    assert.deepEqual(status.unreadable, [9, 10]);
    assert.equal(status.slots, 0, "the offers keep their capacity");
    assert.deepEqual((await store.get("pool:offers")).offers.map((o) => o.state), ["live", "live"]);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

test("one unreadable nonce does not abort a registration batch", async () => {
  const { handlePoolAdmin } = await import("../../server/routes.mjs");
  process.env.CLEARED_ADMIN_TOKEN = "t";
  process.env.CLEARED_POOL_TARGET = "3";
  try {
    const store = memStore({ intents: {} });
    const d = deps({
      readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: Number(id) === 9 ? 1294 : 1295 }),
      readWalletNonce: async (tokenId) => {
        if (Number(tokenId) === 1294) throw new Error("registry unreachable");
        return { ok: true, nonce: 2n };
      },
    });
    const out = await handlePoolAdmin(store, { token: "t", offers: [9, 10] }, d);
    const body = JSON.parse(out.body);
    assert.deepEqual(body.accepted, [10], "the readable offer is still registered");
    assert.equal(body.rejected.length, 1);
    assert.match(body.rejected[0].reason, /wallet nonce unavailable/);
  } finally {
    delete process.env.CLEARED_ADMIN_TOKEN;
    delete process.env.CLEARED_POOL_TARGET;
  }
});

/** The wire form of `cleared.getOffer`, so a test can pin u64 values exactly. */
function encodeOffer(over = {}) {
  const {
    creator = "cd".repeat(32), tokenId = 1294n, expectedNonce = 2n, assetHash = clipHash,
    scope = "paid-social:EU:30d", price = 1_000_000n, expiryMs = 20_000_000_000_000n,
    active = true, purchasedBy = null,
  } = over;
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const scopeBytes = Buffer.from(scope, "utf8");
  const scopeLen = Buffer.alloc(4); scopeLen.writeUInt32LE(scopeBytes.length);
  const parts = [
    Buffer.from(creator, "hex"), u64(tokenId), u64(expectedNonce), Buffer.from(assetHash, "hex"),
    scopeLen, scopeBytes, u64(price), u64(expiryMs), Buffer.from([active ? 1 : 0]),
  ];
  parts.push(purchasedBy ? Buffer.concat([Buffer.from([1]), Buffer.from(purchasedBy, "hex")]) : Buffer.from([0]));
  return Buffer.concat(parts).toString("hex");
}

test("a u64 offer keeps its exact token id and nonce beyond Number.MAX_SAFE_INTEGER", () => {
  const big = 9007199254740993n; // 2^53 + 1: Number() rounds it down to 2^53
  const offer = decodeOffer(encodeOffer({ tokenId: big, expectedNonce: big }));
  assert.equal(offer.tokenId, big);
  assert.equal(offer.expectedNonce, big);
  assert.notEqual(offer.expectedNonce, BigInt(Number(big)), "a rounded value is not the same number");
});

test("allocation queries the exact token id, not a rounded one", async () => {
  const big = 9007199254740993n;
  const store = withSessions(["w".repeat(32)]);
  let asked = null;
  const d = deps({
    readOffer: async () => decodeOffer(encodeOffer({ tokenId: big, expectedNonce: 2n })),
    readWalletNonce: async (tokenId) => { asked = tokenId; return { ok: true, nonce: 2n }; },
  });
  const out = await handleOffer(store, { sessionId: "w".repeat(32) }, d);
  assert.equal(out.status, 200);
  assert.equal(asked, big, "the registry is asked about the token the offer names");
});

test("a nonce one above a rounded match is still a stale pin", async () => {
  // 2^53 + 1 and 2^53 are the same Number, so a rounded comparison would call
  // this a match. The offer names one of them and the registry the other.
  const pinned = 9007199254740993n;
  const registry = 9007199254740992n;
  assert.equal(Number(pinned), Number(registry), "precondition: Number loses the difference");
  const store = withSessions(["v".repeat(32)]);
  const d = deps({
    readOffer: async (id) => ({ ...liveOffer, offerId: Number(id), creator: "cd".repeat(32), tokenId: 1294n, expectedNonce: pinned }),
    readWalletNonce: async () => ({ ok: true, nonce: registry }),
  });
  const out = await handleOffer(store, { sessionId: "v".repeat(32) }, d);
  assert.equal(out.status, 409);
  assert.match(JSON.stringify(JSON.parse(out.body).tried), /stale wallet nonce/);
});

test("the campaign token gate compares exact u64 values, not rounded ones", async () => {
  const { parseTokenId } = await import("../../server/core.mjs");
  const big = 9007199254740993n; // 2^53 + 1
  assert.equal(parseTokenId(String(big)), big, "the env value keeps its exact value");
  assert.throws(() => parseTokenId("1294abc"), /decimal u64/);
  assert.equal(parseTokenId("18446744073709551615"), 18446744073709551615n, "the u64 maximum itself is valid");
  // A value the on-chain u64 cannot hold would otherwise start the service with a
  // gate no real offer can satisfy, instead of reporting the configuration error.
  assert.throws(() => parseTokenId("18446744073709551616"), /above the u64 maximum/);

  const campaign = { ...config, tokenId: big };
  const exact = checkPurchase({ brief: paidBrief, offerId: 5, offer: { ...liveOffer, offerId: 5, tokenId: big }, config: campaign, clipHash });
  assert.equal(exact.ok, true, "the configured token is accepted");
  // The two differ by one and are the same Number, so a rounded gate would pass this.
  const nearMiss = checkPurchase({ brief: paidBrief, offerId: 5, offer: { ...liveOffer, offerId: 5, tokenId: 9007199254740992n }, config: campaign, clipHash });
  assert.match(nearMiss.reason, /different agent token/);
});
