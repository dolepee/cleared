import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AccountAddress, BlockHash, ContractAddress, Parameter, ReceiveName, ReturnValue } from '@concordium/web-sdk';
import { verifyAgentCardAuthority, verifyFinishedReleaseAuthority } from '../finished-release-authority.mjs';
import { TESTNET_REGISTRY } from '../deployments.mjs';

const addressBytes = (value) => Buffer.alloc(32, value);
const address = (value) => AccountAddress.toBase58(AccountAddress.fromBuffer(addressBytes(value)));
const u64 = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const blockHash = '8a'.repeat(32);
const cardText = '{"name":"Cleared test agency"}\n';
const card = new Blob([cardText]);
const cardSha256 = createHash('sha256').update(cardText).digest('hex');
const expected = { principal: address(1), buyerTokenId: '4321', cardSha256 };
const grant = { principal: expected.principal, agent: address(2), buyerTokenId: '4321', buyerWalletNonce: '3', blockHash };
const input = { grant, card, expected };

function registryClient({ framed = true, uri = 'https://example.com/agent-card.json', digest = cardSha256,
  owner = 1, wallet = 2, status = 0, nonce = '3' } = {}) {
  const url = Buffer.from(uri ?? '');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(url.length);
  const token = Buffer.concat([Buffer.of(8), u64(grant.buyerTokenId)]);
  const agent = Buffer.concat([
    framed ? Buffer.of(1) : Buffer.alloc(0), token, addressBytes(owner),
    uri === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), length, url]),
    digest === null ? Buffer.of(0) : Buffer.concat([Buffer.of(1), Buffer.from(digest, 'hex')]),
    Buffer.of(0), Buffer.of(1), addressBytes(wallet), Buffer.of(status),
  ]);
  const accountNonce = Buffer.concat([framed ? Buffer.of(1) : Buffer.alloc(0), u64(nonce)]);
  const methods = [];
  return {
    methods,
    async invokeContract(request, block) {
      assert.equal(BlockHash.toHexString(block), blockHash);
      assert.ok(ContractAddress.equals(request.contract, TESTNET_REGISTRY));
      assert.equal(Parameter.toHexString(request.parameter), token.toString('hex'));
      const method = ReceiveName.toString(request.method);
      methods.push(method);
      assert.ok(['CIS-8004.agentOf', 'CIS-8004.getAgentWalletNonce'].includes(method));
      return { tag: 'success', returnValue: ReturnValue.fromBuffer(method === 'CIS-8004.agentOf' ? agent : accountNonce) };
    },
  };
}

test('binds exact approved card bytes and the agency authority to the settlement block', async () => {
  for (const framed of [true, false]) {
    const client = registryClient({ framed });
    assert.deepEqual(await verifyFinishedReleaseAuthority(input, { client }), {
      registry: '12802,0', principal: expected.principal, delegate: grant.agent,
      buyerTokenId: '4321', buyerWalletNonce: '3', cardSha256,
    });
    assert.deepEqual(new Set(client.methods), new Set(['CIS-8004.agentOf', 'CIS-8004.getAgentWalletNonce']));
  }
});

test('refuses mismatched brand pins, card bytes, or missing buyer authority before chain reads', async () => {
  const client = registryClient();
  await assert.rejects(verifyFinishedReleaseAuthority({ ...input, expected: { ...expected, buyerTokenId: '04321' } }, { client }),
    { code: 'INVALID_BRIEF' });
  for (const settlement of [{ ...grant, buyerTokenId: '4322' }, { ...grant, principal: address(9) },
    { ...grant, buyerWalletNonce: null }, { ...grant, blockHash: undefined }]) {
    await assert.rejects(verifyFinishedReleaseAuthority({ ...input, grant: settlement }, { client }),
      { code: 'AGENT_AUTHORITY_MISMATCH' });
  }
  await assert.rejects(verifyFinishedReleaseAuthority({ ...input, card: new Blob([cardText.trim()]) }, { client }),
    { code: 'AGENT_CARD_MISMATCH' });
  await assert.rejects(verifyFinishedReleaseAuthority({ ...input, card: new Blob(['[]']) }, { client }),
    { code: 'INVALID_AGENT_CARD' });
  assert.deepEqual(client.methods, []);
});

test('refuses unanchored or changed cards and authority that disagrees at settlement', async () => {
  for (const chain of [{ uri: null }, { digest: null }]) {
    await assert.rejects(verifyFinishedReleaseAuthority(input, { client: registryClient(chain) }),
      { code: 'AGENT_CARD_UNANCHORED' });
  }
  await assert.rejects(verifyFinishedReleaseAuthority(input, { client: registryClient({ digest: 'ff'.repeat(32) }) }),
    { code: 'AGENT_CARD_MISMATCH' });
  for (const chain of [{ owner: 8 }, { wallet: 8 }, { status: 1 }, { nonce: '4' }]) {
    await assert.rejects(verifyFinishedReleaseAuthority(input, { client: registryClient(chain) }),
      { code: 'AGENT_AUTHORITY_MISMATCH' });
  }
});

test('checks canonical inline card contents without fetching registry URLs', async () => {
  const inline = (value) => `data:application/json;base64,${Buffer.from(value).toString('base64')}`;
  const result = await verifyFinishedReleaseAuthority(input, { client: registryClient({ uri: inline(cardText) }) });
  assert.equal(result.cardSha256, cardSha256);
  await assert.rejects(verifyFinishedReleaseAuthority(input, { client: registryClient({ uri: inline(cardText.trim()) }) }),
    { code: 'AGENT_CARD_MISMATCH' });
});

test('pre-funding uses the live delegate nonce and rejects replacement authority or a changed Card', async () => {
  const pending = { principal: expected.principal, delegate: grant.agent, buyerTokenId: expected.buyerTokenId,
    blockHash, expected, card };
  assert.equal((await verifyAgentCardAuthority(pending, { client: registryClient() })).buyerWalletNonce, '3');
  for (const [changes, code] of [[{ wallet: 9 }, 'AGENT_AUTHORITY_MISMATCH'], [{ digest: null }, 'AGENT_CARD_UNANCHORED']]) {
    await assert.rejects(verifyAgentCardAuthority(pending, { client: registryClient(changes) }), { code });
  }
  await assert.rejects(verifyAgentCardAuthority({ ...pending, buyerWalletNonce: '2' }, { client: registryClient() }),
    { code: 'AGENT_AUTHORITY_MISMATCH' });
});
