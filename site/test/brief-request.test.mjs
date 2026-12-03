import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveCoverage } from '../coverage.mjs';
import { planPurchase } from '../brief-request.mjs';

const asset = 'ab'.repeat(32);
const coverageFor = (placements, holdings = []) =>
  deriveCoverage({ brief: { assetHash: asset, placements }, holdings });

const placement = { creator: 'ccd:test:creator', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-15' };
const offer = (overrides = {}) => ({
  id: 7, assetHash: asset, creator: 'ccd:test:creator', channel: 'paid-social', territory: 'US',
  runStart: '2026-12-01', runEndExclusive: '2026-12-15', priceMicroCcd: '650000', active: true, ...overrides,
});

test('a fully covered brief asks for nothing', () => {
  const coverage = coverageFor([{ ...placement, endExclusive: '2026-12-08' }], [{
    assetHash: asset, creator: 'ccd:test:creator', channel: 'paid-social', territory: 'US',
    start: '2026-12-01', endExclusive: '2026-12-08',
  }]);
  const plan = planPurchase({ coverage, offers: [offer()] });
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

test('an offer that does not span the whole gap is refused', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ runEndExclusive: '2026-12-10' })] });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'WINDOW' }]);
});

test('a wrong-territory offer is named as such, not silently skipped', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ territory: 'EU' })] });
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'TERRITORY' }]);
});

test('a price cap excludes offers above it and says why', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ priceMicroCcd: '900000' })], priceCapMicroCcd: '800000' });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'ABOVE_CAP');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'ABOVE_CAP' }]);
});

test('an inactive offer is never offered', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ active: false })] });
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
  const plan = planPurchase({ coverage, offers: [offer({ creator: 'ccd:test:someone-else' })] });
  assert.equal(plan.requests.length, 0);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'CREATOR' }]);
});

test('creator addresses are compared case-sensitively, because Base58 is', () => {
  const coverage = coverageFor([placement]);
  // One character differs only in case. Concordium addresses treat that as a
  // different account, so the offer must not match.
  const plan = planPurchase({ coverage, offers: [offer({ creator: 'ccd:test:Creator' })] });
  assert.equal(plan.requests.length, 0);
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'CREATOR' }]);
});

test('an asset hash still matches when its hex case differs', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ assetHash: asset.toUpperCase() })] });
  assert.equal(plan.requests[0].offerId, '7');
});

test('an offer dated with an impossible calendar date is refused, not rolled over', () => {
  const coverage = coverageFor([placement]);
  assert.throws(
    () => planPurchase({ coverage, offers: [offer({ runStart: '2026-02-30' })] }),
    (error) => error.code === 'INVALID_INPUT' && /real calendar date/.test(error.message),
  );
});

test('a middle gap prefers one offer that closes every span, not the cheapest sliver', () => {
  // Held 5-10 Dec, requested 1-15, so the missing spans are 1-5 and 10-15.
  const coverage = coverageFor([placement], [{
    assetHash: asset, creator: 'ccd:test:creator', channel: 'paid-social', territory: 'US',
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
    assetHash: asset, creator: 'ccd:test:creator', channel: 'paid-social', territory: 'US',
    start: '2026-12-05', endExclusive: '2026-12-10',
  }]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, runStart: '2026-12-01', runEndExclusive: '2026-12-05', priceMicroCcd: '100' })],
  });
  assert.equal(plan.complete, false);
  assert.equal(plan.reason, 'PARTIAL_COVERAGE');
  assert.deepEqual(plan.requests.map((request) => request.covers.start), ['2026-12-01']);
  assert.deepEqual(plan.unmet, [{ covers: { start: '2026-12-10', endExclusive: '2026-12-15' } }]);
});
