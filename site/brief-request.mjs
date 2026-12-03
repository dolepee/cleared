// Turn a coverage result into the purchase asks that would actually close it.
//
// Four rules, each learned from a review finding: every uncovered placement is
// planned, not just the first; a recommendation closes the whole gap, not its
// first slice; the price cap applies to the total, not only per offer; and an
// offer without an explicit price is malformed, not free.

import { ensure } from './rights-scope.mjs';
import { utcDay } from './coverage.mjs';

const sameHex = (value, other) =>
  String(value ?? '').trim().toLowerCase() === String(other ?? '').trim().toLowerCase();
const sameExactly = (value, other) =>
  String(value ?? '').trim() === String(other ?? '').trim();
const day = (value, label = 'an offer date') => utcDay(value, label);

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
const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);

// An explicit non-negative integer, or nothing. Never a silent zero: a missing
// price would otherwise sort first and read as a free purchase.
export function readPrice(value) {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function covers(offer, span) {
  return day(offer.runStart, 'the offer start') <= day(span.start) &&
    day(offer.runEndExclusive, 'the offer end') >= day(span.endExclusive);
}

function detail(offer, span, asset, price) {
  return {
    offerId: String(offer.id),
    assetHash: asset.assetHash,
    licensee: asset.licensee,
    channel: asset.channel,
    territory: asset.territory,
    priceMicroCcd: price.toString(),
    covers: { start: span.start, endExclusive: span.endExclusive },
    offerWindow: {
      start: iso(day(offer.runStart, 'the offer start')),
      endExclusive: iso(day(offer.runEndExclusive, 'the offer end')),
    },
  };
}

/**
 * @param {object} input
 * @param {object} input.coverage the result of deriveCoverage
 * @param {object[]} input.offers creator offers
 * @param {string|number|bigint} [input.priceCapMicroCcd] cap for the whole plan
 * @returns {{needed: boolean, complete: boolean, requests: object[], unmet: object[],
 *   totalMicroCcd: string|null, withinCap: boolean, reason: string|null, rejected: object[]}}
 */
export function planPurchase({ coverage, offers = [], priceCapMicroCcd, nowMs = Date.now() } = {}) {
  ensure(coverage && Array.isArray(coverage.assets), 'INVALID_INPUT', 'A coverage result is required.');
  ensure(Array.isArray(offers), 'INVALID_INPUT', 'Offers must be a list.');
  if (coverage.covered) {
    return {
      needed: false, complete: true, requests: [], unmet: [],
      totalMicroCcd: '0', withinCap: true, reason: null, rejected: [],
    };
  }

  const hasCap = !(priceCapMicroCcd === undefined || priceCapMicroCcd === null || priceCapMicroCcd === '');
  const cap = hasCap ? readPrice(priceCapMicroCcd) : null;
  ensure(!hasCap || cap !== null, 'INVALID_INPUT', 'The price cap must be a whole number of microCCD.');

  const rejected = [];
  const eligible = [];
  for (const offer of offers) {
    // The purchase path requires a truthy active flag, so anything else is
    // malformed data rather than a live offer.
    if (offer?.active !== true) {
      rejected.push({ id: offer?.id ?? null, reason: 'NOT_ACTIVE' });
      continue;
    }
    const expiry = readInstant(offer?.expiry);
    if (expiry === null) {
      rejected.push({ id: offer?.id ?? null, reason: 'NO_EXPIRY' });
      continue;
    }
    // On-chain `active` can still be true after the expiry has passed, so the
    // clock decides, not the flag.
    if (expiry <= nowMs) {
      rejected.push({ id: offer.id, reason: 'EXPIRED' });
      continue;
    }
    const price = readPrice(offer?.priceMicroCcd);
    if (price === null) {
      rejected.push({ id: offer?.id ?? null, reason: 'INVALID_PRICE' });
      continue;
    }
    eligible.push({ offer, price });
  }

  const requests = [];
  const unmet = [];
  const seenScopes = new Set();

  for (const asset of coverage.assets.filter((entry) => entry.missingDays > 0)) {
    // Two identical placements are one thing to buy, not two.
    const scopeKey = [asset.assetHash, asset.creator ?? '', asset.licensee, asset.channel, asset.territory,
      asset.requested.start, asset.requested.endExclusive].join('|');
    if (seenScopes.has(scopeKey)) continue;
    seenScopes.add(scopeKey);
    const scoped = [];
    for (const entry of eligible) {
      const { offer } = entry;
      if (!sameHex(offer.assetHash, asset.assetHash)) continue;
      if (!sameExactly(offer.channel, asset.channel)) continue;
      if (asset.creator && !sameExactly(offer.creator, asset.creator)) {
        rejected.push({ id: offer.id, reason: 'CREATOR' });
        continue;
      }
      if (!sameExactly(offer.licensee, asset.licensee)) {
        rejected.push({ id: offer.id, reason: 'LICENSEE' });
        continue;
      }
      if (!sameExactly(offer.territory, asset.territory)) {
        rejected.push({ id: offer.id, reason: 'TERRITORY' });
        continue;
      }
      if (cap !== null && entry.price > cap) {
        rejected.push({ id: offer.id, reason: 'ABOVE_CAP' });
        continue;
      }
      scoped.push(entry);
    }

    const spans = asset.missing;
    const overall = { start: spans[0].start, endExclusive: spans.at(-1).endExclusive };
    const cheapest = (left, right) =>
      (left.price < right.price ? -1 : left.price > right.price ? 1 : 0) || Number(left.offer.id) - Number(right.offer.id);

    // Two ways to close one asset: a single offer over every missing span, or a
    // plan of one offer per span. Both are computed, then the cheaper complete
    // plan wins; a complete plan always beats an incomplete one.
    const options = [];
    const whole = scoped.filter((entry) => covers(entry.offer, overall)).sort(cheapest);
    if (whole.length > 0) {
      options.push({
        complete: true,
        total: whole[0].price,
        requests: [detail(whole[0].offer, overall, asset, whole[0].price)],
        unmet: [],
      });
    }

    const splitRequests = [];
    const splitUnmet = [];
    for (const span of spans) {
      const matching = scoped.filter((entry) => covers(entry.offer, span)).sort(cheapest);
      if (matching.length > 0) splitRequests.push(detail(matching[0].offer, span, asset, matching[0].price));
      else splitUnmet.push({
        assetHash: asset.assetHash, licensee: asset.licensee, channel: asset.channel, territory: asset.territory,
        covers: { start: span.start, endExclusive: span.endExclusive },
      });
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
      for (const entry of scoped) {
        if (!spans.some((span) => covers(entry.offer, span))) rejected.push({ id: entry.offer.id, reason: 'WINDOW' });
      }
      for (const span of spans) {
        unmet.push({
          assetHash: asset.assetHash, licensee: asset.licensee, channel: asset.channel, territory: asset.territory,
          covers: { start: span.start, endExclusive: span.endExclusive },
        });
      }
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
  // spans it covers and charge its price a single time. Every merged request
  // shares the same scope, because the scope is what made the offer eligible.
  const byOffer = new Map();
  for (const request of requests) {
    const key = request.offerId;
    const existing = byOffer.get(key);
    if (!existing) {
      byOffer.set(key, { ...request, spans: [[request.covers.start, request.covers.endExclusive]] });
      continue;
    }
    existing.spans.push([request.covers.start, request.covers.endExclusive]);
  }
  const merged = [];
  for (const entry of byOffer.values()) {
    const spans = mergeDaySpans(entry.spans);
    merged.push({
      ...entry,
      covers: { start: spans[0].start, endExclusive: spans.at(-1).endExclusive },
      spans,
    });
  }
  requests.length = 0;
  requests.push(...merged);

  const total = requests.reduce((sum, request) => sum + BigInt(request.priceMicroCcd), 0n);
  const withinCap = cap === null || total <= cap;

  let reason = null;
  if (requests.length === 0) reason = rejected.some((entry) => entry.reason === 'ABOVE_CAP') ? 'ABOVE_CAP' : 'NO_MATCHING_OFFER';
  else if (unmet.length > 0) reason = 'PARTIAL_COVERAGE';
  else if (!withinCap) reason = 'TOTAL_ABOVE_CAP';

  return {
    needed: true,
    complete: requests.length > 0 && unmet.length === 0 && withinCap,
    requests,
    unmet,
    totalMicroCcd: total.toString(),
    withinCap,
    reason,
    rejected,
  };
}
