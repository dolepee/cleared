// Brief → coverage → spend. Pure functions so the decision that costs money is
// testable without a browser or chain.
//
// A brief says what the campaign is about to do. Each asset either already allows
// it (zero spend), has a creator-approved offer for exactly that scope (one
// purchase, no more), or cannot be cleared for it (no payment at all).

export const BRIEF_DEFAULTS = { use: "organic", market: "EU", termDays: 30 };

/** What each asset's current licence allows, and what the creator offers beyond it. */
export const ASSET_RULES = {
  photo: {
    title: "Kitchen window, morning",
    kind: "photograph",
    licence: { use: "paid", markets: ["EU", "GB", "US"], maxTermDays: 365, expires: "2027-03-31" },
    offer: null,
  },
  clip: {
    title: "Hands, kettle, steam (synthetic placeholder)",
    kind: "video",
    licence: { use: "organic", markets: ["EU", "GB", "US"], maxTermDays: 365, expires: null },
    // Offer 8 is the campaign creator's live, unsold testnet offer for this
    // exact clip and scope. The purchase service allowlists it separately.
    offer: { offerId: 8, scope: "paid-social:EU:30d", use: "paid", markets: ["EU"], maxTermDays: 30 },
  },
  music: {
    title: "Original bed (owned outright)",
    kind: "audio",
    licence: { use: "paid", markets: ["EU", "GB", "US"], maxTermDays: 3650, expires: null },
    offer: null,
  },
  stock: {
    title: "Rain on glass (third-party, no offer)",
    kind: "still",
    licence: null,
    offer: null,
    // Not part of the cut: excluded rather than blocking, and never paid for.
    excluded: true,
  },
};

const USE_RANK = { organic: 0, paid: 1 };

function licenceCovers(licence, brief, now = Date.now()) {
  if (!licence) return false;
  // A licence that has passed its own expiry covers nothing, whatever its terms.
  if (licence.expires) {
    const until = Date.parse(licence.expires);
    if (Number.isNaN(until)) return false;
    if (until <= now) return false;
  }
  if ((USE_RANK[brief.use] ?? 99) > (USE_RANK[licence.use] ?? -1)) return false;
  if (!licence.markets.includes(brief.market)) return false;
  if (brief.termDays > licence.maxTermDays) return false;
  return true;
}

function offerMatches(offer, brief) {
  if (!offer) return false;
  if (offer.use !== brief.use) return false;
  if (!offer.markets.includes(brief.market)) return false;
  if (brief.termDays > offer.maxTermDays) return false;
  return true;
}

/**
 * Decide, per asset, whether the brief is already allowed, needs the creator's
 * offer, or cannot be cleared. Returns the spend as a number of microCCD so a
 * covered brief is visibly zero.
 */
function scopeFor(brief) {
  return `paid-social:${brief.market}:${brief.termDays}d`;
}

export function planForBrief(brief, { assets = ASSET_RULES, priceMicroCcd = 1_000_000, heldScopes = {}, now = Date.now() } = {}) {
  const decisions = Object.entries(assets).map(([id, asset]) => {
    if (asset.excluded) {
      return { id, title: asset.title, kind: asset.kind, status: "excluded", reason: "not part of this cut", offerId: null, priceMicroCcd: 0 };
    }
    if (licenceCovers(asset.licence, brief, now)) {
      return { id, title: asset.title, kind: asset.kind, status: "covered", reason: "current licence already allows this use", offerId: null, priceMicroCcd: 0 };
    }
    // A grant already bought for exactly this scope is coverage, not a second
    // purchase: the demo's configured grant must not be sold twice.
    if (heldScopes[id] && heldScopes[id] === scopeFor(brief)) {
      return { id, title: asset.title, kind: asset.kind, status: "covered", reason: `grant already held for ${heldScopes[id]}`, offerId: null, priceMicroCcd: 0 };
    }
    if (offerMatches(asset.offer, brief)) {
      return {
        id,
        title: asset.title,
        kind: asset.kind,
        status: "purchase",
        reason: `creator offers exactly this permission: ${asset.offer.scope}`,
        offerId: asset.offer.offerId,
        priceMicroCcd,
      };
    }
    const why = !asset.offer
      ? "no creator-approved offer exists for this asset"
      : `the creator's offer covers ${asset.offer.scope} only`;
    return { id, title: asset.title, kind: asset.kind, status: "unsupported", reason: why, offerId: null, priceMicroCcd: 0 };
  });

  const purchases = decisions.filter((d) => d.status === "purchase");
  const unsupported = decisions.filter((d) => d.status === "unsupported");
  return {
    brief: { ...brief },
    decisions,
    spendMicroCcd: purchases.reduce((sum, d) => sum + d.priceMicroCcd, 0),
    purchases,
    unsupported,
    // A brief that needs more than one purchase, or cannot be cleared, is not
    // something this campaign should be paying for.
    payable: purchases.length <= 1,
    blocked: unsupported.length > 0 || purchases.length > 1,
  };
}
