import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { approvalKey, createApprovalJournal, purchaseScope } from '../approval-journal.mjs';

function memoryStorage() {
  const entries = new Map();
  return {
    get length() { return entries.size; },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key),
  };
}

const sender = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(19)));
const create = { deployment: 'buyer-authority', kind: 'mandate', sender, accountNonce: '42', parameter: 'abcd' };
const brief = { creator: sender, assetHash: 'asset', licensee: 'licensee', channel: 'paid-social', territory: 'EU', runStart: 100n, runEnd: 200n };

test('preserves the pre-wallet intent through reload and blocks only a duplicate approval', async () => {
  const storage = memoryStorage();
  const one = createApprovalJournal(storage);
  const createKey = await approvalKey(create, purchaseScope(brief));
  one.reserve({ key: createKey, group: 'campaign', intent: create, description: 'Fund campaign' });

  const afterReload = createApprovalJournal(storage);
  assert.deepEqual(afterReload.read(createKey).intent, create);
  assert.equal(afterReload.read(createKey).txHash, undefined);
  assert.throws(() => afterReload.reserve({ key: createKey, group: 'campaign', intent: create }), /already recorded/);

  const cancel = { ...create, kind: 'cancel' };
  const otherKey = await approvalKey(cancel, '92');
  const other = afterReload.reserve({ key: otherKey, group: 'campaign', intent: cancel });
  afterReload.attach(other, '42'.repeat(32));
  assert.equal(afterReload.list('campaign').length, 2);
  assert.equal(afterReload.read(otherKey).txHash, '42'.repeat(32));
  afterReload.clear(other);
  assert.equal(afterReload.list('campaign').length, 1);
});

test('equivalent account aliases and changed caps preserve one purchase key', async () => {
  const alias = new Uint8Array(32).fill(19);
  alias[31] = 20;
  const other = { ...create, sender: AccountAddress.toBase58(AccountAddress.fromBuffer(alias)) };
  const a = await approvalKey(create, purchaseScope({ ...brief, capMicroCcd: 5n }));
  const b = await approvalKey(other, purchaseScope({ ...brief, capMicroCcd: 10n }));
  assert.equal(a, b);
});

test('a late completion never overwrites or clears a different attempt', async () => {
  const journal = createApprovalJournal(memoryStorage());
  const key = await approvalKey(create, purchaseScope(brief));
  const first = journal.reserve({ key, group: 'campaign', intent: create });
  journal.clear(first);
  const second = journal.reserve({ key, group: 'campaign', intent: { ...create, accountNonce: '43' } });
  assert.equal(journal.attach(first, '42'.repeat(32)), null);
  journal.clear(first);
  assert.equal(journal.read(key).id, second.id);
});
