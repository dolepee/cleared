import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { AccountAddress, BlockHash, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { TESTNET_GENESIS } from '../chain.mjs';
import {
  EXISTING_RIGHTS_FORMAT, prepareExistingRights, signExistingRights, verifyExistingRights,
} from '../existing-rights.mjs';

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex');
  return {
    signer: buildBasicAccountSigner(seed),
    verifyKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
  };
}

const original = keys();
const rotated = keys();
const accountAddress = AccountAddress.fromBuffer(new Uint8Array(32).fill(7));
const creator = AccountAddress.toBase58(accountAddress);
const otherCreator = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(9)));
const block = BlockHash.fromHexString('be'.repeat(32));
const scope = {
  file: new Blob(['the bytes of the final ad'], { type: 'video/mp4' }),
  creator,
  licensee: 'Pine Creative Agency',
  channel: 'organic-social',
  territory: 'UK',
  start: '2026-11-21',
  endExclusive: '2026-12-21',
  agreementRef: 'Production agreement 24-B §7',
};

function nodeClient({ credentials = original, finalized = true, genesis = TESTNET_GENESIS,
  observedBlock = block, accountThreshold = 1, credentialThreshold = 1 } = {}) {
  return {
    getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(genesis), lastFinalizedBlock: block }),
    getBlockInfo: async (reference) => {
      assert.equal(reference, block);
      return { finalized, blockHash: observedBlock };
    },
    getAccountInfo: async (address, reference) => {
      assert.equal(AccountAddress.toBase58(address), creator);
      assert.equal(reference, block);
      return {
        accountAddress,
        accountThreshold,
        accountCredentials: { 0: { value: { contents: {
          credentialPublicKeys: { threshold: credentialThreshold, keys: { 0: { verifyKey: credentials.verifyKey } } },
        } } } },
      };
    },
  };
}

function wallet(signer = original.signer, chain = TESTNET_GENESIS) {
  return {
    getSelectedChain: async () => chain,
    signMessage: async (address, message) => {
      assert.equal(address, creator);
      assert.match(message, /Agreement reference: Production agreement 24-B §7/);
      assert.match(message, /Ad SHA-256: [0-9a-f]{64}$/);
      return signMessage(AccountAddress.fromBase58(address), message, signer);
    },
  };
}

async function sign() {
  const terms = await prepareExistingRights(scope);
  return signExistingRights({ wallet: wallet(), terms }, { client: nodeClient() });
}

test('signs exact ad and scope using the SDK account-message format, then checks finalized keys', async () => {
  const evidence = JSON.parse(JSON.stringify(await sign()));
  assert.equal(evidence.format, EXISTING_RIGHTS_FORMAT);
  const verdict = await verifyExistingRights({ ...scope, evidence, start: '2026-12-01' }, { client: nodeClient() });
  assert.equal(verdict.assetHash, evidence.terms.assetHash);
  assert.equal(verdict.agreementRef, scope.agreementRef);
  assert.equal(verdict.blockHash, BlockHash.toHexString(block));
});

test('blocks a different asset or campaign, including an altered agreement reference', async () => {
  const evidence = await sign();
  const cases = [
    [{ file: new Blob(['a slightly different edit']) }, 'FILE_MISMATCH'],
    [{ creator: otherCreator }, 'SCOPE_MISMATCH'],
    [{ licensee: 'Another agency' }, 'SCOPE_MISMATCH'],
    [{ channel: 'paid-social' }, 'SCOPE_MISMATCH'],
    [{ territory: 'EU' }, 'SCOPE_MISMATCH'],
    [{ endExclusive: '2026-12-22' }, 'SCOPE_MISMATCH'],
    [{ agreementRef: 'Different agreement' }, 'SCOPE_MISMATCH'],
  ];
  for (const [changes, code] of cases) {
    await assert.rejects(verifyExistingRights({ ...scope, evidence, ...changes }, { client: nodeClient() }), { code });
  }
  const forged = { ...evidence, terms: { ...evidence.terms, territory: 'EU' } };
  await assert.rejects(verifyExistingRights({ ...scope, territory: 'EU', evidence: forged }, { client: nodeClient() }),
    { code: 'INVALID_SIGNATURE' });
});

test('a replacement between 100 and 128 MiB reaches the authenticated file mismatch', async () => {
  const evidence = await sign();
  const replacement = Object.defineProperty(new Blob(['a replaced ad']), 'size', { value: 101 * 1024 * 1024 });
  await assert.rejects(verifyExistingRights({ ...scope, file: replacement, evidence }, { client: nodeClient() }),
    { code: 'FILE_MISMATCH' });
  const tooLarge = Object.defineProperty(new Blob(['a replaced ad']), 'size', { value: 129 * 1024 * 1024 });
  await assert.rejects(verifyExistingRights({ ...scope, file: tooLarge, evidence }, { client: nodeClient() }),
    { code: 'INVALID_INPUT' });
});

test('fails closed after creator key rotation or when chain credentials are unavailable', async () => {
  const evidence = await sign();
  const rotatedKeys = nodeClient({ credentials: rotated });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: rotatedKeys }), { code: 'INVALID_SIGNATURE' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: nodeClient({ finalized: false }) }),
    { code: 'NOT_FINALIZED' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: nodeClient({
    observedBlock: BlockHash.fromHexString('bc'.repeat(32)),
  }) }), { code: 'NOT_FINALIZED' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: nodeClient({ genesis: 'aa'.repeat(32) }) }),
    { code: 'WRONG_NETWORK' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: {
    ...nodeClient(), getAccountInfo: async () => { throw new Error('network unavailable'); },
  } }), { code: 'CHAIN_UNAVAILABLE' });
});

test('rejects numeric key aliases before the SDK can double count signatures', async () => {
  const evidence = await sign();
  const signature = evidence.signature[0][0];
  const duplicateCredential = { ...evidence, signature: { 0: { 0: signature }, '00': { 0: signature } } };
  const duplicateKey = { ...evidence, signature: { 0: { 0: signature, '00': signature } } };
  await assert.rejects(verifyExistingRights({ ...scope, evidence: duplicateCredential }, {
    client: nodeClient({ accountThreshold: 2 }),
  }), { code: 'INVALID_PROOF' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence: duplicateKey }, {
    client: nodeClient({ credentialThreshold: 2 }),
  }), { code: 'INVALID_PROOF' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: nodeClient({ accountThreshold: 2 }) }),
    { code: 'INVALID_SIGNATURE' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client: nodeClient({ accountThreshold: 0 }) }),
    { code: 'INVALID_PROOF' });
});

test('does not sign from a mainnet wallet or permit ambiguous fields in the signed message', async () => {
  const terms = await prepareExistingRights(scope);
  await assert.rejects(signExistingRights({ wallet: wallet(original.signer, 'wrong-chain'), terms }, { client: nodeClient() }),
    { code: 'WRONG_NETWORK' });
  await assert.rejects(prepareExistingRights({ ...scope, agreementRef: 'Agreement\nTerritory: Worldwide' }),
    { code: 'INVALID_INPUT' });
  await assert.rejects(prepareExistingRights({ ...scope, start: '2026-02-30' }), { code: 'INVALID_INPUT' });
});
