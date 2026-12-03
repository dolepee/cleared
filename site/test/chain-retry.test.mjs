import assert from 'node:assert/strict';
import test from 'node:test';
import { query, isTransientReadError } from '../chain.mjs';
import { VerificationError } from '../rights-scope.mjs';

const transient = () => Object.assign(new Error('UNAVAILABLE: failed to connect to all addresses'), { code: 'UNAVAILABLE' });

const settle = async (options = {}) => {
  const calls = { count: 0 };
  const run = (thunks) => query(async () => {
    const next = thunks[Math.min(calls.count, thunks.length - 1)];
    calls.count += 1;
    return next();
  }, { wait: async () => {}, ...options });
  return { calls, run };
};

test('a single transient read failure is retried once and the value is returned', async () => {
  const { calls, run } = await settle();
  const value = await run([() => { throw transient(); }, () => 'block']);
  assert.equal(value, 'block');
  assert.equal(calls.count, 2);
});

test('a persistent read failure stops after exactly two attempts and says so', async () => {
  const { calls, run } = await settle();
  await assert.rejects(run([() => { throw transient(); }]), (error) => {
    assert.equal(error.code, 'CHAIN_UNAVAILABLE');
    assert.match(error.message, /Could not reach Concordium testnet/);
    return true;
  });
  assert.equal(calls.count, 2);
});

test('a scope refusal is never retried and keeps its code', async () => {
  const { calls, run } = await settle();
  const refusal = new VerificationError('SCOPE_MISMATCH', 'The requested territory is outside the approved scope.');
  await assert.rejects(run([() => { throw refusal; }]), (error) => {
    assert.equal(error.code, 'SCOPE_MISMATCH');
    return true;
  });
  assert.equal(calls.count, 1);
});

test('a failed verification inside the read is surfaced unchanged, not relabelled as unavailable', async () => {
  const { calls, run } = await settle();
  await assert.rejects(run([() => { throw new VerificationError('WRONG_CONTRACT', 'Unexpected Concordium network.'); }]),
    (error) => {
      assert.equal(error.code, 'WRONG_CONTRACT');
      assert.equal(error.message, 'Unexpected Concordium network.');
      return true;
    });
  assert.equal(calls.count, 1);
});

test('a missing record is not retried and keeps its own message', async () => {
  const { calls, run } = await settle();
  await assert.rejects(run([() => { throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' }); }]), (error) => {
    assert.equal(error.code, 'NOT_FOUND');
    assert.match(error.message, /not found on Concordium testnet/);
    return true;
  });
  assert.equal(calls.count, 1);
});

test('a transient failure followed by a refusal stops at the refusal', async () => {
  const { calls, run } = await settle();
  const refusal = new VerificationError('SCOPE_MISMATCH', 'The grant was issued after the requested campaign ended.');
  await assert.rejects(run([() => { throw transient(); }, () => { throw refusal; }]), (error) => {
    assert.equal(error.code, 'SCOPE_MISMATCH');
    return true;
  });
  assert.equal(calls.count, 2);
});

test('the retry waits inside the budget and is skipped once the budget is spent', async () => {
  const waited = [];
  const { calls, run } = await settle({ now: () => 0, budgetMs: 100, delayMs: 400, wait: async (ms) => { waited.push(ms); } });
  await assert.rejects(run([() => { throw transient(); }]), (error) => error.code === 'CHAIN_UNAVAILABLE');
  assert.equal(calls.count, 1);
  assert.deepEqual(waited, []);
});

test('transient classification covers browser fetch and deadline failures only', () => {
  assert.equal(isTransientReadError(new TypeError('Failed to fetch')), true);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 4 })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 14 })), true);
  // The browser SDK raises a protobuf-ts RpcError, whose code is the string enum.
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 'UNAVAILABLE' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 'DEADLINE_EXCEEDED' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 'unavailable' })), true);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 'NOT_FOUND' })), false);
  assert.equal(isTransientReadError(Object.assign(new Error('x'), { code: 'INVALID_ARGUMENT' })), false);
  assert.equal(isTransientReadError(new VerificationError('SCOPE_MISMATCH', 'no')), false);
  assert.equal(isTransientReadError(Object.assign(new Error('bad request'), { code: 3 })), false);
  assert.equal(isTransientReadError(null), false);
});

test('an RpcError with a string code is retried once in the browser client path', async () => {
  const { calls, run } = await settle();
  const value = await run([() => { throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' }); }, () => 'block']);
  assert.equal(value, 'block');
  assert.equal(calls.count, 2);
});
