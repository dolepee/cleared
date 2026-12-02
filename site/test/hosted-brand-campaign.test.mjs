import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createHostedCampaign } from '../../scripts/hosted-brand-campaign.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const card = '{"name":"Test agency"}\n';
const media = new Uint8Array(140_000).fill(27);
media.set([0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50]);
const assetHash = hash(media);
const creator = '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr';
const principal = '4hVyNr439Eup7Q2ipxjL6TpTkeaRgdTLTTZzMoNsUgByXG3Jyh';
const agreementRef = 'test campaign agreement';
const commit = 'b'.repeat(40);
const tx = 'c'.repeat(64);
const termsDigest = 'd'.repeat(64);
const agent = { principal, buyerTokenId: '1324', cardSha256: hash(card) };
const original = { licensee: 'Example Brand', territory: 'US', channel: 'paid-social',
  start: '2030-01-01', endExclusive: '2030-01-08' };
const extension = { ...original, start: original.endExclusive, endExclusive: '2030-01-15' };
const at = (day) => Date.parse(`${day}T00:00:00.000Z`);
const cutoff = at(original.endExclusive);
const expiry = at(extension.endExclusive);
const chainTimeMs = at('2029-12-20');
const originalProof = { placement: original, outputSha256: assetHash, purchases: [], chainTimeMs };
const renewalProof = { tx, placement: extension, outputSha256: assetHash, purchases: [{ tx, termsDigest }], chainTimeMs };
const attachments = {
  baselinePolicy: { mode: 'finished-file', evidence: 'signed', placement: original, expected: { creator, agreementRef } },
  baselineApproval: { format: 'cleared.existing-rights/1', terms: { ...original, creator, agreementRef, assetHash } },
  renewalPolicy: { mode: 'finished-file', evidence: 'paid', placement: extension, expected: { creator, agreementRef, agent, termsDigest } },
  renewalAuthorization: { format: 'cleared.finished-extension/1',
    terms: { ...extension, creator, agreementRef, assetHash, purchaseTermsDigest: termsDigest } },
  file: media, card,
};

function form(overrides = {}) {
  const data = new FormData();
  for (const [name, value] of Object.entries({ ...attachments, ...overrides })) {
    if (name === 'file') data.append(name, new Blob([value]), 'finished.mp4');
    else data.append(name, new Blob([name === 'card' ? value : JSON.stringify(value)]), `${name}.json`);
  }
  return data;
}

function createStorage({ failToSchedule } = {}) {
  let entries = new Map();
  let alarm;
  let queue = Promise.resolve();
  const get = (data, key) => Array.isArray(key)
    ? new Map(key.filter((name) => data.has(name)).map((name) => [name, structuredClone(data.get(name))]))
    : structuredClone(data.get(key));
  return {
    get: async (key) => get(entries, key),
    dump: () => structuredClone(entries),
    nextAlarm: () => alarm,
    setAlarm: async (time) => { alarm = time; },
    fireAlarm: async (app) => { alarm = undefined; return app.alarm(); },
    transaction(task) {
      const execution = queue.then(async () => {
        const draft = new Map(entries);
        let nextAlarm = alarm;
        const result = await task({
          get: async (key) => get(draft, key),
          put: async (key, value) => {
            for (const [name, item] of Object.entries(typeof key === 'string' ? { [key]: value } : key)) {
              if (item instanceof Uint8Array) assert(item.length <= 64 * 1024);
              else assert(Buffer.byteLength(JSON.stringify(item)) < 128 * 1024);
              draft.set(name, structuredClone(item));
            }
          },
          setAlarm: async (time) => {
            if (failToSchedule) throw new Error('Could not write the first alarm');
            nextAlarm = time;
          },
        });
        entries = draft;
        alarm = nextAlarm;
        return result;
      });
      queue = execution.catch(() => {});
      return execution;
    },
  };
}

function createTestCampaign(options = {}) {
  let clock = cutoff - 60_000;
  let proof = renewalProof;
  let checks = 0;
  const storage = options.storage ?? createStorage();
  const factory = () => createHostedCampaign({
    storage, commit, slug: 'spring-ad', now: () => clock,
    checkBaseline: async ({ config }) => {
      assert.deepEqual(config, attachments.baselinePolicy);
      return originalProof;
    },
    checkAuthorization: async (input) => {
      assert.deepEqual(input, { approval: attachments.renewalAuthorization,
        scope: { ...extension, creator, agreementRef }, termsDigest, assetHash });
      return { blockTimeMs: chainTimeMs };
    },
    checkRenewal: async (input) => {
      checks += 1;
      assert.deepEqual(input.config, attachments.renewalPolicy);
      assert.equal(await input.card.text(), card);
      assert.equal(hash(new Uint8Array(await input.file.arrayBuffer())), assetHash);
      if (proof instanceof Error) throw proof;
      return proof;
    },
    ...options,
  });
  return { app: factory(), factory, storage, setTime: (time) => { clock = time; },
    setProof: (value) => { proof = value; }, checkCount: () => checks };
}
const request = (app, path, options) => app.fetch(new Request('https://brand.test' + path, options));
const status = async (app) => (await request(app, '/status')).json();

test('a new hosted campaign persists its verified baseline and applies one grant to the same media route', async () => {
  const { app, factory, storage, setTime, checkCount } = createTestCampaign();
  assert.equal((await request(app, '/')).status, 404);
  assert.deepEqual(await app.setup(form()), { state: 'baseline', tx: null, committed: true });
  assert.equal(storage.nextAlarm(), cutoff - 40_000);
  assert.deepEqual(await app.setup(form()), { state: 'baseline', tx: null, committed: false });
  assert.equal(checkCount(), 0);
  const pendingResponse = await request(app, '/status');
  assert.equal(pendingResponse.headers.get('Access-Control-Allow-Origin'), '*');
  const pending = await pendingResponse.json();
  assert.equal(pending.tx, null);
  assert.equal(pending.renewalPolicySha256, hash(JSON.stringify(attachments.renewalPolicy)));
  assert.equal(pending.policy, undefined);

  const restarted = factory();
  const page = await (await request(restarted, '/')).text();
  assert.match(page, /src="\/campaigns\/spring-ad\/campaign.mp4"/);
  assert.match(page, /href="\/campaigns\/spring-ad\/status"/);
  const before = await request(restarted, '/campaign.mp4');
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(hash(new Uint8Array(await before.arrayBuffer())), assetHash);
  setTime(storage.nextAlarm());
  assert.deepEqual(await storage.fireAlarm(restarted), { state: 'renewal', tx, committed: true });
  assert.deepEqual(await restarted.alarm(), { state: 'renewal', tx, committed: false });
  assert.equal(checkCount(), 1);
  assert.equal(storage.nextAlarm(), undefined);

  setTime(cutoff);
  assert.equal((await status(restarted)).phase, 'extension');
  assert.equal((await status(restarted)).renewalPolicySha256, pending.renewalPolicySha256);
  const after = await request(restarted, '/campaign.mp4', { headers: { Range: 'bytes=65530-65543' } });
  assert.equal(after.status, 206);
  assert.equal(after.headers.get('ETag'), before.headers.get('ETag'));
  assert.deepEqual(new Uint8Array(await after.arrayBuffer()), media.slice(65_530, 65_544));
  setTime(expiry);
  assert.equal((await request(restarted, '/campaign.mp4')).status, 404);
});

for (const code of ['RENEWAL_NOT_SETTLED', 'RENEWAL_MANDATE_MISMATCH', 'SCOPE_MISMATCH', 'BADGE_UNAVAILABLE']) {
  test(`a campaign with ${code} retains its original schedule and closes at cutoff`, async () => {
    const { app, storage, setProof, setTime } = createTestCampaign();
    await app.setup(form());
    const baseline = storage.dump();
    setProof(Object.assign(new Error(code), { code }));
    assert.deepEqual(await storage.fireAlarm(app), { state: 'pending', code, tx: null, committed: false });
    assert.equal(storage.nextAlarm(), cutoff - 30_000);
    assert.deepEqual(storage.dump(), baseline);
    setTime(cutoff - 1);
    assert.equal((await request(app, '/campaign.mp4')).status, 200);
    setTime(cutoff);
    assert.equal((await request(app, '/campaign.mp4')).status, 404);
    assert.equal((await status(app)).tx, null);
    assert.deepEqual(await storage.fireAlarm(app), { state: 'closed', committed: false, tx: null });
    assert.equal(storage.nextAlarm(), undefined);
  });
}

test('a pending grant is checked again before and during the last two minutes', async () => {
  const { app, storage, setProof, setTime } = createTestCampaign();
  setTime(cutoff - 180_000);
  await app.setup(form());
  setTime(storage.nextAlarm());
  setProof(Object.assign(new Error('No grant yet'), { code: 'RENEWAL_NOT_SETTLED' }));
  assert.equal((await storage.fireAlarm(app)).tx, null);
  assert.equal(storage.nextAlarm(), cutoff - 120_000);
  setTime(storage.nextAlarm());
  assert.equal((await storage.fireAlarm(app)).tx, null);
  assert.equal(storage.nextAlarm(), cutoff - 90_000);
});

test('a transient Concordium failure retries in 30 seconds without releasing the extension', async () => {
  const { app, storage, setProof, setTime } = createTestCampaign();
  await app.setup(form());
  const baseline = storage.dump();
  setTime(storage.nextAlarm());
  setProof(Object.assign(new Error('Concordium read failed'), { code: 'CHAIN_UNAVAILABLE' }));
  assert.deepEqual(await storage.fireAlarm(app), {
    state: 'pending', code: 'CHAIN_UNAVAILABLE', tx: null, committed: false,
  });
  assert.equal(storage.nextAlarm(), cutoff - 10_000);
  assert.deepEqual(storage.dump(), baseline);
});

test('a paid renewal retries a badge outage and serves the same file once the badge is available', async () => {
  const { app, storage, setProof, setTime } = createTestCampaign();
  setTime(cutoff - 180_000);
  await app.setup(form());
  const before = await request(app, '/campaign.mp4');
  assert.equal(before.status, 200);
  const baseline = storage.dump();
  const firstCheck = storage.nextAlarm();
  setTime(firstCheck);
  setProof(Object.assign(new Error('Badge service unavailable'), { code: 'BADGE_UNAVAILABLE' }));
  assert.deepEqual(await storage.fireAlarm(app), {
    state: 'pending', code: 'BADGE_UNAVAILABLE', tx: null, committed: false,
  });
  assert.equal(storage.nextAlarm(), firstCheck + 30_000);
  assert.deepEqual(storage.dump(), baseline);

  setTime(storage.nextAlarm());
  setProof(renewalProof);
  assert.deepEqual(await storage.fireAlarm(app), { state: 'renewal', tx, committed: true });
  setTime(cutoff);
  const after = await request(app, '/campaign.mp4');
  assert.equal(after.status, 200);
  assert.equal(after.headers.get('ETag'), before.headers.get('ETag'));
  assert.equal(hash(new Uint8Array(await after.arrayBuffer())), assetHash);
});

test('invalid setup cannot publish a file or start an alarm', async () => {
  const { app, storage } = createTestCampaign();
  const duplicate = form();
  duplicate.append('card', new Blob([card]));
  await assert.rejects(app.setup(duplicate), { code: 'INVALID_CAMPAIGN_SETUP' });
  await assert.rejects(app.setup(form({ card: '{"name":"Swapped card"}' })), { code: 'AGENT_CARD_MISMATCH' });
  const changedBytes = media.slice();
  changedBytes[50] += 1;
  await assert.rejects(app.setup(form({ file: changedBytes })), { code: 'FILE_MISMATCH' });
  assert.equal(storage.dump().size, 0);
  assert.equal(storage.nextAlarm(), undefined);
  assert.equal((await request(app, '/campaign.mp4')).status, 404);

  const badSignature = createTestCampaign({ checkAuthorization: async () => {
    throw Object.assign(new Error('Invalid creator signature'), { code: 'INVALID_SIGNATURE' });
  } });
  await assert.rejects(badSignature.app.setup(form()), { code: 'INVALID_SIGNATURE' });
  assert.equal(badSignature.storage.dump().size, 0);
});

test('baseline, inputs and alarm roll back together', async () => {
  const storage = createStorage({ failToSchedule: true });
  const { app } = createTestCampaign({ storage });
  await assert.rejects(app.setup(form()), /Could not write the first alarm/);
  assert.equal(storage.dump().size, 0);
  assert.equal((await request(app, '/status')).status, 404);
});

test('an invalid deployment clock cannot create a campaign', () => {
  assert.throws(() => createTestCampaign({ cutover: 'invalid' }), /Invalid projected UTC cutoff/);
  assert.throws(() => createTestCampaign({ clockRate: 60 }), /Invalid synthetic delivery clock rate/);
});
