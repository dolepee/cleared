import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AccountAddress, BlockHash, buildBasicAccountSigner, CcdAmount, ContractAddress, ModuleReference, Parameter,
  ReceiveName, ReturnValue, signMessage, TransactionHash,
} from '@concordium/web-sdk';
import { publishBrandRelease, readBrandPlacement, readBrandRelease } from '../../scripts/brand-release-store.mjs';
import { buildBrandPages } from '../../scripts/build-brand-pages.mjs';
import { createBrandReleaseServer } from '../../scripts/serve-brand-release.mjs';
import { encodeTerms, termsDigest } from '../../scripts/cleared-v2-codec.mjs';
import { reconcileFinishedRenewal } from '../brand-reconcile.mjs';
import { encodePurchaseCall } from '../buyer.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import { checkFinishedRelease } from '../check-finished-release.mjs';
import { PURCHASE_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';
import { prepareExistingRights, signExistingRights, signFinishedExtension, verifyFinishedExtension } from '../existing-rights.mjs';
import { verifyEvidence } from '../release-evidence.mjs';

const media = await readFile(new URL('../../demo/assets/v2-demo-creative.mp4', import.meta.url));
const account = (byte) => AccountAddress.fromBuffer(new Uint8Array(32).fill(byte));
const creator = account(7);
const principal = account(8);
const delegate = account(9);
const display = (address) => AccountAddress.toBase58(address);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
const now = ms('2026-11-22');
const originalPlacement = {
  licensee: 'Independent brand', channel: 'paid-social', territory: 'US', start: '2026-12-01', endExclusive: '2026-12-08',
};
const extension = { ...originalPlacement, start: originalPlacement.endExclusive, endExclusive: '2026-12-15' };
const agreementRef = 'Campaign terms and exact-cut extension';
const settlementBlock = BlockHash.fromHexString('ab'.repeat(32));
const genesisBlock = BlockHash.fromHexString(TESTNET_GENESIS);
const cardBytes = Buffer.from(JSON.stringify({ name: 'Fixture agency delegate' }));
const expectedAgent = { principal: display(principal), buyerTokenId: '23', cardSha256: digest(cardBytes) };

async function fixture(t, policy) {
  const root = await mkdtemp(join(tmpdir(), 'cleared-finished-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, 'brand');
  const file = join(root, 'finished.mp4');
  const evidence = join(root, 'permission.json');
  const card = join(root, 'agent-card.json');
  const setPolicy = (value) => writeFile(join(destination, 'destination.json'), JSON.stringify(value), { mode: 0o600 });
  const setEvidence = (value) => writeFile(evidence, JSON.stringify(value), { mode: 0o600 });
  await mkdir(destination, { mode: 0o700 });
  await Promise.all([writeFile(file, media), writeFile(card, cardBytes), setPolicy(policy)]);
  return { destination, file, evidence, card, root, setPolicy, setEvidence };
}

function signedPolicy(placement) {
  return { mode: 'finished-file', evidence: 'signed', placement, expected: { creator: display(creator), agreementRef } };
}

function signedTestNode() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const signer = buildBasicAccountSigner(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex'));
  const wallet = {
    getSelectedChain: async () => TESTNET_GENESIS,
    signMessage: (address, message) => signMessage(AccountAddress.fromBase58(address), message, signer),
  };
  const client = {
    getConsensusStatus: async () => ({ genesisBlock, lastFinalizedBlock: settlementBlock }),
    getBlockInfo: async (blockHash) => ({ finalized: true, blockHash, blockSlotTime: new Date(now) }),
    getAccountInfo: async (address) => {
      assert.ok(AccountAddress.equals(address, creator));
      return { accountAddress: creator, accountThreshold: 1, accountCredentials: {
        0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: key } } } } } },
      } };
    },
  };
  return {
    client,
    async approve(placement, bytes = media) {
      const terms = await prepareExistingRights({
        ...placement, creator: display(creator), agreementRef, file: new Blob([bytes]),
      });
      return signExistingRights({ wallet, terms }, { client });
    },
    async approveExtension(placement, purchaseTermsDigest) {
      const terms = await prepareExistingRights({
        ...placement, creator: display(creator), agreementRef, file: new Blob([media]),
      });
      return signFinishedExtension({ wallet, terms: { ...terms, purchaseTermsDigest } }, { client });
    },
  };
}

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function text(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function finalizedPurchase(placement, tx) {
  const { contract, moduleRef } = PURCHASE_DEPLOYMENT;
  const terms = {
    creator: display(creator), agentTokenId: '11', expectedWalletNonce: '2', assetHash: digest(media),
    licensee: digest(placement.licensee), channel: placement.channel, territory: placement.territory,
    runStart: ms(placement.start), runEnd: ms(placement.endExclusive),
  };
  const digestHex = termsDigest(terms);
  const ids = [5n, 9n];
  const paid = 650_000n;
  const holders = [principal, delegate].map((address) => AccountAddress.toBuffer(address));
  const buyerPin = [u64(expectedAgent.buyerTokenId), u64(3)];
  const data = new Map([
    ['cleared.getRegistry', [u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)]],
    ['cleared.getMandate', [...holders, encodeTerms(terms), u64(paid), u64(terms.runStart),
      Buffer.from([1]), u64(ids[1]), Buffer.from([0]), ...buyerPin]],
    ['cleared.getGrant', [u64(ids[1]), u64(ids[0]), ...holders, AccountAddress.toBuffer(creator),
      u64(terms.agentTokenId), u64(terms.expectedWalletNonce), Buffer.from(terms.licensee, 'hex'),
      Buffer.from(terms.assetHash, 'hex'), Buffer.from(digestHex, 'hex'), text(terms.channel), text(terms.territory),
      u64(terms.runStart), u64(terms.runEnd), u64(paid), u64(now), ...buyerPin]],
  ]);
  const summary = {
    hash: TransactionHash.fromHexString(tx), sender: delegate, type: 'accountTransaction', transactionType: 'update', cost: 1n,
    events: [
      { tag: 'Transferred', from: contract, to: creator, amount: CcdAmount.fromMicroCcd(paid) },
      { tag: 'Updated', address: contract, receiveName: ReceiveName.fromString('cleared.redeem'),
        instigator: { type: 'AddressAccount', address: delegate },
        message: Parameter.fromHexString(encodePurchaseCall('redeem', ids)) },
    ],
  };
  return { digestHex, client: {
    getConsensusStatus: async () => ({ genesisBlock, lastFinalizedTime: new Date(now) }),
    getBlockItemStatus: async (hash) => {
      assert.equal(TransactionHash.toHexString(hash), tx);
      return { status: 'finalized', outcome: { blockHash: settlementBlock, summary } };
    },
    getInstanceInfo: async () => ({ sourceModule: ModuleReference.fromHexString(moduleRef) }),
    invokeContract: async (request, block) => {
      assert.ok(ContractAddress.equals(request.contract, contract));
      assert.equal(block, settlementBlock);
      return { tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat(data.get(ReceiveName.toString(request.method)))) };
    },
  } };
}

// The badge service is external; these tests exercise the release verifier
// with a stub that reports the fixture's own badge as current.
const badgeOk = async () => ({ checked: true, valid: true, owner: display(principal) });

function verificationWith(client) {
  return {
    now: () => now,
    verify: (request, options) => verifyEvidence(request, { ...options, client }),
    verifyBadge: badgeOk,
  };
}

test('brand reconciles a finalized signed renewal by agency and exact scope without transaction or offer IDs', async () => {
  const tx = '91'.repeat(32);
  const purchase = finalizedPurchase(extension, tx);
  const issuer = signedTestNode();
  const approval = await issuer.approveExtension(extension, purchase.digestHex);
  const policy = { mode: 'finished-file', evidence: 'paid', placement: extension,
    expected: { creator: display(creator), agreementRef, termsDigest: purchase.digestHex, agent: expectedAgent } };
  const config = { config: policy, file: new Blob([media]), authorization: new Blob([JSON.stringify(approval)]), card: new Blob([cardBytes]) };
  const byScope = Buffer.concat([AccountAddress.toBuffer(principal), encodeTerms({
    creator: display(creator), agentTokenId: '0', expectedWalletNonce: '0', assetHash: digest(media),
    licensee: digest(extension.licensee), channel: extension.channel, territory: extension.territory,
    runStart: ms(extension.start), runEnd: ms(extension.endExclusive),
  })]);
  const ages = [-86_400_000, -60_000, -900, -500, -400, -300, -200, -100, 0, 0, 200, 400, 600, 800, 1000, 1200];
  const hashes = ages.map((_, index) => index === 0 ? genesisBlock : index === 8 ? settlementBlock
    : BlockHash.fromHexString(index.toString(16).padStart(2, '0').repeat(32)));
  const blocks = ages.map((age, index) => ({ finalized: true, blockHash: hashes[index],
    blockParent: hashes[index - 1] ?? genesisBlock, blockSlotTime: new Date(now + age), blockHeight: BigInt(index) }));
  let head = blocks[8];
  const success = (bytes) => ({ tag: 'success', returnValue: ReturnValue.fromBuffer(bytes) });
  let indexed = false;
  let open = false;
  let settlementLookups = 0;
  const client = {
    ...purchase.client,
    getConsensusStatus: async () => ({ ...await purchase.client.getConsensusStatus(), lastFinalizedBlock: head.blockHash }),
    getBlocksAtHeight: async (height) => [hashes[Number(height)]],
    getBlockInfo: async (hash) => hash ? blocks.find(({ blockHash }) => BlockHash.equals(hash, blockHash)) : head,
    getAccountInfo: issuer.client.getAccountInfo,
    async *getBlockTransactionEvents(block) {
      settlementLookups += 1;
      assert.equal(block, settlementBlock);
      const { outcome } = await purchase.client.getBlockItemStatus(TransactionHash.fromHexString(tx));
      yield outcome.summary;
    },
    async invokeContract(request, block) {
      const method = ReceiveName.toString(request.method);
      if (method === 'cleared.getMandateByPurchase') {
        assert.equal(block, head.blockHash);
        assert.deepEqual(Buffer.from(Parameter.toBuffer(request.parameter)), byScope);
        return success(indexed ? Buffer.concat([Buffer.of(1), u64(5)]) : Buffer.of(0));
      }
      if (method === 'CIS-8004.agentOf') {
        assert.ok(ContractAddress.equals(request.contract, TESTNET_REGISTRY));
        return success(Buffer.concat([Buffer.of(8), u64(expectedAgent.buyerTokenId), AccountAddress.toBuffer(principal),
          Buffer.of(1), text('https://example.com/agency.json'), Buffer.of(1), Buffer.from(expectedAgent.cardSha256, 'hex'),
          Buffer.of(0, 1), AccountAddress.toBuffer(delegate), Buffer.of(0)]));
      }
      if (method === 'CIS-8004.getAgentWalletNonce') return success(u64(3));
      assert.notEqual(method, 'cleared.getOffer');
      assert.ok(block === settlementBlock || block === head.blockHash);
      const result = await purchase.client.invokeContract(request, settlementBlock);
      if (method === 'cleared.getMandate' && open) {
        const bytes = ReturnValue.toBuffer(result.returnValue);
        return success(Buffer.concat([bytes.subarray(0, -26), Buffer.of(0), bytes.subarray(-17)]));
      }
      return result;
    },
  };

  const recover = (overrides = {}) => reconcileFinishedRenewal({ ...config, ...overrides }, { client, now, verifyBadge: badgeOk });
  await assert.rejects(recover({ authorization: undefined }), { code: 'MISSING_RELEASE_EVIDENCE' });
  await assert.rejects(recover(), { code: 'RENEWAL_NOT_SETTLED' });
  indexed = open = true;
  await assert.rejects(recover(), { code: 'RENEWAL_NOT_SETTLED' });
  assert.equal(settlementLookups, 0);
  open = false;
  await assert.rejects(recover({ config: { ...policy, expected: { ...policy.expected, termsDigest: 'ff'.repeat(32) } } }),
    { code: 'RENEWAL_MANDATE_MISMATCH' });
  await assert.rejects(recover({ card: new Blob(['{"name":"Different agent"}']) }), { code: 'AGENT_CARD_MISMATCH' });
  const corrupted = { ...approval, terms: { ...approval.terms, agreementRef: 'Another contract' } };
  await assert.rejects(recover({ authorization: new Blob([JSON.stringify(corrupted)]) }), { code: 'SCOPE_MISMATCH' });
  assert.equal((await recover()).tx, tx);
  // Recovery must also find the exact earlier block when several finalized
  // blocks report the grant's timestamp and historical cadence varies.
  head = blocks.at(-1);
  const result = await recover();
  assert.equal(result.tx, tx);
  assert.equal(result.outputSha256, digest(media));
  assert.deepEqual(result.placement, extension);
  assert.equal(result.verification.agent.cardSha256, expectedAgent.cardSha256);
  assert.equal(result.purchases[0].paidMicroCcd, '650000');
});

test('a new signed window releases the same finished file, while the old signature cannot extend it', async (t) => {
  const policy = signedPolicy(extension);
  const { destination, file, evidence, root, setPolicy, setEvidence } = await fixture(t, policy);
  const signed = signedTestNode();
  const options = verificationWith(signed.client);
  const request = { destination, file, evidence };
  await setEvidence(await signed.approve(originalPlacement));
  await assert.rejects(publishBrandRelease(request, options), { code: 'SCOPE_MISMATCH' });
  assert.deepEqual(await readdir(destination), ['destination.json']);

  const approval = await signed.approve(extension);
  await setEvidence(approval);
  const approved = await publishBrandRelease(request, options);
  assert.equal(approved.status, 'scheduled');
  assert.equal(approved.committed, true);
  assert.equal(approved.record.outputSha256, digest(media));
  assert.equal(approved.record.verification.creator, display(creator));
  const readBack = await readBrandRelease(destination, { now: ms(extension.start) });
  assert.equal(readBack.status, 'active');
  assert.deepEqual(readBack.bytes, media);
  assert.equal((await readBrandRelease(destination, { now: ms(extension.endExclusive) })).status, 'expired');

  const storedPath = join(destination, 'approved-release');
  const first = await readFile(storedPath);
  const replay = await publishBrandRelease(request, options);
  assert.equal(replay.committed, false);
  assert.deepEqual(replay.record, approved.record);

  const altered = join(root, 'substitution.mp4');
  const substituted = Buffer.from(media);
  substituted[substituted.length - 1] ^= 1;
  await writeFile(altered, substituted);
  await assert.rejects(publishBrandRelease({ ...request, file: altered }, options), { code: 'FILE_MISMATCH' });
  await setPolicy(signedPolicy({ ...extension, territory: 'EU' }));
  await assert.rejects(publishBrandRelease(request, options), { code: 'SCOPE_MISMATCH' });
  await setEvidence({ ...approval, terms: { ...approval.terms, territory: 'EU' } });
  await assert.rejects(publishBrandRelease(request, options), { code: 'INVALID_SIGNATURE' });
  assert.deepEqual(await readFile(storedPath), first);
  assert.equal((await readBrandRelease(destination)).record.placement.territory, 'US');
});

test('paid release requires a finalized exact-window grant for the unchanged cut', async (t) => {
  const oldTx = 'a1'.repeat(32);
  const newTx = 'a2'.repeat(32);
  const oldPurchase = finalizedPurchase(originalPlacement, oldTx);
  const newPurchase = finalizedPurchase(extension, newTx);
  const policy = { mode: 'finished-file', evidence: 'paid', placement: extension,
    expected: { creator: display(creator), agreementRef, termsDigest: newPurchase.digestHex, agent: expectedAgent } };
  const { destination, file, card, setPolicy } = await fixture(t, policy);
  const issuer = signedTestNode();
  const approval = await issuer.approveExtension(extension, newPurchase.digestHex);
  const authorization = new Blob([JSON.stringify(approval)]);
  const authority = { registry: '12802,0', principal: display(principal), delegate: display(delegate),
    buyerTokenId: expectedAgent.buyerTokenId, buyerWalletNonce: '3', cardSha256: expectedAgent.cardSha256 };
  const options = {
    ...verificationWith(newPurchase.client),
    verifyAuthorization: (input) => verifyFinishedExtension(input, { client: issuer.client }),
    verifyAuthority: async ({ grant, card: suppliedCard, expected }) => {
      assert.equal(grant.tx, newTx);
      assert.deepEqual(expected, expectedAgent);
      assert.deepEqual(Buffer.from(await suppliedCard.arrayBuffer()), cardBytes);
      return authority;
    },
  };
  await assert.rejects(publishBrandRelease({ destination, file, card, authorization, tx: oldTx }, {
    ...verificationWith(oldPurchase.client),
    verifyAuthority: async () => assert.fail('An earlier grant cannot reach the authority check.'),
  }), { code: 'SCOPE_MISMATCH' });
  assert.equal(await readBrandRelease(destination), null);
  const request = { destination, file, card, authorization, tx: newTx };
  const followingWeek = { ...extension, start: extension.endExclusive, endExclusive: '2026-12-22' };
  await setPolicy({ ...policy, placement: followingWeek });
  await assert.rejects(publishBrandRelease(request, options), { code: 'SCOPE_MISMATCH' });
  assert.equal(await readBrandRelease(destination), null);
  await setPolicy(policy);

  const unconditional = new Blob([JSON.stringify(await issuer.approve(extension))]);
  await assert.rejects(publishBrandRelease({ ...request, authorization: unconditional }, options), { code: 'INVALID_PROOF' });
  const wrongAgreement = new Blob([JSON.stringify({ ...approval, terms: { ...approval.terms, agreementRef: 'Different agreement' } })]);
  await assert.rejects(publishBrandRelease({ ...request, authorization: wrongAgreement }, options), { code: 'SCOPE_MISMATCH' });
  const recovered = { file: new Blob([media]), card: new Blob([cardBytes]), authorization, tx: newTx, config: policy,
    requested: { ...extension, creator: display(creator) } };
  const recoveryOptions = { ...options, now };
  await assert.rejects(checkFinishedRelease({ ...recovered, authorization: undefined }, recoveryOptions), { code: 'MISSING_RELEASE_EVIDENCE' });
  await assert.rejects(checkFinishedRelease({ ...recovered, requested: { ...recovered.requested, territory: 'EU' } }, recoveryOptions),
    { code: 'SCOPE_MISMATCH' });
  assert.deepEqual((await checkFinishedRelease(recovered, recoveryOptions)).placement, extension);
  const accepted = await publishBrandRelease(request, options);
  assert.equal(accepted.committed, true);
  assert.equal(accepted.record.verification.termsDigest, newPurchase.digestHex);
  assert.deepEqual(accepted.record.verification.agent, authority);
  assert.deepEqual((await readBrandRelease(destination)).bytes, media);
  assert.equal((await publishBrandRelease(request, options)).committed, false);

  const sameGrantNarrowerWindow = { ...policy, placement: { ...extension, endExclusive: '2026-12-14' } };
  await setPolicy(sameGrantNarrowerWindow);
  await assert.rejects(publishBrandRelease(request, options), { code: 'SCOPE_MISMATCH' });
  assert.deepEqual((await readBrandRelease(destination)).record, accepted.record);
});

async function getDelivery(server) {
  const response = {
    setHeader() {},
    writeHead(statusCode) { this.statusCode = statusCode; return this; },
    end(bytes) { this.bytes = bytes; },
  };
  await server.listeners('request')[0]({ url: '/campaign.mp4', method: 'GET', headers: { host: '127.0.0.1' } }, response);
  return response;
}

test('one paid adjacent window keeps the same delivery URL serving the original bytes through cutoff', async (t) => {
  const { destination, file, card, evidence, root, setPolicy, setEvidence } = await fixture(t, signedPolicy(originalPlacement));
  const baselineBundle = join(root, 'baseline');
  const extendedBundle = join(root, 'extended');
  const packageRelease = (output) => buildBrandPages({ destination, output, commit: 'cd'.repeat(20) });
  await assert.rejects(packageRelease(baselineBundle), { code: 'MISSING_APPROVAL' });
  assert.ok(!(await readdir(root)).includes('baseline'));
  const issuer = signedTestNode();
  await setEvidence(await issuer.approve(originalPlacement));
  await publishBrandRelease({ destination, file, evidence }, verificationWith(issuer.client));
  const baselineBuild = await packageRelease(baselineBundle);
  assert.equal(baselineBuild.release.tx, null);
  assert.equal(baselineBuild.clockMode, 'real-utc');
  const oldStore = join(destination, 'approved-release');
  const originalBytes = await readFile(oldStore);
  const cutoff = ms(originalPlacement.endExclusive);
  let clock = cutoff - 1;
  const server = createBrandReleaseServer({ destination, now: () => clock });
  const before = await getDelivery(server);
  assert.equal(before.statusCode, 200);
  assert.deepEqual(before.bytes, media);
  clock = cutoff;
  assert.equal((await getDelivery(server)).statusCode, 404);

  const tx = 'b2'.repeat(32);
  const purchase = finalizedPurchase(extension, tx);
  const authorization = new Blob([JSON.stringify(await issuer.approveExtension(extension, purchase.digestHex))]);
  const policy = { mode: 'finished-file', evidence: 'paid', placement: extension,
    expected: { creator: display(creator), agreementRef, termsDigest: purchase.digestHex, agent: expectedAgent } };
  await setPolicy(policy);
  const request = { destination, file, tx, card, authorization };
  const options = {
    ...verificationWith(purchase.client), now: () => clock,
    verifyAuthorization: (input) => verifyFinishedExtension(input, { client: issuer.client }),
    verifyAuthority: async () => ({ cardSha256: expectedAgent.cardSha256 }),
  };
  await assert.rejects(publishBrandRelease(request, options), { code: 'EXTENSION_TOO_LATE' });
  assert.equal((await getDelivery(server)).statusCode, 404);

  clock = cutoff - 1;
  await assert.rejects(publishBrandRelease(request, {
    ...options,
    verifyAuthority: async () => {
      throw Object.assign(new Error('Card mismatch'), { code: 'AGENT_CARD_MISMATCH' });
    },
  }), { code: 'AGENT_CARD_MISMATCH' });
  assert.deepEqual(await readdir(destination), ['approved-release', 'destination.json']);
  assert.equal((await getDelivery(server)).statusCode, 200);

  const [first, second] = await Promise.all([publishBrandRelease(request, options), publishBrandRelease(request, options)]);
  assert.equal(Number(first.committed) + Number(second.committed), 1);
  assert.deepEqual(await readFile(oldStore), originalBytes);
  assert.equal(first.record.placement.start, originalPlacement.start);
  assert.equal(first.record.placement.endExclusive, extension.endExclusive);
  assert.equal(first.record.extension.purchases[0].tx, tx);
  assert.equal((await getDelivery(server)).statusCode, 200);
  clock = cutoff;
  const after = await getDelivery(server);
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.bytes, media);
  assert.equal((await publishBrandRelease(request, options)).committed, false);
  clock = ms(extension.endExclusive);
  assert.equal((await getDelivery(server)).statusCode, 404);

  const nextBuild = await packageRelease(extendedBundle);
  assert.equal(nextBuild.release.tx, tx);
  assert.equal(nextBuild.release.sha256, baselineBuild.release.sha256);
  await assert.rejects(packageRelease(baselineBundle), { code: 'EEXIST' });
  t.mock.method(Date, 'now', () => clock);
  async function loadWorker(directory) {
    assert.deepEqual((await readdir(directory)).sort(), ['404.html', '_routes.json', '_worker.js']);
    const code = await readFile(join(directory, '_worker.js'));
    assert.ok(!code.includes(agreementRef) && !code.includes(display(creator)));
    const module = await import(`data:text/javascript;base64,${code.toString('base64')}`);
    return module.default;
  }
  const [baselineWorker, extendedWorker] = await Promise.all([loadWorker(baselineBundle), loadWorker(extendedBundle)]);
  const requestMedia = new Request('https://brand.invalid/campaign.mp4');
  clock = cutoff - 1;
  const oldFile = await baselineWorker.fetch(requestMedia);
  assert.equal(oldFile.status, 200);
  clock = cutoff;
  assert.equal((await baselineWorker.fetch(requestMedia)).status, 404);
  const extendedFile = await extendedWorker.fetch(requestMedia);
  assert.equal(extendedFile.status, 200);
  assert.equal(oldFile.headers.get('ETag'), extendedFile.headers.get('ETag'));
  assert.deepEqual(Buffer.from(await oldFile.arrayBuffer()), media);
  assert.deepEqual(Buffer.from(await extendedFile.arrayBuffer()), media);
  clock = ms(extension.endExclusive);
  assert.equal((await extendedWorker.fetch(requestMedia)).status, 404);
});

test('the brand can apply two independently purchased renewals to the same server under one preapproved policy', async (t) => {
  const nextWeek = { ...extension, start: extension.endExclusive, endExclusive: '2026-12-22' };
  const windows = [extension, nextWeek];
  const transactions = ['c1'.repeat(32), 'c2'.repeat(32)];
  const grants = transactions.map((tx, index) => finalizedPurchase(windows[index], tx));
  const policy = { ...signedPolicy(originalPlacement), renewalAgent: { ...expectedAgent, internalLabel: 'brand-only' },
    renewals: windows.map(({ endExclusive }, index) => ({ endExclusive, termsDigest: grants[index].digestHex })) };
  const { destination, file, evidence, card, root, setEvidence } = await fixture(t, policy);
  const issuer = signedTestNode();
  const policyFile = join(destination, 'destination.json');
  const originalPolicy = await readFile(policyFile);
  const before = await readBrandPlacement(destination);
  assert.equal(before.evidence, 'signed');
  assert.equal(before.paidPolicy, undefined);
  assert.deepEqual(before.renewal, { complete: false, approved: 0, total: 2 });

  let clock = now;
  const server = createBrandReleaseServer({ destination, now: () => clock });
  const cutoff = ms(originalPlacement.endExclusive);
  const nextCutoff = ms(extension.endExclusive);
  const options = grants.map(({ client }) => ({
    ...verificationWith(client), now: () => clock,
    verifyAuthorization: (input) => verifyFinishedExtension(input, { client: issuer.client }),
    verifyAuthority: async ({ grant, expected }) => {
      assert.equal(grant.principal, expectedAgent.principal);
      assert.deepEqual(expected, expectedAgent);
      return { ...expectedAgent, delegate: display(delegate) };
    },
  }));
  const requests = await Promise.all(windows.map(async (placement, index) => ({
    destination, file, card, tx: transactions[index], policyVersion: before.version,
    authorization: new Blob([JSON.stringify(await issuer.approveExtension(placement, grants[index].digestHex))]),
  })));
  await assert.rejects(publishBrandRelease(requests[0], options[0]), { code: 'MISSING_APPROVAL' });
  await setEvidence(await issuer.approve(originalPlacement));
  await publishBrandRelease({ destination, file, evidence, policyVersion: before.version }, verificationWith(issuer.client));
  const storedFile = join(destination, 'approved-release');
  const baseline = await readFile(storedFile);
  const first = await readBrandPlacement(destination);
  assert.equal(first.evidence, 'paid');
  assert.equal(first.version, before.version);
  assert.deepEqual(first.placement, extension);
  assert.deepEqual(first.paidPolicy, {
    mode: 'finished-file', evidence: 'paid', placement: extension,
    expected: { creator: display(creator), agreementRef, termsDigest: grants[0].digestHex, agent: expectedAgent },
  });

  await assert.rejects(publishBrandRelease(requests[1], options[1]), { code: 'SCOPE_MISMATCH' });
  const wrongTerritory = new Blob([JSON.stringify(await issuer.approveExtension({ ...extension, territory: 'EU' }, grants[0].digestHex))]);
  await assert.rejects(publishBrandRelease({ ...requests[0], authorization: wrongTerritory }, options[0]), { code: 'SCOPE_MISMATCH' });
  assert.deepEqual((await readdir(destination)).sort(), ['approved-release', 'destination.json']);
  clock = cutoff;
  assert.equal((await getDelivery(server)).statusCode, 404);
  await assert.rejects(publishBrandRelease(requests[0], options[0]), { code: 'EXTENSION_TOO_LATE' });

  clock = cutoff - 1;
  assert.deepEqual((await getDelivery(server)).bytes, media);
  const outcomes = await Promise.all([publishBrandRelease(requests[0], options[0]), publishBrandRelease(requests[0], options[0])]);
  assert.equal(outcomes.filter(({ committed }) => committed).length, 1);
  const second = await readBrandPlacement(destination);
  assert.deepEqual(second.placement, nextWeek);
  assert.deepEqual(second.paidPolicy.placement, nextWeek);
  assert.equal(second.paidPolicy.expected.termsDigest, grants[1].digestHex);
  clock = cutoff;
  assert.deepEqual((await getDelivery(server)).bytes, media);

  const altered = join(root, 'altered.mp4');
  const substitute = Buffer.from(media);
  substitute[substitute.length - 1] ^= 1;
  await writeFile(altered, substitute);
  await assert.rejects(publishBrandRelease({ ...requests[1], file: altered }, options[1]), { code: 'FILE_MISMATCH' });
  const firstRecord = await readFile(join(destination, 'approved-extension'));
  clock = nextCutoff;
  assert.equal((await getDelivery(server)).statusCode, 404);
  clock = nextCutoff - 1;
  const renewed = await publishBrandRelease(requests[1], options[1]);
  assert.equal(renewed.committed, true);
  clock = nextCutoff;
  assert.deepEqual((await getDelivery(server)).bytes, media);
  const replay = await publishBrandRelease(requests[0], options[0]);
  assert.equal(replay.committed, false);
  assert.equal(replay.appliedExtension.purchases[0].tx, transactions[0]);
  assert.deepEqual(renewed.record, replay.record);
  assert.deepEqual(replay.record.purchases.map(({ tx }) => tx), transactions);
  const complete = await readBrandPlacement(destination);
  assert.deepEqual(complete.renewal, { complete: true, approved: 2, total: 2 });
  assert.equal(complete.paidPolicy, undefined);
  await assert.rejects(publishBrandRelease({ ...requests[1], tx: 'c3'.repeat(32) }, options[1]), { code: 'NO_PREAPPROVED_RENEWAL' });
  assert.deepEqual(await readFile(policyFile), originalPolicy);
  assert.deepEqual(await readFile(storedFile), baseline);
  assert.deepEqual(await readFile(join(destination, 'approved-extension')), firstRecord);
  clock = ms(nextWeek.endExclusive);
  assert.equal((await getDelivery(server)).statusCode, 404);
});

test('Pages packaging refuses a verified cut beyond the embedded runtime memory budget', async (t) => {
  const { destination, file, evidence, root, setEvidence } = await fixture(t, signedPolicy(originalPlacement));
  const issuer = signedTestNode();
  const oversized = Buffer.alloc(16 * 1024 * 1024 + 1);
  await writeFile(file, oversized);
  await setEvidence(await issuer.approve(originalPlacement, oversized));
  await publishBrandRelease({ destination, file, evidence }, verificationWith(issuer.client));
  await assert.rejects(buildBrandPages({
    destination, output: join(root, 'pages'), commit: 'cd'.repeat(20),
  }), { code: 'PAGES_SIZE_LIMIT' });
  assert.ok(!(await readdir(root)).includes('pages'));
});
