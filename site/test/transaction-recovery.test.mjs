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

function update(hash, { from = account, parameter = intendedParameter, attached = amount, entrypoint = 'createMandate' } = {}) {
  return {
    sender: from, transactionType: 'update', hash: TransactionHash.fromHexString(hexHash(hash)),
    events: [{
      tag: 'Updated', address: deployment.contract, receiveName: ReceiveName.fromString(`cleared.${entrypoint}`),
      message: Parameter.fromBuffer(Buffer.from(parameter, 'hex')), amount: CcdAmount.fromMicroCcd(attached),
      instigator: { type: 'AddressAccount', address: from },
    }],
  };
}

function rejection(hash, { from = account, contract = deployment.contract,
  entrypoint = 'redeem', parameter = intendedParameter, code = -10, kind = 'update' } = {}) {
  return {
    sender: from, transactionType: 'failed', failedTransactionType: kind, hash: TransactionHash.fromHexString(hexHash(hash)),
    rejectReason: {
      tag: 'RejectedReceive', contractAddress: contract, receiveName: ReceiveName.fromString(`cleared.${entrypoint}`),
      parameter: parameter === null ? undefined : Parameter.fromBuffer(Buffer.from(parameter, 'hex')), rejectReason: code,
    },
  };
}

async function saveApproval({ client, snapshot }, expiresAtMs = time(15), { entrypoint = 'createMandate', attached = amount } = {}) {
  const value = await recordApproval({ client, deployment, snapshot, sender, entrypoint,
    parameter: intendedParameter, attached, expiresAtMs,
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

test('finds only the rejection that matches a saved nonpayable approval', async () => {
  const fake = setup({ slots: new Map([[3, [
    rejection(20, { from: AccountAddress.getAlias(account, 2) }),
    rejection(21, { contract: ContractAddress.create(1235, 0) }),
    rejection(22, { entrypoint: 'cancel' }),
    rejection(23, { parameter: '0200' }),
    rejection(24, { parameter: null }),
    rejection(25, { code: -2147483636 }),
    rejection(26, { kind: 'initContract' }),
    rejection(27),
  ]]]) });
  const intent = await saveApproval(fake, time(15), { entrypoint: 'redeem', attached: 0n });
  assert.deepEqual(await searchApprovalHistory({ ...fake, deployment, intent }), { status: 'found', txHash: hexHash(27) });
});

test('keeps a lost hash pending when the rejection cannot prove escrow or several updates match', async () => {
  const funded = setup({ heights: 14, slots: new Map([[3, [rejection(20, { entrypoint: 'createMandate' })]]]) });
  const fundIntent = await saveApproval(funded);
  assert.equal((await searchApprovalHistory({ ...funded, deployment, intent: fundIntent })).status, 'pending');

  const mixed = setup({ slots: new Map([[3, [rejection(20), update(21, { entrypoint: 'redeem', attached: 0n })]]]) });
  const redeemIntent = await saveApproval(mixed, time(15), { entrypoint: 'redeem', attached: 0n });
  assert.match((await searchApprovalHistory({ ...mixed, deployment, intent: redeemIntent })).reason, /Several identical approvals finalized/);
});

test('recovers the successful cancellation when a matching retry also finalized with rejection', async () => {
  const entrypoint = 'cancel';
  const parameter = '0500000000000000';
  const fake = setup({ slots: new Map([[3, [
    update(20, { entrypoint, parameter, attached: 0n }),
    rejection(21, { entrypoint, parameter }),
  ]]]) });
  const intent = await recordApproval({
    client: fake.client, deployment, snapshot: fake.snapshot, sender, entrypoint, parameter, attached: 0n, targetId: 5n,
  });
  assert.deepEqual(await searchApprovalHistory({ ...fake, deployment, intent }), { status: 'found', txHash: hexHash(20) });
});
