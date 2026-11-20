import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { AccountAddress, BlockHash, CcdAmount, ModuleReference, Parameter, ReceiveName, ReturnValue, TransactionHash } from '@concordium/web-sdk';
import { TESTNET_GENESIS } from '../chain.mjs';
import { LEGACY_V2_DEPLOYMENT } from '../deployments.mjs';
import { buildTerms, connectWallet, createBuyerActions, encodePurchaseCall, parseCcd, rankOffers, validateBrief } from '../buyer.mjs';

const proof = JSON.parse(await readFile(new URL('../../verify/bundle.json', import.meta.url), 'utf8'));
const CLEARED_CONTRACT = LEGACY_V2_DEPLOYMENT.contract;
const input = {
  creator: proof.grant.creator,
  assetHash: proof.grant.assetHash,
  licensee: proof.licenseeName,
  channel: proof.grant.channel,
  territory: proof.grant.territory,
  start: '2026-12-01',
  endExclusive: '2026-12-31',
  cap: '1.5',
};

test('browser approval uses the exact ABI of the settled v2 campaign', async () => {
  const brief = await validateBrief(input);
  const terms = await buildTerms(brief, proof.grant.agentTokenId, proof.grant.expectedWalletNonce);
  assert.equal(terms.termsDigest, proof.grant.termsDigest);
  const data = {
    creator: terms.creator,
    agent_token_id: BigInt(terms.agentTokenId),
    expected_wallet_nonce: BigInt(terms.expectedWalletNonce),
    asset_hash: terms.assetHash,
    licensee: terms.licensee,
    channel: terms.channel,
    territory: terms.territory,
    run_start: `${input.start}T00:00:00Z`,
    run_end: `${input.endExclusive}T00:00:00Z`,
    terms_digest: terms.termsDigest,
  };
  const termsOnChain = proof.termsDocumentHex.slice(30) + proof.grant.termsDigest;
  const priceAndExpiry = Buffer.alloc(16);
  priceAndExpiry.writeBigUInt64LE(1_000_000n);
  priceAndExpiry.writeBigUInt64LE(BigInt(Date.parse('2026-11-27T07:58:54.420Z')), 8);
  assert.equal(encodePurchaseCall('createOffer', {
    terms: data, price: '1000000', expiry: '2026-11-27T07:58:54.420Z',
  }), termsOnChain + priceAndExpiry.toString('hex'));
  assert.equal(encodePurchaseCall('redeem', [5n, 9n]), '05000000000000000900000000000000');
  assert.equal(encodePurchaseCall('refund', 5n), '0500000000000000');
  const mandate = { terms: data, agent: proof.grant.agent, redeem_by: '2026-11-27T07:58:54.420Z' };
  assert.equal(encodePurchaseCall('createMandate', { ...mandate, buyer: { token_id: 1321n, wallet_nonce: 1n } }),
    encodePurchaseCall('createMandate', mandate) + '29050000000000000100000000000000');
  assert.equal(encodePurchaseCall('cancel', 5n), '0500000000000000');
});

test('brief rejects impossible dates, blank boundaries and amounts that round or overflow', async () => {
  assert.equal(parseCcd('1.200001'), 1_200_001n);
  assert.throws(() => parseCcd('1.0000001'), { code: 'INVALID_INPUT' });
  assert.throws(() => parseCcd('18446744073709.551616'), { code: 'INVALID_INPUT' });
  assert.throws(() => parseCcd('1e2'), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, start: '2026-11-31' }), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, territory: '' }), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, cap: '0' }), { code: 'INVALID_INPUT' });
});

test('offer selection rejects terms, authority and cap mismatch before picking the cheapest match', async () => {
  const brief = await validateBrief(input);
  const terms = await buildTerms(brief, proof.grant.agentTokenId, proof.grant.expectedWalletNonce);
  const makeOffer = (id, price, changes = {}) => ({
    id: String(id), price: String(price), terms, active: true, purchasedBy: null,
    expiry: '1795679934420', ...changes,
  });
  const offers = [
    makeOffer(7, 600_000, { terms: { ...terms, territory: 'US' } }),
    makeOffer(8, 2_000_000),
    makeOffer(9, 700_000, { purchasedBy: proof.grant.agent }),
    makeOffer(10, 600_000, { terms: { ...terms, runEnd: terms.runEnd + 1n } }),
    makeOffer(11, 600_000, { authorityValid: false }),
    makeOffer(12, 1_000_000),
    makeOffer(13, 950_000),
    makeOffer(14, 950_000),
  ];
  const result = rankOffers(brief, offers, 1795075134420);
  assert.equal(result.selected.id, '13');
  assert.deepEqual(result.choices.map((offer) => offer.reason), [
    'wrong territory', 'over cap', 'sold', 'different dates', 'creator authority changed', 'eligible', 'eligible', 'eligible',
  ]);
});

test('wallet checks the testnet genesis before requesting accounts', async () => {
  const wrongNetwork = {
    requestAccounts: () => assert.fail('Do not prompt on mainnet'),
    sendTransaction: () => assert.fail('Connecting cannot submit a transaction'),
    getSelectedChain: async () => '0000000000000000000000000000000000000000000000000000000000000000',
  };
  await assert.rejects(connectWallet(wrongNetwork), { code: 'WRONG_NETWORK' });
  const testnet = {
    ...wrongNetwork,
    requestAccounts: async () => [input.creator],
    getSelectedChain: async () => TESTNET_GENESIS,
  };
  assert.deepEqual((await connectWallet(testnet)).accounts, [input.creator]);
});

test('recovers the correct creation ID when identical transactions finalize together', async () => {
  const priceAndExpiry = Buffer.alloc(16);
  priceAndExpiry.writeBigUInt64LE(1_000_000n);
  priceAndExpiry.writeBigUInt64LE(1795679934420n, 8);
  const param = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest + priceAndExpiry.toString('hex'), 'hex');
  const returns = ReturnValue.fromBuffer(Buffer.concat([param, Buffer.from([1, 0])]));
  const creator = AccountAddress.fromBase58(input.creator);
  const receiveName = ReceiveName.fromString('cleared.createOffer');
  const hashes = ['01'.repeat(32), '02'.repeat(32)];
  const previousBlock = BlockHash.fromHexString('03'.repeat(32));
  const block = BlockHash.fromHexString('04'.repeat(32));
  const events = hashes.map((hash) => ({
    sender: creator,
    hash: TransactionHash.fromHexString(hash),
    transactionType: 'update',
    events: [{
      tag: 'Updated', address: CLEARED_CONTRACT, receiveName, amount: CcdAmount.fromMicroCcd(0n),
      instigator: { type: 'AddressAccount', address: creator }, message: Parameter.fromBuffer(param),
    }],
  }));
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash: block, blockParent: previousBlock, blockSlotTime: new Date(), finalized: true }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(proof.module) }; },
    async getBlockItemStatus() { return { status: 'finalized', outcome: { blockHash: block, summary: events[1] } }; },
    async *getBlockTransactionEvents() { yield* events; },
    async invokeContract({ method, parameter }, queriedBlock) {
      if (BlockHash.equals(queriedBlock, block) && Buffer.from(Parameter.toBuffer(parameter)).readBigUInt64LE() < 2n) {
        return { tag: 'success', returnValue: returns };
      }
      return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: CLEARED_CONTRACT, receiveName: method, rejectReason: -2 } };
    },
  };
  const result = await createBuyerActions(client, LEGACY_V2_DEPLOYMENT).recoverCreation({ txHash: hashes[1], kind: 'offer' });
  assert.equal(result.id, '1');
  assert.equal(result.txHash, hashes[1]);
});
