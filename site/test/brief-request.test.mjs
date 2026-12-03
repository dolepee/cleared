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
  assert.equal(plan.request, null);
});

test('a gap selects the cheapest covering offer and names the exact span', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 9, priceMicroCcd: '900000' }), offer({ id: 8, priceMicroCcd: '700000' })],
  });
  assert.equal(plan.needed, true);
  assert.equal(plan.request.offerId, '8');
  assert.equal(plan.request.priceMicroCcd, '700000');
  assert.deepEqual(plan.request.covers, { start: '2026-12-01', endExclusive: '2026-12-15' });
  assert.deepEqual(plan.request.alternatives, [{ offerId: '9', priceMicroCcd: '900000' }]);
});

test('an offer that does not span the whole gap is refused', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ runEndExclusive: '2026-12-10' })] });
  assert.equal(plan.request, null);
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
  assert.equal(plan.request, null);
  assert.equal(plan.reason, 'ABOVE_CAP');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'ABOVE_CAP' }]);
});

test('an inactive offer is never offered', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ active: false })] });
  assert.equal(plan.request, null);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
});

test('offers are compared as integers, not strings', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({
    coverage,
    offers: [offer({ id: 1, priceMicroCcd: '9' }), offer({ id: 2, priceMicroCcd: '10' })],
  });
  assert.equal(plan.request.offerId, '1');
});

test('another creator\'s offer is refused even when window and price fit', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ creator: 'ccd:test:someone-else' })] });
  assert.equal(plan.request, null);
  assert.equal(plan.reason, 'NO_MATCHING_OFFER');
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'CREATOR' }]);
});

test('creator addresses are compared case-sensitively, because Base58 is', () => {
  const coverage = coverageFor([placement]);
  // One character differs only in case. Concordium addresses treat that as a
  // different account, so the offer must not match.
  const plan = planPurchase({ coverage, offers: [offer({ creator: 'ccd:test:Creator' })] });
  assert.equal(plan.request, null);
  assert.deepEqual(plan.rejected, [{ id: 7, reason: 'CREATOR' }]);
});

test('an asset hash still matches when its hex case differs', () => {
  const coverage = coverageFor([placement]);
  const plan = planPurchase({ coverage, offers: [offer({ assetHash: asset.toUpperCase() })] });
  assert.equal(plan.request.offerId, '7');
});

test('an offer dated with an impossible calendar date is refused, not rolled over', () => {
  const coverage = coverageFor([placement]);
  assert.throws(
    () => planPurchase({ coverage, offers: [offer({ runStart: '2026-02-30' })] }),
    (error) => error.code === 'INVALID_INPUT' && /real calendar date/.test(error.message),
  );
});
