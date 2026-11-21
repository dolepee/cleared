import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccountAddress, BlockHash, ContractAddress, ModuleReference, Parameter, ReceiveName, ReturnValue } from '@concordium/web-sdk';
import { buildTerms } from '../buyer.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import { DEFAULT_DEPLOYMENT, TESTNET_REGISTRY, TRUSTED_DEPLOYMENTS } from '../deployments.mjs';
import { lookupOfferReference } from '../offer-reference.mjs';

const proof = JSON.parse(await readFile(new URL('../../verify/bundle.json', import.meta.url), 'utf8'));
const originalPin = TRUSTED_DEPLOYMENTS.find(({ id }) => id === 'campaign-purchase');
const termsBytes = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest, 'hex');
const blockHash = BlockHash.fromHexString('be'.repeat(32));
const blockTime = Date.parse('2026-11-22T12:00:00Z');

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function fixture({
  deployment = DEFAULT_DEPLOYMENT, moduleRef = deployment.moduleRef, id = 5n,
  expiry = blockTime + 10_000, active = true, bought = false,
  missing = false, finalized = true, terms = termsBytes,
} = {}) {
  const buyer = bought ? AccountAddress.toBuffer(AccountAddress.fromBase58(proof.grant.agent)) : Buffer.alloc(0);
  const methods = [];
  return { methods, client: {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash, blockParent: blockHash, blockSlotTime: new Date(blockTime), finalized }; },
    async getInstanceInfo(address, block) {
      assert.ok(ContractAddress.equals(address, deployment.contract));
      assert.equal(block, blockHash);
      return { sourceModule: ModuleReference.fromHexString(moduleRef) };
    },
    async invokeContract({ contract, method, parameter }, block) {
      assert.ok(ContractAddress.equals(contract, deployment.contract));
      assert.equal(block, blockHash);
      const entrypoint = ReceiveName.toString(method);
      methods.push(entrypoint);
      if (entrypoint === 'cleared.getRegistry') {
        return { tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat([u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)])) };
      }
      assert.equal(entrypoint, 'cleared.getOffer');
      assert.equal(Parameter.toHexString(parameter), u64(id).toString('hex'));
      if (missing) return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: contract, receiveName: method, rejectReason: -2 } };
      return { tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat([
        terms, u64(1_000_000), u64(expiry), Buffer.from([Number(active), Number(bought)]), buyer,
      ])) };
    },
  } };
}

test('reads the requested offer and verifies its terms on one finalized trusted deployment', async () => {
  const id = (1n << 64n) - 1n;
  const { client, methods } = fixture({ deployment: originalPin, id });
  const result = await lookupOfferReference({ deployment: originalPin.id, offerId: String(id) }, { client });
  assert.deepEqual(methods, ['cleared.getRegistry', 'cleared.getOffer']);
  assert.equal(result.deployment, originalPin.id);
  assert.equal(result.offerId, String(id));
  assert.equal(result.blockHash, BlockHash.toHexString(blockHash));
  assert.equal(result.blockTimeMs, blockTime);
  assert.equal(result.termsDigest, proof.grant.termsDigest);
  assert.equal(result.terms.creator, proof.grant.creator);
  assert.equal(result.terms.assetHash, proof.grant.assetHash);
  assert.equal(result.terms.licensee, proof.grant.licensee);
  assert.equal(result.start, '2026-12-01');
  assert.equal(result.endExclusive, '2026-12-31');
  assert.equal(result.price, '1000000');
  assert.equal(result.state, 'active');
});

test('keeps missing offers, wrong deployments, unfinalized data and invalid IDs distinct', async () => {
  const { id: deployment } = DEFAULT_DEPLOYMENT;
  for (const [change, fixtureOptions, code] of [
    [{}, { missing: true }, 'OFFER_NOT_FOUND'],
    [{}, { moduleRef: '00'.repeat(32) }, 'WRONG_CONTRACT'],
    [{}, { finalized: false }, 'NOT_FINALIZED'],
    [{ deployment: 'unknown' }, {}, 'WRONG_CONTRACT'],
    [{ offerId: '18446744073709551616' }, {}, 'INVALID_INPUT'],
    [{ offerId: Number.MAX_SAFE_INTEGER + 1 }, {}, 'INVALID_INPUT'],
  ]) {
    const { client } = fixture(fixtureOptions);
    await assert.rejects(lookupOfferReference({ deployment, offerId: '5', ...change }, { client }), { code });
  }
});

test('classifies every finalized offer state and rejects a conflicting terms fingerprint', async () => {
  const request = { deployment: DEFAULT_DEPLOYMENT.id, offerId: '5' };
  for (const [options, state] of [
    [{ expiry: blockTime }, 'expired'],
    [{ active: false }, 'revoked'],
    [{ active: false, bought: true }, 'sold'],
  ]) {
    const { client } = fixture(options);
    assert.equal((await lookupOfferReference(request, { client })).state, state);
  }
  const corruptTerms = Buffer.from(termsBytes);
  corruptTerms[corruptTerms.length - 1] ^= 1;
  await assert.rejects(lookupOfferReference(request, fixture({ terms: corruptTerms })), { code: 'INVALID_PROOF' });
});

test('does not round a source offer to a different UTC placement day', async () => {
  const runStart = BigInt(proof.grant.runStart) + 1n;
  const normalized = await buildTerms({ ...proof.grant, runStart }, proof.grant.agentTokenId, proof.grant.expectedWalletNonce);
  const terms = Buffer.from(termsBytes);
  terms.writeBigUInt64LE(runStart, terms.length - 48);
  terms.set(Buffer.from(normalized.termsDigest, 'hex'), terms.length - 32);
  const { client } = fixture({ terms });
  const reference = await lookupOfferReference({ deployment: DEFAULT_DEPLOYMENT.id, offerId: '5' }, { client });
  assert.equal(reference.terms.runStart, String(runStart));
  assert.equal(reference.start, null);
});
