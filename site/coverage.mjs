// Coverage derivation for a revised campaign brief.
//
// A brief asks for placements on one asset. Holdings are the grants a buyer
// already owns. This module answers one question with no network and no state:
// for each requested placement, which spans are already covered, and which
// spans still need a purchase. A fully covered request costs nothing, and
// nothing here can spend.
//
// Every placement names its licensee (brand), and every holding must name the
// same one. The licence is granted to a specific brand, so a grant for another
// brand is not coverage no matter how well its dates fit.

import { ensure } from './rights-scope.mjs';
import { normalizeScope, sameScope } from './scope.mjs';

const DAY = 86_400_000;

export function utcDay(value, label) {
  ensure(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'INVALID_INPUT',
    `${label} must be a UTC date in YYYY-MM-DD form.`);
  const [year, month, date] = value.split('-').map(Number);
  const parsed = Date.UTC(year, month - 1, date);
  // Date.parse rolls impossible dates over (2026-02-30 becomes 2 March), which
  // would quietly widen a licence window. Require the round trip to survive.
  const check = new Date(parsed);
  ensure(check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date,
    'INVALID_INPUT', `${label} is not a real calendar date.`);
  return parsed;
}

const day = utcDay;

const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);

// Merge half-open [start, end) spans. Adjacent spans merge because a grant that
// ends exactly where the next begins covers the boundary.
export function mergeSpans(spans) {
  const merged = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

// The parts of `requested` that `owned` does not cover, as half-open spans.
export function complement(requested, owned) {
  const gaps = [];
  let cursor = requested.start;
  for (const span of mergeSpans(owned)) {
    if (span.end <= cursor) continue;
    if (span.start >= requested.end) break;
    if (span.start > cursor) gaps.push({ start: cursor, end: Math.min(span.start, requested.end) });
    cursor = Math.max(cursor, span.end);
    if (cursor >= requested.end) break;
  }
  if (cursor < requested.end) gaps.push({ start: cursor, end: requested.end });
  return gaps;
}

function within(spans, requested) {
  return mergeSpans(spans)
    .filter((span) => span.end > requested.start && span.start < requested.end)
    .map((span) => ({ start: Math.max(span.start, requested.start), end: Math.min(span.end, requested.end) }));
}

const days = (spans) => Math.round(spans.reduce((total, span) => total + span.end - span.start, 0) / DAY);
const show = (spans) => spans.map((span) => ({ start: iso(span.start), endExclusive: iso(span.end) }));


function normalizePlacement(placement, assetHash, label) {
  // The scope is normalised once, by the same code that normalises an offer, so
  // a field cannot be compared one way here and another way there.
  return {
    ...normalizeScope({ ...placement, assetHash }, label),
    start: day(placement?.start, `${label} start`),
    endExclusive: day(placement?.endExclusive, `${label} exclusive end`),
  };
}

const dayOrNull = (value) => {
  try {
    return day(value, 'a held date');
  } catch {
    return null;
  }
};

/**
 * One held right, in the shape coverage reads.
 *
 * A finalized grant carries `licenseeHash`, `runStart` and `runEnd`; the page's
 * readable form carries `licensee`, `start` and `endExclusive`. Both become the
 * same record here, once. Null when the record cannot describe a held span: an
 * unreadable grant is not coverage, and setting it aside can only ask for more
 * purchase, never less.
 */
export function holdingRecord(holding) {
  const licensee = holding?.licenseeHash ?? holding?.licensee;
  if (typeof licensee !== 'string' || !licensee.trim()) return null;
  const start = dayOrNull(holding?.runStart ?? holding?.start);
  const endExclusive = dayOrNull(holding?.runEnd ?? holding?.endExclusive);
  if (start === null || endExclusive === null) return null;
  let scope;
  try {
    scope = normalizeScope({ ...holding, licensee }, 'a held right');
  } catch {
    return null;
  }
  return { ...scope, start: iso(start), endExclusive: iso(endExclusive) };
}

/**
 * Derive what a brief already covers and what it would still need to buy.
 *
 * @param {{brief: {assetHash: string, placements: object[]}, holdings?: object[]}} input
 * @returns {{assets: object[], covered: boolean, missingDays: number, cost: 'zero'|'purchase'}}
 */
export function deriveCoverage({ brief, holdings = [] } = {}) {
  ensure(brief && typeof brief === 'object', 'INVALID_INPUT', 'A brief is required.');
  ensure(typeof brief.assetHash === 'string' && brief.assetHash.trim(), 'INVALID_INPUT',
    'The brief must name the asset it is about.');
  ensure(Array.isArray(brief.placements) && brief.placements.length > 0, 'INVALID_INPUT',
    'The brief must ask for at least one placement.');
  ensure(Array.isArray(holdings), 'INVALID_INPUT', 'Holdings must be a list.');

  const assetHash = brief.assetHash.trim().toLowerCase();
  const placements = brief.placements.map((placement, index) =>
    normalizePlacement(placement, assetHash, `placement ${index + 1}`));

  const held = holdings.map(holdingRecord).filter(Boolean);

  const assets = placements.map((requested) => {
    ensure(requested.start < requested.endExclusive, 'INVALID_INPUT',
      'A placement must end after it starts.');
    const owned = held
      .filter((grant) => sameScope(grant, requested))
      .map((grant) => ({ start: day(grant.start, 'a held start'), end: day(grant.endExclusive, 'a held end') }))
      .filter((span) => span.start < span.end);

    const wanted = { start: requested.start, end: requested.endExclusive };
    const covered = within(owned, wanted);
    const missing = complement(wanted, owned);
    return {
      assetHash: requested.assetHash,
      creator: requested.creator,
      licensee: requested.licensee,
      channel: requested.channel,
      territory: requested.territory,
      requested: { start: iso(requested.start), endExclusive: iso(requested.endExclusive) },
      covered: show(covered),
      missing: show(missing),
      coveredDays: days(covered),
      missingDays: days(missing),
    };
  });

  const missingDays = assets.reduce((total, asset) => total + asset.missingDays, 0);
  return {
    assets,
    covered: missingDays === 0,
    missingDays,
    cost: missingDays === 0 ? 'zero' : 'purchase',
  };
}
