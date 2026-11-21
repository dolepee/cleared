import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { strToU8, zipSync } from 'fflate';
import { createAgencyOperatorServer } from '../../scripts/agency-operator.mjs';
import { createCompositionPacket } from '../composition-release.mjs';
import { BINDING_PROOF, createBindingRequest } from '../registry-binding.mjs';
import { createRevisionWorkOrder } from '../revision-work-order.mjs';

const address = (byte) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(byte)));
const agency = address(3);
const delegate = address(4);
const token = 'fixture-operator-capability-32-bytes';
const signerPath = '/test/delegate.json';
const hex = (digit) => digit.repeat(64);
const placement = { licensee: 'North Brisa', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-31' };
const picture = { role: 'video', tx: hex('a'), termsDigest: hex('b'), paidMicroCcd: '700000' };
const offer = { roles: ['audio'], offerId: '5', termsDigest: hex('c'), capMicroCcd: '650000' };
const soundtrack = { role: 'audio', tx: hex('f'), offerId: offer.offerId, principal: agency,
  termsDigest: offer.termsDigest, paidMicroCcd: offer.capMicroCcd };
const request = {
  placement,
  expected: { video: { creator: agency, agreementRef: 'Picture' }, audio: { creator: agency, agreementRef: 'Soundtrack' } },
  packet: createCompositionPacket({ recipe: { outputSha256: hex('1'), videoSha256: hex('2'), audioSha256: hex('3') },
    approvals: { video: {}, audio: {} }, purchases: { video: picture.tx } }),
};
const quote = { status: 'ready', request, maxSpendMicroCcd: '1350000', remainingMicroCcd: '650000',
  totalMicroCcd: '1350000', paidPurchases: [picture], selections: [offer] };
const completed = { ...request, packet: { ...request.packet, purchases: { video: picture.tx, audio: soundtrack.tx } } };
const settled = { status: 'covered', request: completed, purchases: [picture, soundtrack], totalMicroCcd: quote.totalMicroCcd };
const archive = zipSync({ 'cleared-cut.mp4': strToU8('fixture cut'), 'receipt.json': strToU8('{}') });

function workUpload(principal = agency) {
  const data = new FormData();
  const order = createRevisionWorkOrder({ quote, agency: principal, maxSpend: '1.35' });
  data.set('order', new Blob([JSON.stringify(order)]), 'order.json');
  data.set('video', new Blob(['picture']), 'original.mp4');
  data.set('audio', new Blob(['soundtrack']), 'original.wav');
  return data;
}

async function startOperator(t, { onPlan, onSettle, signBinding } = {}) {
  const calls = { plan: 0, settle: 0, seal: 0 };
  const server = createAgencyOperatorServer({ agency, delegate, signerPath, maxFeeMicroCcd: '200000', token }, {
    signBinding,
    async plan(job) {
      calls.plan += 1;
      assert.equal(job.agency, agency);
      assert.equal(await job.picture.file.text(), 'picture');
      assert.equal(await job.soundtracks[0].file.text(), 'soundtrack');
      const newQuote = onPlan?.(calls.plan) ?? quote;
      return { status: newQuote.status === 'covered' ? 'covered' : 'needs-approval',
        choice: { id: 'audio', request: newQuote.request, quote: newQuote }, options: [] };
    },
    async preflight() {
      return { selections: [offer], mandates: [{ id: '7', agent: delegate, redeemBy: String(Date.UTC(2026, 11, 1)) }],
        actions: [{ mandate: '7', offerIds: [offer.offerId] }],
        preflight: [{ status: 'ready', offerId: offer.offerId, mandateId: '7', delegate,
          capMicroCcd: offer.capMicroCcd, maximumFeeAtQuoteMicroCcd: '150000' }] };
    },
    async validateSigner(path, account) {
      assert.equal(path, signerPath);
      assert.equal(account, delegate);
    },
    async settle(attempt) {
      calls.settle += 1;
      assert.equal(attempt.signerPath, signerPath);
      assert.equal(attempt.maxFee, '0.2');
      assert.match(attempt.approval, /^[a-f0-9]{64}$/);
      assert.deepEqual(attempt.expectedMandates.map(({ id, agent }) => ({ id, agent })), [{ id: '7', agent: delegate }]);
      return onSettle?.() ?? settled;
    },
    async seal(input) {
      calls.seal += 1;
      assert.deepEqual(input.packet.purchases, completed.packet.purchases);
      return new Blob([archive]);
    },
    now: () => Date.UTC(2026, 10, 21),
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = (path, capability = token) => fetch(`${origin}/agent/${path}`, {
    headers: { 'x-cleared-operator-token': capability },
  });
  const post = (path, body, headers = {}) => fetch(`${origin}/agent/${path}`, {
    method: 'POST', body, headers: { Origin: origin, 'x-cleared-operator-token': token, ...headers },
  });
  return { calls, get, post, review: () => post('review', workUpload()), execute: (reviewId, fee = '0.2') =>
    post('execute', undefined, { 'x-cleared-review': reviewId, 'x-cleared-max-fee': fee }) };
}

async function expectCode(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

test('the agency operator checks origin, capability and agency before starting review', async (t) => {
  const operator = await startOperator(t);
  await expectCode(await operator.get('status', ''), 403, 'OPERATOR_ACCESS');
  await expectCode(await operator.post('review', workUpload(), { Origin: 'https://wrong.example' }), 403, 'OPERATOR_ACCESS');
  await expectCode(await operator.post('review', workUpload(delegate)), 200, 'AGENCY_MISMATCH');
  assert.deepEqual(operator.calls, { plan: 0, settle: 0, seal: 0 });
});

test('binding proof uploads are local, authenticated, bounded and separate from settlement', async (t) => {
  const bindingRequest = createBindingRequest({ tokenId: '42', owner: agency, delegate, nonce: '0' }, Date.UTC(2026, 10, 21));
  const proof = { format: BINDING_PROOF, request: bindingRequest, signature: 'ab'.repeat(64) };
  let signed = 0;
  const operator = await startOperator(t, { async signBinding(value, context) {
    assert.deepEqual(value, bindingRequest);
    assert.deepEqual(context, { agency, delegate, signerPath });
    signed += 1;
    return proof;
  } });
  const post = (body, headers = {}) => operator.post('binding-proof', body, { 'Content-Type': 'application/json', ...headers });
  const body = JSON.stringify(bindingRequest);
  await expectCode(await post(body, { 'x-cleared-operator-token': '' }), 403, 'OPERATOR_ACCESS');
  await expectCode(await post(body, { Origin: 'https://wrong.example' }), 403, 'OPERATOR_ACCESS');
  await expectCode(await post(body, { 'Content-Type': 'text/plain' }), 422, 'INVALID_BINDING_UPLOAD');
  await expectCode(await post('{'), 422, 'INVALID_BINDING_UPLOAD');
  await expectCode(await post(' '.repeat(4097)), 422, 'INVALID_BINDING_UPLOAD');
  assert.equal(signed, 0);

  const result = await post(body);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-disposition'), 'attachment; filename="cleared-binding-proof.json"');
  assert.deepEqual(await result.json(), proof);
  assert.equal(signed, 1);
  assert.deepEqual(await (await operator.get('status')).json(), { status: 'empty' });
  assert.deepEqual(operator.calls, { plan: 0, settle: 0, seal: 0 });
  assert.match(await (await operator.get('')).text(), /Sign and download binding proof/);
});

test('only the exact reviewed approval and fee can execute once and expose the verified ZIP', async (t) => {
  const operator = await startOperator(t);
  const review = await (await operator.review()).json();
  assert.equal(review.status, 'ready', JSON.stringify(review));
  assert.equal(review.quotedFeeMicroCcd, '150000');
  await expectCode(await operator.get('handoff'), 404, 'HANDOFF_UNAVAILABLE');
  await expectCode(await operator.execute('different-review'), 422, 'REVIEW_REQUIRED');
  await expectCode(await operator.execute(review.reviewId, '0.149999'), 422, 'FEE_CAP_OUTSIDE_QUOTE');
  assert.equal(operator.calls.settle, 0);

  const result = await (await operator.execute(review.reviewId)).json();
  assert.equal(result.status, 'covered', JSON.stringify(result));
  assert.equal(result.handoff, true);
  await expectCode(await operator.execute(review.reviewId), 422, 'REVIEW_REQUIRED');
  assert.equal(operator.calls.settle, 1);
  assert.equal(operator.calls.seal, 1);
  const handoff = await operator.get('handoff');
  assert.equal(handoff.status, 200);
  assert.equal(handoff.headers.get('content-type'), 'application/zip');
  assert.deepEqual(new Uint8Array(await handoff.arrayBuffer()), archive);
});

test('a pending transaction keeps the ZIP locked until read-only review recovers the grant', async (t) => {
  let finalized = false;
  const operator = await startOperator(t, {
    onPlan: () => finalized ? { ...quote, status: 'covered', request: completed,
      remainingMicroCcd: '0', selections: [], paidPurchases: settled.purchases } : quote,
    onSettle: () => ({ status: 'awaiting-settlement', stoppedTx: soundtrack.tx }),
  });
  const review = await (await operator.review()).json();
  assert.equal(review.status, 'ready', JSON.stringify(review));
  const result = await (await operator.execute(review.reviewId)).json();
  assert.equal(result.status, 'awaiting-settlement', JSON.stringify(result));
  assert.equal(result.pendingTx, soundtrack.tx);
  await expectCode(await operator.execute(review.reviewId), 422, 'REVIEW_REQUIRED');
  await expectCode(await operator.get('handoff'), 404, 'HANDOFF_UNAVAILABLE');

  finalized = true;
  const recovered = await (await operator.review()).json();
  assert.equal(recovered.status, 'covered', JSON.stringify(recovered));
  assert.deepEqual(recovered.purchases, settled.purchases);
  assert.equal(operator.calls.settle, 1);
  assert.equal(operator.calls.seal, 1);
});

test('the operator stops before settlement if the exact plan changes after review', async (t) => {
  const operator = await startOperator(t, { onPlan: (count) => count === 1 ? quote : { ...quote, maxSpendMicroCcd: '1400000' } });
  const review = await (await operator.review()).json();
  assert.equal(review.status, 'ready', JSON.stringify(review));
  await expectCode(await operator.execute(review.reviewId), 200, 'PLAN_CHANGED');
  assert.deepEqual(operator.calls, { plan: 2, settle: 0, seal: 0 });
  await expectCode(await operator.get('handoff'), 404, 'HANDOFF_UNAVAILABLE');
});
