import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes, verify } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import { readDelegateSignerAddress, signRegistryBindingRequest } from '../../scripts/exercise-mandate.mjs';
import { PURCHASE_DEPLOYMENT } from '../deployments.mjs';
import { BINDING_PROOF, bindingSigningBytes, createBindingRequest } from '../registry-binding.mjs';

const address = (byte) => AccountAddress.toBase58(AccountAddress.fromBuffer(Buffer.alloc(32, byte)));
const agency = address(3);
const delegate = address(4);
const clock = Date.parse('2026-11-21T12:00:00Z');
const request = createBindingRequest({ tokenId: '42', owner: agency, delegate, nonce: '3' }, clock);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cleared-binding-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = randomBytes(32);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  const currentKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const signerPath = join(dir, 'delegate.json');
  await writeFile(signerPath, JSON.stringify({ network: 'testnet', address: delegate, signingKey: seed.toString('hex') }), { mode: 0o600 });
  const block = {};
  const credential = { threshold: 1, keys: { 0: { verifyKey: currentKey } } };
  const accountInfo = { accountAddress: AccountAddress.fromBase58(delegate), accountThreshold: 1,
    accountCredentials: { 0: { value: { contents: { credentialPublicKeys: credential } } } } };
  const calls = [];
  const options = {
    now: () => clock,
    async snapshot({ client, deployment }) {
      assert.equal(client, options.client);
      assert.equal(deployment, PURCHASE_DEPLOYMENT.id);
      calls.push('snapshot');
      return { block, blockTimeMs: clock - 1000 };
    },
    async readAuthority(tokenId, context) {
      assert.equal(tokenId, request.tokenId);
      assert.deepEqual(context, { block, client: options.client });
      calls.push('authority');
      return { status: 0, owner: agency, nonce: request.nonce, wallet: null };
    },
    client: { async getAccountInfo(account, readBlock) {
      assert.equal(AccountAddress.toBase58(account), delegate);
      assert.equal(readBlock, block);
      calls.push('credential');
      return accountInfo;
    } },
  };
  return { config: { agency, delegate, signerPath }, options, publicKey, credential, calls };
}

test('the local signer signs the exact typed binding after checking the same finalized registry and credential block', async (t) => {
  const { config, options, publicKey, calls } = await fixture(t);
  assert.equal(await readDelegateSignerAddress(config.signerPath), delegate);
  const proof = await signRegistryBindingRequest({ ...request, message: 'arbitrary input' }, config, options);
  assert.deepEqual(proof.request, request);
  assert.equal(proof.format, BINDING_PROOF);
  assert.match(proof.signature, /^[a-f0-9]{128}$/);
  assert.equal(verify(null, bindingSigningBytes(request, clock), publicKey, Buffer.from(proof.signature, 'hex')), true);
  assert.equal(verify(null, bindingSigningBytes({ ...request, nonce: '4' }, clock), publicKey, Buffer.from(proof.signature, 'hex')), false);
  assert.deepEqual(calls, ['snapshot', 'authority', 'credential']);
});

test('the local signer refuses different parties, stale authority and a changed delegate credential', async (t) => {
  const { config, options, credential, calls } = await fixture(t);
  const signBinding = (input = request, changes = {}) => signRegistryBindingRequest(input, config, { ...options, ...changes });
  for (const change of [{ owner: address(5) }, { delegate: address(5) }]) {
    await assert.rejects(signBinding({ ...request, ...change }), { code: 'BINDING_PARTIES_MISMATCH' });
  }
  await assert.rejects(signBinding({ message: 'not a binding' }), { code: 'INVALID_BINDING_REQUEST' });
  assert.deepEqual(calls, []);
  await assert.rejects(signBinding(request, { snapshot: async () => ({ blockTimeMs: clock - 120_001 }) }),
    { code: 'BINDING_REGISTRY_STALE' });
  for (const change of [{ owner: address(5) }, { nonce: '4' }, { status: 1 }]) {
    await assert.rejects(signBinding(request, { readAuthority: async () => ({ status: 0, owner: agency, nonce: '3', ...change }) }),
      { code: 'BINDING_REGISTRY_CHANGED' });
  }
  await assert.rejects(signBinding(request, { readAuthority: async () => ({ status: 0, owner: agency, nonce: '3', wallet: delegate }) }),
    { code: 'BINDING_ALREADY_CURRENT' });
  credential.keys[0].verifyKey = '00'.repeat(32);
  await assert.rejects(signBinding(), { code: 'BINDING_CREDENTIAL_MISMATCH' });
});
