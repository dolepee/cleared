import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { createCompositionPacket } from '../composition-release.mjs';
import { checkRevisionWorkOrder, createRevisionWorkOrder, readRevisionWorkOrder } from '../revision-work-order.mjs';

const agency = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(3)));
const hex = (value) => value.repeat(64);
const placement = { licensee: 'North Brisa', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-31' };
const picture = { role: 'video', tx: hex('a'), termsDigest: hex('b'), paidMicroCcd: '700000' };
const offer = { roles: ['audio'], offerId: '5', termsDigest: hex('c'), capMicroCcd: '650000' };
const soundtrack = { role: 'audio', tx: hex('f'), offerId: offer.offerId, principal: agency,
  termsDigest: offer.termsDigest, paidMicroCcd: offer.capMicroCcd };

function quote() {
  return {
    status: 'ready', maxSpendMicroCcd: '1350000', paidPurchases: [picture], selections: [offer],
    request: {
      placement, expected: { video: { creator: agency, agreementRef: 'Picture' }, audio: { creator: agency, agreementRef: 'Soundtrack' } },
      packet: createCompositionPacket({ recipe: { outputSha256: hex('1'), videoSha256: hex('2'), audioSha256: hex('3') },
        approvals: { video: {}, audio: {} }, purchases: { video: picture.tx } }),
    },
  };
}

test('the work order retains the exact selected offer and allows recovery of that permission', () => {
  const reviewed = quote();
  const portable = createRevisionWorkOrder({ quote: reviewed, agency, maxSpend: '1.35' });
  const order = readRevisionWorkOrder(JSON.parse(JSON.stringify(portable)));
  assert.equal(order.agency, agency);
  assert.deepEqual(order.offerIds, ['5']);
  checkRevisionWorkOrder(order, { request: reviewed.request, quote: reviewed });
  const recovered = { ...reviewed, status: 'covered', paidPurchases: [picture, soundtrack], selections: [] };
  checkRevisionWorkOrder(order, { request: reviewed.request, quote: recovered });
  const differentAgency = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(4)));
  for (const changed of [{ paidMicroCcd: '600000' }, { offerId: '6' }, { principal: differentAgency }]) {
    assert.throws(() => checkRevisionWorkOrder(order, { request: reviewed.request,
      quote: { ...recovered, paidPurchases: [picture, { ...soundtrack, ...changed }] } }), { code: 'WORK_ORDER_CHANGED' });
  }
});

test('the delegate refuses substituted scope, files, offer, and removal of a previously paid grant', () => {
  const reviewed = quote();
  const order = readRevisionWorkOrder(createRevisionWorkOrder({ quote: reviewed, agency, maxSpend: '1.35' }));
  const check = (request = reviewed.request, placed = reviewed) => checkRevisionWorkOrder(order, { request, quote: placed });
  assert.throws(() => check({ ...reviewed.request, placement: { ...placement, territory: 'EU' } }), { code: 'WORK_ORDER_CHANGED' });
  const packet = structuredClone(reviewed.request.packet);
  packet.recipe.audioSha256 = hex('4');
  assert.throws(() => check({ ...reviewed.request, packet }), { code: 'WORK_ORDER_CHANGED' });
  for (const changed of [{ offerId: '6' }, { capMicroCcd: '640000' }, { termsDigest: hex('d') }]) {
    assert.throws(() => check(undefined, { ...reviewed, selections: [{ ...offer, ...changed }] }), { code: 'WORK_ORDER_CHANGED' });
  }
  assert.throws(() => check(undefined, { ...reviewed, paidPurchases: [] }), { code: 'WORK_ORDER_CHANGED' });
});

test('one reviewed offer may cover two roles but the work order cannot double count or repeat the spend', () => {
  const oneOffer = { ...offer, roles: ['video', 'audio'] };
  const reviewed = quote();
  const both = { ...reviewed, request: { ...reviewed.request, packet: createCompositionPacket(reviewed.request.packet) },
    paidPurchases: [], selections: [oneOffer], maxSpendMicroCcd: '650000' };
  delete both.request.packet.purchases;
  const order = readRevisionWorkOrder(createRevisionWorkOrder({ quote: both, agency, maxSpend: '0.65' }));
  checkRevisionWorkOrder(order, { request: both.request, quote: both });
  checkRevisionWorkOrder(order, { request: both.request, quote: { ...both, selections: [],
    paidPurchases: [{ ...soundtrack, role: 'video' }, soundtrack] } });
  const repeated = { ...both, selections: [{ ...offer, roles: ['video'] }, offer] };
  assert.throws(() => createRevisionWorkOrder({ quote: repeated, agency, maxSpend: '0.65' }));
});
