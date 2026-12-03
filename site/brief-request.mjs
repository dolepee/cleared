// Turn a coverage result into the purchase asks that would actually close it.
//
// The structure is deliberate, because every review finding on this branch came
// from validation living in the wrong place:
//
//   1. parseOffers validates every pasted offer once, in one pass.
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

const day = (value, label = 'an offer date') => utcDay(value, label);
const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);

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
  if (typeof value === 'bigint') return value >= 0n ? Number(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function covers(offer, span) {
  return day(offer.runStart, 'the offer start') <= day(span.start) &&
    day(offer.runEndExclusive, 'the offer end') >= day(span.endExclusive);
}

/**
 * Validate every offer once. Anything that cannot be bought is reported with a
 * reason rather than dropped silently, so the page can explain the gap.
 *
 * @returns {{eligible: {offer: object, price: bigint, expiry: number, scope: object}[], rejected: object[]}}
 */
export function parseOffers(offers, { nowMs = Date.now() } = {}) {
  ensure(Array.isArray(offers), 'INVALID_INPUT', 'Offers must be a list.');
  const eligible = [];
  const rejected = [];
  for (const offer of offers) {
    const id = offer?.id ?? null;
    // The purchase path needs a truthy active flag, so anything else is
    // malformed data rather than a live offer.
    if (offer?.active !== true) {
      rejected.push({ id, reason: 'NOT_ACTIVE' });
      continue;
    }
    const price = readPrice(offer?.priceMicroCcd);
    if (price === null) {
      rejected.push({ id, reason: 'INVALID_PRICE' });
      continue;
    }
    const expiry = readInstant(offer?.expiry);
    if (expiry === null) {
      rejected.push({ id, reason: 'NO_EXPIRY' });
      continue;
    }
    // On-chain `active` can still be true after the expiry has passed.
    if (expiry <= nowMs) {
      rejected.push({ id, reason: 'EXPIRED' });
      continue;
    }
    let scope;
    try {
      scope = normalizeScope(offer, 'the offer');
    } catch {
      rejected.push({ id, reason: 'SCOPE' });
      continue;
    }
    eligible.push({ offer, price, expiry, scope });
  }
  return { eligible, rejected };
}

function detail(entry, span, asset) {
  return {
    offerId: String(entry.offer.id),
    assetHash: asset.assetHash,
    creator: asset.creator,
    licensee: asset.licensee,
    channel: asset.channel,
    territory: asset.territory,
    priceMicroCcd: entry.price.toString(),
    covers: { start: span.start, endExclusive: span.endExclusive },
    offerWindow: {
      start: iso(day(entry.offer.runStart, 'the offer start')),
      endExclusive: iso(day(entry.offer.runEndExclusive, 'the offer end')),
    },
  };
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
        rejected.push({ id: eligible[index].offer.id, reason: 'ABOVE_CAP' });
        eligible.splice(index, 1);
      }
    }
  }

  const requests = [];
  const unmet = [];
  const seenScopes = new Set();

  for (const asset of coverage.assets.filter((entry) => entry.missingDays > 0)) {
    const key = [asset.assetHash, asset.creator, asset.licensee, asset.channel, asset.territory,
      asset.requested.start, asset.requested.endExclusive].join('\u0000');
    if (seenScopes.has(key)) continue;
    seenScopes.add(key);

    const scoped = [];
    for (const entry of eligible) {
      if (sameScope(entry.scope, asset)) {
        scoped.push(entry);
      } else {
        const reason = scopeMismatch(entry.scope, asset);
        if (reason) rejected.push({ id: entry.offer.id, reason });
      }
    }
    const spans = asset.missing;
    const overall = { start: spans[0].start, endExclusive: spans.at(-1).endExclusive };
    const cheapest = (left, right) =>
      (left.price < right.price ? -1 : left.price > right.price ? 1 : 0) || Number(left.offer.id) - Number(right.offer.id);

    for (const entry of scoped) {
      if (!spans.some((span) => covers(entry.offer, span))) rejected.push({ id: entry.offer.id, reason: 'WINDOW' });
    }

    const options = [];
    const whole = scoped.filter((entry) => covers(entry.offer, overall)).sort(cheapest);
    if (whole.length > 0) {
      options.push({
        complete: true,
        total: whole[0].price,
        requests: [detail(whole[0], overall, asset)],
        unmet: [],
      });
    }

    const splitRequests = [];
    const splitUnmet = [];
    for (const span of spans) {
      const matching = scoped.filter((entry) => covers(entry.offer, span)).sort(cheapest);
      if (matching.length > 0) splitRequests.push(detail(matching[0], span, asset));
      else {
        splitUnmet.push({
          assetHash: asset.assetHash, creator: asset.creator, licensee: asset.licensee,
          channel: asset.channel, territory: asset.territory,
          covers: { start: span.start, endExclusive: span.endExclusive },
        });
      }
    }
    if (splitRequests.length > 0) {
      options.push({
        complete: splitUnmet.length === 0,
        total: splitRequests.reduce((sum, request) => sum + BigInt(request.priceMicroCcd), 0n),
        requests: splitRequests,
        unmet: splitUnmet,
      });
    }

    if (options.length === 0) {
      unmet.push(...splitUnmet);
      continue;
    }

    options.sort((left, right) => {
      if (left.complete !== right.complete) return left.complete ? -1 : 1;
      if (left.total !== right.total) return left.total < right.total ? -1 : 1;
      return left.requests.length - right.requests.length;
    });
    requests.push(...options[0].requests);
    unmet.push(...options[0].unmet);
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
