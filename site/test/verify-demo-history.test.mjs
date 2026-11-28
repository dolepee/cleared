import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { AccountAddress, BlockHash, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { TESTNET_GENESIS } from '../chain.mjs';
import { checkFinishedRelease } from '../check-finished-release.mjs';
import { prepareExistingRights, signFinishedExtension, verifyFinishedExtension } from '../existing-rights.mjs';
import { PAID_EVIDENCE } from '../release-evidence.mjs';
import { runFinishedMandate } from '../../scripts/exercise-finished-mandate.mjs';

function signingKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    signer: buildBasicAccountSigner(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex')),
    verifyKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
  };
}

test('historical finished-release verification uses the purchase block after the creator rotates keys', async (t) => {
  const original = signingKeys();
  const rotated = signingKeys();
  const address = AccountAddress.fromBuffer(new Uint8Array(32).fill(7));
  const creator = AccountAddress.toBase58(address);
  const purchaseBlock = BlockHash.fromHexString('ab'.repeat(32));
  const currentBlock = BlockHash.fromHexString('cd'.repeat(32));
  let latest = purchaseBlock;
  const reads = [];
  const client = {
    async getConsensusStatus() {
      return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: latest };
    },
    async getBlockInfo(block) {
      return { finalized: true, blockHash: block, blockSlotTime: new Date('2026-11-28T00:00:00Z') };
    },
    async getAccountInfo(account, block) {
      assert.equal(AccountAddress.toBase58(account), creator);
      const hash = BlockHash.toHexString(block);
      reads.push(hash);
      const key = hash === BlockHash.toHexString(purchaseBlock) ? original : rotated;
      return { accountAddress: address, accountThreshold: 1,
        accountCredentials: { 0: { value: { contents: {
          credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: key.verifyKey } } },
        } } } } };
    },
  };
  const file = new Blob(['historical approved ad'], { type: 'video/mp4' });
  const scope = { creator, licensee: 'Recorded brand', channel: 'paid-social', territory: 'US',
    start: '2026-12-14', endExclusive: '2026-12-21', agreementRef: 'Recorded agreement' };
  const terms = await prepareExistingRights({ ...scope, file });
  const termsDigest = 'ef'.repeat(32);
  const approval = await signFinishedExtension({ terms: { ...terms, purchaseTermsDigest: termsDigest }, wallet: {
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: async (account, message) => signMessage(AccountAddress.fromBase58(account), message, original.signer),
  } }, { client });

  latest = currentBlock;
  reads.length = 0;
  const proof = { creator, assetHash: terms.assetHash, termsDigest, blockHash: BlockHash.toHexString(purchaseBlock),
    runStartMs: String(Date.parse('2026-12-14T00:00:00Z')), runEndMs: String(Date.parse('2026-12-21T00:00:00Z')),
    grantedAtMs: String(Date.parse('2026-11-27T00:00:00Z')), latestFinalizedTimeMs: Date.parse('2026-11-28T00:00:00Z'),
    tx: '12'.repeat(32), paidMicroCcd: '650000' };
  const { agreementRef, creator: expectedCreator, ...placement } = scope;
  const input = { file, tx: proof.tx, card: new Blob(['pinned agent card']),
    authorization: new Blob([JSON.stringify(approval)]),
    config: { evidence: 'paid', placement, expected: { creator: expectedCreator, agreementRef, termsDigest, agent: {} } } };
  const options = {
    verify: async () => ({ evidence: PAID_EVIDENCE, proof }),
    verifyAuthority: async () => ({ buyerTokenId: '123' }),
    verifyAuthorization: (input, options) => verifyFinishedExtension(input, { ...options, client }),
  };
  const historical = await checkFinishedRelease(input, { ...options, mode: 'historical' });
  assert.equal(historical.issuerBlock, proof.blockHash);
  assert.deepEqual(reads, [proof.blockHash]);

  reads.length = 0;
  await assert.rejects(checkFinishedRelease(input, options), { code: 'INVALID_SIGNATURE' });
  assert.deepEqual(reads, [BlockHash.toHexString(currentBlock)]);

  reads.length = 0;
  await assert.rejects(checkFinishedRelease(input, { ...options, mode: 'historical',
    verify: async () => ({ evidence: PAID_EVIDENCE, proof: { ...proof, blockHash: undefined } }),
  }), { code: 'INVALID_PROOF' });
  assert.deepEqual(reads, []);

  await assert.rejects(verifyFinishedExtension({ approval, scope,
    purchase: { ...proof, creator: AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(8))) },
  }, { client, mode: 'historical' }), { code: 'SCOPE_MISMATCH' });

  await t.test('already-redeemed runner recovery forwards historical mode to its authorization callback', async () => {
    reads.length = 0;
    const job = { format: 'cleared.finished-purchase/1', policy: { mode: 'finished-file', ...input.config },
      authorization: approval, cardBase64: Buffer.from(await input.card.arrayBuffer()).toString('base64'),
      maxRedemptionFeeMicroCcd: '50000000' };
    const outcome = await runFinishedMandate({ job, file, mandate: '19' }, {
      client,
      journal: { read: async () => null },
      ops: {
        selectedChain: async () => TESTNET_GENESIS,
        read: async () => ({ record: { redeemedOffer: '31' }, snapshot: {} }),
        recoverGrant: async () => ({ offerId: '31', tx: proof.tx, blockHash: proof.blockHash, feeMicroCcd: '0' }),
      },
      checkRelease: (input, options) => {
        assert.equal(options.mode, 'historical');
        return checkFinishedRelease(input, { ...options,
          verify: async () => ({ evidence: PAID_EVIDENCE, proof }),
          verifyAuthority: async () => ({ buyerTokenId: '123' }),
        });
      },
    });
    assert.equal(outcome.status, 'already_redeemed');
    assert.equal(outcome.releaseVerified, true);
    assert.equal(outcome.outputSha256, proof.assetHash);
    assert.deepEqual(reads, [proof.blockHash]);
  });
});
