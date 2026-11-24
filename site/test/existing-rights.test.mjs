import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { AccountAddress, BlockHash, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { unzipSync } from 'fflate';
import { buildTerms, validateBrief } from '../buyer.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import {
  EXISTING_RIGHTS_FORMAT, prepareExistingRights, signExistingRights, signFinishedExtension, verifyExistingRights as verifySignedApproval,
} from '../existing-rights.mjs';
import { checkFinishedPurchase } from '../finished-purchase.mjs';
import { parseEvidenceAttachment, verifyEvidence } from '../release-evidence.mjs';
import { packageAssembly, packageRelease } from '../release-package.mjs';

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
const now = Date.parse('2026-11-20T00:00:00Z');
const verifyExistingRights = (input, options) => verifySignedApproval(input, { now, ...options });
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
  observedBlock = block, accountThreshold = 1, credentialThreshold = 1, blockTimeMs = now } = {}) {
  return {
    getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(genesis), lastFinalizedBlock: block }),
    getBlockInfo: async (reference) => {
      assert.equal(BlockHash.toHexString(reference), BlockHash.toHexString(block));
      return { finalized, blockHash: observedBlock, blockSlotTime: new Date(blockTimeMs) };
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
      assert.match(message, /^Ad SHA-256: [0-9a-f]{64}$/m);
      return signMessage(AccountAddress.fromBase58(address), message, signer);
    },
  };
}

async function sign() {
  const terms = await prepareExistingRights(scope);
  return signExistingRights({ wallet: wallet(), terms }, { client: nodeClient() });
}

test('finished purchases verify the signed, exact extension before escrow and at the same exclusive cutoff as release', async () => {
  const { file, creator, agreementRef, ...placement } = scope;
  const original = await prepareExistingRights(scope);
  const terms = await buildTerms(await validateBrief(original), '123', '7');
  const approval = await signFinishedExtension({ wallet: wallet(), terms: { ...original, purchaseTermsDigest: terms.termsDigest } },
    { client: nodeClient() });
  const tampered = structuredClone(approval);
  tampered.signature[0][0] = `${tampered.signature[0][0][0] === '0' ? '1' : '0'}${tampered.signature[0][0].slice(1)}`;
  const start = Date.parse(`${scope.start}T00:00:00Z`);
  const input = { file, terms, placement, expected: { creator, agreementRef }, redeemBy: String(start),
    authorization: new Blob([JSON.stringify(approval)]) };
  const verified = await checkFinishedPurchase(input, { client: nodeClient(), now });
  assert.equal(verified.assetHash, original.assetHash);
  assert.equal(verified.purchaseTermsDigest, terms.termsDigest);
  assert.equal(verified.blockHash, BlockHash.toHexString(block));
  for (const [changes, code] of [
    [{ authorization: undefined }, 'MISSING_RELEASE_EVIDENCE'],
    [{ authorization: tampered }, 'INVALID_SIGNATURE'],
    [{ file: new Blob(['replaced ad']) }, 'FILE_MISMATCH'],
    [{ placement: { ...placement, territory: 'EU' } }, 'SCOPE_MISMATCH'],
    [{ terms: { ...terms, termsDigest: '12'.repeat(32) } }, 'SCOPE_MISMATCH'],
    [{ expected: { creator, agreementRef: 'Different agreement' } }, 'SCOPE_MISMATCH'],
    [{ redeemBy: start + 1 }, 'EXTENSION_DEADLINE_AFTER_START'],
    [{ redeemBy: now }, 'EXTENSION_TOO_LATE'],
  ]) await assert.rejects(checkFinishedPurchase({ ...input, ...changes }, { client: nodeClient(), now }), { code });
  await assert.rejects(checkFinishedPurchase(input, { client: nodeClient({ credentials: rotated }), now }),
    { code: 'INVALID_SIGNATURE' });
  await assert.rejects(checkFinishedPurchase(input, { client: nodeClient({ blockTimeMs: start }), now }),
    { code: 'EXTENSION_TOO_LATE' });
});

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

test('rejects an empty or non-object evidence attachment and treats only omission as no evidence', async () => {
  for (const content of ['', 'null', 'false', '42', '"text"', '[]', '{']) {
    await assert.rejects(parseEvidenceAttachment(new Blob([content])), { code: 'INVALID_PROOF' });
  }
  await assert.rejects(verifyEvidence({ ...scope, evidence: null }, { now }), { code: 'INVALID_PROOF' });
  await assert.rejects(verifyEvidence({ ...scope, evidence: await sign(), tx: 'ab'.repeat(32) }, { now }), { code: 'INVALID_PROOF' });
  assert.equal(await parseEvidenceAttachment(undefined), undefined);
  assert.equal(await verifyEvidence(scope, { now }), null);
});

test('accepts a scheduled signed approval and refuses current release at the exclusive deadline', async () => {
  const evidence = await sign();
  const client = nodeClient();
  const end = Date.parse(`${scope.endExclusive}T00:00:00Z`);
  const proof = await verifyExistingRights({ ...scope, evidence }, { client, now: end - 1 });
  assert.equal(proof.blockTimeMs, now);
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client, now: end }), { code: 'EXPIRED' });
  await assert.rejects(verifyExistingRights({ ...scope, evidence }, { client, mode: 'historical', now: end }), { code: 'HISTORICAL_UNAVAILABLE' });
});

test('uses the same canonical text for a browser or CLI intended campaign', async () => {
  const accented = { ...scope, licensee: 'Piné Creative' };
  const terms = await prepareExistingRights(accented);
  const evidence = await signExistingRights({ wallet: wallet(), terms }, { client: nodeClient() });
  const verified = await verifyEvidence({ ...accented, licensee: '  Pine\u0301 Creative ', evidence }, { client: nodeClient(), now });
  assert.equal(verified.proof.licensee, accented.licensee);
});

test('packs exactly the rechecked media and refuses a changed file or creator key at download', async () => {
  const evidence = await sign();
  const client = nodeClient();
  const result = await verifyEvidence({ ...scope, evidence }, { client, now });
  const release = { ...result, file: scope.file, scope };
  const zip = await packageRelease(release, { client, now });
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  const packed = JSON.parse(new TextDecoder().decode(files['cleared-rights.json']));
  assert.deepEqual(files['campaign.mp4'], new Uint8Array(await scope.file.arrayBuffer()));
  assert.equal(packed.provenance.blockHash, BlockHash.toHexString(block));
  assert.equal(packed.provenance.blockTimeMs, now);
  assert.equal((await verifyEvidence({ ...scope, evidence: packed }, { client, now })).proof.assetHash, packed.assetHash);
  const { provenance, ...withoutProvenance } = packed;
  const { blockHash, ...withoutBlock } = provenance;
  for (const mode of ['release', 'historical']) {
    for (const invalid of [withoutProvenance, { ...packed, provenance: withoutBlock }, { ...packed, provenance: { ...provenance, blockHash: '' } }]) {
      await assert.rejects(verifyEvidence({ ...scope, evidence: invalid }, { client, now, mode }), { code: 'INVALID_PROOF' });
    }
  }
  assert.equal((await verifyEvidence({ ...scope, evidence }, { client, now })).proof.blockHash, blockHash);
  const relabelled = { ...packed, scope: { ...packed.scope, territory: 'US' } };
  await assert.rejects(verifyEvidence({ ...scope, evidence: relabelled }, { client, now }), { code: 'INVALID_PROOF' });
  await assert.rejects(packageRelease(release, { client: nodeClient({ credentials: rotated }), now }), { code: 'INVALID_SIGNATURE' });

  const different = { arrayBuffer: async () => new Blob(['changed at download']).arrayBuffer() };
  await assert.rejects(packageRelease({ ...release, file: different }, { client, now }), { code: 'FILE_MISMATCH' });
  await assert.rejects(packageAssembly(different, { outputSha256: result.proof.assetHash }), { code: 'FILE_MISMATCH' });
});

test('a signed packet verifies its recorded snapshot separately from the latest credential block', async () => {
  const evidence = await sign();
  const client = nodeClient();
  const result = await verifyEvidence({ ...scope, evidence }, { client, now });
  const zip = await packageRelease({ ...result, file: scope.file, scope }, { client, now });
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  const packet = JSON.parse(new TextDecoder().decode(files['cleared-rights.json']));
  const latest = BlockHash.fromHexString('ef'.repeat(32));
  const currentNode = {
    ...client,
    getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: latest }),
    getBlockInfo: async (ref) => {
      const current = BlockHash.toHexString(ref) === BlockHash.toHexString(latest);
      return { finalized: true, blockHash: ref, blockSlotTime: new Date(current ? now + 60_000 : now) };
    },
    getAccountInfo: async (address) => client.getAccountInfo(address, block),
  };
  const checked = await verifyEvidence({ ...scope, evidence: packet }, { client: currentNode, now });
  assert.equal(checked.proof.blockHash, BlockHash.toHexString(latest));
  const relabelled = { ...packet, provenance: { ...packet.provenance, blockTimeMs: now - 1 } };
  await assert.rejects(verifyEvidence({ ...scope, evidence: relabelled }, { client: currentNode, now }), { code: 'INVALID_PROOF' });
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
