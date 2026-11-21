import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishBrandRelease, readBrandPlacement, readBrandRelease } from '../../scripts/brand-release-store.mjs';

const start = Date.parse('2026-12-01T00:00:00Z');
const end = Date.parse('2026-12-02T00:00:00Z');
const placement = { licensee: 'Brand', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-02' };
const bytes = Buffer.from('exact cut checked independently');
const digest = (value) => createHash('sha256').update(value).digest('hex');

async function workspace(t) {
  const destination = await mkdtemp(join(tmpdir(), 'cleared-brand-slot-'));
  t.after(() => rm(destination, { recursive: true, force: true }));
  const setPlacement = (scope) => writeFile(join(destination, 'destination.json'), JSON.stringify({ placement: scope }), { mode: 0o600 });
  await setPlacement(placement);
  return { destination, setPlacement };
}

function verified({ scope = placement, data = bytes, outputSha256 = digest(data) } = {}) {
  return { result: { status: 'verified', placement: scope, recipe: { outputSha256 },
    components: { video: { blockTimeMs: start - 30_000 }, audio: { blockTimeMs: start - 30_000 } },
    paidPurchases: [{ role: 'audio', tx: 'aa'.repeat(32) }] }, file: new Blob([data]) };
}

test('commits an exact scheduled cut and leaves it unchanged after a brand scope refusal', async (t) => {
  const { destination, setPlacement } = await workspace(t);
  const request = { destination, package: 'incoming.zip' };
  const check = async ({ config }) => config.placement.territory === 'US' ? verified({ scope: config.placement })
    : { result: { status: 'denied', code: 'SCOPE_MISMATCH', message: 'The permission does not cover this placement.' } };
  const accepted = await publishBrandRelease(request, { check, now: () => start - 1 });
  assert.equal(accepted.status, 'scheduled');
  assert.equal(accepted.committed, true);
  const readBack = await readBrandRelease(destination, { now: start - 1 });
  assert.equal(readBack.record.outputSha256, digest(bytes));
  assert.deepEqual(readBack.bytes, bytes);
  assert.equal((await readBrandRelease(destination, { now: start })).status, 'active');
  assert.equal((await readBrandRelease(destination, { now: end - 1 })).status, 'active');
  assert.equal((await readBrandRelease(destination, { now: end })).status, 'expired');
  const file = join(destination, 'approved-release');
  const before = await readFile(file);
  await setPlacement({ ...placement, territory: 'EU' });
  await assert.rejects(publishBrandRelease(request, { check, now: () => start - 1 }), { code: 'SCOPE_MISMATCH' });
  assert.deepEqual(await readFile(file), before);
  assert.equal((await readBrandRelease(destination, { now: start })).record.placement.territory, 'US');
});

test('incomplete verification, a mismatched cut, and a changed destination do not commit', async (t) => {
  const { destination, setPlacement } = await workspace(t);
  const request = { destination, package: 'incoming.zip' };
  const now = () => start - 1;
  const incomplete = { result: { status: 'incomplete', code: 'MISSING_MEDIA', message: 'Provide both original sources.' } };
  await assert.rejects(publishBrandRelease(request, { check: async () => incomplete, now }), { code: 'MISSING_MEDIA' });
  await assert.rejects(publishBrandRelease(request, {
    check: async () => verified({ outputSha256: 'bb'.repeat(32) }), now,
  }), { code: 'OUTPUT_CHANGED' });
  await assert.rejects(publishBrandRelease(request, { async check() {
    await setPlacement({ ...placement, territory: 'EU' });
    return verified();
  }, now }), { code: 'DESTINATION_CHANGED' });
  assert.equal(await readBrandRelease(destination), null);
  assert.deepEqual(await readdir(destination), ['destination.json']);
});

test('a verification that reaches the exclusive end before commit leaves the slot empty', async (t) => {
  const { destination } = await workspace(t);
  const moments = [end - 1, end];
  await assert.rejects(publishBrandRelease({ destination, package: 'incoming.zip' }, {
    check: async () => verified(), now: () => moments.shift(),
  }), { code: 'EXPIRED' });
  assert.equal(await readBrandRelease(destination), null);
});

test('the operator cannot release against a placement that changed since the browser loaded it', async (t) => {
  const { destination, setPlacement } = await workspace(t);
  const approved = await readBrandPlacement(destination);
  assert.deepEqual(approved.placement, placement);
  await setPlacement({ ...placement, territory: 'EU' });
  const check = async () => assert.fail('The stale placement must be rejected before verification.');
  await assert.rejects(publishBrandRelease({ destination, package: 'incoming.zip', policyVersion: approved.version }, { check }),
    { code: 'DESTINATION_CHANGED' });
  assert.equal(await readBrandRelease(destination), null);
});

test('a competing write cannot replace a committed slot and identical retries are safe', async (t) => {
  const { destination } = await workspace(t);
  const request = { destination, package: 'incoming.zip' };
  const now = () => start;
  const data = [bytes, Buffer.from('another approved cut')];
  const outcomes = await Promise.allSettled(data.map((value) => publishBrandRelease(request, {
    check: async () => verified({ data: value }), now,
  })));
  const winner = outcomes.findIndex(({ status }) => status === 'fulfilled');
  assert.ok(winner >= 0);
  assert.equal(outcomes[1 - winner].reason.code, 'DESTINATION_OCCUPIED');
  const stored = await readBrandRelease(destination, { now: start });
  assert.deepEqual(stored.bytes, data[winner]);
  const same = await publishBrandRelease(request, { check: async () => verified({ data: data[winner] }), now });
  assert.equal(same.committed, false);
  assert.equal(same.record.outputSha256, digest(data[winner]));
});

test('a shared destination directory cannot accept a publication', async (t) => {
  const { destination } = await workspace(t);
  await chmod(destination, 0o755);
  await assert.rejects(publishBrandRelease({ destination, package: 'incoming.zip' }), { code: 'DESTINATION_PERMISSIONS' });
});

test('destination read-back refuses a file whose stored bytes changed', async (t) => {
  const { destination } = await workspace(t);
  await publishBrandRelease({ destination, package: 'incoming.zip' }, { check: async () => verified(), now: () => start });
  const file = join(destination, 'approved-release');
  const record = await readFile(file);
  record[record.length - 1] ^= 1;
  await writeFile(file, record);
  await assert.rejects(readBrandRelease(destination, { now: start }), { code: 'INVALID_RELEASE_RECORD' });
});
