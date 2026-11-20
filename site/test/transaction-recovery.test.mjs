import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountAddress, BlockHash, CcdAmount, ContractAddress, Parameter, ReceiveName, SequenceNumber, TransactionHash,
} from '@concordium/web-sdk';
import { recordApproval, searchApprovalHistory } from '../transaction-recovery.mjs';

const deployment = { id: 'pinned', contract: ContractAddress.create(1234, 0) };
const account = AccountAddress.fromBuffer(new Uint8Array(32).fill(1));
const sender = AccountAddress.toBase58(account);
const intendedParameter = '0100';
const amount = 1_500_000n;
const hexHash = (number) => number.toString(16).padStart(64, '0');
const time = (height) => 1000 * height;

function setup({ slots = new Map(), heights = 16, missingEvents = false } = {}) {
  const makeBlock = (height) => ({
    blockHeight: BigInt(height), blockHash: BlockHash.fromHexString(hexHash(height)),
    blockSlotTime: new Date(time(height)), finalized: true,
  });
  const numberOf = (hash) => Number.parseInt(BlockHash.toHexString(hash), 16);
  const accountEvents = (events) => events.filter((event) => event.sender && AccountAddress.isAlias(event.sender, account));
  const start = makeBlock(1);
  const head = makeBlock(heights);
  const seenBlocks = [];
  const client = {
    getAccountInfo: async (expected, hash) => {
      assert(AccountAddress.equals(expected, account));
      const nonce = [...slots].reduce((n, [h, events]) => h <= numberOf(hash) ? n + accountEvents(events).length : n, 13);
      return { accountNonce: SequenceNumber.create(nonce) };
    },
    getBlockInfo: async (hash) => makeBlock(numberOf(hash)),
    getBlocksAtHeight: async (height) => [makeBlock(Number(height)).blockHash],
    async *getBlockTransactionEvents(hash) {
      const height = numberOf(hash);
      seenBlocks.push(height);
      const events = slots.get(height) ?? [];
      yield* missingEvents ? events.slice(0, -1) : events;
    },
  };
  const snapshot = { block: start.blockHash, hash: BlockHash.toHexString(start.blockHash), blockTimeMs: start.blockSlotTime.getTime() };
  return { client, snapshot, latest: { block: head.blockHash }, seenBlocks };
}

function update(hash, { from = account, parameter = intendedParameter, attached = amount } = {}) {
  return {
    sender: from, transactionType: 'update', hash: TransactionHash.fromHexString(hexHash(hash)),
    events: [{
      tag: 'Updated', address: deployment.contract, receiveName: ReceiveName.fromString('cleared.createMandate'),
      message: Parameter.fromBuffer(Buffer.from(parameter, 'hex')), amount: CcdAmount.fromMicroCcd(attached),
      instigator: { type: 'AddressAccount', address: from },
    }],
  };
}

async function saveApproval({ client, snapshot }, expiresAtMs = time(15)) {
  const value = await recordApproval({ client, deployment, snapshot, sender, entrypoint: 'createMandate',
    parameter: intendedParameter, attached: amount, expiresAtMs,
  });
  return JSON.parse(JSON.stringify(value));
}

test('recovers exact approval by finalized sender nonce without crawling empty blocks', async () => {
  const fake = setup({ slots: new Map([
    [3, [update(20, { parameter: '0200' })]],
    [8, [update(21, { attached: amount + 1n })]],
    [9, [update(22, { from: AccountAddress.getAlias(account, 2) })]],
    [12, [update(23)]],
  ]) });
  const intent = await saveApproval(fake);
  assert.equal(intent.accountNonce, '13');
  const result = await searchApprovalHistory({ ...fake, deployment, intent });
  assert.deepEqual(result, { status: 'found', txHash: hexHash(23) });
  assert.deepEqual(fake.seenBlocks, [3, 8, 9, 12]);
});

test('only finalized history beyond the effective deadline can release an unreconciled approval', async () => {
  const stillValid = setup({ heights: 15 });
  let intent = await saveApproval(stillValid);
  assert.equal((await searchApprovalHistory({ ...stillValid, deployment, intent })).status, 'pending');
  const expired = setup({ heights: 16, slots: new Map([[4, [update(20, { parameter: '0200' })]]]) });
  intent = await saveApproval(expired);
  assert.deepEqual(await searchApprovalHistory({ ...expired, deployment, intent }), {
    status: 'expired', blockHash: hexHash(16),
  });
  const incomplete = setup({ slots: new Map([[4, [update(20)]]]), missingEvents: true });
  intent = await saveApproval(incomplete);
  await assert.rejects(searchApprovalHistory({ ...incomplete, deployment, intent }), { code: 'HISTORY_UNAVAILABLE' });
});

test('ambiguous finalizations keep the approval pending rather than fabricating an attribution', async () => {
  const fake = setup({ slots: new Map([[3, [update(20), update(21)]]]) });
  const intent = await saveApproval(fake);
  assert.match((await searchApprovalHistory({ ...fake, deployment, intent })).reason, /Several identical approvals finalized/);
});
