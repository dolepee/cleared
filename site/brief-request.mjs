// Turn a coverage result into the purchase asks that would actually close it.
//
// Two rules learned the hard way: a recommendation must close the whole gap,
// not the first slice of it, and an offer from another creator is not this
// brief's to buy. This module selects; it never spends.

import { ensure } from './rights-scope.mjs';
import { utcDay } from './coverage.mjs';

// Hashes and labels fold case; Concordium Base58 creator addresses do not.
const sameHex = (value, other) =>
  String(value ?? '').trim().toLowerCase() === String(other ?? '').trim().toLowerCase();
const sameLabel = (value, other) =>
  String(value ?? '').trim().toLowerCase() === String(other ?? '').trim().toLowerCase();
const sameAddress = (value, other) =>
  String(value ?? '').trim() === String(other ?? '').trim();
const day = (value, label = 'an offer date') => utcDay(value, label);
const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);
const micro = (value) => BigInt(value ?? 0);
const priceOf = (offer) => micro(offer.priceMicroCcd);
const cheapestFirst = (left, right) =>
  (priceOf(left) < priceOf(right) ? -1 : priceOf(left) > priceOf(right) ? 1 : 0) ||
  Number(left.id) - Number(right.id);

function covers(offer, span) {
  return day(offer.runStart, 'the offer start') <= day(span.start) &&
    day(offer.runEndExclusive, 'the offer end') >= day(span.endExclusive);
}

function detail(offer, span, asset) {
  return {
    offerId: String(offer.id),
    assetHash: asset.assetHash,
    channel: asset.channel,
    territory: asset.territory,
    priceMicroCcd: String(priceOf(offer)),
    covers: { start: span.start, endExclusive: span.endExclusive },
    offerWindow: { start: iso(day(offer.runStart, 'the offer start')), endExclusive: iso(day(offer.runEndExclusive, 'the offer end')) },
  };
}

/**
 * @param {object} input
 * @param {object} input.coverage the result of deriveCoverage
 * @param {object[]} input.offers creator offers
 * @param {string|number|bigint} [input.priceCapMicroCcd]
 * @returns {{needed: boolean, complete: boolean, requests: object[], unmet: object[],
 *   reason: string|null, rejected: object[]}}
 */
export function planPurchase({ coverage, offers = [], priceCapMicroCcd } = {}) {
  ensure(coverage && Array.isArray(coverage.assets), 'INVALID_INPUT', 'A coverage result is required.');
  ensure(Array.isArray(offers), 'INVALID_INPUT', 'Offers must be a list.');
  if (coverage.covered) {
    return { needed: false, complete: true, requests: [], unmet: [], reason: null, rejected: [] };
  }

  const asset = coverage.assets.find((entry) => entry.missingDays > 0);
  ensure(asset, 'INVALID_INPUT', 'A coverage result with missing days must name the asset.');
  const cap = priceCapMicroCcd === undefined ? null : micro(priceCapMicroCcd);
  const rejected = [];

  const eligible = [];
  for (const offer of offers) {
    if (offer?.active === false) continue;
    if (!sameHex(offer.assetHash, asset.assetHash)) continue;
    if (!sameLabel(offer.channel, asset.channel)) continue;
    if (asset.creator && !sameAddress(offer.creator, asset.creator)) {
      rejected.push({ id: offer.id, reason: 'CREATOR' });
      continue;
    }
    if (!sameLabel(offer.territory, asset.territory)) {
      rejected.push({ id: offer.id, reason: 'TERRITORY' });
      continue;
    }
    if (cap !== null && priceOf(offer) > cap) {
      rejected.push({ id: offer.id, reason: 'ABOVE_CAP' });
      continue;
    }
    eligible.push(offer);
  }

  // Prefer one offer that closes every missing span at once. An offer covering
  // the first span alone would leave a later span unpaid, which is the defect
  // this shape exists to prevent.
  const spans = asset.missing;
  const overall = { start: spans[0].start, endExclusive: spans.at(-1).endExclusive };
  const whole = eligible.filter((offer) => covers(offer, overall)).sort(cheapestFirst);
  if (whole.length > 0) {
    return {
      needed: true,
      complete: true,
      requests: [detail(whole[0], overall, asset)],
      unmet: [],
      reason: null,
      rejected,
    };
  }

  // An offer that matched scope but covers none of the missing spans is a
  // window mismatch, and saying so is more useful than omitting it.
  for (const offer of eligible) {
    if (!spans.some((span) => covers(offer, span))) rejected.push({ id: offer.id, reason: 'WINDOW' });
  }

  const requests = [];
  const unmet = [];
  for (const span of spans) {
    const matching = eligible.filter((offer) => covers(offer, span)).sort(cheapestFirst);
    if (matching.length > 0) requests.push(detail(matching[0], span, asset));
    else unmet.push({ covers: { start: span.start, endExclusive: span.endExclusive } });
  }

  if (requests.length === 0) {
    const reason = rejected.some((entry) => entry.reason === 'ABOVE_CAP') ? 'ABOVE_CAP' : 'NO_MATCHING_OFFER';
    return { needed: true, complete: false, requests: [], unmet, reason, rejected };
  }

  return {
    needed: true,
    complete: unmet.length === 0,
    requests,
    unmet,
    reason: unmet.length === 0 ? null : 'PARTIAL_COVERAGE',
    rejected,
  };
}
