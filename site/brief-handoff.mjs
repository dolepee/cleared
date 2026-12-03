import { parseOfferId } from './offer-id.mjs';

export const BRIEF_HANDOFF_KEY = 'cleared.brief-purchase/1';
const purchaseChannels = new Set(['paid-social', 'organic-social']);
const purchaseTerritories = new Set(['EU', 'US', 'UK', 'NG']);

export function prepareBriefHandoff(plan, licensee) {
  if (!plan.needed || !plan.complete || plan.requests.length !== 1) return null;
  const [offer] = plan.requests;
  const [span] = offer.spans;
  if (offer.spans.length !== 1 || span.start !== offer.purchaseWindow.start ||
    span.endExclusive !== offer.purchaseWindow.endExclusive ||
    !parseOfferId(offer.offerId) || BigInt(offer.priceMicroCcd) <= 0n ||
    !purchaseChannels.has(offer.channel) || !purchaseTerritories.has(offer.territory)) return null;

  return {
    offerId: offer.offerId,
    priceMicroCcd: offer.priceMicroCcd,
    assetHash: offer.assetHash.toLowerCase(),
    fields: {
      creator: offer.creator, licensee, channel: offer.channel, territory: offer.territory,
      start: span.start, endExclusive: span.endExclusive, offerIds: offer.offerId,
    },
  };
}

export function checkBriefHandoff(handoff, brief, offerIds, selected) {
  const fields = { ...brief, licensee: brief.licenseeName, offerIds: offerIds?.join(', ') };
  if (brief.assetHash !== handoff.assetHash ||
    Object.entries(handoff.fields).some(([key, value]) => fields[key] !== value) ||
    BigInt(handoff.priceMicroCcd) !== brief.capMicroCcd ||
    (selected && (String(selected.id) !== handoff.offerId || String(selected.price) !== handoff.priceMicroCcd))) {
    throw new Error('The file, scope or offer changed. Check the revised brief again before funding.');
  }
}
