import { createBuyerActions, parseCcd, sha256Hex } from '../site/buyer.mjs';
import { verifyCompositionRelease } from '../site/composition-release.mjs';
import { PURCHASE_DEPLOYMENT } from '../site/deployments.mjs';
import { ensure } from '../site/rights-scope.mjs';
import { runMandate } from './exercise-mandate.mjs';

const txPattern = /^[a-f0-9]{64}$/;

export async function revisionApproval(choice, agency) {
  const { request, quote } = choice;
  const purchases = quote.selections.map(({ roles, offerId, termsDigest, capMicroCcd }) =>
    [roles, offerId, termsDigest, capMicroCcd]);
  return sha256Hex(new TextEncoder().encode(JSON.stringify([
    'cleared.revision-approval/1', agency ?? null, choice.id, request.placement, request.expected, request.packet,
    quote.maxSpendMicroCcd, purchases,
  ])));
}

export async function settleRevision({ choice, approval, agency, signerPath, maxFee }, {
  buyer = createBuyerActions(), run = runMandate, verify = verifyCompositionRelease,
} = {}) {
  ensure(choice && txPattern.test(approval ?? '') && approval === await revisionApproval(choice, agency),
    'REVISION_APPROVAL_CHANGED', 'Review and approve this exact revision plan before executing it.');
  ensure(typeof agency === 'string' && agency && typeof signerPath === 'string' && signerPath && parseCcd(maxFee) > 0n,
    'INVALID_EXECUTION', 'Supply the agency account, private delegate signer and a positive testnet fee limit per purchase.');
  const selections = choice.quote.selections;
  ensure(selections.length > 0 && selections.length <= 2, 'INVALID_EXECUTION', 'Choose a plan with one or two outstanding purchases.');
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
  const preflight = await Promise.all(actions.map((action) => run(action)));
  ensure(preflight.every((result, i) => result.status === 'ready' && result.offerId === actions[i].offerIds[0] &&
    result.mandateId === actions[i].mandate && result.delegate === mandates[i].agent &&
    String(result.capMicroCcd) === selections[i].capMicroCcd),
    'MANDATE_CHANGED', 'Every exact mandate and offer must be ready before the delegate starts.');

  const { request } = choice;
  const purchases = { ...request.packet.purchases };
  for (const [i, action] of actions.entries()) {
    let result;
    try {
      result = await run({ ...action, execute: true, signerPath, maxFee });
    } catch (error) {
      const outcome = /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : 'AGENT_OPERATION_FAILED';
      return { status: 'execution-blocked', mandate: action.mandate, outcome, purchases };
    }
    if (!['finalized', 'already_redeemed'].includes(result.status)) {
      return { status: 'awaiting-settlement', mandate: action.mandate, outcome: result.status, purchases };
    }
    ensure(result.offerId === action.offerIds[0] && result.mandateId === action.mandate && txPattern.test(result.txHash ?? ''),
      'SETTLEMENT_CHANGED', 'The delegate did not return a finalized purchase for the exact selected offer.');
    for (const role of selections[i].roles) purchases[role] = result.txHash;
  }
  const completed = { ...request, packet: { ...request.packet, purchases } };
  const verdict = await verify(completed);
  ensure(verdict.status === 'verified', verdict.code, verdict.message);
  const priceMatches = selections.every(({ roles, termsDigest, capMicroCcd }) => roles.every((role) =>
    verdict.paidPurchases.some((receipt) => receipt.role === role && receipt.tx === purchases[role] &&
      receipt.termsDigest === termsDigest && receipt.paidMicroCcd === capMicroCcd)));
  ensure(priceMatches, 'SETTLEMENT_CHANGED', 'The verified receipts must match each approved source and price.');
  const byTx = new Map(verdict.paidPurchases.map(({ tx, paidMicroCcd }) => [tx, BigInt(paidMicroCcd)]));
  const total = [...byTx.values()].reduce((sum, paid) => sum + paid, 0n);
  ensure(total.toString() === choice.quote.totalMicroCcd && total <= BigInt(choice.quote.maxSpendMicroCcd),
    'SETTLEMENT_CHANGED', 'The verified source payments must match the approved total.');
  return { status: 'covered', request: completed, purchases: verdict.paidPurchases, totalMicroCcd: total.toString() };
}
