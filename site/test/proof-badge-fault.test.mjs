import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFaultSpec, proofBadgeFault, FAULT_COUNT_KEY } from '../../scripts/proof-badge-fault.mjs';

const proof = { principal: '3sEfMd2vtYC3dMr3umw7d5geh1CKkBMHrd3yE1kuspdmXyusBn', buyerTokenId: '1389' };

function memory(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, value); },
    dump() { return Object.fromEntries(map); },
  };
}

test('invalid always refuses with BADGE_INVALID and never calls the live gate', async () => {
  const gate = () => assert.fail('the live gate must not run for an injected invalid badge');
  const fault = proofBadgeFault(memory(), 'invalid', gate);
  await assert.rejects(fault(proof, { policy: 'require' }), { code: 'BADGE_INVALID' });
});

test('outage:N fails N times, then delegates to the live gate with the same arguments', async () => {
  const storage = memory();
  const calls = [];
  const gate = async (input, options) => { calls.push([input, options]); return { checked: true, valid: true }; };
  const fault = proofBadgeFault(storage, 'outage:2', gate);
  await assert.rejects(fault(proof, { policy: 'require' }), { code: 'BADGE_UNAVAILABLE' });
  await assert.rejects(fault(proof, { policy: 'require' }), { code: 'BADGE_UNAVAILABLE' });
  assert.deepEqual(await fault(proof, { policy: 'require' }), { checked: true, valid: true });
  assert.equal(storage.dump()[FAULT_COUNT_KEY], 2);
  assert.deepEqual(calls, [[proof, { policy: 'require' }]]);
});

test('outage without a limit never recovers, which is the cutoff case', async () => {
  const fault = proofBadgeFault(memory(), 'outage', () => assert.fail('must not recover'));
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(fault(proof, {}), { code: 'BADGE_UNAVAILABLE' });
  }
});

test('a malformed specification is refused rather than silently ignored', () => {
  for (const spec of ['', 'none', 'invalid:2', 'outage:abc', 'blocked']) {
    assert.throws(() => parseFaultSpec(spec));
  }
  assert.deepEqual(parseFaultSpec('outage:2'), { kind: 'outage', max: 2 });
});

test('an outage count must be a positive whole number', () => {
  // Each of these used to be accepted as 0, -1, 2.5, 16 or 1000, so the trial
  // could inject no outage at all or more failures than documented.
  for (const spec of ['outage:', 'outage:-1', 'outage:2.5', 'outage:0', 'outage:0x10', 'outage:1e3', 'outage:2:3', 'outage: 2']) {
    assert.throws(() => parseFaultSpec(spec), undefined, spec);
  }
  assert.deepEqual(parseFaultSpec('outage'), { kind: 'outage', max: Infinity });
  assert.deepEqual(parseFaultSpec('outage:1'), { kind: 'outage', max: 1 });
  assert.deepEqual(parseFaultSpec('invalid'), { kind: 'invalid', max: Infinity });
});
