import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveCoverage } from '../coverage.mjs';
import { planPurchase } from '../brief-request.mjs';
import { sameScope } from '../scope.mjs';

// Deterministic pseudo-random cases, so a failure is reproducible from the seed.
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const HASH = 'ab'.repeat(32);
const BRANDS = ['North Brisa Trial', 'North Brisa Rival'];
const CHANNELS = ['paid-social', 'organic'];
const TERRITORIES = ['US', 'EU'];
const DAYS = ['2026-12-01', '2026-12-05', '2026-12-08', '2026-12-10', '2026-12-15'];

function makeCase(random) {
  const placement = {
    creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr',
    licensee: BRANDS[Math.floor(random() * BRANDS.length)],
    channel: CHANNELS[Math.floor(random() * CHANNELS.length)],
    territory: TERRITORIES[Math.floor(random() * TERRITORIES.length)],
    start: DAYS[Math.floor(random() * 3)],
    endExclusive: DAYS[2 + Math.floor(random() * 3)],
  };
  const offers = Array.from({ length: 4 }, (_, index) => ({
    id: index + 1,
    assetHash: HASH,
    creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr',
    licensee: BRANDS[Math.floor(random() * BRANDS.length)],
    channel: CHANNELS[Math.floor(random() * CHANNELS.length)],
    territory: TERRITORIES[Math.floor(random() * TERRITORIES.length)],
    runStart: DAYS[Math.floor(random() * 3)],
    runEndExclusive: DAYS[2 + Math.floor(random() * 3)],
    priceMicroCcd: String(100 + Math.floor(random() * 900)),
    active: random() > 0.15,
    expiry: random() > 0.15 ? '2030-01-01' : '2020-01-01',
  }));
  const holdings = random() > 0.5 ? [{
    assetHash: HASH,
    creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr',
    licensee: placement.licensee,
    channel: placement.channel,
    territory: placement.territory,
    start: placement.start,
    endExclusive: placement.endExclusive,
  }] : [];
  return { placement, offers, holdings };
}

test('every plan keeps its invariants across random briefs and offers', () => {
  const random = rng(20261203);
  const nowMs = Date.parse('2026-12-01T00:00:00.000Z');
  for (let index = 0; index < 200; index += 1) {
    const { placement, offers, holdings } = makeCase(random);
    if (!(Date.parse(placement.start) < Date.parse(placement.endExclusive))) continue;
    const coverage = deriveCoverage({ brief: { assetHash: HASH, placements: [placement] }, holdings });
    const plan = planPurchase({ coverage, offers, nowMs });

    const label = `case ${index}`;
    // A request may only reference an offer that passed every check.
    for (const request of plan.requests) {
      const source = offers.find((offer) => String(offer.id) === request.offerId);
      assert.ok(source, `${label}: request references unknown offer`);
      assert.equal(source.active, true, `${label}: inactive offer recommended`);
      assert.notEqual(source.expiry, '2020-01-01', `${label}: expired offer recommended`);
      // A request must be in the asset's scope.
      assert.ok(sameScope(source, request), `${label}: out-of-scope offer recommended`);
      assert.equal(request.priceMicroCcd, String(BigInt(source.priceMicroCcd)), `${label}: price differs`);
    }
    // The total is the sum of distinct offers actually recommended.
    const distinct = new Set(plan.requests.map((request) => request.offerId));
    assert.equal(distinct.size, plan.requests.length, `${label}: duplicate offer counted twice`);
    const total = plan.requests.reduce((sum, request) => sum + BigInt(request.priceMicroCcd), 0n);
    assert.equal(plan.totalMicroCcd, total.toString(), `${label}: total is not the sum`);
    // Complete means nothing is left and the cap holds.
    if (plan.complete) {
      assert.equal(plan.unmet.length, 0, `${label}: complete with unmet spans`);
      assert.equal(plan.withinCap, true, `${label}: complete above cap`);
      if (plan.needed) assert.ok(plan.requests.length > 0, `${label}: complete with no request`);
    }
    // A covered brief buys nothing.
    if (coverage.covered) {
      assert.equal(plan.needed, false, `${label}: buying what is already held`);
      assert.equal(plan.requests.length, 0, `${label}: request for covered brief`);
    }
  }
});
