import { AccountAddress } from '@concordium/web-sdk';
import { availableOffers, buildTerms, canonicalOfferIds, rankOffersAtSnapshot, readSellerAuthority } from './buyer.mjs';
import { createReadClient, getFinalizedGrant, readMandate, readOffers, readSnapshot } from './chain.mjs';
import { TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { ensure } from './rights-scope.mjs';

function shortlist(offerIds) {
  ensure(Array.isArray(offerIds) && offerIds.length >= 2 && offerIds.length <= 8 &&
    Array.from(offerIds).every((id) => typeof id === 'string' || typeof id === 'bigint' || Number.isSafeInteger(id)),
  'INVALID_INPUT', 'Provide two to eight distinct candidate offer IDs.');
  const ids = canonicalOfferIds(offerIds);
  ensure(ids.length === offerIds.length, 'INVALID_INPUT', 'Candidate offer IDs must be distinct.');
  return ids;
}

async function checkedDigest(terms) {
  const { termsDigest } = await buildTerms(terms, terms.agentTokenId, terms.expectedWalletNonce);
  ensure(termsDigest === terms.termsDigest, 'INVALID_PROOF', 'The historical terms do not match their fingerprint.');
  return termsDigest;
}

// The settlement commits to the redeemed offer and mandate. The decision is
// reconstructed from the contract's offers at a named finalized block.
export async function checkOfferDecision({ tx, offerIds, comparisonBlock, discover = false } = {}, {
  client = createReadClient(), readGrant = getFinalizedGrant,
} = {}) {
  ensure(typeof discover === 'boolean' && (!discover || offerIds === undefined), 'INVALID_INPUT',
    'Choose either catalogue discovery or a supplied shortlist.');
  const ids = discover ? undefined : shortlist(offerIds);
  ensure(comparisonBlock === undefined || (typeof comparisonBlock === 'string' && /^[a-f0-9]{64}$/i.test(comparisonBlock)),
    'INVALID_INPUT', 'Enter a 64-character comparison block hash.');
  const grant = await readGrant(tx, { client });
  const deployment = TRUSTED_DEPLOYMENTS.find(({ id }) => id === grant.deployment);
  ensure(deployment?.buyerAuthority, 'WRONG_CONTRACT', 'Use a settlement with recorded Concordium buyer authority.');
  if (ids) ensure(ids.includes(grant.offerId), 'INVALID_INPUT', 'Include the offer recorded in the finalized settlement.');

  const options = { client, deployment: deployment.id };
  const settlement = await readSnapshot({ ...options, block: grant.blockHash });
  const wanted = comparisonBlock?.toLowerCase() ?? settlement.parentHash;
  ensure(settlement.hash === grant.blockHash && String(settlement.blockTimeMs) === grant.grantedAtMs,
    'INVALID_PROOF', 'The settlement block does not match the finalized grant.');
  const snapshot = await readSnapshot({ ...options, block: wanted });
  ensure(snapshot.hash === wanted && snapshot.blockHeight < settlement.blockHeight &&
    Number.isSafeInteger(snapshot.blockTimeMs) && snapshot.blockTimeMs >= 0 && snapshot.blockTimeMs <= settlement.blockTimeMs,
  'INVALID_COMPARISON_BLOCK', 'Choose a finalized comparison block before the settlement.');

  const historical = { ...options, block: snapshot.block };
  const [mandate, offers] = await Promise.all([
    readMandate(grant.mandateId, historical),
    discover ? availableOffers(historical) : readOffers(ids, historical),
  ]);
  ensure(mandate && mandate.redeemedOffer === null && !mandate.refunded &&
    BigInt(mandate.redeemBy) > BigInt(snapshot.blockTimeMs),
  'MANDATE_NOT_OPEN', 'The settled mandate was not open at the comparison block.');
  ensure(mandate.principal === grant.principal && mandate.agent === grant.agent &&
    mandate.buyerTokenId === grant.buyerTokenId && mandate.buyerWalletNonce === grant.buyerWalletNonce &&
    BigInt(mandate.maxPrice) === BigInt(grant.paidMicroCcd) + BigInt(grant.refundMicroCcd) &&
    await checkedDigest(mandate.terms) === grant.termsDigest,
  'INVALID_PROOF', 'The historical mandate does not match the finalized settlement.');
  ensure(offers.every(Boolean), 'OFFER_NOT_FOUND', 'One or more candidates did not exist at the comparison block.');
  ensure(offers.some(({ id }) => id === grant.offerId), 'OFFER_NOT_FOUND',
    'The finalized purchase offer did not exist at the comparison block.');
  await Promise.all(offers.map(({ terms }) => checkedDigest(terms)));

  const buyer = await readSellerAuthority(mandate.buyerTokenId, { block: snapshot.block, client });
  const sameAgency = AccountAddress.isAlias(AccountAddress.fromBase58(buyer.owner), AccountAddress.fromBase58(mandate.principal));
  ensure(buyer.status === 0 && sameAgency && buyer.wallet === mandate.agent &&
    buyer.nonce === mandate.buyerWalletNonce,
  'BUYER_AUTHORITY_CHANGED', 'The registered agency and delegate did not match the mandate at the comparison block.');
  const capMicroCcd = mandate.maxPrice;
  const ranked = await rankOffersAtSnapshot({ ...mandate.terms, capMicroCcd }, offers, { ...snapshot, client });
  const reasons = new Map(ranked.choices.map(({ id, reason }) => [id, reason]));
  const choices = offers.map(({ id, price, terms: { creator, channel, territory } }) => ({
    id, price, channel, territory,
    reason: reasons.get(id) ?? (creator === mandate.terms.creator ? 'different asset' : 'different creator'),
  }));
  const selectedOfferId = ranked.selected?.id ?? null;
  const placementFields = ['creator', 'assetHash', 'licensee', 'territory', 'runStart', 'runEnd'];
  const placementOfferIds = offers.filter(({ terms }) =>
    placementFields.every((field) => terms[field] === mandate.terms[field])).map(({ id }) => id);
  return {
    grant, comparisonBlock: snapshot.hash, comparisonTimeMs: snapshot.blockTimeMs, capMicroCcd, choices,
    placementOfferIds, selectedOfferId,
    matches: selectedOfferId === grant.offerId && ranked.selected.price === grant.paidMicroCcd,
  };
}
