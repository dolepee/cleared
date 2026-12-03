import assert from 'node:assert/strict';
import test from 'node:test';
import { checkBriefHandoff, prepareBriefHandoff } from '../brief-handoff.mjs';

const window = { start: '2027-01-08', endExclusive: '2027-01-15' };
const offer = {
  offerId: '7', priceMicroCcd: '650000', assetHash: 'ab'.repeat(32),
  creator: 'creator', channel: 'paid-social', territory: 'US',
  spans: [window], purchaseWindow: window,
};
const plan = { needed: true, complete: true, requests: [offer] };

test('the workspace accepts only the planned offer, asset, price and missing window', () => {
  const handoff = prepareBriefHandoff(plan, 'North Brisa');
  assert.deepEqual(handoff.fields, {
    creator: 'creator', licensee: 'North Brisa', channel: 'paid-social', territory: 'US',
    ...window, offerIds: '7',
  });
  const brief = {
    ...handoff.fields, licenseeName: 'North Brisa',
    assetHash: offer.assetHash, capMicroCcd: 650000n,
  };
  assert.doesNotThrow(() => checkBriefHandoff(handoff, brief, ['7'], { id: '7', price: 650000n }));
  for (const change of [{ territory: 'EU' }, { assetHash: 'cd'.repeat(32) }, { capMicroCcd: 650001n }]) {
    assert.throws(() => checkBriefHandoff(handoff, { ...brief, ...change }, ['7']), /changed/);
  }
  assert.throws(() => checkBriefHandoff(handoff, brief, ['8']), /changed/);
  assert.throws(() => checkBriefHandoff(handoff, brief, ['7'], { id: '7', price: 600000n }), /changed/);
  assert.equal(prepareBriefHandoff({ ...plan, requests: [{ ...offer, assetHash: 'AB'.repeat(32) }] }, 'North Brisa').assetHash,
    'ab'.repeat(32));
});

test('covered, partial, multi-offer, wider or unsupported plans stay in the planner', () => {
  for (const change of [
    { needed: false }, { complete: false }, { requests: [offer, offer] },
    { requests: [{ ...offer, purchaseWindow: { ...window, start: '2027-01-01' } }] },
    { requests: [{ ...offer, territory: 'CA' }] },
    { requests: [{ ...offer, channel: 'broadcast' }] },
  ]) {
    assert.equal(prepareBriefHandoff({ ...plan, ...change }, 'North Brisa'), null);
  }
});
