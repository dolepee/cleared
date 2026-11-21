import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { planRevision } from '../../scripts/revision-agent-plan.mjs';

const address = (value) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(value)));
const placement = { licensee: 'Pine Creative', channel: 'paid-social', territory: 'US',
  start: '2026-12-01', endExclusive: '2026-12-31' };
const source = (id) => ({ id, file: new Blob([id]), approval: {}, expected: { creator: address(7) } });
const render = async ({ audio }) => ({ file: new Blob(['cut']),
  recipe: { id: await audio.text(), audioSha256: '41'.repeat(32) } });
const job = { picture: source('picture'), soundtracks: ['wrong-scope', 'preferred', 'backup'].map(source),
  placement, maxSpend: '1' };

test('keeps the producer’s first eligible choice and refuses unknown selection policies', async () => {
  const verify = async ({ packet }) => ({ status: packet.recipe.id === 'wrong-scope' ? 'denied' : 'verified' });
  const quote = async ({ request }, tools) => (await tools.verify(request)).status === 'denied'
    ? { status: 'blocked', code: 'SCOPE_MISMATCH' }
    : { status: 'ready', request, remainingMicroCcd: request.packet.recipe.id === 'preferred' ? '900000' : '200000' };
  const options = { buyer: {}, render, verify, quote };

  const preferred = await planRevision(job, options);
  assert.equal(preferred.status, 'needs-approval');
  assert.equal(preferred.choice.id, 'preferred');
  assert.equal(preferred.options[0].code, 'SCOPE_MISMATCH');
  const priceFirst = await planRevision({ ...job, selection: 'lowest-new-spend' }, options);
  assert.equal(priceFirst.choice.id, 'backup');
  await assert.rejects(planRevision({ ...job, selection: 'most-expensive' }, options), { code: 'INVALID_JOB' });
});

const termsDigest = 'ab'.repeat(32);
const requirements = [{ role: 'audio', termsDigest }];
const oneTrack = { ...job, soundtracks: [source('preferred')] };
const started = { status: 'incomplete', code: 'PURCHASE_RECOVERY_REQUIRED', placement, recoverablePurchases: requirements };

test('reports a funding block at the start, even when the placement begins after verification', async () => {
  const cases = [started, { status: 'incomplete', code: 'MISSING_PURCHASE', placement, pendingPurchases: requirements }];
  for (const evidence of cases) {
    const plan = await planRevision(oneTrack, {
      buyer: {}, render, now: () => Date.parse(`${placement.start}T00:00:00Z`), verify: async () => evidence,
      quote: () => assert.fail('Do not quote or request funding for a placement that started.'),
    });
    assert.equal(plan.status, 'blocked');
    assert.equal(plan.options[0].code, 'PLACEMENT_ALREADY_STARTED');
  }
});

test('recovers a matching finalized purchase for a placement that already started', async () => {
  const tx = 'cd'.repeat(32);
  const agency = address(8);
  const result = await planRevision({ ...oneTrack, agency }, {
    buyer: {
      findPurchaseMandate: async ({ account, expectedTermsDigest }) => {
        assert.equal(account, agency);
        assert.equal(expectedTermsDigest, termsDigest);
        return { id: '1', txHash: tx, terms: { termsDigest } };
      },
      plan: () => assert.fail('A recovered grant needs no new purchase.'),
    },
    render,
    verify: async ({ packet }) => packet.purchases.audio === tx
      ? { status: 'verified', paidPurchases: [{ role: 'audio', tx, termsDigest, paidMicroCcd: '400000' }] }
      : { ...started, recipe: packet.recipe },
  });
  assert.equal(result.status, 'covered');
  assert.equal(result.choice.request.packet.purchases.audio, tx);
  assert.equal(result.choice.quote.remainingMicroCcd, '0');
});
