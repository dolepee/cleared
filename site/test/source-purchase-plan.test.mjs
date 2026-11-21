import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { quoteSourcePurchases, recoverSourcePurchases } from '../source-purchase-plan.mjs';

const creator = (value) => AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(value)));
const pictureDigest = 'ab'.repeat(32);
const soundtrackDigest = 'cd'.repeat(32);
const placement = {
  licensee: 'Pine Creative', channel: 'paid-social', territory: 'UK', start: '2026-12-01', endExclusive: '2026-12-21',
};
const request = {
  file: new Blob(['finished']), video: new Blob(['picture']), audio: new Blob(['soundtrack']), packet: { approvals: { audio: {} } },
  placement, expected: { video: { creator: creator(7) }, audio: { creator: creator(8) } },
};

const pending = {
  status: 'incomplete', code: 'MISSING_PURCHASE', placement, paidPurchases: [],
  recipe: { videoSha256: '14'.repeat(32), audioSha256: '15'.repeat(32) },
  pendingPurchases: [{ role: 'video', termsDigest: pictureDigest }, { role: 'audio', termsDigest: soundtrackDigest }],
};

const paidPicture = { role: 'video', tx: '42'.repeat(32), offerId: '4', principal: creator(9),
  termsDigest: pictureDigest, paidMicroCcd: '700000' };

test('recovers a sold picture by authenticated scope while its soundtrack still needs payment', async () => {
  const agency = creator(9);
  const found = await recoverSourcePurchases({ request, account: agency }, {
    findMandate: async ({ account, brief, expectedTermsDigest }) => {
      assert.equal(account, agency);
      assert.equal(brief.territory, 'UK');
      return expectedTermsDigest === pictureDigest
        ? { id: '20', terms: { termsDigest: pictureDigest }, txHash: paidPicture.tx }
        : { id: '21', terms: { termsDigest: soundtrackDigest } };
    },
    verify: async ({ packet }) => packet.purchases
      ? { ...pending, paidPurchases: [paidPicture], pendingPurchases: pending.pendingPurchases.slice(1) }
      : pending,
  });
  assert.deepEqual(found.recovered, { video: paidPicture.tx });
  assert.deepEqual(found.mandates.map(({ id }) => id), ['20', '21']);
  assert.equal(request.packet.purchases, undefined);
});

test('never attaches a settlement for changed terms or an independently refused receipt', async () => {
  const agency = creator(9);
  const invalid = { id: '20', terms: { termsDigest: 'db'.repeat(32) }, txHash: paidPicture.tx };
  const stale = await recoverSourcePurchases({ request, account: agency }, {
    findMandate: async () => invalid,
    verify: async ({ packet }) => {
      assert.equal(packet.purchases, undefined);
      return pending;
    },
  });
  assert.deepEqual(stale.recovered, {});
  await assert.rejects(recoverSourcePurchases({ request, account: agency }, {
    findMandate: async ({ expectedTermsDigest }) => expectedTermsDigest === pictureDigest
      ? { ...invalid, terms: { termsDigest: pictureDigest } }
      : null,
    verify: async ({ packet }) => packet.purchases ? { status: 'denied' } : pending,
  }), { code: 'INVALID_RECOVERED_PURCHASE' });
});

const eligible = (brief) => ({
  active: true, purchasedBy: null, authorityValid: true, reason: 'eligible', terms: { ...brief },
  id: brief.termsDigest === pictureDigest ? '10' : '11', price: brief.termsDigest === pictureDigest ? '700000' : '600000',
});

function quote(maxSpend, { current = request, decision = pending, planOffers = async (brief) => ({ selected: eligible(brief) }) } = {}) {
  return quoteSourcePurchases({ request: current, maxSpend }, { verify: async () => decision, planOffers });
}

test('direct offer IDs bypass discovery without admitting wrong signed options', async () => {
  const ids = ['10', '11'];
  const options = [];
  const input = { request, maxSpend: '2', offerIds: ids };
  const result = await quoteSourcePurchases(input, {
    verify: async () => pending,
    planOffers: async (brief, { offerIds }) => {
      options.push(offerIds);
      return { selected: eligible(brief) };
    },
  });
  assert.equal(result.status, 'ready');
  assert.deepEqual(options.map((offerIds) => offerIds.map(String)), [ids, ids]);
  assert.equal(Object.isFrozen(options[0]), true);

  const denied = await quoteSourcePurchases(input, { verify: async () => pending,
    planOffers: async (brief) => ({ selected: { ...eligible(brief), terms: { ...brief, termsDigest: 'ef'.repeat(32) } } }),
  });
  assert.equal(denied.code, 'OFFER_UNAVAILABLE');
});

test('read-only recovery remains available after start while fresh funding stays blocked', async () => {
  const afterStart = {
    ...pending, code: 'PURCHASE_RECOVERY_REQUIRED', pendingPurchases: undefined, recoverablePurchases: pending.pendingPurchases,
  };
  const denied = await quote('2', { decision: afterStart, planOffers: () => assert.fail('No quote after start') });
  assert.equal(denied.status, 'blocked');
  const recovered = await recoverSourcePurchases({ request, account: creator(9) }, {
    verify: async ({ packet }) => packet.purchases ? { ...afterStart, paidPurchases: [paidPicture] } : afterStart,
    findMandate: async ({ expectedTermsDigest }) => expectedTermsDigest === pictureDigest
      ? { id: '20', terms: { termsDigest: pictureDigest }, txHash: paidPicture.tx }
      : null,
  });
  assert.equal(recovered.recovered.video, paidPicture.tx);
});

test('quotes both exact options together and pins each mandate cap to its offered price', async () => {
  const quoted = await quote('1.30');
  assert.equal(quoted.status, 'ready');
  assert.equal(quoted.paidMicroCcd, '0');
  assert.equal(quoted.remainingMicroCcd, '1300000');
  assert.equal(quoted.totalMicroCcd, quoted.maxSpendMicroCcd);
  assert.deepEqual(quoted.selections.map(({ role, capMicroCcd }) => [role, capMicroCcd]), [['video', '700000'], ['audio', '600000']]);
  assert.equal(quoted.selections[0].brief.capMicroCcd, 700000n);
  assert.equal(quoted.selections[1].brief.termsDigest, soundtrackDigest);
  assert.throws(() => { quoted.selections[0].brief.capMicroCcd = 900000n; }, TypeError);
  assert.throws(() => { quoted.request.packet.approvals.audio.changed = true; }, TypeError);
  assert.equal(Object.isFrozen(request), false);
});

test('blocks every mandate when one required offer is unavailable or the combined quote is over the ceiling', async () => {
  const over = await quote('1.299999');
  assert.equal(over.code, 'PRICE_ABOVE_CEILING');
  assert.deepEqual(over.selections, []);
  assert.equal(over.totalMicroCcd, '1300000');

  for (const mismatched of [
    (brief) => ({ ...eligible(brief), terms: { ...brief, termsDigest: pictureDigest } }),
    (brief) => ({ ...eligible(brief), terms: { ...brief, territory: 'US' } }),
    (brief) => ({ ...eligible(brief), authorityValid: false }),
    (brief) => ({ ...eligible(brief), purchasedBy: creator(9) }),
    () => null,
  ]) {
    const stopped = await quote('10', { planOffers: async (brief) => ({
      selected: brief.termsDigest === soundtrackDigest ? mismatched(brief) : eligible(brief),
    }) });
    assert.equal(stopped.status, 'blocked');
    assert.equal(stopped.code, 'OFFER_UNAVAILABLE');
    assert.deepEqual(stopped.selections, []);
    assert.equal(stopped.totalMicroCcd, null);
  }
});

test('counts a verified settled source against the same ceiling before quoting the remaining component', async () => {
  const remaining = { ...pending, paidPurchases: [paidPicture], pendingPurchases: pending.pendingPurchases.slice(1) };
  const over = await quote('1.20', { decision: remaining });
  assert.equal(over.code, 'PRICE_ABOVE_CEILING');
  assert.equal(over.paidMicroCcd, '700000');
  assert.equal(over.remainingMicroCcd, '600000');
  assert.deepEqual(over.selections, []);

  const sufficient = await quote('1.3', { decision: remaining });
  assert.equal(sufficient.status, 'ready');
  assert.deepEqual(sufficient.paidPurchases, [paidPicture]);
  assert.deepEqual(sufficient.selections.map(({ role }) => role), ['audio']);

  const covered = await quote('2', { decision: { status: 'verified', paidPurchases: [paidPicture] }, planOffers: () => assert.fail('already covered') });
  assert.equal(covered.status, 'covered');
  assert.equal(covered.totalMicroCcd, '700000');
  assert.equal(covered.remainingMicroCcd, '0');
});

test('one identical paid source option can serve both independent roles without buying or counting it twice', async () => {
  const sameSource = { ...request, audio: request.video, expected: { video: request.expected.video, audio: request.expected.video } };
  const sharedRecipe = { ...pending.recipe, audioSha256: pending.recipe.videoSha256 };
  let lookups = 0;
  const grouped = await quote('0.7', {
    current: sameSource,
    decision: { ...pending, recipe: sharedRecipe, pendingPurchases: [{ role: 'video', termsDigest: pictureDigest }, { role: 'audio', termsDigest: pictureDigest }] },
    planOffers: async (brief) => { lookups += 1; return { selected: eligible(brief) }; },
  });
  assert.equal(lookups, 1);
  assert.equal(grouped.status, 'ready');
  assert.deepEqual(grouped.selections[0].roles, ['video', 'audio']);
  assert.equal(grouped.totalMicroCcd, '700000');
  const conflict = await quote('2', { current: sameSource, decision: { ...pending, recipe: sharedRecipe } });
  assert.equal(conflict.code, 'CONFLICTING_SOURCE_OPTIONS');

  const attachExisting = await quote('2', { current: sameSource, decision: {
    ...pending, recipe: sharedRecipe, paidPurchases: [paidPicture], pendingPurchases: [{ role: 'audio', termsDigest: pictureDigest }],
  }, planOffers: () => assert.fail('cannot quote a proven settlement again') });
  assert.equal(attachExisting.code, 'PURCHASE_ALREADY_RECORDED');

  const countedOnce = await quote('0.7', { decision: { status: 'verified', paidPurchases: [paidPicture, { ...paidPicture, role: 'audio' }] } });
  assert.equal(countedOnce.status, 'covered');
  assert.equal(countedOnce.totalMicroCcd, '700000');
});

test('an incomplete or denied composition outside the authenticated purchase path has no quote', async () => {
  const failure = await quote('2', {
    decision: { status: 'incomplete', code: 'MISSING_MEDIA', message: 'Original missing.' },
    planOffers: () => assert.fail('must verify the composition before reading offers'),
  });
  assert.equal(failure.code, 'MISSING_MEDIA');
  assert.deepEqual(failure.selections, []);
  assert.equal(failure.paidMicroCcd, null);
});
