// Turn a coverage result into one concrete purchase ask, or a plain reason why
// there is nothing to buy.
//
// This is the step between "the brief needs three more days" and "here is the
// creator-approved offer that covers them, and here is its price". It never
// spends: it selects an existing offer and stops, so the caller can show the
// exact terms and price cap before anything is authorized.

import { ensure } from './rights-scope.mjs';
import { utcDay } from './coverage.mjs';

// Same rule as coverage: hashes and labels fold case, Concordium Base58 creator
// addresses do not.
const sameHex = (value, other) =>
  String(value ?? '').trim().toLowerCase() === String(other ?? '').trim().toLowerCase();
const sameLabel = (value, other) =>
  String(value ?? '').trim().toLowerCase() === String(other ?? '').trim().toLowerCase();
const sameAddress = (value, other) =>
  String(value ?? '').trim() === String(other ?? '').trim();
const day = (value, label = 'an offer date') => utcDay(value, label);
const iso = (milliseconds) => new Date(milliseconds).toISOString().slice(0, 10);
const micro = (value) => BigInt(value ?? 0);

function covers(offer, span) {
  return day(offer.runStart, 'the offer start') <= day(span.start) &&
    day(offer.runEndExclusive, 'the offer end') >= day(span.endExclusive);
}

/**
 * @param {object} input
 * @param {object} input.coverage the result of deriveCoverage
 * @param {object[]} input.offers creator offers, each with assetHash, channel,
 *   territory, runStart, runEndExclusive, priceMicroCcd, active, id
 * @param {string|number|bigint} [input.priceCapMicroCcd]
 * @returns {{needed: boolean, request: object|null, reason: string|null, rejected: object[]}}
 */
export function planPurchase({ coverage, offers = [], priceCapMicroCcd } = {}) {
  ensure(coverage && Array.isArray(coverage.assets), 'INVALID_INPUT', 'A coverage result is required.');
  ensure(Array.isArray(offers), 'INVALID_INPUT', 'Offers must be a list.');
  if (coverage.covered) return { needed: false, request: null, reason: null, rejected: [] };

  const asset = coverage.assets.find((entry) => entry.missingDays > 0);
  ensure(asset, 'INVALID_INPUT', 'A coverage result with missing days must name the asset.');
  const gap = asset.missing[0];
  const cap = priceCapMicroCcd === undefined ? null : micro(priceCapMicroCcd);

  const rejected = [];
  const candidates = [];
  for (const offer of offers) {
    if (offer?.active === false) continue;
    if (!sameHex(offer.assetHash, asset.assetHash)) continue;
    if (!sameLabel(offer.channel, asset.channel)) continue;
    // A different creator's offer is not this brief's to buy, however well the
    // window and price fit.
    if (asset.creator && !sameAddress(offer.creator, asset.creator)) {
      rejected.push({ id: offer.id, reason: 'CREATOR' });
      continue;
    }
    if (!sameLabel(offer.territory, asset.territory)) {
      rejected.push({ id: offer.id, reason: 'TERRITORY' });
      continue;
    }
    if (!covers(offer, gap)) {
      rejected.push({ id: offer.id, reason: 'WINDOW' });
      continue;
    }
    if (cap !== null && micro(offer.priceMicroCcd) > cap) {
      rejected.push({ id: offer.id, reason: 'ABOVE_CAP' });
      continue;
    }
    candidates.push(offer);
  }

  if (candidates.length === 0) {
    const reason = rejected.some((entry) => entry.reason === 'ABOVE_CAP') ? 'ABOVE_CAP' : 'NO_MATCHING_OFFER';
    return { needed: true, request: null, reason, rejected };
  }

  candidates.sort((a, b) => (micro(a.priceMicroCcd) < micro(b.priceMicroCcd) ? -1 : 1) ||
    (Number(a.id) - Number(b.id)));
  const chosen = candidates[0];
  return {
    needed: true,
    reason: null,
    rejected,
    request: {
      offerId: String(chosen.id),
      assetHash: asset.assetHash,
      channel: asset.channel,
      territory: asset.territory,
      priceMicroCcd: String(micro(chosen.priceMicroCcd)),
      covers: { start: gap.start, endExclusive: gap.endExclusive },
      offerWindow: { start: iso(day(chosen.runStart)), endExclusive: iso(day(chosen.runEndExclusive)) },
      alternatives: candidates.slice(1).map((offer) => ({
        offerId: String(offer.id),
        priceMicroCcd: String(micro(offer.priceMicroCcd)),
      })),
    },
  };
}
