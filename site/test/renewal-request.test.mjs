import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { checkRenewalPublisher, readRenewalRequest } from '../renewal-request.mjs';

const fixture = (name) => new URL(`../../examples/hosted-brand-reconcile/${name}`, import.meta.url);
const policy = JSON.parse(await readFile(fixture('extension-policy.json'), 'utf8'));
const authorization = JSON.parse(await readFile(fixture('extension-approval.json'), 'utf8'));
const card = await readFile(new URL('../agents/licence-agent-1324-v2.json', import.meta.url));
const assetHash = authorization.terms.assetHash;
const releaseUrl = 'https://cleared-brand-reconcile-test-auto.qdworld001.workers.dev/campaigns/paid-renewal/';
const policyHash = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
const packet = {
  format: 'cleared.finished-renewal-request/1', releaseUrl, policy, authorization, cardBase64: card.toString('base64'),
};
const attachment = (overrides = {}) => new Blob([JSON.stringify({ ...packet, ...overrides })]);
const baseline = {
  phase: 'baseline', originalEnd: policy.placement.start, endExclusive: policy.placement.start,
  tx: null, sha256: assetHash, renewalPolicySha256: policyHash, territory: policy.placement.territory,
  channel: policy.placement.channel, wallClockCutover: `${policy.placement.start}T00:00:00.000Z`,
};

test('reads the brand-authored scope, exact raw Agent Card bytes and its unchanged policy digest', async () => {
  const request = await readRenewalRequest(attachment());
  assert.deepEqual(request.scope, { ...policy.placement, creator: policy.expected.creator, agreementRef: policy.expected.agreementRef });
  assert.equal(request.releaseUrl, releaseUrl);
  assert.equal(request.assetHash, assetHash);
  assert.equal(request.policySha256, policyHash);
  assert.deepEqual(Buffer.from(await request.card.arrayBuffer()), card);
  assert.deepEqual(request.authorization, authorization);
});

test('rejects external, ambiguous and privileged URLs without a publisher request', async () => {
  for (const invalid of [
    releaseUrl.replace('https:', 'http:'), releaseUrl.replace('.workers.dev', '.workers.dev.example.com'),
    releaseUrl.replace('https://', 'https://account:secret@'), `${releaseUrl}?access=abc`, `${releaseUrl}#status`,
    releaseUrl.replace('/campaigns/', '/operator/campaigns/'), releaseUrl.replace('paid-renewal', 'one/../paid-renewal'),
    releaseUrl.replace('paid-renewal', 'a'.repeat(49)),
  ]) await assert.rejects(readRenewalRequest(attachment({ releaseUrl: invalid })), { code: 'UNTRUSTED_BRAND_PUBLISHER' });
});

test('refuses rights and Card substitutions while reading the request', async () => {
  await assert.rejects(readRenewalRequest(attachment({
    policy: { ...policy, placement: { ...policy.placement, territory: 'EU' } },
  })), { code: 'SCOPE_MISMATCH' });
  await assert.rejects(readRenewalRequest(attachment({ cardBase64: 'YQ' })), { code: 'INVALID_AGENT_CARD' });
  await assert.rejects(readRenewalRequest(attachment({ cardBase64: 'YQ==' })), { code: 'AGENT_CARD_MISMATCH' });
});

test('checks the brand original cutoff and confirms pending or applied state using a credential-free GET', async () => {
  const request = await readRenewalRequest(attachment());
  async function read(status) {
    return checkRenewalPublisher(request, { scope: request.scope, assetHash, fetchStatus: async (url, options) => {
      assert.equal(url.href, `${releaseUrl}status`);
      assert.equal(options.method, 'GET');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.body, undefined);
      return Response.json(status);
    } });
  }
  const wallClockCutover = baseline.wallClockCutover;
  assert.deepEqual(await read(baseline), { tx: null, phase: 'baseline', wallClockCutover });
  const tx = 'a'.repeat(64);
  assert.deepEqual(await read({ ...baseline, tx, phase: 'extension', endExclusive: policy.placement.endExclusive }), { tx, phase: 'extension', wallClockCutover });
  await assert.rejects(read({ ...baseline, renewalPolicySha256: 'b'.repeat(64) }), { code: 'BRAND_RELEASE_MISMATCH' });
  await assert.rejects(read({ ...baseline, originalEnd: '2026-12-10' }), { code: 'BRAND_RELEASE_MISMATCH' });
  await assert.rejects(read({ ...baseline, tx, phase: 'extension' }), { code: 'BRAND_RELEASE_MISMATCH' });
  await assert.rejects(read({ ...baseline, phase: 'expired' }), { code: 'BRAND_RELEASE_EXPIRED' });
});

test('stops changed briefs and media before any request and fails closed when the publisher is unavailable', async () => {
  const request = await readRenewalRequest(attachment());
  let reads = 0;
  const options = { scope: request.scope, assetHash, fetchStatus: async () => {
    reads += 1;
    return new Response(null, { status: 503 });
  } };
  await assert.rejects(checkRenewalPublisher(request, { ...options, scope: { ...request.scope, territory: 'EU' } }),
    { code: 'SCOPE_MISMATCH' });
  await assert.rejects(checkRenewalPublisher(request, { ...options, assetHash: 'c'.repeat(64) }), { code: 'FILE_MISMATCH' });
  assert.equal(reads, 0);
  await assert.rejects(checkRenewalPublisher(request, options), { code: 'BRAND_PUBLISHER_UNAVAILABLE' });
  assert.equal(reads, 1);
});
