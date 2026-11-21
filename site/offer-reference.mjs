import { buildTerms } from './buyer.mjs';
import { createReadClient, readOffer, readSnapshot } from './chain.mjs';
import { TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { ensure } from './rights-scope.mjs';

const MAX_OFFER_ID = (1n << 64n) - 1n;

function utcDate(milliseconds) {
  const date = new Date(Number(milliseconds));
  const iso = Number.isFinite(+date) ? date.toISOString() : '';
  return /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(iso) ? iso.slice(0, 10) : null;
}

function offerState(offer, blockTimeMs) {
  if (offer.purchasedBy !== null) return 'sold';
  if (!offer.active) return 'revoked';
  return BigInt(offer.expiry) <= BigInt(blockTimeMs) ? 'expired' : 'active';
}

export async function lookupOfferReference({ deployment, offerId } = {}, { client = createReadClient() } = {}) {
  ensure(TRUSTED_DEPLOYMENTS.some((pin) => pin.id === deployment), 'WRONG_CONTRACT',
    'Choose the trusted Cleared deployment that published the offer.');
  ensure(typeof offerId === 'string' || typeof offerId === 'bigint' || Number.isSafeInteger(offerId), 'INVALID_INPUT',
    'Enter a valid offer ID.');
  const id = String(offerId).trim();
  ensure(/^(0|[1-9]\d{0,19})$/.test(id) && BigInt(id) <= MAX_OFFER_ID, 'INVALID_INPUT', 'Enter a valid offer ID.');

  const snapshot = await readSnapshot({ client, deployment });
  ensure(Number.isSafeInteger(snapshot.blockTimeMs) && snapshot.blockTimeMs >= 0,
    'INVALID_PROOF', 'The node did not provide a valid time for the finalized offer block.');
  const offer = await readOffer(id, { client, deployment, block: snapshot.block });
  ensure(offer, 'OFFER_NOT_FOUND', 'No offer with that ID was published on this deployment.');

  // The digest is the canonical hash the contract enforces over the whole
  // offer scope. A verifier must not endorse a mismatched digest from a node.
  const { terms } = offer;
  const recomputed = await buildTerms(terms, terms.agentTokenId, terms.expectedWalletNonce);
  ensure(recomputed.termsDigest === terms.termsDigest, 'INVALID_PROOF',
    'The published offer terms do not match the offer’s fingerprint.');
  return {
    deployment,
    offerId: id,
    blockHash: snapshot.hash,
    blockTimeMs: snapshot.blockTimeMs,
    termsDigest: recomputed.termsDigest,
    terms,
    start: utcDate(terms.runStart),
    endExclusive: utcDate(terms.runEnd),
    price: offer.price,
    expiry: offer.expiry,
    state: offerState(offer, snapshot.blockTimeMs),
    active: offer.active,
    purchasedBy: offer.purchasedBy,
  };
}
