import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { AccountAddress } from '@concordium/web-sdk';
import { createAgencyOperatorServer } from '../../scripts/agency-operator.mjs';
import { leaseDelegate, leaseStateDirectory, renewalStorage } from '../../scripts/agency-renewal.mjs';
import { createHostedBrand } from '../../scripts/hosted-brand.mjs';
import { checkRenewalPublisher } from '../renewal-request.mjs';

const example = (file) => new URL(`../../examples/hosted-brand-reconcile/${file}`, import.meta.url);
const policy = JSON.parse(await readFile(example('extension-policy.json'), 'utf8'));
const authorization = JSON.parse(await readFile(example('extension-approval.json'), 'utf8'));
const media = await readFile(new URL('../../examples/testnet-extension/campaign.mp4', import.meta.url));
const card = await readFile(new URL('../agents/licence-agent-1324-v2.json', import.meta.url));
const cardBase64 = card.toString('base64');
const agency = policy.expected.agent.principal;
const delegate = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(23)));
const token = 'fixture-agency-renewal-token-32-bytes';
const signerPath = '/private/fixture-testnet-delegate.json';
const mandate = '12';
const testNow = Date.parse('2026-11-26T12:00:00.000Z');
const scheduleAt = '2026-11-26T12:01:00.000Z';
const releaseUrl = 'https://cleared-brand-reconcile-test-auto.qdworld001.workers.dev/campaigns/agency-renewal/';
const order = { format: 'cleared.finished-purchase/1', policy, authorization, cardBase64,
  maxRedemptionFeeMicroCcd: '100000000' };
const packet = { format: 'cleared.finished-renewal-request/1', releaseUrl, policy, authorization, cardBase64 };
const ready = { status: 'ready', delegate, offerId: '17', capMicroCcd: '650000',
  maximumFeeAtQuoteMicroCcd: '21000000', expiresAt: '2026-11-26T13:00:00.000Z' };
const baseline = { tx: null, phase: 'baseline', originalEnd: policy.placement.start,
  endExclusive: policy.placement.start, wallClockCutover: '2026-11-26T12:10:00.000Z',
  sha256: authorization.terms.assetHash, territory: policy.placement.territory, channel: policy.placement.channel,
  renewalPolicySha256: createHash('sha256').update(JSON.stringify(policy)).digest('hex') };
const txHash = 'a'.repeat(64);

function upload(overrides = {}) {
  const choices = { order, packet, file: media, mandate, scheduleAt, maxFee: '25', ...overrides };
  const data = new FormData();
  data.set('order', new Blob([JSON.stringify(choices.order)]), 'order.json');
  if (choices.packet !== undefined) data.set('brandRequest', new Blob([JSON.stringify(choices.packet)]), 'brand.json');
  data.set('file', new Blob([choices.file], { type: 'video/mp4' }), 'campaign.mp4');
  if (choices.mandate !== undefined) data.set('mandate', choices.mandate);
  if (choices.scheduleAt !== undefined) data.set('scheduleAt', choices.scheduleAt);
  data.set('maxFee', choices.maxFee);
  return data;
}

const fundedOrder = { ...order, handoff: { releaseUrl, mandateId: mandate } };

function fundedUpload(overrides = {}) {
  return upload({ order: fundedOrder, packet: undefined, mandate: undefined, ...overrides });
}

async function privateDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-agency-renewal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function mockOperator(directory, overrides) {
  return createAgencyOperatorServer({ agency, delegate, token, signerPath, maxFeeMicroCcd: '50000000',
    stateDirectory: directory }, {
    now: () => testNow,
    validateSigner: async (path, wallet) => {
      assert.equal(path, signerPath);
      assert.equal(wallet, delegate);
    },
    renewalInspect: async () => ready,
    renewalPublisher: async () => baseline,
    renewalSchedule: async () => assert.fail('A renewal was unexpectedly launched'),
    ...overrides,
  });
}

async function startOperator(t, directory, overrides = {}) {
  const server = mockOperator(directory, overrides);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const close = () => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  t.after(close);
  const origin = `http://127.0.0.1:${server.address().port}`;
  function get(path, capability = token) {
    return fetch(`${origin}/agent/renewal/${path}`, { headers: { 'x-cleared-operator-token': capability } });
  }
  function post(path, body, headers = {}) {
    return fetch(`${origin}/agent/renewal/${path}`, { method: 'POST', body,
      headers: { Origin: origin, 'x-cleared-operator-token': token, ...headers } });
  }
  return { close, get, post, review: (fields) => post('review', upload(fields)),
    arm: (id, body) => post('arm', body, { 'x-cleared-review': id }),
    disarm: (id, headers = {}) => post('disarm', JSON.stringify({ id }),
      { 'Content-Type': 'application/json', ...headers }) };
}

async function expectCode(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

async function tracking(operator, check) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const state = await (await operator.get('status')).json();
    if (check(state)) return state;
    await wait(10);
  }
  assert.fail('The tracked state did not arrive');
}

test('renewal routes authenticate callers and refuse substituted order, MP4 or mandate before arming', async (t) => {
  const directory = await privateDirectory(t);
  const inspected = [];
  const operator = await startOperator(t, directory, { renewalInspect: async (input) => {
    assert.equal(input.execute, undefined);
    inspected.push(input.mandate);
    return input.mandate === mandate ? ready : { ...ready, delegate: agency };
  } });
  await expectCode(await operator.get('status', ''), 403, 'OPERATOR_ACCESS');
  await expectCode(await operator.post('review', upload(), { Origin: 'https://foreign.example' }), 403, 'OPERATOR_ACCESS');
  await expectCode(await operator.post('arm', undefined, { 'x-cleared-operator-token': '' }), 403, 'OPERATOR_ACCESS');
  assert.equal((await operator.get('arm')).status, 405);
  assert.equal((await operator.post('status')).status, 405);
  await expectCode(await operator.review({ order: { ...order, policy: { ...policy,
    placement: { ...policy.placement, territory: 'EU' } } } }), 422, 'BRAND_ORDER_MISMATCH');
  await expectCode(await operator.review({ file: Buffer.from('substituted clip') }), 422, 'FILE_MISMATCH');
  await expectCode(await operator.review({ mandate: '00012' }), 422, 'INVALID_MANDATE_ID');
  await expectCode(await operator.review({ mandate: '13' }), 422, 'DELEGATE_MISMATCH');
  assert.deepEqual(inspected, ['13']);
  await expectCode(await operator.arm('unreviewed'), 422, 'REVIEW_REQUIRED');
  assert.deepEqual(await (await operator.get('status')).json(), { status: 'empty' });
});

test('a funded renewal order supplies the exact mandate and publisher for read-only review', async (t) => {
  const directory = await privateDirectory(t);
  let inspections = 0;
  let publisherReads = 0;
  const operator = await startOperator(t, directory, {
    async renewalInspect(input) {
      assert.equal(input.mandate, mandate);
      assert.deepEqual(JSON.parse(await input.brandRequest.text()), packet);
      assert.deepEqual(Buffer.from(await input.file.arrayBuffer()), media);
      assert.equal(input.scheduleAt, scheduleAt);
      assert.equal(input.maxFee, '25');
      assert.equal(input.execute, undefined);
      assert.equal(input.signerPath, undefined);
      inspections += 1;
      return ready;
    },
    async renewalPublisher(request) {
      assert.equal(request.releaseUrl, releaseUrl);
      publisherReads += 1;
      return baseline;
    },
  });

  const response = await operator.post('review', fundedUpload());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'ready');
  assert.equal(result.mandateId, mandate);
  assert.equal(result.offerId, ready.offerId);
  assert.equal(result.releaseStatusUrl, `${releaseUrl}status`);
  assert.equal(typeof result.reviewId, 'string');
  assert.equal(inspections, 1);
  assert.equal(publisherReads, 1);
  assert.deepEqual(await (await operator.get('status')).json(), { status: 'empty' });
  await assert.rejects(stat(join(directory, 'renewal.json')), { code: 'ENOENT' });
});

test('funded renewal orders reject mixed inputs and malformed or substituted evidence before reads', async (t) => {
  const operator = await startOperator(t, await privateDirectory(t), {
    renewalInspect: async () => assert.fail('Invalid handoff reached the chain'),
    renewalPublisher: async () => assert.fail('Invalid handoff reached the publisher'),
  });
  const review = (overrides) => operator.post('review', fundedUpload(overrides));

  await expectCode(await review({ packet, mandate }), 422, 'INVALID_RENEWAL_UPLOAD');
  await expectCode(await review({ packet }), 422, 'INVALID_RENEWAL_UPLOAD');
  await expectCode(await review({ mandate }), 422, 'INVALID_RENEWAL_UPLOAD');
  await expectCode(await review({ order }), 422, 'INVALID_RENEWAL_HANDOFF');
  await expectCode(await review({ order: { ...order, handoff: { releaseUrl } } }), 422, 'INVALID_RENEWAL_HANDOFF');
  await expectCode(await review({ order: { ...order, handoff: { mandateId: mandate } } }), 422, 'INVALID_RENEWAL_HANDOFF');
  await expectCode(await review({ order: { ...order, handoff: { ...fundedOrder.handoff, mandateId: '00012' } } }),
    422, 'INVALID_MANDATE_ID');
  await expectCode(await review({ order: { ...order, handoff: { ...fundedOrder.handoff,
    releaseUrl: 'https://unrelated.example/campaigns/agency-renewal/' } } }), 422, 'UNTRUSTED_BRAND_PUBLISHER');
  await expectCode(await review({ order: { ...fundedOrder, policy: { ...policy,
    placement: { ...policy.placement, territory: 'EU' } } } }), 422, 'SCOPE_MISMATCH');
  await expectCode(await review({ file: Buffer.from('substituted clip') }), 422, 'FILE_MISMATCH');
});

test('a 20-second preflight window is refused and cannot arm an earlier review', async (t) => {
  const directory = await privateDirectory(t);
  let launches = 0;
  const operator = await startOperator(t, directory, {
    renewalPublisher: async () => ({ ...baseline, wallClockCutover: '2026-11-26T12:07:00.000Z' }),
    renewalSchedule() { launches += 1; },
  });
  const early = await operator.review();
  assert.equal(early.status, 200);
  const { status, reviewId, suggestedTime } = await early.json();
  assert.equal(status, 'ready');
  assert.equal(suggestedTime, false);

  await expectCode(await operator.review({ scheduleAt: '2026-11-26T12:04:40.000Z' }),
    422, 'RENEWAL_PREFLIGHT_WINDOW_TOO_SHORT');
  await expectCode(await operator.arm(reviewId), 422, 'REVIEW_REQUIRED');
  assert.equal(launches, 0);
  assert.deepEqual(await (await operator.get('status')).json(), { status: 'empty' });
  await assert.rejects(stat(join(directory, 'renewal.json')), { code: 'ENOENT' });
});

test('slow review reads cannot leave a stale schedule and the suggestion uses the completed review time', async (t) => {
  let now = testNow;
  const operator = await startOperator(t, await privateDirectory(t), {
    now: () => now,
    async renewalInspect(input) {
      assert.equal(input.execute, undefined);
      now += 45_000;
      return ready;
    },
    async renewalPublisher() {
      now += 30_000;
      return baseline;
    },
  });

  await expectCode(await operator.review(), 422, 'RENEWAL_TIME_PASSED');
  assert.equal(now - testNow, 75_000);
  const response = await operator.post('review', fundedUpload({ scheduleAt: undefined }));
  assert.equal(response.status, 200);
  const review = await response.json();
  assert.equal(review.status, 'ready');
  assert.equal(review.suggestedTime, true);
  assert.equal(now - testNow, 150_000);
  assert.equal(review.scheduleAt, '2026-11-26T12:03:30.000Z');
  assert.equal(review.reviewExpiresAt, review.scheduleAt);
  assert.ok(review.preflightWindowMs >= 120_000);
  assert.ok(review.settlementWindowMs >= 120_000);
});

test('a suggested schedule uses a shorter approval lead only when it keeps the preflight window', async (t) => {
  const operator = await startOperator(t, await privateDirectory(t), {
    renewalPublisher: async () => ({ ...baseline, wallClockCutover: '2026-11-26T12:04:40.000Z' }),
  });
  const response = await operator.review({ scheduleAt: undefined });
  assert.equal(response.status, 200);
  const review = await response.json();
  assert.equal(review.status, 'ready');
  assert.equal(review.suggestedTime, true);
  assert.equal(review.scheduleAt, '2026-11-26T12:00:40.000Z');
  assert.equal(review.latestStart, '2026-11-26T12:02:40.000Z');
  assert.equal(review.preflightWindowMs, 120_000);
});

test('arming persists only the exact reviewed renewal and a restarted operator resumes it without the browser', async (t) => {
  const directory = await privateDirectory(t);
  let now = testNow;
  const launched = [];
  const initial = await startOperator(t, directory, {
    now: () => now,
    renewalSchedule(input) {
      launched.push(input);
      return new Promise(() => {});
    },
  });
  const first = await (await initial.review()).json();
  assert.equal(first.status, 'ready');
  now = Date.parse(scheduleAt);
  await expectCode(await initial.arm(first.reviewId), 422, 'REVIEW_REQUIRED');
  assert.equal(launched.length, 0);

  now = testNow;
  const next = await (await initial.review()).json();
  await expectCode(await initial.arm(first.reviewId), 422, 'REVIEW_REQUIRED');
  const response = await initial.arm(next.reviewId, JSON.stringify({ mandate: '999', maxFee: '99' }));
  assert.equal(response.status, 202);
  assert.equal((await response.json()).mandateId, mandate);
  await expectCode(await initial.arm(next.reviewId), 409, 'RENEWAL_ACTIVE');
  assert.equal(launched.length, 1);
  assert.equal(launched[0].mandate, mandate);
  assert.equal(launched[0].maxFee, '25');
  const savedPath = join(directory, 'renewal.json');
  const saved = JSON.parse(await readFile(savedPath, 'utf8'));
  assert.equal((await stat(savedPath)).mode & 0o777, 0o600);
  assert.equal(saved.view.status, 'scheduled');
  assert.equal(saved.input.signerPath, undefined);
  assert.equal(saved.input.reviewId, undefined);
  await initial.close();

  const restarted = await startOperator(t, directory, {
    async renewalSchedule(input, hooks) {
      launched.push(input);
      hooks.onDue();
      return { status: 'uncertain', txHash, reason: 'FINALITY_NOT_CONFIRMED' };
    },
    async renewalInspect() {
      return { status: 'uncertain', txHash, reason: 'FINALITY_NOT_CONFIRMED' };
    },
  });
  const tracked = await tracking(restarted, (state) => state.status === 'awaiting-settlement');
  assert.equal(tracked.txHash, txHash);
  assert.equal(launched.length, 2);
  assert.equal(launched[1].signerPath, signerPath);
  assert.equal(launched[1].mandate, mandate);
  assert.equal(launched[1].scheduleAt, scheduleAt);
  assert.deepEqual(launched[1].job, order);
  assert.deepEqual(JSON.parse(await launched[1].brandRequest.text()), packet);
  assert.deepEqual(Buffer.from(await launched[1].file.arrayBuffer()), media);
});

test('after restart, pending or incompletely verified settlement is read-only and the brand phase remains current', async (t) => {
  const directory = await privateDirectory(t);
  let scheduled = false;
  const initial = await startOperator(t, directory, {
    async renewalSchedule() {
      scheduled = true;
      return { status: 'uncertain', txHash, reason: 'FINALITY_NOT_CONFIRMED' };
    },
    async renewalInspect(input) {
      assert.equal(input.signerPath, undefined);
      return scheduled ? { status: 'uncertain', txHash, reason: 'FINALITY_NOT_CONFIRMED' } : ready;
    },
  });
  const review = await (await initial.review()).json();
  assert.equal((await initial.arm(review.reviewId)).status, 202);
  await tracking(initial, ({ status }) => status === 'awaiting-settlement');
  await initial.close();

  let chain = { status: 'finalized', txHash, releaseVerified: false, releaseRefusal: 'CHAIN_UNAVAILABLE' };
  let brand = baseline;
  let brandReads = 0;
  const restarted = await startOperator(t, directory, {
    async renewalInspect(input) {
      assert.equal(input.mandate, mandate);
      assert.equal(input.signerPath, undefined);
      assert.equal(input.execute, undefined);
      assert.equal(input.retry, undefined);
      return chain;
    },
    async renewalPublisher(request, options) {
      return checkRenewalPublisher(request, { ...options, fetchStatus: async (url, fetchOptions) => {
        assert.equal(url.href, `${releaseUrl}status`);
        assert.equal(fetchOptions.method, 'GET');
        assert.equal(fetchOptions.credentials, 'omit');
        assert.equal(fetchOptions.redirect, 'error');
        assert.equal(fetchOptions.body, undefined);
        ++brandReads;
        return Response.json(brand);
      } });
    },
  });
  const awaiting = await (await restarted.get('status')).json();
  assert.equal(awaiting.status, 'awaiting-settlement');
  assert.equal(awaiting.txHash, txHash);
  assert.equal(awaiting.releaseVerified, false);
  assert.equal(awaiting.code, 'CHAIN_UNAVAILABLE');
  assert.match(awaiting.message, /purchase finalized/);
  assert.equal(brandReads, 0);
  await expectCode(await restarted.review(), 409, 'RENEWAL_ACTIVE');

  chain = { status: 'already_redeemed', txHash, releaseVerified: true, paidMicroCcd: '650000' };
  const pending = await (await restarted.get('status')).json();
  assert.equal(pending.status, 'finalized');
  assert.equal(pending.brandStatus, 'pending');
  assert.equal(pending.paidMicroCcd, '650000');
  assert.equal(pending.code, undefined);
  assert.equal(pending.message, undefined);
  await expectCode(await restarted.review(), 422, 'BRAND_RECONCILIATION_PENDING');

  brand = { ...baseline, tx: txHash, endExclusive: policy.placement.endExclusive };
  const applied = await (await restarted.get('status')).json();
  assert.equal(applied.brandStatus, 'applied');
  assert.equal(applied.brandPhase, 'baseline');

  brand = { ...brand, phase: 'expired' };
  const expired = await (await restarted.get('status')).json();
  assert.equal(expired.brandStatus, 'applied');
  assert.equal(expired.brandPhase, 'expired');
  assert.equal(brandReads, 3);
});

test('an unapplied payment stays recoverable after a publisher outage through cutoff', async (t) => {
  const directory = await privateDirectory(t);
  const paid = { status: 'finalized', txHash, releaseVerified: true, paidMicroCcd: '650000', offerId: ready.offerId };
  let paymentAttempts = 0;
  let online = true;
  let now = testNow;
  const entries = new Map();
  const state = { get: async (key) => entries.get(key), put: async (key, value) => { entries.set(key, value); } };
  const baselinePolicy = JSON.parse(await readFile(example('baseline-policy.json'), 'utf8'));
  const baselineApproval = JSON.parse(await readFile(example('baseline-approval.json'), 'utf8'));
  const publisher = createHostedBrand({
    fixture: { commit: '1'.repeat(40), baselinePolicy, baselineApproval, renewalPolicy: policy, renewalAuthorization: authorization },
    storage: { get: state.get, transaction: (apply) => apply(state) },
    publicPath: new URL(releaseUrl).pathname.slice(0, -1), cutover: baseline.wallClockCutover, clockRate: 350, now: () => now,
    readFile: async () => new Blob([media], { type: 'video/mp4' }),
    readCard: async () => new Blob([card], { type: 'application/json' }),
    async checkBaseline() {
      return { placement: baselinePolicy.placement, outputSha256: baseline.sha256, chainTimeMs: testNow,
        purchases: [], verification: { ...baselinePolicy.expected, kind: 'signed' } };
    },
    async checkRenewal() {
      assert.equal(paymentAttempts, 1);
      return { tx: txHash, outputSha256: baseline.sha256, placement: policy.placement, chainTimeMs: testNow,
        purchases: [{ tx: txHash, termsDigest: policy.expected.termsDigest }] };
    },
  });
  const publisherRead = (file) => publisher.fetch(new Request(`https://brand.test/${file}`));
  await publisher.initialize();
  assert.deepEqual(Buffer.from(await (await publisherRead('campaign.mp4')).arrayBuffer()), media);
  const operator = await startOperator(t, directory, {
    now: () => now,
    async renewalInspect() { return paymentAttempts ? { ...paid, status: 'already_redeemed' } : ready; },
    async renewalSchedule() {
      paymentAttempts += 1;
      online = false;
      return paid;
    },
    async renewalPublisher(request, options) {
      return checkRenewalPublisher(request, { ...options,
        fetchStatus: async () => online ? publisherRead('status') : new Response(null, { status: 503 }),
      });
    },
  });
  const review = await (await operator.review()).json();
  assert.equal((await operator.arm(review.reviewId)).status, 202);
  const outage = await tracking(operator, ({ status, brandStatus }) => status === 'finalized' && brandStatus === 'unavailable');
  assert.equal(outage.txHash, txHash);
  await expectCode(await operator.review(), 422, 'BRAND_RECONCILIATION_PENDING');

  now = Date.parse(baseline.wallClockCutover);
  online = true;
  await assert.rejects(publisher.reconcile(), { code: 'RENEWAL_CUTOFF_PASSED' });
  assert.equal((await publisherRead('campaign.mp4')).status, 404);
  assert.equal((await (await publisherRead('status')).json()).tx, null);
  const missed = await (await operator.get('status')).json();
  assert.equal(missed.status, 'finalized');
  assert.equal(missed.brandStatus, 'expired');
  assert.equal(missed.brandPhase, 'expired');
  assert.equal(missed.txHash, txHash);
  assert.equal(missed.paidMicroCcd, paid.paidMicroCcd);
  assert.equal(missed.releaseVerified, true);
  await expectCode(await operator.review(), 422, 'MANDATE_NOT_READY');
  await expectCode(await operator.arm(review.reviewId), 422, 'REVIEW_REQUIRED');
  assert.equal(paymentAttempts, 1);
});

test('a failed listen never restores a job, and two instances cannot lease the same delegate', async (t) => {
  const first = await startOperator(t, await privateDirectory(t));
  const firstLease = await leaseDelegate(delegate);
  const closeLease = (lease) => new Promise((resolve) => lease.close(resolve));
  t.after(() => closeLease(firstLease));
  await assert.rejects(leaseDelegate(delegate), { code: 'DELEGATE_IN_USE' });
  await closeLease(firstLease);
  const replacement = await leaseDelegate(delegate);
  t.after(() => closeLease(replacement));

  let restored = false;
  const duplicate = mockOperator(undefined, { renewalStore: { async read() { restored = true; } } });
  const bind = once(duplicate, 'error');
  duplicate.listen(Number(new URL((await first.get('status')).url).port), '127.0.0.1');
  const [error] = await bind;
  assert.equal(error.code, 'EADDRINUSE');
  assert.equal(restored, false);
});

test('the state directory lease excludes aliases and allows a separate private directory', async (t) => {
  const directory = await privateDirectory(t);
  const separate = await privateDirectory(t);
  const alias = join(separate, 'alias');
  await symlink(directory, alias, 'dir');
  const originalLease = await leaseStateDirectory(directory);
  t.after(() => new Promise((resolve) => originalLease.close(resolve)));
  await assert.rejects(leaseStateDirectory(alias), { code: 'RENEWAL_STATE_IN_USE' });
  const separateLease = await leaseStateDirectory(separate);
  t.after(() => new Promise((resolve) => separateLease.close(resolve)));
});

test('disarm beats the signing claim, survives restart, and cannot stop a replacement from a stale tab', { timeout: 5000 }, async (t) => {
  const directory = await privateDirectory(t);
  const store = renewalStorage(directory);
  const beforeClaim = Promise.withResolvers();
  const reachedPreflight = Promise.withResolvers();
  const claimResult = Promise.withResolvers();
  const stopWriteStarted = Promise.withResolvers();
  const finishStopWrite = Promise.withResolvers();
  const releaseOldResult = Promise.withResolvers();
  let launched = 0;
  const initial = await startOperator(t, directory, {
    renewalStore: {
      read: store.read,
      async write(record) {
        if (record.view.status === 'disarmed') {
          stopWriteStarted.resolve();
          await finishStopWrite.promise;
        }
        return store.write(record);
      },
    },
    async renewalSchedule(input, hooks) {
      if (++launched > 1) return new Promise(() => {});
      assert.equal(typeof hooks.commitSigning, 'function');
      hooks.onDue();
      reachedPreflight.resolve();
      await beforeClaim.promise;
      try {
        await hooks.commitSigning();
      } catch (error) {
        claimResult.resolve(error);
        await releaseOldResult.promise;
        throw error;
      }
      claimResult.resolve(undefined);
      assert.fail('A disarmed job reached signing');
    },
  });
  const review = await (await initial.review()).json();
  const armResponse = await initial.arm(review.reviewId);
  assert.equal(armResponse.status, 202);
  const armed = await armResponse.json();
  assert.equal(typeof armed.id, 'string');
  await reachedPreflight.promise;

  assert.equal((await initial.get('disarm')).status, 405);
  await expectCode(await initial.disarm(armed.id, { 'x-cleared-operator-token': '' }), 403, 'OPERATOR_ACCESS');
  await expectCode(await initial.disarm(armed.id, { Origin: 'https://foreign.example' }), 403, 'OPERATOR_ACCESS');
  const stopResponse = initial.disarm(armed.id);
  await stopWriteStarted.promise;
  beforeClaim.resolve();
  assert.ok(await claimResult.promise instanceof Error);
  finishStopWrite.resolve();
  const stoppedResponse = await stopResponse;
  assert.equal(stoppedResponse.status, 200);
  const stopped = await stoppedResponse.json();
  assert.equal(stopped.status, 'disarmed');
  assert.equal(stopped.mandateId, mandate);
  assert.equal(stopped.txHash, undefined);
  const savedPath = join(directory, 'renewal.json');
  assert.equal(JSON.parse(await readFile(savedPath, 'utf8')).view.status, 'disarmed');

  const replacementReview = await (await initial.review()).json();
  const replacementArm = await initial.arm(replacementReview.reviewId);
  assert.equal(replacementArm.status, 202);
  const replacement = await replacementArm.json();
  assert.notEqual(replacement.id, armed.id);
  assert.equal(launched, 2);
  await expectCode(await initial.disarm(armed.id), 422, 'RENEWAL_JOB_MISMATCH');

  releaseOldResult.resolve();
  assert.equal((await (await initial.get('status')).json()).id, replacement.id);
  assert.equal(JSON.parse(await readFile(savedPath, 'utf8')).view.id, replacement.id);
  assert.equal((await initial.disarm(replacement.id)).status, 200);
  await initial.close();

  let resumed = 0;
  const restarted = await startOperator(t, directory, {
    renewalSchedule() {
      ++resumed;
      return new Promise(() => {});
    },
  });
  assert.equal((await (await restarted.get('status')).json()).status, 'disarmed');
  assert.equal(resumed, 0);
});

test('once signing claims the renewal, disarm refuses and restart only checks the journaled transaction', { timeout: 5000 }, async (t) => {
  const directory = await privateDirectory(t);
  const signing = Promise.withResolvers();
  const allowJournal = Promise.withResolvers();
  const journaled = Promise.withResolvers();
  const initial = await startOperator(t, directory, {
    async renewalSchedule(input, hooks) {
      hooks.onDue();
      await hooks.commitSigning();
      signing.resolve();
      await allowJournal.promise;
      await hooks.onJournaled({ txHash });
      journaled.resolve();
      return new Promise(() => {});
    },
  });
  const review = await (await initial.review()).json();
  const armResponse = await initial.arm(review.reviewId);
  assert.equal(armResponse.status, 202);
  const armed = await armResponse.json();
  await signing.promise;

  const claimed = await (await initial.get('status')).json();
  assert.equal(claimed.status, 'signing');
  await expectCode(await initial.disarm(armed.id), 409, 'RENEWAL_SIGNING_STARTED');
  allowJournal.resolve();
  await journaled.promise;
  assert.equal((await (await initial.get('status')).json()).txHash, txHash);
  await initial.close();

  let reads = 0;
  const restarted = await startOperator(t, directory, {
    async renewalInspect(input) {
      assert.equal(input.mandate, mandate);
      assert.equal(input.signerPath, undefined);
      assert.equal(input.execute, undefined);
      assert.equal(input.retry, undefined);
      ++reads;
      return { status: 'uncertain', txHash, reason: 'FINALITY_NOT_CONFIRMED' };
    },
  });
  const tracked = await tracking(restarted, (state) => state.txHash === txHash);
  assert.equal(tracked.id, armed.id);
  assert.ok(reads > 0);
  await expectCode(await restarted.disarm(armed.id), 409, 'RENEWAL_SIGNING_STARTED');
});

test('a failed durable signing claim never reaches the signer or retries on restart', async (t) => {
  const directory = await privateDirectory(t);
  const store = renewalStorage(directory);
  let signs = 0;
  const initial = await startOperator(t, directory, {
    renewalStore: {
      read: store.read,
      async write(record) {
        if (record.view.status === 'signing') {
          throw Object.assign(new Error('Signing marker could not be synced'), { code: 'EIO' });
        }
        return store.write(record);
      },
    },
    async renewalSchedule(input, hooks) {
      hooks.onDue();
      await hooks.commitSigning();
      ++signs;
      return { status: 'uncertain', txHash };
    },
  });
  const review = await (await initial.review()).json();
  assert.equal((await initial.arm(review.reviewId)).status, 202);
  const failed = await tracking(initial, (state) => state.status === 'blocked');
  assert.equal(failed.txHash, undefined);
  assert.equal(signs, 0);
  await initial.close();

  let resumed = 0;
  const restarted = await startOperator(t, directory, {
    renewalSchedule() {
      ++resumed;
      return new Promise(() => {});
    },
  });
  assert.equal((await (await restarted.get('status')).json()).status, 'blocked');
  assert.equal(resumed, 0);
});

test('a terminal write cannot race a second disarm write', { timeout: 5000 }, async (t) => {
  const directory = await privateDirectory(t);
  const store = renewalStorage(directory);
  const finishSchedule = Promise.withResolvers();
  const writingOutcome = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  const operator = await startOperator(t, directory, {
    renewalStore: {
      read: store.read,
      async write(record) {
        if (record.view.status === 'blocked') {
          writingOutcome.resolve();
          await finishWrite.promise;
        }
        assert.notEqual(record.view.status, 'disarmed');
        return store.write(record);
      },
    },
    async renewalSchedule(input, hooks) {
      hooks.onDue();
      await finishSchedule.promise;
      return { status: 'returned', reason: 'MANDATE_CLOSED' };
    },
  });
  const review = await (await operator.review()).json();
  const armed = await (await operator.arm(review.reviewId)).json();
  finishSchedule.resolve();
  await writingOutcome.promise;
  try {
    await expectCode(await operator.disarm(armed.id), 409, 'RENEWAL_OUTCOME_SAVING');
  } finally {
    finishWrite.resolve();
  }
  assert.equal((await tracking(operator, (state) => state.status === 'blocked')).code, 'MANDATE_CLOSED');
  assert.equal((await store.read()).view.status, 'blocked');
});
