import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  checkPurchase, grantIsOurs, requiredScope, intentKey, sessionAllows, sessionIsUsable, buyerHex, CONFIG,
} from "../../server/core.mjs";
import { handlePurchase, handleGrant, DEPS } from "../../server/routes.mjs";

const clipHash = createHash("sha256").update("clip").digest("hex");
const config = { priceMicroCcd: 1_000_000n, maxSpendPerSession: 1_000_000n, clipHash, contract: 13087n };
const paidBrief = { use: "paid", market: "EU", termDays: 30 };
const OUR_BUYER = buyerHex();

const liveOffer = {
  active: true, purchasedBy: null, expiryMs: Date.now() + 60_000,
  scope: "paid-social:EU:30d", assetHash: clipHash, price: 1_000_000,
};

const check = (over = {}) =>
  checkPurchase({ brief: paidBrief, offerId: 5, offer: { ...liveOffer, offerId: 5 }, config, clipHash, ...over });

function memStore(seed = {}) {
  const intents = new Map(Object.entries(seed.intents ?? {}));
  const sessions = new Map(Object.entries(seed.sessions ?? {}));
  return {
    intents, sessions,
    async get(k) { return intents.get(k) ?? null; },
    async set(k, v) { intents.set(k, v); },
    async getSession(id) { return sessions.get(id) ?? null; },
    async setSession(id, v) { sessions.set(id, v); },
    async findByTransaction(tx) {
      for (const [key, value] of intents) if (value?.transaction === tx) return { key, value };
      return null;
    },
  };
}

const grant = (over = {}) => ({
  offerId: 5, buyer: OUR_BUYER, creator: "cd".repeat(32), assetHash: clipHash,
  scope: "paid-social:EU:30d", paid: 1_000_000, grantedAtMs: Date.now(), ...over,
});
function paidSocialScope() { return "paid-social:EU:30d"; }

function deps(over = {}) {
  return { ...DEPS, clipHash, readOffer: async () => ({ ...liveOffer, offerId: 5 }), ...over };
}

function session(cap = 1_000_000) {
  return { id: "s".repeat(32), createdAt: Date.now(), capMicroCcd: cap, spent: 0, purchases: [] };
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

  const first = await handlePurchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d);
  const second = await handlePurchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d);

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
    handlePurchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d),
    handlePurchase(store, { sessionId: session().id, brief: paidBrief, offerId: 5 }, d),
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
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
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
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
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
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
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
  const out = await handlePurchase(store, { sessionId: s1.id, brief: paidBrief, offerId: 5 }, d);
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
