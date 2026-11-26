import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { scheduleFinishedRenewal } from '../../scripts/schedule-finished-renewal.mjs';

const fixture = (file) => new URL(`../../examples/hosted-brand-reconcile/${file}`, import.meta.url);
const policy = JSON.parse(await readFile(fixture('extension-policy.json'), 'utf8'));
const authorization = JSON.parse(await readFile(fixture('extension-approval.json'), 'utf8'));
const card = await readFile(new URL('../agents/licence-agent-1324-v2.json', import.meta.url));
const cardBase64 = card.toString('base64');
const packet = { format: 'cleared.finished-renewal-request/1',
  releaseUrl: 'https://cleared-brand-reconcile-test-auto.qdworld001.workers.dev/campaigns/scheduled-us/',
  policy, authorization, cardBase64 };
const order = { format: 'cleared.finished-purchase/1',
  policy, authorization, cardBase64, maxRedemptionFeeMicroCcd: '100000000' };
const options = { job: order, brandRequest: new Blob([JSON.stringify(packet)]),
  file: new Blob([await readFile(new URL('../../examples/testnet-extension/campaign.mp4', import.meta.url))]),
  mandate: '12', signerPath: '/private/test-signer.json',
  maxFee: '25', scheduleAt: '2026-11-26T12:01:00Z', latestStart: '2026-11-26T12:02:00Z' };
const ready = { status: 'ready', expiresAt: '2026-11-26T13:00:00.000Z' };
const baseline = { tx: null, phase: 'baseline', wallClockCutover: '2026-11-26T12:05:00.000Z' };
const txHash = 'a'.repeat(64);

function clock(start = '2026-11-26T12:01:00Z') {
  let time = Date.parse(start);
  const advance = (ms) => { time += ms; };
  return { now: () => time, wait: async (ms) => advance(ms), advance };
}

test('waits for the appointed time, checks the brand at execution and before signing, and does not buy on restart', async () => {
  const timer = clock('2026-11-26T12:00:00Z');
  const calls = [];
  let settled = false;
  const deps = { ...timer, onArmed: (record) => calls.push(record.status), publisher: async (request, { scope, assetHash }) => {
    assert.equal(request.releaseUrl, packet.releaseUrl);
    assert.equal(scope.territory, 'US');
    assert.equal(assetHash, authorization.terms.assetHash);
    calls.push('brand');
    return baseline;
  }, run: async (input, hooks) => {
    assert.equal(timer.now(), Date.parse(options.scheduleAt));
    assert.equal(input.deployment, 'keyed-campaign-purchase');
    assert.equal(input.maxFee, '25');
    assert.equal(input.retry, undefined);
    calls.push(input.execute ? 'execute' : 'inspect');
    if (settled) return { status: 'already_redeemed', txHash, releaseVerified: true };
    if (!input.execute) {
      assert.equal(input.signerPath, undefined);
      return ready;
    }
    assert.equal(await hooks.beforeSign(), Date.parse('2026-11-26T12:04:00Z'));
    settled = true;
    return { status: 'finalized', txHash, releaseVerified: true };
  } };
  assert.equal((await scheduleFinishedRenewal(options, deps)).txHash, txHash);
  assert.equal((await scheduleFinishedRenewal(options, deps)).status, 'already_redeemed');
  assert.deepEqual(calls, ['scheduled', 'inspect', 'brand', 'execute', 'brand', 'scheduled', 'inspect']);
});

test('a different order or MP4 is refused before any chain reads', async () => {
  const deps = { run: () => assert.fail('read chain for unverified inputs') };
  const different = { ...order, policy: { ...policy, placement: { ...policy.placement, territory: 'EU' } } };
  await assert.rejects(scheduleFinishedRenewal({ ...options, job: different }, deps), { code: 'BRAND_ORDER_MISMATCH' });
  await assert.rejects(scheduleFinishedRenewal({ ...options, file: new Blob(['different MP4']) }, deps), { code: 'FILE_MISMATCH' });
});

test('refuses an applied grant, a missed window, or too little headroom on the projected cutoff', async () => {
  const inspect = async ({ execute }) => {
    assert.equal(execute, undefined);
    return ready;
  };
  await assert.rejects(scheduleFinishedRenewal(options, { ...clock(), run: inspect,
    publisher: async () => ({ ...baseline, tx: txHash }) }), { code: 'BRAND_GRANT_ALREADY_APPLIED' });
  await assert.rejects(scheduleFinishedRenewal(options, { ...clock(options.latestStart), run: inspect,
    publisher: () => assert.fail('checked the publisher after latest start') }), { code: 'RENEWAL_START_WINDOW_CLOSED' });
  await assert.rejects(scheduleFinishedRenewal(options, { ...clock(), run: inspect,
    publisher: async () => ({ ...baseline, wallClockCutover: '2026-11-26T12:01:59Z' }) }), { code: 'RENEWAL_DEADLINE_TOO_CLOSE' });
});

test('a brand policy change between readiness and signing stops the send', async () => {
  let publisherReads = 0;
  const deps = { ...clock(), publisher: async () => {
    if (++publisherReads === 1) return baseline;
    throw Object.assign(new Error('Policy changed'), { code: 'BRAND_RELEASE_MISMATCH' });
  }, run: async (input, hooks) => {
    if (!input.execute) return ready;
    await hooks.beforeSign();
    assert.fail('sent the purchase with changed brand policy');
  } };
  await assert.rejects(scheduleFinishedRenewal(options, deps), { code: 'BRAND_RELEASE_MISMATCH' });
});

test('a transient status read can recover before signing without a paid retry', async () => {
  let reads = 0;
  let executions = 0;
  const timer = clock();
  const result = await scheduleFinishedRenewal(options, { ...timer, publisher: async () => {
    if (++reads === 1) throw Object.assign(new Error('Publisher unavailable'), { code: 'BRAND_PUBLISHER_UNAVAILABLE' });
    return baseline;
  }, run: async ({ execute, retry }, hooks) => {
    if (!execute) return ready;
    assert.equal(retry, undefined);
    await hooks.beforeSign();
    ++executions;
    return { status: 'finalized', txHash, releaseVerified: true };
  } });
  assert.equal(timer.now(), Date.parse(options.scheduleAt) + 5000);
  assert.equal(result.status, 'finalized');
  assert.equal(executions, 1);
});

test('slow checks that fit the reviewed window still reach one commit and sign', async () => {
  const timer = clock();
  let commits = 0;
  let signs = 0;
  const result = await scheduleFinishedRenewal(options, { ...timer,
    publisher: async () => { timer.advance(2000); return baseline; },
    commitSigning: async () => { timer.advance(1000); ++commits; },
    run: async ({ execute }, hooks) => {
      timer.advance(execute ? 20_000 : 30_000);
      if (!execute) return ready;
      await hooks.beforeSign();
      await hooks.commitSigning();
      ++signs;
      return { status: 'finalized', txHash, releaseVerified: true };
    },
  });
  assert.equal(timer.now(), Date.parse(options.scheduleAt) + 55_000);
  assert.equal(result.status, 'finalized');
  assert.equal(commits, 1);
  assert.equal(signs, 1);
});

test('a slow inspection that consumes the reviewed window does not enter execution', async () => {
  const timer = clock();
  await assert.rejects(scheduleFinishedRenewal(options, { ...timer,
    publisher: () => assert.fail('checked the publisher after the reviewed window ended'),
    commitSigning: () => assert.fail('committed signing after a slow inspection'),
    run: async ({ execute }) => {
      assert.equal(execute, undefined);
      timer.advance(60_000);
      return ready;
    },
  }), { code: 'RENEWAL_START_WINDOW_CLOSED' });
});

test('the deadline is rechecked around the durable signing claim', async (t) => {
  for (const pause of ['after final check', 'during durable claim']) {
    await t.test(pause, async () => {
      const timer = clock();
      let commits = 0;
      await assert.rejects(scheduleFinishedRenewal(options, { ...timer, publisher: async () => baseline,
        commitSigning: async () => {
          ++commits;
          if (pause === 'during durable claim') timer.advance(10_000);
        },
        run: async ({ execute }, hooks) => {
          if (!execute) return ready;
          timer.advance(50_000);
          await hooks.beforeSign();
          if (pause === 'after final check') timer.advance(10_000);
          await hooks.commitSigning();
          assert.fail('signed the purchase after the reviewed window ended');
        },
      }), { code: 'RENEWAL_START_WINDOW_CLOSED' });
      assert.equal(commits, pause === 'during durable claim' ? 1 : 0);
    });
  }
});

test('an earlier live publisher cutoff also limits signing after the final check', async () => {
  const timer = clock();
  let publisherReads = 0;
  await assert.rejects(scheduleFinishedRenewal(options, { ...timer,
    publisher: async () => ++publisherReads === 1 ? baseline :
      { ...baseline, wallClockCutover: '2026-11-26T12:03:55Z' },
    commitSigning: () => assert.fail('committed signing after the revised cutoff reserve began'),
    run: async ({ execute }, hooks) => {
      if (!execute) return ready;
      timer.advance(50_000);
      await hooks.beforeSign();
      timer.advance(6000);
      await hooks.commitSigning();
      assert.fail('signed after the revised cutoff reserve began');
    },
  }), { code: 'RENEWAL_START_WINDOW_CLOSED' });
  assert.equal(publisherReads, 2);
  assert(timer.now() < Date.parse(options.latestStart));
});

test('an unknown finality result is reported even after cutoff and is never retried', async () => {
  const outcome = { status: 'uncertain', txHash };
  const result = await scheduleFinishedRenewal(options, { ...clock('2026-11-26T12:06:00Z'),
    publisher: () => assert.fail('made journal recovery depend on live brand status'),
    run: async ({ execute, retry }) => {
      assert.equal(execute, undefined);
      assert.equal(retry, undefined);
      return outcome;
    },
  });
  assert.deepEqual(result, outcome);
});
