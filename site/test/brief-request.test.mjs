import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveCoverage } from '../coverage.mjs';
import { planPurchase } from '../brief-request.mjs';

const asset = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const coverageFor = (placements, holdings = []) =>
  deriveCoverage({ brief: { assetHash: asset, placements }, holdings });

const placement = { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-15' };
const offer = (overrides = {}) => ({
  id: 7, assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
  runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '650000', active: true, expiry: '2030-01-01',
  purchasedBy: null, ...overrides,
});

test('a fully covered brief asks for nothing', () => {
  const coverage = coverageFor([{ ...placement, endExclusive: '2026-12-08' }], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-01', endExclusive: '2026-12-08',
  }]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer()] });
  assert.equal(plan.needed, false);
  assert.equal(plan.requests.length, 0);
});

test('a gap selects the cheapest covering offer and names the exact span', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 9, priceMicroCcd: '900000' }), offer({ id: 8, priceMicroCcd: '700000' })],
  });
  assert.equal(plan.needed, true);
  assert.equal(plan.requests[0].offerId, '8');
  assert.equal(plan.requests[0].priceMicroCcd, '700000');
  assert.deepEqual(plan.requests[0].covers, { start: '2026-12-01', endExclusive: '2026-12-15' });
  assert.equal(plan.requests[0].offerId, '8');
});

test('an offer that covers part of the gap buys only that part and reports the rest', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ runEndExclusive: '2026-12-10' })] });
  assert.deepEqual(plan.requests.map((request) => request.covers),
    [{ start: '2026-12-01', endExclusive: '2026-12-10' }]);
  assert.deepEqual(plan.unmet.map((entry) => entry.covers),
    [{ start: '2026-12-10', endExclusive: '2026-12-15' }]);
  assert.equal(plan.complete, false);
  assert.equal(plan.reason, 'PARTIAL_COVERAGE');
});

test('a gap at the front does not block buying a span behind it', () => {
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-01', endExclusive: '2026-12-05',
  }]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, runStart: '2026-12-08', runEndExclusive: '2026-12-15', priceMicroCcd: '100' })],
  });
  assert.deepEqual(plan.requests.map((request) => request.covers),
    [{ start: '2026-12-08', endExclusive: '2026-12-15' }]);
  assert.deepEqual(plan.unmet.map((entry) => entry.covers),
    [{ start: '2026-12-05', endExclusive: '2026-12-08' }]);
  assert.equal(plan.complete, false);
});

test('a wrong-territory offer is named as such, not silently skipped', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ territory: 'EU' })] });
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'TERRITORY' }]);
});

test('a price cap excludes offers above it and says why', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ priceMicroCcd: '900000' })], priceCapMicroCcd: '800000' });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'ABOVE_CAP');
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'ABOVE_CAP' }]);
});

test('an inactive offer is never offered', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ active: false })] });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
});

test('offers are compared as integers, not strings', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, priceMicroCcd: '9' }), offer({ id: 2, priceMicroCcd: '10' })],
  });
  assert.equal(plan.requests[0].offerId, '1');
});

test('another creator\'s offer is refused even when window and price fit', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ creator: '3esksk1MSKmPdxkB2Q6y7km23gTmCz4MGEJyC8GJ81fAEZUjjW' })] });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'CREATOR' }]);
});

test('creator addresses are compared case-sensitively, because Base58 is', () => {
  const coverage = coverageFor([placement]);
  // One character differs only in case. Concordium addresses treat that as a
  // different account, so the offer must not match.
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ creator: '3RAoGfw2vFuaHcxG1GYSxu3Po16KhTKnRTJbsFLVUu75FnFuMM' })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'CREATOR' }]);
});

test('an asset hash still matches when its hex case differs', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ assetHash: asset.toUpperCase() })] });
  assert.equal(plan.requests[0].offerId, '7');
});

test('an offer dated with an impossible calendar date is refused, not rolled over', () => {
  const coverage = coverageFor([placement]);
  // Refused in the list, not thrown: one bad record must not lose the others.
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ runStart: '2026-02-30' })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'INVALID_WINDOW' }]);
});

test('a middle gap prefers one offer that closes every span, not the cheapest sliver', () => {
  // Held 5-10 Dec, requested 1-15, so the missing spans are 1-5 and 10-15.
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  assert.deepEqual(coverage.assets[0].missing, [
    { start: '2026-12-01', endExclusive: '2026-12-05' },
    { start: '2026-12-10', endExclusive: '2026-12-15' },
  ]);
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' }),
      offer({ id: 2, runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '900' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.requests[0].offerId, '2', 'the whole-window offer, not the cheap sliver');
  assert.deepEqual(plan.requests[0].covers, { start: '2026-12-01', endExclusive: '2026-12-15' });
});

test('without a whole-window offer it asks per span and reports what stays unmet', () => {
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' })],
  });
  assert.equal(plan.complete, false);
  assert.equal(plan.reason, 'PARTIAL_COVERAGE');
  assert.deepEqual(plan.requests.map((request) => request.covers.start), ['2026-12-01']);
  assert.deepEqual(plan.unmet.map((u) => u.covers), [{ start: '2026-12-10', endExclusive: '2026-12-15' }]);
});

test('every uncovered placement is planned, not just the first', () => {
  const coverage = deriveCoverage({
    brief: {
      assetHash: asset,
      placements: [
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-05' },
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'EU', start: '2026-12-01', endExclusive: '2026-12-05' },
      ],
    },
  });
  assert.equal(coverage.assets.length, 2);
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, territory: 'US', runStart: '2026-12-01', runEndExclusive: '2026-12-05' }),
      offer({ id: 2, territory: 'EU', runStart: '2026-12-01', runEndExclusive: '2026-12-05' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map((request) => request.territory).sort(), ['EU', 'US']);
});

test('the price cap applies to the total when several offers are needed', () => {
  const coverage = deriveCoverage({
    brief: {
      assetHash: asset,
      placements: [
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-05' },
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'EU', start: '2026-12-01', endExclusive: '2026-12-05' },
      ],
    },
  });
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, territory: 'US', runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '700' }),
      offer({ id: 2, territory: 'EU', runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '700' }),
    ],
    priceCapMicroCcd: '1000',
  });
  assert.equal(plan.requests.length, 2);
  assert.equal(plan.totalMicroCcd, '1400');
  assert.equal(plan.withinCap, false);
  assert.equal(plan.complete, false);
  assert.equal(plan.reason, 'TOTAL_ABOVE_CAP');
});

test('an offer without an explicit price is malformed, never free', () => {
  const coverage = coverageFor([placement]);
  for (const price of [undefined, null, '', 'abc', -1, 1.5]) {
    const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ priceMicroCcd: price })] });
    assert.equal(plan.requests.length, 0, String(price));
    assert.deepEqual(plan.rejected, [{ id: '7', reason: 'INVALID_PRICE' }], String(price));
  }
});

test('channel and territory case differences are not coverage', () => {
  const upper = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'us',
    start: '2026-12-01', endExclusive: '2026-12-15',
  }]);
  assert.equal(upper.covered, false);
  const channel = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'Paid-Social', territory: 'US',
    start: '2026-12-01', endExclusive: '2026-12-15',
  }]);
  assert.equal(channel.covered, false);
});

test('a cheaper split plan beats a dearer whole-window offer', () => {
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' }),
      offer({ id: 2, runStart: '2026-12-10', runEndExclusive: '2026-12-15', priceMicroCcd: '100' }),
      offer({ id: 3, runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '900' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.equal(plan.totalMicroCcd, '200');
  assert.deepEqual(plan.requests.map((request) => request.offerId), ['1', '2']);
});

test('a complete whole-window offer beats an incomplete split plan even when dearer', () => {
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' }),
      offer({ id: 3, runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '900' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map((request) => request.offerId), ['3']);
});

test('an offer that is not explicitly active is refused as malformed', () => {
  const coverage = coverageFor([placement]);
  for (const active of [undefined, 'true', 1, null]) {
    const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ active })] });
    assert.equal(plan.requests.length, 0, String(active));
    assert.deepEqual(plan.rejected, [{ id: '7', reason: 'NOT_ACTIVE' }], String(active));
  }
});

test('duplicate placements are bought once, not twice', () => {
  const coverage = deriveCoverage({
    brief: {
      assetHash: asset,
      placements: [
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-15' },
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-15' },
      ],
    },
  });
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: 5, priceMicroCcd: '650000' })] });
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.totalMicroCcd, '650000');
  assert.equal(plan.complete, true);
});

test('one single-sale offer cannot be counted twice for two spans', () => {
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  // One offer spans only 1-5; it would be picked for the first span and, if not
  // deduplicated, counted again for nothing.
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' })],
  });
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.totalMicroCcd, '100');
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.unmet.map((entry) => entry.covers.start), ['2026-12-10']);
});

test('an offer scoped to another brand is refused even when everything else matches', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ licensee: 'North Brisa Rival Trial' })] });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'LICENSEE' }]);
});

test('the same window for two brands is two scopes, not a duplicate', () => {
  const coverage = deriveCoverage({
    brief: {
      assetHash: asset,
      placements: [
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-05' },
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Rival Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-05' },
      ],
    },
  });
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 1, licensee: 'North Brisa Trial', runEndExclusive: '2026-12-05' }),
      offer({ id: 2, licensee: 'North Brisa Rival Trial', runEndExclusive: '2026-12-05' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map((request) => request.offerId).sort(), ['1', '2']);
  assert.deepEqual(plan.requests.map((request) => request.licensee).sort(), ['North Brisa Rival Trial', 'North Brisa Trial']);
});

test('an offer whose expiry has passed is refused, even with active true', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    nowMs: Date.parse('2026-12-02T00:00:00.000Z'),
    offers: [offer({ expiry: '2026-12-01T00:00:00.000Z' })],
  });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'EXPIRED' }]);
});

test('an offer without a readable expiry is refused rather than assumed live', () => {
  const coverage = coverageFor([placement]);
  for (const expiry of [undefined, null, '', 'soon', -1]) {
    const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ expiry })] });
    assert.equal(plan.requests.length, 0, String(expiry));
    assert.deepEqual(plan.rejected, [{ id: '7', reason: 'NO_EXPIRY' }], String(expiry));
  }
});

test('one broad offer closing two sub-windows is bought once and merged', () => {
  const coverage = deriveCoverage({
    brief: {
      assetHash: asset,
      placements: [
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-05' },
        { creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US', start: '2026-12-10', endExclusive: '2026-12-15' },
      ],
    },
  });
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: 3, priceMicroCcd: '900' })] });
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.totalMicroCcd, '900');
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests[0].spans, [
    { start: '2026-12-01', endExclusive: '2026-12-05' },
    { start: '2026-12-10', endExclusive: '2026-12-15' },
  ]);
});

test('one broad offer closes two placements in the same scope for one price', () => {
  const coverage = coverageFor([
    { ...placement, start: '2026-12-01', endExclusive: '2026-12-05' },
    { ...placement, start: '2026-12-10', endExclusive: '2026-12-15' },
  ]);
  const plan = planPurchase({
    coverage,
    offers: [
      offer({ id: 2, runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '500' }),
      offer({ id: 3, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '300' }),
      offer({ id: 4, runStart: '2026-12-10', runEndExclusive: '2026-12-15', priceMicroCcd: '300' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.requests[0].offerId, '2');
  assert.equal(plan.totalMicroCcd, '500');
});

test('an uncoverable leading span does not stop the later span being planned', () => {
  // Held 5-10 Dec leaves 1-5 and 10-15 missing. Only the later span has an
  // offer, so the plan must still recommend it and name 1-5 as uncovered.
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [offer({ id: 1, runStart: '2026-12-10', runEndExclusive: '2026-12-15', priceMicroCcd: '100' })],
  });
  assert.equal(plan.complete, false);
  assert.equal(plan.reason, 'PARTIAL_COVERAGE');
  assert.deepEqual(plan.requests.map((request) => request.covers), [
    { start: '2026-12-10', endExclusive: '2026-12-15' },
  ]);
  assert.deepEqual(plan.unmet.map((entry) => entry.covers), [
    { start: '2026-12-01', endExclusive: '2026-12-05' },
  ]);
});

test('each request claims only the days its own offer closes', () => {
  // Two abutting placements closed by two different offers must not each claim
  // the whole merged window.
  const coverage = coverageFor([
    { ...placement, start: '2026-12-01', endExclusive: '2026-12-05' },
    { ...placement, start: '2026-12-05', endExclusive: '2026-12-15' },
  ]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [
      offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' }),
      offer({ id: 2, runStart: '2026-12-05', runEndExclusive: '2026-12-15', priceMicroCcd: '100' }),
    ],
  });
  assert.equal(plan.complete, true);
  const spans = plan.requests.flatMap((request) => request.spans)
    .map((span) => `${span.start}/${span.endExclusive}`).sort();
  assert.deepEqual(spans, ['2026-12-01/2026-12-05', '2026-12-05/2026-12-15']);
});

test('overlapping offers each report only the boundary they close', () => {
  // Three abutting placements. Offer 1 could reach Dec 10 and offer 2 starts at
  // Dec 5, so without the reconstruction boundary both would claim Dec 5-10.
  const coverage = coverageFor([
    { ...placement, start: '2026-12-01', endExclusive: '2026-12-05' },
    { ...placement, start: '2026-12-05', endExclusive: '2026-12-10' },
    { ...placement, start: '2026-12-10', endExclusive: '2026-12-15' },
  ]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [
      offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-10', priceMicroCcd: '100' }),
      offer({ id: 2, runStart: '2026-12-05', runEndExclusive: '2026-12-15', priceMicroCcd: '100' }),
    ],
  });
  assert.equal(plan.complete, true);
  const spans = plan.requests.flatMap((request) => request.spans)
    .map((span) => `${span.start}/${span.endExclusive}`);
  assert.deepEqual(spans, ['2026-12-01/2026-12-05', '2026-12-05/2026-12-15']);
});

test('a wider offer records the exact window the purchase brief must use', () => {
  // The buyer requires the brief's dates to equal the offer's, so a 1-10 offer
  // covering a 1-5 placement is bought as 1-10. The request says both.
  const coverage = coverageFor([{ ...placement, start: '2026-12-01', endExclusive: '2026-12-05' }]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [offer({ id: 4, runStart: '2026-12-01', runEndExclusive: '2026-12-10', priceMicroCcd: '100' })],
  });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests[0].covers, { start: '2026-12-01', endExclusive: '2026-12-05' });
  assert.deepEqual(plan.requests[0].purchaseWindow, { start: '2026-12-01', endExclusive: '2026-12-10' });
});

test('an offer with a recorded sale is refused as unbuyable', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ purchasedBy: '0xabc' })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'SOLD' }]);
});

test('an offer whose creator authority changed is refused as unbuyable', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ authorityValid: false })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'AUTHORITY' }]);
});

test('an oversized numeric expiry is refused, not read as never expiring', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [offer({ expiry: '9'.repeat(400) })],
  });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected.map((entry) => entry.reason), ['NO_EXPIRY']);
});

test('an offer without a usable uint64 id is refused, not recommended', () => {
  for (const bad of [undefined, null, 'abc', -1, 1.5, '18446744073709551616']) {
    const coverage = coverageFor([placement]);
    const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: bad })] });
    assert.equal(plan.requests.length, 0, `id ${String(bad)}`);
    assert.equal(plan.complete, false, `id ${String(bad)}`);
    assert.deepEqual(plan.rejected, [{ id: null, reason: 'INVALID_ID' }], `id ${String(bad)}`);
  }
});

test('two territories with one offer each do not refuse each other', () => {
  const coverage = coverageFor([
    { ...placement, territory: 'US' },
    { ...placement, territory: 'EU' },
  ]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [
      offer({ id: 1, territory: 'US', priceMicroCcd: '100' }),
      offer({ id: 2, territory: 'EU', priceMicroCcd: '100' }),
    ],
  });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.requests.map((request) => request.offerId).sort(), ['1', '2']);
  assert.deepEqual(plan.rejected, []);
});

test('a padded or zero-padded id is refused, because the buyer refuses it', () => {
  for (const bad of [' 7 ', '07', '+7', '7.0']) {
    const coverage = coverageFor([placement]);
    const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: bad })] });
    assert.equal(plan.requests.length, 0, `id ${JSON.stringify(bad)}`);
    assert.deepEqual(plan.rejected, [{ id: null, reason: 'INVALID_ID' }], `id ${JSON.stringify(bad)}`);
  }
  // The canonical forms the buyer accepts are accepted here too, and are
  // reported in the same spelling.
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: '7' })] });
  assert.deepEqual(plan.requests.map((request) => request.offerId), ['7']);
});

test('the same offer id with different terms is refused, not bought twice', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [
      offer({ id: 7, runStart: '2026-12-01', runEndExclusive: '2026-12-08', priceMicroCcd: '100' }),
      offer({ id: 7, runStart: '2026-12-08', runEndExclusive: '2026-12-15', priceMicroCcd: '100' }),
    ],
  });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'CONFLICTING_ID' }]);
});

test('the same offer pasted twice is one offer, not two', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ id: 7 }), offer({ id: 7 })] });
  assert.equal(plan.requests.length, 1);
  assert.equal(plan.totalMicroCcd, '650000');
  assert.equal(plan.complete, true);
});

// The catalogue is the real source of offers: readOffers() nests the scope under
// `terms`, names the end of the window `runEnd`, stores the window and expiry in
// milliseconds and calls the price `price`. A preview that cannot read that
// record cannot recommend anything the purchase flow would sell.
const catalogueOffer = (overrides = {}) => ({
  id: '7',
  terms: {
    creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', agentTokenId: '1', expectedWalletNonce: '0',
    assetHash: asset, licensee: 'North Brisa Trial', channel: 'paid-social', territory: 'US',
    runStart: String(Date.parse('2026-12-01T00:00:00.000Z')),
    runEnd: String(Date.parse('2026-12-15T00:00:00.000Z')),
    termsDigest: 'cd'.repeat(32),
  },
  price: '650000', expiry: String(Date.parse('2030-01-01T00:00:00.000Z')),
  active: true, purchasedBy: null, deployment: 'testnet',
  ...overrides,
});

test('a catalogue offer record is planned exactly like the readable form', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [catalogueOffer()] });
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.rejected, []);
  assert.equal(plan.requests[0].offerId, '7');
  assert.equal(plan.requests[0].priceMicroCcd, '650000');
  assert.deepEqual(plan.requests[0].covers, { start: '2026-12-01', endExclusive: '2026-12-15' });
  assert.deepEqual(plan.requests[0].purchaseWindow, { start: '2026-12-01', endExclusive: '2026-12-15' });
});

test('a catalogue window off a day boundary is refused, and the rest still plans', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [
      catalogueOffer({ id: '1', terms: { ...catalogueOffer().terms, runStart: String(Date.parse('2026-12-01T12:00:00.000Z')) } }),
      catalogueOffer({ id: '2' }),
    ],
  });
  assert.deepEqual(plan.rejected, [{ id: '1', reason: 'INVALID_WINDOW' }]);
  assert.deepEqual(plan.requests.map((request) => request.offerId), ['2']);
  assert.equal(plan.complete, true);
});

test('out-of-range catalogue values do not prevent choosing a valid offer', () => {
  const plan = planPurchase({
    coverage: coverageFor([placement]),
    nowMs: NOW,
    offers: [
      catalogueOffer({ id: '1', terms: { ...catalogueOffer().terms, runEnd: '8640000086400000' } }),
      catalogueOffer({ id: '2', price: '18446744073709551616' }),
      catalogueOffer({ id: '3', expiry: 1n << 1024n }),
      catalogueOffer({ id: '4' }),
    ],
  });
  assert.deepEqual(plan.rejected, [
    { id: '1', reason: 'INVALID_WINDOW' },
    { id: '2', reason: 'INVALID_PRICE' },
    { id: '3', reason: 'NO_EXPIRY' },
  ]);
  assert.deepEqual(plan.requests.map((request) => request.offerId), ['4']);
  assert.equal(plan.complete, true);
});

test('an offer with no sale state is refused rather than read as unsold', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, nowMs: NOW, offers: [offer({ purchasedBy: undefined })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'NO_SALE_STATE' }]);
});

test('duplicates that disagree only on sale state are a conflict, not a clean offer', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    nowMs: NOW,
    offers: [offer({ id: 7 }), offer({ id: 7, purchasedBy: '3taiUp5fxPdCzJY63XfVGcUeJMnne7ZFLdVztPxMWohQR4iuNK' })],
  });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: '7', reason: 'CONFLICTING_ID' }]);
});

test('a finalized grant is read as a held right, not as empty coverage', () => {
  const coverage = deriveCoverage({
    brief: { assetHash: asset, placements: [placement] },
    holdings: [{
      assetHash: asset, creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr', licenseeHash: 'North Brisa Trial',
      channel: 'paid-social', territory: 'US',
      runStart: '2026-12-01', runEnd: '2026-12-15',
      tx: 'ab'.repeat(32), offerId: '4', deployment: 'testnet',
    }],
  });
  assert.equal(coverage.covered, true);
  assert.equal(coverage.missingDays, 0);
});
