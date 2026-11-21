import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revisionApproval, settleRevision } from '../../scripts/revision-agent-execute.mjs';
import { planRevision } from '../../scripts/revision-agent-plan.mjs';
import { PURCHASE_DEPLOYMENT } from '../deployments.mjs';

const agency = 'agency';
const deadline = '1000';
const tx = 'aa'.repeat(32);
const choice = {
  id: 'track-1', request: { placement: { territory: 'US' }, packet: { recipe: { outputSha256: 'cc'.repeat(32) } } },
  quote: { maxSpendMicroCcd: '1300000', totalMicroCcd: '1300000', selections: [
    { roles: ['video'], offerId: '2', termsDigest: '11'.repeat(32), capMicroCcd: '700000', brief: { runStart: 1000n } },
    { roles: ['audio'], offerId: '3', termsDigest: '22'.repeat(32), capMicroCcd: '600000', brief: { runStart: 1000n } },
  ] },
};

const mandates = ['2', '3'].map((id, i) => ({ id, agent: 'delegate', deployment: PURCHASE_DEPLOYMENT.id,
  maxPrice: choice.quote.selections[i].capMicroCcd,
  termsMatch: true, redeemedOffer: null, redeemBy: deadline }));

const capFor = (mandate) => mandates.find(({ id }) => id === mandate).maxPrice;
const feeFor = (mandate) => mandate === '2' ? '2000000' : '5000000';

async function execute({ approval, signed = async (action) => ({ status: 'finalized', txHash: tx,
  mandateId: action.mandate, offerId: action.offerIds[0] }), find, run, verify, account = agency, maxFee = '8' } = {}) {
  return settleRevision({ choice, approval: approval ?? await revisionApproval(choice, agency), agency: account,
    signerPath: '/private/testnet-key.json', maxFee }, {
    buyer: { findPurchaseMandate: find ?? (async ({ expectedTermsDigest }) => mandates[expectedTermsDigest.startsWith('11') ? 0 : 1]) },
    run: run ?? (async (action) => action.execute ? signed(action)
      : { status: 'ready', mandateId: action.mandate, offerId: action.offerIds[0], delegate: 'delegate',
        capMicroCcd: capFor(action.mandate), maximumFeeAtQuoteMicroCcd: feeFor(action.mandate) }),
    verify: verify ?? (async () => ({ status: 'verified', paidPurchases: [] })),
  });
}

test('binds revision approval to the agency and changed placement before looking for mandates', async () => {
  const find = () => assert.fail('authorization must precede mandate lookup');
  await assert.rejects(execute({ account: 'other agency', find }), { code: 'REVISION_APPROVAL_CHANGED' });
  const changed = { ...choice, request: { ...choice.request, placement: { territory: 'EU' } } };
  await assert.rejects(execute({ approval: await revisionApproval(changed, agency), find }), { code: 'REVISION_APPROVAL_CHANGED' });
});

test('approval is stable for identical rights and receipts received in a different key order', async () => {
  const withReceipts = (purchases) => ({ ...choice, request: { ...choice.request, packet: { ...choice.request.packet, purchases } } });
  const video = 'bb'.repeat(32);
  const audio = 'cc'.repeat(32);
  const approval = await revisionApproval(withReceipts({ video, audio }), agency);
  assert.equal(await revisionApproval(withReceipts({ audio, video }), agency), approval);
  assert.notEqual(await revisionApproval(withReceipts({ audio, video: tx }), agency), approval);
});

test('requires both mandates to exist before even planning settlement', async () => {
  const run = () => assert.fail('both mandates must be checked first');
  for (const unavailable of [null, { ...mandates[1], redeemBy: '1001' }, { ...mandates[1], maxPrice: '600001' }]) {
    await assert.rejects(execute({ run, find: async ({ expectedTermsDigest }) => expectedTermsDigest.startsWith('11')
      ? mandates[0] : unavailable }), { code: 'FUNDING_REQUIRED' });
  }
});

test('a refilled mandate for the same scope cannot replace the mandate reviewed by the browser', async () => {
  const reviewed = mandates.map(({ id, agent, redeemBy }) => ({ id, agent, redeemBy }));
  const replacement = { ...mandates[0], id: '4' };
  await assert.rejects(settleRevision({ choice, approval: await revisionApproval(choice, agency), agency,
    signerPath: '/private/testnet-key.json', maxFee: '8', expectedMandates: reviewed }, {
    buyer: { findPurchaseMandate: async ({ expectedTermsDigest }) => expectedTermsDigest.startsWith('11') ? replacement : mandates[1] },
    run: async ({ execute, mandate, offerIds }) => {
      assert.equal(execute, undefined, 'the replacement must not be signed');
      return { status: 'ready', mandateId: mandate, offerId: offerIds[0], delegate: 'delegate',
        capMicroCcd: mandate === '4' ? replacement.maxPrice : capFor(mandate), maximumFeeAtQuoteMicroCcd: feeFor(mandate) };
    },
  }), { code: 'MANDATE_CHANGED' });
});

test('preflights every offer before executing, then verifies the cut with both returned purchases', async () => {
  const actions = [];
  const result = await execute({
    async run(action) {
      actions.push([action.mandate, action.execute === true]);
      if (action.execute) {
        assert.equal(action.maxFee, action.mandate === '2' ? '3.000000' : '6.000000');
        assert.deepEqual(action.offerIds, [action.mandate]);
        return { status: 'finalized', mandateId: action.mandate, offerId: action.mandate,
          txHash: action.mandate.repeat(64), feeMicroCcd: action.mandate === '2' ? '2000000' : '5600000' };
      }
      assert.equal(action.quoteFee, true);
      return { status: 'ready', mandateId: action.mandate, offerId: action.mandate, delegate: 'delegate',
        capMicroCcd: capFor(action.mandate), maximumFeeAtQuoteMicroCcd: feeFor(action.mandate) };
    },
    async verify(request) {
      assert.deepEqual(request.packet.purchases, { video: '2'.repeat(64), audio: '3'.repeat(64) });
      return { status: 'verified', paidPurchases: choice.quote.selections.map(({ roles: [role], offerId, termsDigest, capMicroCcd }) =>
        ({ role, offerId, principal: agency, termsDigest, tx: request.packet.purchases[role], paidMicroCcd: capMicroCcd })) };
    },
  });
  assert.deepEqual(actions, [['2', false], ['3', false], ['2', true], ['3', true]]);
  assert.equal(result.status, 'covered');
  assert.equal(result.totalMicroCcd, '1300000');
  assert.equal(choice.request.packet.purchases, undefined);
});

test('a missing finalized fee retains the first cap before allocating the rest', async () => {
  const feeLimits = [];
  const result = await execute({
    signed: async (action) => {
      feeLimits.push(action.maxFee);
      if (action.mandate === '2') {
        return { status: 'finalized', mandateId: '2', offerId: '2', txHash: tx };
      }
      throw Object.assign(new Error('Fee cap was exceeded'), { code: 'NETWORK_FEE_BUDGET_EXCEEDED' });
    },
  });
  assert.deepEqual(feeLimits, ['3.000000', '5.000000']);
  assert.deepEqual(result.purchases, { video: tx });
});

test('an insufficient combined fee quote blocks all spending before broadcast', async () => {
  await assert.rejects(execute({ maxFee: '6.99', signed: () => assert.fail('the fee check must prevent both spends') }),
    { code: 'NETWORK_FEE_BUDGET_EXCEEDED' });
});

test('an uncertain settlement stops the next authorization and withholds release', async () => {
  const started = [];
  const pending = await execute({ signed: async ({ mandate }) => { started.push(mandate); return { status: 'uncertain' }; },
    verify: () => assert.fail('uncertain purchase must not produce a release'),
  });
  assert.deepEqual(started, ['2']);
  assert.equal(pending.status, 'awaiting-settlement');
  assert.equal(pending.request, undefined);
});

test('a later fee rejection preserves the completed receipt and withholds release', async () => {
  const result = await execute({
    async signed(action) {
      if (action.mandate === '3') {
        throw Object.assign(new Error('Fee cap was exceeded'), { code: 'NETWORK_FEE_BUDGET_EXCEEDED' });
      }
      return { status: 'finalized', txHash: tx, mandateId: action.mandate, offerId: action.offerIds[0] };
    },
    verify: () => assert.fail('a partially settled job must not release'),
  });
  assert.deepEqual(result, { status: 'execution-blocked', mandate: '3', outcome: 'NETWORK_FEE_BUDGET_EXCEEDED',
    purchases: { video: tx } });
});

test('a different redeemed offer stops the run and retains earlier receipts for recovery', async () => {
  const otherTx = 'bb'.repeat(32);
  const result = await execute({
    signed: async (action) => action.mandate === '2'
      ? { status: 'finalized', txHash: tx, mandateId: '2', offerId: '2' }
      : { status: 'already_redeemed', txHash: otherTx, mandateId: '3', offerId: '9' },
    verify: () => assert.fail('mismatched purchase must prevent release'),
  });
  assert.deepEqual(result, { status: 'execution-blocked', mandate: '3', outcome: 'SETTLEMENT_CHANGED', stoppedTx: otherTx,
    purchases: { video: tx } });
});

test('a later verifier failure preserves both receipts without a release request', async () => {
  const result = await execute({
    signed: async (action) => ({ status: 'already_redeemed', mandateId: action.mandate,
      offerId: action.offerIds[0], txHash: action.mandate.repeat(64) }),
    verify: async () => ({ status: 'incomplete' }),
  });
  assert.deepEqual(result, { status: 'verification-blocked', outcome: 'RELEASE_NOT_VERIFIED',
    purchases: { video: '2'.repeat(64), audio: '3'.repeat(64) } });
});

test('a changed brief chooses the eligible soundtrack with the least new spend', async () => {
  const track = (id) => ({ id, file: new Blob([id]), approval: {}, expected: {} });
  const costs = { higher: '500000', lower: '200000' };
  const result = await planRevision({ picture: track('picture'), soundtracks: ['wrong-scope', 'higher', 'lower'].map(track),
    placement: { territory: 'US' }, maxSpend: '1', selection: 'lowest-new-spend' }, {
    buyer: {},
    render: async ({ audio }) => ({ file: new Blob(['cut']), recipe: { id: await audio.text() } }),
    verify: async ({ packet }) => ({ status: packet.recipe.id === 'wrong-scope' ? 'denied' : 'verified' }),
    async quote({ request }, { verify }) {
      if ((await verify(request)).status === 'denied') return { status: 'blocked', code: 'SCOPE_MISMATCH' };
      return { status: 'ready', request, remainingMicroCcd: costs[request.packet.recipe.id] };
    },
  });
  assert.equal(result.status, 'needs-approval');
  assert.equal(result.choice.id, 'lower');
  assert.equal(result.options[0].status, 'blocked');
});
