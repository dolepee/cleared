import { AccountAddress, BlockHash, ContractAddress, Parameter, ReceiveName, tokenAddressToBase58 } from '@concordium/web-sdk';
import { strToU8, zipSync } from 'fflate';
import { encodePurchaseCall } from './buyer.mjs';
import { createReadClient } from './chain.mjs';
import { TESTNET_REGISTRY, TRUSTED_DEPLOYMENTS } from './deployments.mjs';

const day = (value) => Date.parse(`${value}T00:00:00Z`);

const cutoffFormats = new Map([
  ['cleared.hosted-cutoff-record/1', { mediaRequest: 'byte-range', mediaSuccess: 206, timeField: 'applicationAlarmAt' }],
  ['cleared.hosted-cutoff-record/2', { mediaRequest: 'full-get', mediaSuccess: 200, timeField: 'firstAppliedObservationAt' }],
]);

export function currentTestnetBadgeUrl(buyerTokenId) {
  if (typeof buyerTokenId !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(buyerTokenId)) return null;
  const token = BigInt(buyerTokenId);
  if (token >= 2n ** 64n) return null;
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, token, true);
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const badge = tokenAddressToBase58({ contract: TESTNET_REGISTRY, id });
  return `https://agent-registry-mcp.concordium.com/v1/check-badge/${badge}?network=testnet`;
}

// These calls execute the deployed contract against the verified pre-purchase
// block. No wallet is connected and the node discards all simulated writes.
export async function checkReplayPurchaseControls({ grant, comparisonBlock }, rejectedOfferId, client = createReadClient()) {
  const deployment = TRUSTED_DEPLOYMENTS.find(({ id }) => id === grant.deployment);
  const mandateId = Number(grant.mandateId);
  const paidOffer = Number(grant.offerId);
  const wrongOffer = Number(rejectedOfferId);
  const delegate = AccountAddress.fromBase58(grant.agent);
  const principal = AccountAddress.fromBase58(grant.principal);
  if (!deployment?.buyerAuthority || ![mandateId, paidOffer, wrongOffer].every(Number.isSafeInteger) ||
      wrongOffer === paidOffer || AccountAddress.isAlias(principal, delegate)) {
    throw new Error('This replay cannot compare distinct offers and accounts.');
  }

  const method = ReceiveName.fromString('cleared.redeem');
  const block = BlockHash.fromHexString(comparisonBlock);
  const simulate = (invoker, offerId) => client.invokeContract({
    invoker, contract: deployment.contract, method,
    parameter: Parameter.fromHexString(encodePurchaseCall('redeem', [mandateId, offerId])),
  }, block);
  const [approved, wrongCaller, wrongTerms] = await Promise.all([
    simulate(delegate, paidOffer),
    simulate(principal, paidOffer),
    simulate(delegate, wrongOffer),
  ]);
  const rejectedWith = (result, code) => result.tag === 'failure' &&
    result.reason?.tag === 'RejectedReceive' && result.reason.rejectReason === code &&
    ContractAddress.equals(result.reason.contractAddress, deployment.contract) &&
    ReceiveName.toString(result.reason.receiveName) === ReceiveName.toString(method);

  // RedeemError::NotAgent and RedeemError::TermsMismatch in the deployed ABI.
  if (approved.tag !== 'success' || !rejectedWith(wrongCaller, -4) || !rejectedWith(wrongTerms, -11)) {
    throw new Error('The Testnet simulations did not return the expected purchase decisions.');
  }
}

function crosses(slot, cutoff) {
  return Date.parse(slot.simulatedBefore) < cutoff && Date.parse(slot.simulatedAfter) >= cutoff;
}

export function matchesCutoffRecord(record, { grant, comparisonBlock, outputSha256 }) {
  const format = cutoffFormats.get(record?.format);
  if (!format || !record.us || !record.eu ||
      (Object.hasOwn(record, 'applicationAlarmAt') && Object.hasOwn(record, 'firstAppliedObservationAt'))) return false;
  const { us, eu } = record;
  const { mediaRequest, mediaSuccess, timeField } = format;
  const cutoff = day(grant.runStart);
  const applicationEvidenceAt = Date.parse(record[timeField]);
  return record.clockMode === 'synthetic-utc-accelerated' && record.mediaRequest === mediaRequest && record.tx === grant.tx &&
    typeof comparisonBlock === 'string' && record.comparisonBlock === comparisonBlock &&
    record.assetSha256 === outputSha256 && outputSha256 === grant.assetHash && grant.territory === 'US' &&
    us.tx === grant.tx && us.originalEnd === grant.runStart && us.endExclusive === grant.runEnd &&
    us.httpBefore === mediaSuccess && us.httpAfter === mediaSuccess && crosses(us, cutoff) && Date.parse(us.simulatedAfter) < day(grant.runEnd) &&
    applicationEvidenceAt >= Number(grant.grantedAtMs) && applicationEvidenceAt < Date.parse(us.wallClockCutoff) &&
    eu.tx === null && eu.originalEnd === grant.runStart && eu.endExclusive === eu.originalEnd &&
    eu.httpBefore === mediaSuccess && eu.httpAfter === 404 && crosses(eu, cutoff);
}

export function matchesFundingApproval(run, { grant, capMicroCcd, funding }) {
  if (!run || funding?.status !== 'finalized' || !funding.record) return false;
  const mandate = funding.record;
  return funding.txHash === run.fundingTx &&
    funding.id === grant.mandateId && mandate.id === grant.mandateId && run.mandateId === grant.mandateId &&
    mandate.deployment === grant.deployment && mandate.principal === grant.principal && mandate.agent === grant.agent &&
    mandate.buyerTokenId === grant.buyerTokenId && mandate.buyerWalletNonce === grant.buyerWalletNonce &&
    mandate.terms?.termsDigest === grant.termsDigest && mandate.maxPrice === capMicroCcd;
}

function matchesRangeSamples(samples, afterStatus) {
  if (!Array.isArray(samples) || samples.length < 2) return false;
  return samples.every((sample) => {
    if (!sample) return false;
    const { beganMsFromCutoff, completedMsFromCutoff, status } = sample;
    if (!Number.isSafeInteger(beganMsFromCutoff) || !Number.isSafeInteger(completedMsFromCutoff) ||
        beganMsFromCutoff > completedMsFromCutoff) return false;
    if (completedMsFromCutoff < 0) return status === 206;
    if (beganMsFromCutoff >= 0) return status === afterStatus;
    return status === 206 || status === afterStatus;
  }) && samples.some(({ completedMsFromCutoff }) => completedMsFromCutoff < 0) &&
    samples.some(({ beganMsFromCutoff }) => beganMsFromCutoff >= 0);
}

export function matchesScheduledRun(cutoff, { grant, capMicroCcd, choices, placementOfferIds, selectedOfferId }) {
  const run = cutoff.scheduledRun;
  const continuity = run?.continuity;
  if (!run || !continuity || typeof run.producerBrief !== 'string' || !run.producerBrief.trim() ||
      !/^[1-9]\d{0,19}$/.test(run.producerLicenceCapMicroCcd)) return false;
  const rejected = choices.find(({ id }) => id === run.rejectedOfferId);
  const returnedAt = Date.parse(run.walletReturnedAt);
  const confirmedAt = Date.parse(run.mandateConfirmedAt);
  const browserClosedAt = Date.parse(run.operatorBrowserClosedAt);
  const scheduledAt = Date.parse(run.scheduledAt);
  const grantAt = Date.parse(run.grantAt);
  return run.mandateId === grant.mandateId && run.offerId === grant.offerId && selectedOfferId === grant.offerId &&
    placementOfferIds.includes(rejected?.id) && rejected.reason === 'wrong channel' &&
    BigInt(rejected.price) < BigInt(grant.paidMicroCcd) && BigInt(capMicroCcd) <= BigInt(run.producerLicenceCapMicroCcd) &&
    run.walletRequests === 1 && run.euWalletRequests === 0 && run.euRefusal === 'SCOPE_MISMATCH' &&
    run.replayNewSpendMicroCcd === '0' &&
    returnedAt <= confirmedAt && confirmedAt <= browserClosedAt && browserClosedAt < scheduledAt &&
    scheduledAt <= grantAt && grantAt === Number(grant.grantedAtMs) &&
    grantAt <= Date.parse(cutoff.firstAppliedObservationAt) &&
    continuity.range === 'bytes=0-31' &&
    matchesRangeSamples(continuity.usObservations, 206) && matchesRangeSamples(continuity.euObservations, 404);
}

export async function packageReplayEvidence({ file, policy, authorization, card, cutoff }) {
  const sources = {
    'campaign.mp4': file,
    'extension-policy.json': policy,
    'extension-approval.json': authorization,
    'agent-card.json': card,
  };
  const entries = await Promise.all(Object.entries(sources).map(async ([name, source]) =>
    [name, new Uint8Array(await source.arrayBuffer())]));
  const archive = zipSync({
    ...Object.fromEntries(entries),
    'cutoff-record.json': strToU8(JSON.stringify(cutoff, null, 2)),
  }, { level: 0 });
  return new Blob([archive], { type: 'application/zip' });
}
