// Turn a coverage result into the purchase asks that would actually close it.
//
// The structure is deliberate, because every review finding on this branch came
// from validation living in the wrong place:
//
//   1. parseOffers turns each pasted record into one internal shape (the
//      catalogue's record or the readable form) and validates it once, in one
//      pass, so a malformed paste cannot abort the whole list.
//   2. Scope matching is one function from `scope.mjs`, so a field cannot be
//      compared here and differently in the purchase path.
//   3. Each uncovered placement is costed twice, as a single offer and as one
//      offer per span, and the cheaper complete plan wins.
//   4. Offers are bought once: repeated selections merge into one request.
//
// Nothing here spends, signs, or touches the network.

import { ensure } from './rights-scope.mjs';
import { utcDay } from './coverage.mjs';
import { normalizeScope, sameScope, scopeMismatch } from './scope.mjs';
import { MAX_U64, parseOfferId } from './offer-id.mjs';

const day = (value, label = 'an offer date') => utcDay(value, label);
const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);
const iso_of = (value) => (typeof value === 'number' ? iso(value) : iso(day(value, 'a span date')));
const DAY_MS = 86_400_000;
const LAST_UTC_DAY = Date.UTC(9999, 11, 31);

// A licence window as the purchase flow models it: whole UTC days, start before
// end. The catalogue stores milliseconds since the epoch; the readable form
// stores calendar dates. Both are read strictly here. A window the buyer would
// refuse can never reach a plan, and a bad one is refused rather than thrown,
// so one malformed paste does not lose the rest of the list.
export function windowDay(value) {
  if (typeof value === 'number' || typeof value === 'bigint') {
    const milliseconds = Number(value);
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 ||
      milliseconds > LAST_UTC_DAY || milliseconds % DAY_MS !== 0) return null;
    return iso(milliseconds);
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return windowDay(BigInt(value));
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      try {
        return iso(utcDay(value, 'an offer date'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * One offer, in the shape the rest of this module reads.
 *
 * The canonical input is the catalogue record that `readOffers()` returns:
 *   { id, terms: { assetHash, creator, licensee, channel, territory,
 *     runStart, runEnd }, price, expiry, active, purchasedBy }
 * The page also accepts the readable form, with the scope and window at the top
 * level, calendar dates, `runEndExclusive` and `priceMicroCcd`. Both become the
 * same record here, once, so nothing downstream has to know which was pasted.
 *
 * Null means the window cannot be bought through the brief the page builds: off
 * a day boundary, out of order, or absent.
 */
export function offerRecord(offer) {
  const terms = offer?.terms && typeof offer.terms === 'object' ? offer.terms : null;
  const pick = (key, fallback = key) => (terms ? terms[key] : offer?.[fallback]);
  const runStart = windowDay(pick('runStart'));
  const runEnd = windowDay(pick('runEnd', 'runEndExclusive'));
  if (runStart === null || runEnd === null || runStart >= runEnd) return null;
  return {
    assetHash: pick('assetHash'),
    creator: pick('creator'),
    licensee: pick('licensee'),
    channel: pick('channel'),
    territory: pick('territory'),
    runStart,
    runEndExclusive: runEnd,
    priceMicroCcd: terms ? offer?.price : offer?.priceMicroCcd,
    expiry: offer?.expiry,
    active: offer?.active,
    purchasedBy: offer?.purchasedBy,
    authorityValid: offer?.authorityValid,
  };
}

// Everything a purchase depends on, normalised, so two records for one id are
// compared by what they say rather than by how they were written.
function offerSignature(record) {
  const price = readPrice(record.priceMicroCcd);
  const expiry = readInstant(record.expiry);
  return JSON.stringify([
    record.assetHash, record.creator, record.licensee, record.channel, record.territory,
    record.runStart, record.runEndExclusive,
    price === null ? `raw:${String(record.priceMicroCcd)}` : price.toString(),
    expiry === null ? `raw:${String(record.expiry)}` : expiry,
    record.active, record.purchasedBy ?? null, record.authorityValid ?? null,
  ]);
}

// Overlap, not containment: an offer that covers part of a gap is still worth
// buying for that part, and the rest is reported as unmet.
const spans_overlap = (offer, spans) => spans.some((span) =>
  day(offer.runStart, 'the offer start') < day(span.endExclusive) && day(offer.runEndExclusive, 'the offer end') > day(span.start));

// An explicit non-negative integer, or nothing. Never a silent zero: a missing
// price would otherwise sort first and read as a free purchase.
export function readPrice(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

// A timestamp in milliseconds, or an ISO instant. Null when unreadable.
export function readInstant(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'bigint') return readInstant(Number(value));
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      // An oversized digit string becomes Infinity, which would read as a
      // permit that never expires.
      return Number.isSafeInteger(numeric) ? numeric : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Validate every offer once. Anything that cannot be bought is reported with a
 * reason rather than dropped silently, so the page can explain the gap.
 *
 * @returns {{eligible: {offer: object, price: bigint, expiry: number, scope: object}[], rejected: object[]}}
 */
export function parseOffers(offers, { nowMs = Date.now() } = {}) {
  ensure(Array.isArray(offers), 'INVALID_INPUT', 'Offers must be a list.');

  const records = offers.map((offer) => {
    const id = parseOfferId(offer?.id);
    return { id, record: offerRecord(offer) };
  });

  // One offer id must mean one offer. Identity covers the state a purchase
  // depends on as well as the terms: a sold, revoked or authority-changed copy
  // of an id must not be shadowed by a clean copy pasted beside it, and a
  // record whose window cannot be bought is not quietly dropped for a sibling.
  const signatures = new Map();
  for (const { id, record } of records) {
    if (id === null) continue;
    if (!signatures.has(id)) signatures.set(id, new Set());
    signatures.get(id).add(record === null ? 'UNBUYABLE_WINDOW' : offerSignature(record));
  }
  const conflicting = new Set([...signatures].filter(([, set]) => set.size > 1).map(([id]) => id));

  const eligible = [];
  const rejected = [];
  const seen = new Set();
  const reported = new Set();
  for (const { id, record } of records) {
    // The purchase path needs a usable uint64 id before it can address an offer.
    if (id === null) {
      rejected.push({ id: null, reason: 'INVALID_ID' });
      continue;
    }
    if (conflicting.has(id)) {
      // One refusal per ambiguous id, not one per record.
      if (!reported.has(id)) {
        reported.add(id);
        rejected.push({ id, reason: 'CONFLICTING_ID' });
      }
      continue;
    }
    // An identical duplicate is the same offer pasted twice; keep it once.
    if (seen.has(id)) continue;
    seen.add(id);
    if (record === null) {
      rejected.push({ id, reason: 'INVALID_WINDOW' });
      continue;
    }
    // The purchase path needs a truthy active flag, so anything else is
    // malformed data rather than a live offer.
    if (record.active !== true) {
      rejected.push({ id, reason: 'NOT_ACTIVE' });
      continue;
    }
    const price = readPrice(record.priceMicroCcd);
    if (price === null || price > MAX_U64) {
      rejected.push({ id, reason: 'INVALID_PRICE' });
      continue;
    }
    const expiry = readInstant(record.expiry);
    if (expiry === null) {
      rejected.push({ id, reason: 'NO_EXPIRY' });
      continue;
    }
    // On-chain `active` can still be true after the expiry has passed.
    if (expiry <= nowMs) {
      rejected.push({ id, reason: 'EXPIRED' });
      continue;
    }
    // The purchase flow needs an explicit unsold marker: null is unsold, and a
    // field the paste left out is not the same thing.
    if (record.purchasedBy === undefined) {
      rejected.push({ id, reason: 'NO_SALE_STATE' });
      continue;
    }
    if (record.purchasedBy !== null) {
      rejected.push({ id, reason: 'SOLD' });
      continue;
    }
    // The purchase path refuses a changed creator authority, so a preview must
    // not recommend it as complete.
    if (record.authorityValid === false) {
      rejected.push({ id, reason: 'AUTHORITY' });
      continue;
    }
    let scope;
    try {
      scope = normalizeScope(record, 'the offer');
    } catch {
      rejected.push({ id, reason: 'SCOPE' });
      continue;
    }
    eligible.push({ offer: record, id, price, expiry, scope });
  }
  return { eligible, rejected };
}

function detail(entry, span, asset) {
  return {
    offerId: String(entry.id),
    assetHash: asset.assetHash,
    creator: asset.creator,
    licensee: asset.licensee,
    channel: asset.channel,
    territory: asset.territory,
    priceMicroCcd: entry.price.toString(),
    covers: { start: span.start, endExclusive: span.endExclusive },
    // The exact window the purchase brief must use. The buyer requires the
    // mandate's dates to equal the offer's, so this is the buyable product even
    // when `covers` is narrower than the licence it grants.
    purchaseWindow: {
      start: iso(day(entry.offer.runStart, 'the offer start')),
      endExclusive: iso(day(entry.offer.runEndExclusive, 'the offer end')),
    },
  };
}

// Cheapest way to cover every required segment with offers that may each be
// bought once. Greedy per placement is what produced a dozen review findings:
// it cannot see that one broad offer is cheaper than two narrow ones, or that
// the same offer closes two placements. This is a small dynamic programme over
// the day boundaries instead.
function cheapestCover(spans, candidates) {
  // Cut at offer edges as well as placement edges, so an offer that covers part
  // of a gap lines up with whole segments instead of being discarded for not
  // covering the entire gap.
  const edges = new Set(spans.flatMap((span) => [day(span.start), day(span.endExclusive)]));
  for (const entry of candidates) {
    const start = day(entry.offer.runStart, 'the offer start');
    const end = day(entry.offer.runEndExclusive, 'the offer end');
    for (const span of spans) {
      const spanStart = day(span.start);
      const spanEnd = day(span.endExclusive);
      if (end <= spanStart || start >= spanEnd) continue;
      edges.add(Math.max(start, spanStart));
      edges.add(Math.min(end, spanEnd));
    }
  }
  const points = [...edges].sort((a, b) => a - b);
  const required = [];
  for (let index = 0; index + 1 < points.length; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    if (spans.some((span) => day(span.start) <= start && day(span.endExclusive) >= end)) {
      required.push({ start, end });
    }
  }
  if (required.length === 0) return { chosen: [], unmet: [], required: [] };

  const options = candidates.map((entry) => {
    const start = day(entry.offer.runStart, 'the offer start');
    const end = day(entry.offer.runEndExclusive, 'the offer end');
    let lo = required.findIndex((segment) => segment.start >= start && segment.end <= end);
    if (lo === -1) return { ...entry, lo: -1, hi: -1 };
    let hi = lo;
    while (hi + 1 < required.length && required[hi + 1].end <= end) hi += 1;
    return { ...entry, lo, hi };
  }).filter((entry) => entry.lo !== -1);

  const dp = new Array(required.length + 1).fill(null);
  const choice = new Array(required.length + 1).fill(null);
  dp[0] = 0n;
  for (let position = 1; position <= required.length; position += 1) {
    for (const entry of options) {
      if (entry.hi < position - 1 || entry.lo > position - 1) continue;
      const previous = dp[entry.lo];
      if (previous === null) continue;
      const total = previous + entry.price;
      if (dp[position] === null || total < dp[position]) {
        dp[position] = total;
        choice[position] = entry;
      }
    }
    // A segment no offer can reach must not strand the segments after it. Carry
    // the cost across it at zero and leave the choice empty, so reconstruction
    // reports that segment as unmet while still planning the reachable rest.
    if (dp[position] === null) {
      const coverable = options.some((entry) => entry.lo <= position - 1 && entry.hi >= position - 1);
      if (!coverable) {
        dp[position] = dp[position - 1];
        choice[position] = null;
      }
    }
  }

  // Walk back from the end. An empty choice is a segment nobody could cover.
  const chosen = [];
  const gaps = [];
  for (let position = required.length; position > 0;) {
    const entry = choice[position];
    if (!entry) {
      gaps.push(required[position - 1]);
      position -= 1;
      continue;
    }
    // `to` is the boundary this entry actually closes, not the offer's global
    // furthest reachable segment. A later offer in the chain may close the same
    // segments; recording the global `hi` here would report them twice.
    chosen.push({ entry, from: entry.lo, to: position - 1 });
    position = entry.lo;
  }

  const unmet = [];
  for (const segment of gaps.reverse()) {
    const last = unmet.at(-1);
    if (last && segment.start <= last.end) last.end = Math.max(last.end, segment.end);
    else unmet.push({ start: segment.start, end: segment.end });
  }
  return { chosen: chosen.reverse(), unmet, required };
}

function mergeDaySpans(spans) {
  const sorted = [...spans].sort((a, b) => day(a[0]) - day(b[0]) || day(a[1]) - day(b[1]));
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && day(start) <= day(last[1])) {
      if (day(end) > day(last[1])) last[1] = end;
    } else merged.push([start, end]);
  }
  return merged.map(([start, end]) => ({ start, endExclusive: end }));
}

/**
 * @param {object} input
 * @param {object} input.coverage the result of deriveCoverage
 * @param {object[]} input.offers creator offers
 * @param {string|number|bigint} [input.priceCapMicroCcd] cap for the whole plan
 * @param {number} [input.nowMs] clock used for expiry, injectable for tests
 */
export function planPurchase({ coverage, offers = [], priceCapMicroCcd, nowMs = Date.now() } = {}) {
  ensure(coverage && Array.isArray(coverage.assets), 'INVALID_INPUT', 'A coverage result is required.');
  if (coverage.covered) {
    return {
      needed: false, complete: true, requests: [], unmet: [],
      totalMicroCcd: '0', withinCap: true, reason: null, rejected: [],
    };
  }

  const hasCap = !(priceCapMicroCcd === undefined || priceCapMicroCcd === null || priceCapMicroCcd === '');
  const cap = hasCap ? readPrice(priceCapMicroCcd) : null;
  ensure(!hasCap || cap !== null, 'INVALID_INPUT', 'The price cap must be a whole number of microCCD.');

  const { eligible, rejected } = parseOffers(offers, { nowMs });
  if (cap !== null) {
    for (let index = eligible.length - 1; index >= 0; index -= 1) {
      if (eligible[index].price > cap) {
        rejected.push({ id: eligible[index].id, reason: 'ABOVE_CAP' });
        eligible.splice(index, 1);
      }
    }
  }

  const requests = [];
  const unmet = [];
  const seenScopes = new Set();

  const groups = [];
  for (const asset of coverage.assets.filter((entry) => entry.missingDays > 0)) {
    const existing = groups.find((group) => sameScope(group.asset, asset));
    if (existing) {
      existing.spans.push(...asset.missing.map((span) => ({ start: span.start, endExclusive: span.endExclusive })));
      continue;
    }
    groups.push({ asset, spans: asset.missing.map((span) => ({ start: span.start, endExclusive: span.endExclusive })) });
  }

  // Decide scope once per offer, against every requested group. An offer that
  // serves any group is not "refused": a US and an EU offer in one plan must not
  // each be labelled unusable by the other's group.
  const offersFor = new Map();
  for (const entry of eligible) {
    const matches = groups.filter((group) => sameScope(entry.scope, group.asset));
    offersFor.set(entry, matches);
    if (matches.length === 0) {
      const reason = groups.map((group) => scopeMismatch(entry.scope, group.asset)).find(Boolean);
      rejected.push({ id: entry.id, reason: reason ?? 'SCOPE' });
    } else if (!matches.some((group) => spans_overlap(entry.offer, group.spans))) {
      rejected.push({ id: entry.id, reason: 'WINDOW' });
    }
  }

  for (const group of groups) {
    const { asset } = group;
    const scoped = eligible.filter((entry) => offersFor.get(entry).includes(group));

    const { chosen, unmet: unmetSpans, required } = cheapestCover(group.spans, scoped);
    const placementSpans = mergeDaySpans(group.spans.map((span) => [span.start, span.endExclusive]));
    for (const { entry, from, to } of chosen) {
      // The offer is charged for exactly the segments the programme assigned to
      // it. Report only the requested days inside that range: a broad offer
      // that also spans a gap between placements must not claim the gap, and an
      // offer that closes one placement must not claim its neighbour's days.
      const covered = { start: required[from].start, endExclusive: required[to].end };
      for (const span of placementSpans) {
        const start = Math.max(day(span.start), covered.start);
        const endExclusive = Math.min(day(span.endExclusive), covered.endExclusive);
        if (start < endExclusive) {
          requests.push(detail(entry, { start: iso(start), endExclusive: iso(endExclusive) }, asset));
        }
      }
    }
    for (const span of unmetSpans) {
      unmet.push({
        assetHash: asset.assetHash, creator: asset.creator, licensee: asset.licensee,
        channel: asset.channel, territory: asset.territory,
        covers: { start: iso_of(span.start), endExclusive: iso_of(span.end) },
      });
    }
  }

  // One offer can close several placements, but it is bought once: merge the
  // spans it covers and charge its price a single time.
  const byOffer = new Map();
  for (const request of requests) {
    const existing = byOffer.get(request.offerId);
    if (!existing) {
      byOffer.set(request.offerId, { ...request, spans: [[request.covers.start, request.covers.endExclusive]] });
      continue;
    }
    existing.spans.push([request.covers.start, request.covers.endExclusive]);
  }
  const merged = [...byOffer.values()].map((entry) => {
    const spans = mergeDaySpans(entry.spans);
    return { ...entry, covers: { start: spans[0].start, endExclusive: spans.at(-1).endExclusive }, spans };
  });

  const selectedIds = new Set(merged.map((request) => String(request.offerId)));
  for (let index = rejected.length - 1; index >= 0; index -= 1) {
    if (selectedIds.has(String(rejected[index].id))) rejected.splice(index, 1);
  }

  const total = merged.reduce((sum, request) => sum + BigInt(request.priceMicroCcd), 0n);
  const withinCap = cap === null || total <= cap;

  let reason = null;
  if (merged.length === 0) reason = rejected.some((entry) => entry.reason === 'ABOVE_CAP') ? 'ABOVE_CAP' : 'NO_MATCHING_OFFER';
  else if (unmet.length > 0) reason = 'PARTIAL_COVERAGE';
  else if (!withinCap) reason = 'TOTAL_ABOVE_CAP';

  return {
    needed: true,
    complete: merged.length > 0 && unmet.length === 0 && withinCap,
    requests: merged,
    unmet,
    totalMicroCcd: total.toString(),
    withinCap,
    reason,
    rejected,
  };
}
