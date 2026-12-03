import assert from 'node:assert/strict';
import test from 'node:test';
import { complement, deriveCoverage, mergeSpans } from '../coverage.mjs';

const asset = 'ab'.repeat(32);

const brief = (placements) => ({ assetHash: asset, placements });
const holding = (overrides = {}) => ({
  assetHash: asset,
  creator: 'ccd:test:creator',
  channel: 'paid-social',
  territory: 'US',
  start: '2026-12-01',
  endExclusive: '2026-12-08',
  ...overrides,
});
const placement = (overrides = {}) => ({
  creator: 'ccd:test:creator',
  channel: 'paid-social',
  territory: 'US',
  start: '2026-12-01',
  endExclusive: '2026-12-08',
  ...overrides,
});

test('an identically held placement is fully covered and costs nothing', () => {
  const result = deriveCoverage({ brief: brief([placement()]), holdings: [holding()] });
  assert.equal(result.covered, true);
  assert.equal(result.missingDays, 0);
  assert.equal(result.cost, 'zero');
  assert.deepEqual(result.assets[0].missing, []);
  assert.deepEqual(result.assets[0].covered, [{ start: '2026-12-01', endExclusive: '2026-12-08' }]);
});

test('a brief that extends a held window reports only the extra days', () => {
  const result = deriveCoverage({
    brief: brief([placement({ endExclusive: '2026-12-15' })]),
    holdings: [holding()],
  });
  assert.equal(result.covered, false);
  assert.equal(result.cost, 'purchase');
  assert.equal(result.missingDays, 7);
  assert.deepEqual(result.assets[0].missing, [{ start: '2026-12-08', endExclusive: '2026-12-15' }]);
});

test('a gap between two holdings is reported exactly, and adjacency is not a gap', () => {
  const held = [holding({ endExclusive: '2026-12-04' }), holding({ start: '2026-12-06', endExclusive: '2026-12-10' })];
  const result = deriveCoverage({ brief: brief([placement({ endExclusive: '2026-12-10' })]), holdings: held });
  assert.deepEqual(result.assets[0].missing, [{ start: '2026-12-04', endExclusive: '2026-12-06' }]);
  assert.equal(result.missingDays, 2);

  const adjacent = deriveCoverage({
    brief: brief([placement({ endExclusive: '2026-12-10' })]),
    holdings: [holding({ endExclusive: '2026-12-05' }), holding({ start: '2026-12-05', endExclusive: '2026-12-10' })],
  });
  assert.equal(adjacent.covered, true);
});

test('a different territory or channel is not covered by the same dates', () => {
  for (const mismatch of [{ territory: 'EU' }, { channel: 'organic' }]) {
    const result = deriveCoverage({ brief: brief([placement(mismatch)]), holdings: [holding()] });
    assert.equal(result.covered, false);
    assert.equal(result.missingDays, 7);
  }
});

test('a holding on another asset does not count', () => {
  const result = deriveCoverage({ brief: brief([placement()]), holdings: [holding({ assetHash: 'cd'.repeat(32) })] });
  assert.equal(result.covered, false);
  assert.equal(result.missingDays, 7);
});

test('a holding from another creator does not count when the brief names one', () => {
  const result = deriveCoverage({ brief: brief([placement()]), holdings: [holding({ creator: 'ccd:test:other' })] });
  assert.equal(result.covered, false);
});

test('several placements accumulate their uncovered days', () => {
  const result = deriveCoverage({
    brief: brief([
      placement(),
      placement({ territory: 'EU', start: '2026-12-08', endExclusive: '2026-12-12' }),
    ]),
    holdings: [holding()],
  });
  assert.equal(result.missingDays, 4);
  assert.equal(result.assets[1].missingDays, 4);
  assert.equal(result.assets[0].missingDays, 0);
});

test('a zero-day or inverted placement is refused', () => {
  assert.throws(() => deriveCoverage({
    brief: brief([placement({ start: '2026-12-08', endExclusive: '2026-12-08' })]),
  }), (error) => error.code === 'INVALID_INPUT');
  assert.throws(() => deriveCoverage({
    brief: brief([placement({ start: '2026-12-09', endExclusive: '2026-12-08' })]),
  }), (error) => error.code === 'INVALID_INPUT');
});

test('the interval helpers are pure and keep half-open boundaries', () => {
  assert.deepEqual(mergeSpans([{ start: 0, end: 2 }, { start: 2, end: 3 }, { start: 5, end: 6 }]),
    [{ start: 0, end: 3 }, { start: 5, end: 6 }]);
  assert.deepEqual(complement({ start: 0, end: 6 }, [{ start: 2, end: 4 }]),
    [{ start: 0, end: 2 }, { start: 4, end: 6 }]);
  assert.deepEqual(complement({ start: 0, end: 2 }, [{ start: 0, end: 4 }]), []);
});
