import test from "node:test";
import assert from "node:assert/strict";
import { planForBrief, BRIEF_DEFAULTS } from "../brief.js";

const coveredBrief = { ...BRIEF_DEFAULTS }; // organic, EU, 30 days
const paidBrief = { use: "paid", market: "EU", termDays: 30 };
const unsupportedMarket = { use: "paid", market: "GB", termDays: 30 };
const unsupportedTerm = { use: "paid", market: "EU", termDays: 60 };

test("a covered brief spends nothing", () => {
  const plan = planForBrief(coveredBrief);
  assert.equal(plan.spendMicroCcd, 0);
  assert.equal(plan.purchases.length, 0);
  assert.equal(plan.blocked, false);
  assert.equal(plan.decisions.find((d) => d.id === "clip").status, "covered");
});

test("the paid variant buys exactly one missing permission", () => {
  const plan = planForBrief(paidBrief);
  assert.equal(plan.spendMicroCcd, 1_000_000);
  assert.equal(plan.purchases.length, 1);
  assert.equal(plan.purchases[0].id, "clip");
  assert.equal(plan.purchases[0].offerId, 8, "the creator's live, unsold testnet offer");
  assert.equal(plan.blocked, false);
  // Everything else is still zero-cost: no incidental spend.
  assert.equal(plan.decisions.filter((d) => d.status === "purchase").length, 1);
});

test("an unsupported market stops the purchase rather than paying anyway", () => {
  const plan = planForBrief(unsupportedMarket);
  assert.equal(plan.blocked, true);
  assert.equal(plan.spendMicroCcd, 0, "no offer means no payment");
  const clip = plan.decisions.find((d) => d.id === "clip");
  assert.equal(clip.status, "unsupported");
  assert.match(clip.reason, /EU/);
});

test("an unsupported term stops the purchase", () => {
  const plan = planForBrief(unsupportedTerm);
  assert.equal(plan.blocked, true);
  assert.equal(plan.spendMicroCcd, 0);
  assert.equal(plan.decisions.find((d) => d.id === "clip").status, "unsupported");
});

test("an excluded asset is never paid for and never blocks", () => {
  const plan = planForBrief({ use: "paid", market: "EU", termDays: 30 });
  const stock = plan.decisions.find((d) => d.id === "stock");
  assert.equal(stock.status, "excluded");
  assert.equal(stock.priceMicroCcd, 0);
  assert.equal(plan.blocked, false);
});

test("a required asset with no offer blocks rather than paying elsewhere", () => {
  const assets = {
    footage: {
      title: "Second unit footage",
      kind: "video",
      licence: { use: "organic", markets: ["EU"], maxTermDays: 30, expires: null },
      offer: null,
    },
  };
  const plan = planForBrief({ use: "paid", market: "EU", termDays: 30 }, { assets });
  assert.equal(plan.blocked, true);
  assert.equal(plan.spendMicroCcd, 0);
  assert.match(plan.decisions[0].reason, /no creator-approved offer/);
});

test("changing the brief changes the decision, and the spend follows it", () => {
  const organic = planForBrief(coveredBrief);
  const paid = planForBrief(paidBrief);
  assert.notEqual(organic.spendMicroCcd, paid.spendMicroCcd);
  assert.equal(organic.decisions.find((d) => d.id === "clip").status, "covered");
  assert.equal(paid.decisions.find((d) => d.id === "clip").status, "purchase");
});

test("a grant already held for the requested scope is coverage, not a second purchase", () => {
  const plan = planForBrief({ use: "paid", market: "EU", termDays: 30 }, { heldScopes: { clip: "paid-social:EU:30d" } });
  assert.equal(plan.spendMicroCcd, 0);
  assert.equal(plan.purchases.length, 0);
  assert.equal(plan.decisions.find((d) => d.id === "clip").status, "covered");

  const other = planForBrief({ use: "paid", market: "GB", termDays: 30 }, { heldScopes: { clip: "paid-social:EU:30d" } });
  assert.equal(other.decisions.find((d) => d.id === "clip").status, "unsupported", "a different scope is still not covered");
});

test("a licence past its own expiry covers nothing", () => {
  const now = Date.parse("2027-04-01T00:00:00Z");
  const assets = {
    photo: {
      title: "Kitchen window", kind: "still",
      licence: { use: "paid", markets: ["EU"], maxTermDays: 30, expires: "2027-03-31" },
      offer: null,
    },
  };
  const after = planForBrief({ use: "paid", market: "EU", termDays: 30 }, { assets, now });
  assert.notEqual(after.decisions[0].status, "covered");
  const before = planForBrief({ use: "paid", market: "EU", termDays: 30 }, { assets, now: Date.parse("2027-03-01T00:00:00Z") });
  assert.equal(before.decisions[0].status, "covered");
});
