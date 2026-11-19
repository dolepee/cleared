import test from "node:test";
import assert from "node:assert/strict";
import { checkPurchase, requiredScope, intentKey } from "../../server/purchase-service.mjs";

const clipHash = "a6f5294e3b41d19791f9fb307ddbaa7747b1911c70e714fbaf44be441a56d943";
const config = { priceMicroCcd: 1_000_000n, maxSpendPerSession: 1_000_000n, clipHash };

const paidBrief = { use: "paid", market: "EU", termDays: 30 };
const liveOffer = {
  offerId: 0,
  active: true,
  purchasedBy: null,
  expiryMs: Date.now() + 60_000,
  scope: "paid-social:EU:30d",
  assetHash: clipHash,
  price: 1_000_000,
};

const check = (over = {}) =>
  checkPurchase({ brief: paidBrief, offerId: 0, offer: liveOffer, config, sessionSpent: 0n, alreadyPaid: null, ...over });

test("a matching brief, offer, scope, hash and amount is authorised", () => {
  const verdict = check();
  assert.equal(verdict.ok, true);
  assert.equal(verdict.plan.purchases.length, 1);
});

test("a covered brief needs no purchase and is refused", () => {
  const verdict = check({ brief: { use: "organic", market: "EU", termDays: 30 } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /exactly one purchase/);
});

test("an unsupported market is refused before any signing", () => {
  const verdict = check({ brief: { use: "paid", market: "GB", termDays: 30 } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /cannot be cleared/);
});

test("an offer whose scope differs from the brief is refused", () => {
  const verdict = check({ offer: { ...liveOffer, scope: "paid-social:GB:30d" } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /does not match/);
});

test("an offer bound to a different asset hash is refused", () => {
  const verdict = check({ offer: { ...liveOffer, assetHash: "11".repeat(32) } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not bound to the clip/);
});

test("a price above the approved amount is refused", () => {
  const verdict = check({ offer: { ...liveOffer, price: 5_000_000 } });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /not the approved/);
});

test("sold, inactive and expired offers are all refused", () => {
  assert.equal(check({ offer: { ...liveOffer, purchasedBy: "ab".repeat(32) } }).ok, false);
  assert.match(check({ offer: { ...liveOffer, purchasedBy: "ab".repeat(32) } }).reason, /already been sold/);
  assert.match(check({ offer: { ...liveOffer, active: false } }).reason, /not active/);
  assert.match(check({ offer: { ...liveOffer, expiryMs: Date.now() - 1 } }).reason, /expired/);
});

test("the session spend limit is enforced", () => {
  const verdict = check({ sessionSpent: 1_000_000n });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /session spend limit/);
});

test("an existing intent is recovered instead of paying twice", () => {
  const verdict = check({ alreadyPaid: { transaction: "deadbeef" } });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.recovered, true);
  assert.equal(verdict.transaction, "deadbeef");
});

test("the scope a brief requires is derived from the brief, not the offer", () => {
  assert.equal(requiredScope({ use: "paid", market: "GB", termDays: 60 }), "paid-social:GB:60d");
});

test("the intent key is stable for the same intent and different across offers", () => {
  const a = intentKey({ sessionId: "s1", offerId: 0, brief: paidBrief });
  const b = intentKey({ sessionId: "s1", offerId: 0, brief: paidBrief });
  const c = intentKey({ sessionId: "s1", offerId: 1, brief: paidBrief });
  assert.equal(a, b);
  assert.notEqual(a, c);
});
