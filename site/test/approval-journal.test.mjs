import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccountAddress, BlockHash, ModuleReference, ReceiveName, ReturnValue, SequenceNumber } from '@concordium/web-sdk';
import { approvalKey, createApprovalJournal, purchaseScope } from '../approval-journal.mjs';
import { createBuyerActions } from '../buyer.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import { PURCHASE_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';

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

test('a dismissed cancellation can be retried after reload, while an uncertain retry keeps the history', async () => {
  const proof = JSON.parse(await readFile(new URL('../../verify/bundle.json', import.meta.url), 'utf8'));
  const principal = proof.grant.principal;
  const bytesOf = (account) => AccountAddress.toBuffer(AccountAddress.fromBase58(account));
  const u64 = (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
  };
  const block = BlockHash.fromHexString('11'.repeat(32));
  const terms = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest, 'hex');
  const mandate = Buffer.concat([bytesOf(principal), bytesOf(proof.grant.agent), terms,
    u64(1_500_000), u64(Date.parse('2026-12-31T00:00:00Z')), Buffer.from([0, 0]), u64(1), u64(1)]);
  let nonce = 1;
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() {
      return { blockHash: block, blockParent: block, blockSlotTime: new Date('2026-11-20T20:00:00Z'), finalized: true };
    },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(PURCHASE_DEPLOYMENT.moduleRef) }; },
    async getAccountInfo() { return { accountNonce: SequenceNumber.create(nonce) }; },
    async invokeContract({ method }) {
      const name = ReceiveName.toString(method);
      assert(['cleared.getRegistry', 'cleared.getMandate'].includes(name));
      const value = name === 'cleared.getRegistry' ? Buffer.concat([u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)]) : mandate;
      return { tag: 'success', returnValue: ReturnValue.fromBuffer(value) };
    },
  };
  const storage = memoryStorage();
  const buyer = createBuyerActions(client, PURCHASE_DEPLOYMENT);
  let terminalRecord;
  let prompts = 0;
  const cancel = (journal) => buyer.cancel({
    account: principal, mandateId: '5',
    wallet: {
      getSelectedChain: async () => TESTNET_GENESIS,
      requestAccounts: async () => [principal],
      async sendTransaction(account, _type, { amount, receiveName }, id) {
        prompts += 1;
        assert.equal(account, principal);
        assert.equal(amount.microCcdAmount, 0n);
        assert.equal(ReceiveName.toString(receiveName), 'cleared.cancel');
        assert.equal(id, 5n);
        throw new Error(prompts === 1 ? 'Signing was rejected' : 'Wallet channel disconnected');
      },
    },
    async beforeApproval(intent) {
      const key = await approvalKey(intent, intent.targetId);
      terminalRecord = journal.reserve({ key, group: 'campaign', intent });
    },
  });
  const journal = createApprovalJournal(storage);
  await assert.rejects(cancel(journal), { code: 'WALLET_DISMISSED' });
  const first = terminalRecord;
  assert.equal(journal.allowTerminalRetry(first), true);
  const reloaded = createApprovalJournal(storage);
  assert.deepEqual(reloaded.read(first.key).intent, first.intent);
  nonce = 2;
  await assert.rejects(cancel(reloaded), /^Error: Wallet channel disconnected$/);
  assert.equal(terminalRecord.repeated, true);
  assert.deepEqual(terminalRecord.intent, first.intent);
  assert.equal(reloaded.allowTerminalRetry(first), false);
  await assert.rejects(cancel(createApprovalJournal(storage)), /already recorded/);
  assert.equal(prompts, 2);
});
