import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createHostedBrand } from '../../scripts/hosted-brand.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const media = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50]);
const cardBytes = '{"name":"Test agency"}';
const outputSha256 = hash(media);
const origin = 'https://brand.test';
const uri = '/campaign.mp4';
const tx = 'a'.repeat(64);
const termsDigest = 'b'.repeat(64);
const agreementRef = 'synthetic signed amendment';
const creator = '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr';
const agency = '4hVyNr439Eup7Q2ipxjL6TpTkeaRgdTLTTZzMoNsUgByXG3Jyh';
const agent = { principal: agency, buyerTokenId: '1324', cardSha256: hash(cardBytes) };
const original = { licensee: 'Brand', territory: 'US', channel: 'paid-social', start: '2030-01-01', endExclusive: '2030-01-08' };
const extension = { ...original, start: original.endExclusive, endExclusive: '2030-01-15' };
const at = (day) => Date.parse(`${day}T00:00:00.000Z`);
const cutoff = at(original.endExclusive);
const end = at(extension.endExclusive);
const chainTimeMs = at('2029-12-20');
const fixture = {
  commit: '1'.repeat(40),
  baselinePolicy: { mode: 'finished-file', evidence: 'signed', placement: original, expected: { creator, agreementRef } },
  baselineApproval: { format: 'cleared.existing-rights/1', terms: { ...original, creator, agreementRef, assetHash: outputSha256 } },
  renewalPolicy: { mode: 'finished-file', evidence: 'paid', placement: extension, expected: { creator, agreementRef, termsDigest, agent } },
  renewalAuthorization: { format: 'cleared.finished-extension/1', terms: {
    ...extension, creator, agreementRef, assetHash: outputSha256, purchaseTermsDigest: termsDigest,
  } },
};
const verifiedOriginal = { placement: original, outputSha256, chainTimeMs, purchases: [],
  verification: { kind: 'signed', creator, agreementRef } };
const verifiedExtension = { placement: extension, outputSha256, chainTimeMs, tx, purchases: [{ tx, termsDigest, paidMicroCcd: '650000' }],
  verification: { kind: 'paid', creator, agreementRef, termsDigest, blockHash: 'c'.repeat(64), agent } };

function modelStorage() {
  let entries = new Map();
  let queue = Promise.resolve();
  let committed = 0;
  const get = async (key) => structuredClone(entries.get(key));
  return {
    get,
    get commits() { return committed; },
    snapshot: () => structuredClone(entries),
    transaction(callback) {
      const execution = queue.then(async () => {
        const draft = new Map(entries);
        let written = false;
        const result = await callback({
          get: async (key) => structuredClone(draft.get(key)),
          put: async (key, value) => { written = true; draft.set(key, structuredClone(value)); },
        });
        entries = draft;
        if (written) committed += 1;
        return result;
      });
      queue = execution.catch(() => {});
      return execution;
    },
  };
}

function setup() {
  const storage = modelStorage();
  let time = at(original.start) - 1;
  let candidate = verifiedExtension;
  const factory = (options = {}) => createHostedBrand({
    storage, fixture, now: () => time,
    readFile: async () => new Blob([media], { type: 'video/mp4' }),
    readCard: async () => new Blob([cardBytes], { type: 'application/json' }),
    checkBaseline: async ({ config }) => {
      assert.deepEqual(config, fixture.baselinePolicy);
      return verifiedOriginal;
    },
    checkRenewal: async ({ config }) => {
      assert.deepEqual(config, fixture.renewalPolicy);
      if (candidate instanceof Error) throw candidate;
      return candidate;
    },
    ...options,
  });
  return { storage, factory, timeAt: (timestamp) => { time = timestamp; }, setProof: (proof) => { candidate = proof; } };
}

const request = (app, path = uri, options) => app.fetch(new Request(origin + path, options));
const status = async (app) => (await request(app, '/status')).json();
const bytes = async (response) => new Uint8Array(await response.arrayBuffer());

test('the same hosted playback URL uses the persisted grant through cutoff and refuses expired media', async () => {
  const { factory, storage, timeAt } = setup();
  const app = factory();
  assert.equal((await request(app)).status, 404);
  assert.equal((await app.initialize()).committed, true);
  assert.equal((await request(app)).status, 404);
  timeAt(cutoff - 1);
  const before = await request(app);
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('ETag'), `"${outputSha256}"`);
  assert.deepEqual(await bytes(before), media);
  assert.equal((await status(app)).phase, 'baseline');

  const approved = await app.reconcile();
  assert.equal(approved.committed, true);
  assert.equal(approved.tx, tx);
  assert.equal(storage.commits, 2);
  const restarted = factory();
  timeAt(cutoff);
  const after = await request(restarted);
  assert.equal(after.status, 200);
  assert.equal(after.headers.get('ETag'), before.headers.get('ETag'));
  assert.deepEqual(await bytes(after), media);
  assert.equal((await status(restarted)).tx, tx);
  assert.equal((await status(restarted)).phase, 'extension');
  const head = await request(restarted, uri, { method: 'HEAD' });
  assert.equal(head.headers.get('Content-Length'), String(media.length));
  assert.equal((await bytes(head)).length, 0);
  const partial = await request(restarted, uri, { headers: { Range: 'bytes=0-2' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Content-Range'), `bytes 0-2/${media.length}`);
  assert.deepEqual(await bytes(partial), media.subarray(0, 3));
  timeAt(end);
  const denied = await request(restarted, uri, { headers: { Range: 'bytes=0-2', 'If-None-Match': before.headers.get('ETag') } });
  assert.equal(denied.status, 404);
  assert.equal((await bytes(denied)).length, 0);
  assert.equal((await status(restarted)).phase, 'expired');
  assert.equal((await restarted.reconcile()).committed, false);
  assert.equal(storage.commits, 2);
});

test('unsettled or wrong-scope proofs never alter the baseline and public reads cannot trigger reconciliation', async () => {
  const { factory, storage, timeAt, setProof } = setup();
  const app = factory();
  await app.initialize();
  const baselineState = storage.snapshot();
  timeAt(cutoff - 1);
  setProof(Object.assign(new Error('No finalized payment'), { code: 'RENEWAL_NOT_SETTLED' }));
  await assert.rejects(app.reconcile(), { code: 'RENEWAL_NOT_SETTLED' });
  setProof({ ...verifiedExtension, placement: { ...extension, territory: 'EU' } });
  await assert.rejects(app.reconcile());
  setProof({ ...verifiedExtension, outputSha256: 'd'.repeat(64) });
  await assert.rejects(app.reconcile());
  setProof(verifiedExtension);

  assert.equal((await request(app, '/operator/reconcile', { method: 'POST' })).status, 404);
  assert.equal((await request(app, '/campaign.mp4?clock=0')).status, 404);
  assert.equal((await request(app, '/_private/campaign.mp4')).status, 404);
  assert.equal((await request(app, '/status', { method: 'POST' })).status, 405);
  assert.deepEqual(storage.snapshot(), baselineState);
  timeAt(cutoff);
  assert.equal((await request(app)).status, 404);
  assert.equal((await status(app)).tx, null);
});

test('concurrent renewals and subsequent retries commit only once', async () => {
  const { factory, storage, timeAt } = setup();
  const app = factory();
  await app.initialize();
  timeAt(cutoff - 10);
  const outcomes = await Promise.all([app.reconcile(), factory().reconcile()]);
  assert.equal(outcomes.filter(({ committed }) => committed).length, 1);
  assert.deepEqual(outcomes.map((outcome) => outcome.tx), [tx, tx]);
  const approvedState = storage.snapshot();
  assert.equal((await factory().reconcile()).committed, false);
  assert.equal(storage.commits, 2);
  assert.deepEqual(storage.snapshot(), approvedState);
});

test('the configured projection accelerates playback expiry and ignores visitor clock headers', async () => {
  const { factory, storage, timeAt } = setup();
  const projectedCutoff = at('2030-01-05');
  const clockRate = 60;
  const cutover = new Date(projectedCutoff).toISOString();
  const app = factory({ cutover, clockRate });
  timeAt(projectedCutoff - 1);
  await app.initialize();
  assert.equal((await app.reconcile()).committed, true);
  const forgedClock = { headers: { 'X-Cleared-Request-Simulated-At': '2040-01-01T00:00:00Z' } };
  assert.equal((await request(app, uri, forgedClock)).headers.get('X-Cleared-Release-Phase'), 'baseline');
  timeAt(projectedCutoff);
  assert.equal((await request(app, uri, forgedClock)).headers.get('X-Cleared-Release-Phase'), 'extension');
  timeAt(projectedCutoff + (end - cutoff) / clockRate);
  assert.equal((await request(app, uri, forgedClock)).status, 404);
  assert.equal((await request(factory({ cutover, clockRate }))).status, 404);
  const approvedState = storage.snapshot();
  await assert.rejects(request(factory({ cutover: new Date(projectedCutoff + 1).toISOString(), clockRate })),
    { code: 'BRAND_POLICY_CHANGED' });
  await assert.rejects(request(factory({ cutover, clockRate: clockRate - 1 })), { code: 'BRAND_POLICY_CHANGED' });
  assert.deepEqual(storage.snapshot(), approvedState);
});

test('a grant whose verification crosses the real cutoff cannot reopen the expired original', async () => {
  const { factory, storage, timeAt } = setup();
  const app = factory({ checkRenewal: async () => {
    timeAt(cutoff);
    return verifiedExtension;
  } });
  await app.initialize();
  const baselineState = storage.snapshot();
  timeAt(cutoff - 1);
  await assert.rejects(app.reconcile());
  assert.equal((await request(app)).status, 404);
  assert.deepEqual(storage.snapshot(), baselineState);
});

test('a restarted publisher refuses changed asset bytes and a different slot policy', async () => {
  const { factory, storage, timeAt } = setup();
  const app = factory();
  await app.initialize();
  timeAt(cutoff - 1);
  await app.reconcile();
  timeAt(cutoff);
  const accepted = storage.snapshot();
  const replacedFile = factory({ readFile: async () => new Blob(['another cut'], { type: 'video/mp4' }) });
  await assert.rejects(request(replacedFile), { code: 'FILE_MISMATCH' });
  const changed = structuredClone(fixture);
  changed.renewalPolicy.expected.termsDigest = 'e'.repeat(64);
  const replacedPolicy = factory({ fixture: changed });
  await assert.rejects(replacedPolicy.initialize(), { code: 'BRAND_POLICY_CHANGED' });
  assert.deepEqual(storage.snapshot(), accepted);
  assert.deepEqual(await bytes(await request(factory())), media);
});
