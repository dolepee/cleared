import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  AccountAddress, BlockHash, CcdAmount, ContractAddress, ModuleReference, Parameter, ReceiveName, ReturnValue, TransactionHash,
} from '@concordium/web-sdk';
import { TESTNET_GENESIS, getFinalizedGrant, readMandate, verifyRelease as verifyOnChainRelease } from '../chain.mjs';
import { BUYER_AUTHORITY_DEPLOYMENT, LEGACY_V2_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';
import { PAID_EVIDENCE, releaseProvenance, verifyEvidence } from '../release-evidence.mjs';

const evidence = JSON.parse(await readFile(new URL('../../verify/bundle.json', import.meta.url)));
const ad = new Blob([await readFile(new URL('../../demo/assets/v2-demo-creative.mp4', import.meta.url))]);
const [purchaseHash, blockHash] = [TransactionHash.fromHexString(evidence.purchaseTx), BlockHash.fromHexString('ab'.repeat(32))];
const grant = evidence.grant;
const now = Date.parse('2026-11-20T00:00:00Z');
const verifyRelease = (input, options) => verifyOnChainRelease(input, { now, ...options });
const account = (value) => AccountAddress.fromBase58(value);
const creator = account(grant.creator);
const principal = account(grant.principal);
const agent = account(grant.agent);

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function text(value) {
  const field = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(field.length);
  return Buffer.concat([length, field]);
}

function encodeGrant(fields) {
  return ReturnValue.fromBuffer(Buffer.concat([
    u64(fields.offerId), u64(fields.mandateId), AccountAddress.toBuffer(account(fields.principal)),
    AccountAddress.toBuffer(account(fields.agent)), AccountAddress.toBuffer(account(fields.creator)),
    u64(fields.agentTokenId), u64(fields.expectedWalletNonce), Buffer.from(fields.licensee, 'hex'),
    Buffer.from(fields.assetHash, 'hex'), Buffer.from(fields.termsDigest, 'hex'), text(fields.channel),
    text(fields.territory), u64(fields.runStart), u64(fields.runEnd), u64(fields.paid), u64(fields.grantedAt),
    ...buyerSuffix(fields),
  ]));
}

function buyerSuffix(fields) {
  return fields.buyerTokenId === undefined ? [] : [u64(fields.buyerTokenId), u64(fields.buyerWalletNonce)];
}

function encodeMandate(fields, cap) {
  return ReturnValue.fromBuffer(Buffer.concat([
    AccountAddress.toBuffer(account(fields.principal)), AccountAddress.toBuffer(account(fields.agent)),
    AccountAddress.toBuffer(account(fields.creator)), u64(fields.agentTokenId), u64(fields.expectedWalletNonce),
    Buffer.from(fields.assetHash, 'hex'), Buffer.from(fields.licensee, 'hex'), text(fields.channel), text(fields.territory),
    u64(fields.runStart), u64(fields.runEnd), Buffer.from(fields.termsDigest, 'hex'), u64(cap), u64(fields.runEnd),
    Buffer.from([1]), u64(fields.offerId), Buffer.from([0]), ...buyerSuffix(fields),
  ]));
}

function nodeFixture({
  fields = grant, network = TESTNET_GENESIS, deployment = LEGACY_V2_DEPLOYMENT, module = deployment.moduleRef,
  status = 'finalized', registry = TESTNET_REGISTRY, eventContract = deployment.contract,
  mandate = fields, cap = 1_500_000n, lastFinalizedTime,
} = {}) {
  const transfer = (to, amount) => ({ tag: 'Transferred', from: eventContract, to, amount: CcdAmount.fromMicroCcd(amount) });
  const summary = {
    hash: purchaseHash,
    sender: agent,
    type: 'accountTransaction',
    transactionType: 'update',
    cost: 61_993_940n,
    events: [transfer(creator, 1_000_000n), transfer(principal, 500_000n), {
      tag: 'Updated', address: eventContract, receiveName: ReceiveName.fromString('cleared.redeem'),
      instigator: { type: 'AddressAccount', address: agent },
      message: Parameter.fromBuffer(Buffer.concat([u64(5n), u64(9n)])),
    }],
  };
  return {
    getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(network), lastFinalizedTime }),
    getBlockItemStatus: async () => ({ status, outcome: { blockHash, summary } }),
    getInstanceInfo: async (contract, block) => {
      assert.ok(ContractAddress.equals(contract, deployment.contract));
      assert.equal(block, blockHash);
      return { sourceModule: ModuleReference.fromHexString(module) };
    },
    invokeContract: async (context, block) => {
      assert.ok(ContractAddress.equals(context.contract, deployment.contract));
      const method = ReceiveName.toString(context.method);
      if (method === 'cleared.getRegistry') {
        assert.equal(block, blockHash);
        return { tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat([u64(registry.index), u64(registry.subindex)])) };
      }
      if (method === 'cleared.getMandate') {
        assert.equal(Parameter.toHexString(context.parameter), '0500000000000000');
        return { tag: 'success', returnValue: encodeMandate(mandate, cap) };
      }
      assert.equal(method, 'cleared.getGrant');
      assert.equal(Parameter.toHexString(context.parameter), '0900000000000000');
      assert.equal(block, blockHash);
      return { tag: 'success', returnValue: encodeGrant(fields) };
    },
  };
}

const brief = {
  tx: evidence.purchaseTx,
  file: ad,
  creator: grant.creator,
  licensee: evidence.licenseeName,
  channel: grant.channel,
  territory: grant.territory,
  start: '2026-12-01',
  endExclusive: '2026-12-31',
};

test('reads the grant at the finalized purchase block and verifies the full approved release', async () => {
  const proof = await verifyRelease(brief, { client: nodeFixture(), now });
  assert.equal(proof.assetHash, evidence.media.sha256);
  assert.equal(proof.licensee, evidence.licenseeName);
  assert.equal(proof.paidMicroCcd, '1000000');
  assert.equal(proof.refundMicroCcd, '500000');
  assert.equal(proof.deployment, LEGACY_V2_DEPLOYMENT.id);
  assert.equal(proof.buyerTokenId, null);
  assert.equal(proof.grantedAtMs, grant.grantedAt);
});

test('rejects a substituted file, licensee, territory or campaign end', async () => {
  const cases = [
    [{ file: new Blob(['different bytes']) }, 'FILE_MISMATCH'],
    [{ licensee: 'Another agency' }, 'SCOPE_MISMATCH'],
    [{ territory: 'US' }, 'SCOPE_MISMATCH'],
    [{ endExclusive: '2027-01-01' }, 'SCOPE_MISMATCH'],
  ];
  for (const [change, code] of cases) {
    await assert.rejects(verifyRelease({ ...brief, ...change }, { client: nodeFixture(), now }), { code });
  }
});

test('rejects a grant on another network, an unexpected module, or a pending purchase', async () => {
  const cases = [
    [{ network: 'cd'.repeat(32) }, 'WRONG_CONTRACT'],
    [{ module: 'cd'.repeat(32) }, 'WRONG_CONTRACT'],
    [{ eventContract: ContractAddress.create(4, 1) }, 'WRONG_CONTRACT'],
    [{ status: 'committed' }, 'NOT_FINALIZED'],
  ];
  for (const [change, code] of cases) {
    await assert.rejects(getFinalizedGrant(brief.tx, { client: nodeFixture(change) }), { code });
  }
});

test('rejects inconsistent terms or an unrelated offer in the finalized grant response', async () => {
  for (const change of [{ channel: 'organic-social' }, { offerId: '8' }]) {
    await assert.rejects(getFinalizedGrant(brief.tx, { client: nodeFixture({ fields: { ...grant, ...change } }) }), { code: 'INVALID_PROOF' });
  }
});

test('does not reinterpret a legacy grant that claims a buyer authority suffix', async () => {
  const fields = { ...grant, buyerTokenId: '20', buyerWalletNonce: '53' };
  await assert.rejects(getFinalizedGrant(brief.tx, { client: nodeFixture({ fields }) }), { code: 'INVALID_PROOF' });
});

test('checks the buyer-authority grant against its own finalized mandate and trusted registry', async () => {
  const fields = { ...grant, buyerTokenId: '20', buyerWalletNonce: '53' };
  const deployment = BUYER_AUTHORITY_DEPLOYMENT;
  const client = nodeFixture({ fields, deployment });
  const proof = await verifyRelease(brief, { client, now });
  assert.equal(proof.deployment, deployment.id);
  assert.equal(proof.buyerTokenId, '20');
  assert.equal(proof.buyerWalletNonce, '53');
  const mandate = await readMandate('5', { client, deployment: deployment.id });
  assert.equal(mandate.buyerTokenId, '20');
  assert.equal(mandate.buyerWalletNonce, '53');

  const wrongRegistry = nodeFixture({ fields, deployment, registry: ContractAddress.create(3, 0) });
  await assert.rejects(verifyRelease(brief, { client: wrongRegistry }), { code: 'WRONG_CONTRACT' });
  const wrongPin = nodeFixture({ fields, deployment, mandate: { ...fields, buyerWalletNonce: '54' } });
  await assert.rejects(verifyRelease(brief, { client: wrongPin }), { code: 'INVALID_PROOF' });
  const wrongCap = nodeFixture({ fields, deployment, cap: 2_000_000n });
  await assert.rejects(verifyRelease(brief, { client: wrongCap }), { code: 'INVALID_PROOF' });
  const missingBuyerPin = nodeFixture({ fields: grant, deployment, mandate: fields });
  await assert.rejects(verifyRelease(brief, { client: missingBuyerPin }), { code: 'INVALID_PROOF' });
});

test('rejects a grant issued at expiry and separates planned release from historical proof', async () => {
  const end = Date.parse(`${brief.endExclusive}T00:00:00Z`);
  const late = nodeFixture({ fields: { ...grant, grantedAt: grant.runEnd } });
  for (const mode of ['release', 'historical']) {
    await assert.rejects(verifyRelease(brief, { client: late, mode, now: end }), { code: 'INVALID_PROOF' });
  }
  const client = nodeFixture();
  await assert.rejects(verifyRelease(brief, { client, now: end }), { code: 'EXPIRED' });
  await assert.rejects(verifyRelease(brief, { client: nodeFixture({ lastFinalizedTime: new Date(end) }), now: end - 1 }),
    { code: 'EXPIRED' });
  assert.equal((await verifyRelease(brief, { client, now: end - 1 })).mode, 'release');
  assert.equal((await verifyRelease(brief, { client, now: end, mode: 'historical' })).mode, 'historical');
});

test('checks the portable packet against the finalized grant rather than the separately entered brief', async () => {
  const client = nodeFixture();
  const proof = await verifyRelease(brief, { client, now });
  const { file, tx, ...scope } = brief;
  const packet = {
    format: 'cleared.release/1', network: 'concordium-testnet', evidence: PAID_EVIDENCE,
    purchaseTx: tx, assetHash: proof.assetHash, scope,
    provenance: releaseProvenance(proof, PAID_EVIDENCE),
  };
  const outcome = await verifyEvidence({ ...scope, file, evidence: packet }, { client, now });
  assert.equal(outcome.proof.blockHash, packet.provenance.blockHash);
  const unknown = { ...packet, provenance: { ...packet.provenance, deployment: 'other-instance' } };
  await assert.rejects(verifyEvidence({ ...scope, file, evidence: unknown }, { client, now }),
    { code: 'RECEIPT_DEPLOYMENT_UNTRUSTED' });
  const changes = [
    { scope: { ...scope, territory: 'US' } },
    { scope: { ...scope, licensee: 'A different agency' } },
    { scope: { ...scope, endExclusive: '2027-01-01' } },
    { assetHash: '0'.repeat(64) },
    { evidence: 'signed existing rights' },
    { provenance: { ...packet.provenance, blockHash: 'de'.repeat(32) } },
  ];
  for (const change of changes) {
    await assert.rejects(verifyEvidence({ ...scope, file, evidence: { ...packet, ...change } }, { client, now }), { code: 'INVALID_PROOF' });
  }
  const { provenance, ...legacy } = packet;
  const { blockHash, ...withoutBlock } = provenance;
  for (const mode of ['release', 'historical']) {
    for (const invalid of [legacy, { ...packet, provenance: withoutBlock }, { ...packet, provenance: { ...provenance, blockHash: '' } }]) {
      await assert.rejects(verifyEvidence({ ...scope, file, evidence: invalid }, { client, now, mode }), { code: 'INVALID_PROOF' });
    }
    assert.equal((await verifyEvidence({ ...scope, file, tx }, { client, now, mode })).proof.blockHash, blockHash);
  }
});
