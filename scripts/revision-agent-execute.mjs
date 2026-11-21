import { createBuyerActions, parseCcd, sha256Hex } from '../site/buyer.mjs';
import { verifyCompositionRelease } from '../site/composition-release.mjs';
import { PURCHASE_DEPLOYMENT } from '../site/deployments.mjs';
import { ensure, plainObject } from '../site/rights-scope.mjs';
import { runMandate } from './exercise-mandate.mjs';

const txPattern = /^[a-f0-9]{64}$/;

function failureCode(error, fallback) {
  return /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : fallback;
}

function ccdAmount(micro) {
  return `${micro / 1_000_000n}.${(micro % 1_000_000n).toString().padStart(6, '0')}`;
}

export async function revisionApproval(choice, agency) {
  const { request, quote } = choice;
  const purchases = quote.selections.map(({ roles, offerId, termsDigest, capMicroCcd }) =>
    [roles, offerId, termsDigest, capMicroCcd]);
  const approvalData = [
    'cleared.revision-approval/2', agency ?? null, choice.id, request.placement, request.expected, request.packet,
    quote.maxSpendMicroCcd, purchases,
  ];
  const json = JSON.stringify(approvalData, (_, value) => plainObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value);
  return sha256Hex(new TextEncoder().encode(json));
}

export async function preflightRevisionSettlement({ choice, agency }, {
  buyer = createBuyerActions(), run = runMandate,
} = {}) {
  const selections = choice?.quote.selections;
  ensure(typeof agency === 'string' && agency && selections?.length > 0 && selections.length <= 2,
    'INVALID_EXECUTION', 'Choose an agency and a plan with one or two outstanding purchases.');
  const mandates = await Promise.all(selections.map(async ({ brief, termsDigest, capMicroCcd }) => {
    const record = await buyer.findPurchaseMandate({ account: agency, brief, expectedTermsDigest: termsDigest });
    ensure(record?.termsMatch && record.deployment === PURCHASE_DEPLOYMENT.id && record.redeemedOffer === null &&
      BigInt(record.maxPrice) === BigInt(capMicroCcd) && BigInt(record.redeemBy) <= brief.runStart,
    'FUNDING_REQUIRED', 'Fund each mandate at the exact selected price with a redemption deadline by the placement start.');
    return record;
  }));
  ensure(new Set(mandates.map(({ id }) => id)).size === mandates.length && mandates.every(({ agent }) => agent === mandates[0].agent),
    'MANDATES_INCOMPATIBLE', 'Use distinct scoped mandates with the same registered delegate.');
  const actions = selections.map(({ offerId }, i) => ({
    mandate: mandates[i].id, deployment: PURCHASE_DEPLOYMENT.id, offerIds: [offerId],
  }));
  const preflight = await Promise.all(actions.map((action) => run({ ...action, quoteFee: true })));
  return { selections, mandates, actions, preflight };
}

export function revisionFeeQuotes({ selections, mandates, actions, preflight }) {
  ensure(preflight.every((result, i) => result.status === 'ready' && result.offerId === actions[i].offerIds[0] &&
    result.mandateId === actions[i].mandate && result.delegate === mandates[i].agent &&
    String(result.capMicroCcd) === selections[i].capMicroCcd),
    'MANDATE_CHANGED', 'Every exact mandate and offer must be ready before the delegate starts.');
  return preflight.map(({ maximumFeeAtQuoteMicroCcd }) => {
    ensure(/^[1-9]\d{0,19}$/.test(maximumFeeAtQuoteMicroCcd ?? ''), 'FEE_PREFLIGHT_UNAVAILABLE',
      'A redemption has no fresh fee quote. Try again before signing.');
    return BigInt(maximumFeeAtQuoteMicroCcd);
  });
}

export async function settleRevision({ choice, approval, agency, signerPath, maxFee, expectedMandates }, {
  buyer = createBuyerActions(), run = runMandate, verify = verifyCompositionRelease,
} = {}) {
  ensure(choice && txPattern.test(approval ?? '') && approval === await revisionApproval(choice, agency),
    'REVISION_APPROVAL_CHANGED', 'Review and approve this exact revision plan before executing it.');
  ensure(typeof signerPath === 'string' && signerPath && maxFee !== undefined,
    'INVALID_EXECUTION', 'Supply the agency account, private delegate signer and total testnet redemption fee budget.');
  const feeBudget = parseCcd(maxFee);
  ensure(feeBudget > 0n, 'INVALID_EXECUTION', 'Supply a positive total redemption fee budget.');
  const prepared = await preflightRevisionSettlement({ choice, agency }, { buyer, run });
  const { selections, actions, mandates } = prepared;
  if (expectedMandates) {
    ensure(expectedMandates.length === mandates.length && mandates.every(({ id, agent, redeemBy }, i) =>
      id === expectedMandates[i].id && agent === expectedMandates[i].agent && String(redeemBy) === expectedMandates[i].redeemBy),
    'MANDATE_CHANGED', 'A reviewed mandate, delegate or deadline changed. Review the work order again.');
  }
  const quotedFees = revisionFeeQuotes(prepared);
  const quotedTotal = quotedFees.reduce((sum, fee) => sum + fee, 0n);
  ensure(quotedTotal <= feeBudget, 'NETWORK_FEE_BUDGET_EXCEEDED',
    'The combined redemption fee quotes exceed the budget. No purchase has been sent.');
  let remainingBudget = feeBudget;
  let reservedQuotes = quotedTotal;

  const { request } = choice;
  const purchases = { ...request.packet.purchases };
  for (const [i, action] of actions.entries()) {
    reservedQuotes -= quotedFees[i];
    const feeLimit = remainingBudget - reservedQuotes;
    let result;
    try {
      result = await run({ ...action, execute: true, signerPath, maxFee: ccdAmount(feeLimit) });
    } catch (error) {
      const outcome = failureCode(error, 'AGENT_OPERATION_FAILED');
      return { status: 'execution-blocked', mandate: action.mandate, outcome, purchases };
    }
    if (!['finalized', 'already_redeemed'].includes(result.status)) {
      const status = result.status === 'uncertain' ? 'awaiting-settlement' : 'execution-blocked';
      return { status, mandate: action.mandate, outcome: result.reason ?? result.status, purchases,
        ...(txPattern.test(result.txHash ?? '') && { stoppedTx: result.txHash }) };
    }
    if (result.offerId !== action.offerIds[0] || result.mandateId !== action.mandate || !txPattern.test(result.txHash ?? '')) {
      return { status: 'execution-blocked', mandate: action.mandate, outcome: 'SETTLEMENT_CHANGED', purchases,
        ...(txPattern.test(result.txHash ?? '') && { stoppedTx: result.txHash }) };
    }
    for (const role of selections[i].roles) purchases[role] = result.txHash;
    const fee = result.feeMicroCcd ?? result.maximumFeeAtQuoteMicroCcd ?? feeLimit.toString();
    if (!/^(0|[1-9]\d{0,19})$/.test(fee) || BigInt(fee) > feeLimit) {
      return { status: 'execution-blocked', mandate: action.mandate, outcome: 'SETTLEMENT_FEE_CHANGED', purchases };
    }
    remainingBudget -= BigInt(fee);
  }
  const completed = { ...request, packet: { ...request.packet, purchases } };
  try {
    const verdict = await verify(completed);
    ensure(verdict.status === 'verified', verdict.code ?? 'RELEASE_NOT_VERIFIED',
      verdict.message ?? 'The composed cut could not be verified after settlement.');
    const priceMatches = selections.every(({ roles, offerId, termsDigest, capMicroCcd }) => roles.every((role) =>
      verdict.paidPurchases.some((receipt) => receipt.role === role && receipt.tx === purchases[role] &&
        receipt.offerId === offerId && receipt.principal === agency &&
        receipt.termsDigest === termsDigest && receipt.paidMicroCcd === capMicroCcd)));
    ensure(priceMatches, 'SETTLEMENT_CHANGED', 'The verified receipts must match the agency and each approved source, offer and price.');
    const byTx = new Map(verdict.paidPurchases.map(({ tx, paidMicroCcd }) => [tx, BigInt(paidMicroCcd)]));
    const total = [...byTx.values()].reduce((sum, paid) => sum + paid, 0n);
    ensure(total.toString() === choice.quote.totalMicroCcd && total <= BigInt(choice.quote.maxSpendMicroCcd),
      'SETTLEMENT_CHANGED', 'The verified source payments must match the approved total.');
    return { status: 'covered', request: completed, purchases: verdict.paidPurchases, totalMicroCcd: total.toString() };
  } catch (error) {
    return { status: 'verification-blocked', outcome: failureCode(error, 'RELEASE_NOT_VERIFIED'), purchases };
  }
}
