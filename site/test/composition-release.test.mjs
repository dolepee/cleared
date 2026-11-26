import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  AccountAddress, BlockHash, CcdAmount, ModuleReference, Parameter, ReceiveName, ReturnValue, TransactionHash,
  buildBasicAccountSigner, signMessage,
} from '@concordium/web-sdk';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { buildTerms, validateBrief } from '../buyer.mjs';
import { createCampaignProject, hashCampaignFile, planCampaignRevision, readCampaignProject, reviseCampaignProject } from '../campaign-revisions.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import { createCompositionPacket, verifyCompositionRelease } from '../composition-release.mjs';
import { PURCHASE_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';
import {
  COMPONENT_RIGHTS_FORMAT, PAID_COMPONENT_RIGHTS_FORMAT,
  prepareComponentRights, prepareExistingRights, signComponentRights, signExistingRights,
} from '../existing-rights.mjs';
import { renderCut } from '../render-cut.mjs';
import {
  MAX_COMPOSITION_PACKAGE_BYTES, openCompositionPackage, packageCompositionHandoff, packageCompositionRelease,
} from '../release-package.mjs';

const now = Date.parse('2026-11-20T00:00:00Z');
const blockHash = BlockHash.fromHexString('be'.repeat(32));
const placement = { licensee: 'Pine Creative Agency', channel: 'paid-social', territory: 'UK', start: '2026-12-01', endExclusive: '2026-12-21' };
const video = new Blob([await readFile(new URL('../../demo/assets/v2-demo-creative.mp4', import.meta.url))]);
const audio = new Blob([await readFile(new URL('../assets/release-sample.mp4', import.meta.url))]);
const { file, recipe } = await renderCut({ video, audio });

function creator(value, agreementRef) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex');
  const signer = buildBasicAccountSigner(seed);
  const verifyKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const accountAddress = AccountAddress.fromBuffer(new Uint8Array(32).fill(value));
  const creator = AccountAddress.toBase58(accountAddress);
  return {
    authority: { creator, agreementRef },
    wallet: {
      getSelectedChain: async () => TESTNET_GENESIS,
      signMessage: async (account, message) => {
        assert.equal(account, creator);
        return signMessage(accountAddress, message, signer);
      },
    },
    credentials: {
      accountAddress, accountThreshold: 1,
      accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } } } } } },
    },
  };
}

const creators = { video: creator(7, 'Picture agreement §4'), audio: creator(8, 'Music agreement §2') };
const expected = { video: creators.video.authority, audio: creators.audio.authority };
const client = {
  getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: blockHash }),
  getBlockInfo: async () => ({ finalized: true, blockHash, blockSlotTime: new Date(now) }),
  getAccountInfo: async (account) => {
    const issuer = Object.values(creators).find(({ authority }) => authority.creator === AccountAddress.toBase58(account));
    assert(issuer);
    return issuer.credentials;
  },
};

const approvals = Object.fromEntries(await Promise.all(Object.entries({ video, audio }).map(async ([role, source]) => {
  const terms = await prepareComponentRights({ file: source, role, scope: { ...placement, ...expected[role] } });
  return [role, await signComponentRights({ wallet: creators[role].wallet, terms }, { client })];
})));
const packet = createCompositionPacket({ recipe, approvals });
const input = { packet, file, video, audio, placement, expected };
const check = (changes, options) => verifyCompositionRelease({ ...input, ...changes }, { client, now, ...options });

const purchaseTx = '42'.repeat(32);
const offerBrief = await validateBrief({ ...placement, ...expected.audio, assetHash: recipe.audioSha256 });
const offerTerms = await buildTerms(offerBrief, 19n, 7n);
const conditionalTerms = await prepareComponentRights({
  file: audio, role: 'audio', scope: { ...placement, ...expected.audio }, purchaseTermsDigest: offerTerms.termsDigest,
});
const conditionalApproval = await signComponentRights({ wallet: creators.audio.wallet, terms: conditionalTerms }, { client });
const conditionalApprovals = { ...approvals, audio: conditionalApproval };
const unpaid = createCompositionPacket({ recipe, approvals: conditionalApprovals });
const paid = createCompositionPacket({ recipe, approvals: conditionalApprovals, purchases: { audio: purchaseTx } });

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function text(value) {
  const bytes = Buffer.from(value);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function purchaseClient({ terms = offerTerms, grantedAt = now - 10_000, status = 'finalized' } = {}) {
  const { contract, moduleRef } = PURCHASE_DEPLOYMENT;
  const creator = AccountAddress.fromBase58(terms.creator);
  const principal = AccountAddress.fromBuffer(Buffer.alloc(32, 9));
  const agent = AccountAddress.fromBuffer(Buffer.alloc(32, 10));
  const buyerPin = [u64(15), u64(1)];
  const money = 1_000_000n;
  const scopeBytes = [text(terms.channel), text(terms.territory), u64(terms.runStart), u64(terms.runEnd)];
  const sellerBytes = [AccountAddress.toBuffer(creator), u64(terms.agentTokenId), u64(terms.expectedWalletNonce)];
  const [asset, licensee, digest] = [terms.assetHash, terms.licensee, terms.termsDigest].map((value) => Buffer.from(value, 'hex'));
  const actors = [AccountAddress.toBuffer(principal), AccountAddress.toBuffer(agent)];
  const records = {
    'cleared.getRegistry': [u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)],
    'cleared.getMandate': [...actors, ...sellerBytes, asset, licensee, ...scopeBytes, digest, u64(money),
      u64(terms.runStart), Buffer.from([1]), u64(9), Buffer.from([0]), ...buyerPin],
    'cleared.getGrant': [u64(9), u64(5), ...actors, ...sellerBytes, licensee, asset, digest, ...scopeBytes,
      u64(money), u64(grantedAt), ...buyerPin],
  };
  return {
    ...client,
    getInstanceInfo: async () => ({ sourceModule: ModuleReference.fromHexString(moduleRef) }),
    getBlockItemStatus: async () => ({ status, outcome: { blockHash, summary: {
      type: 'accountTransaction', transactionType: 'update', sender: agent, cost: 1n,
      hash: TransactionHash.fromHexString(purchaseTx), events: [
        { tag: 'Transferred', from: contract, to: creator, amount: CcdAmount.fromMicroCcd(money) },
        { tag: 'Updated', address: contract, receiveName: ReceiveName.fromString('cleared.redeem'),
          instigator: { type: 'AddressAccount', address: agent }, message: Parameter.fromBuffer(Buffer.concat([u64(5), u64(9)])) },
      ],
    } } }),
    invokeContract: async ({ method }) => ({ tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat(records[ReceiveName.toString(method)])) }),
  };
}

test('ships a paid composition and both originals as a single portable brand package', async () => {
  const sealed = await packageCompositionRelease({ ...input, packet: paid }, { client: purchaseClient(), now });
  assert.equal(sealed.type, 'application/zip');
  const restored = await openCompositionPackage(sealed);
  assert.deepEqual(Object.keys(restored), ['file', 'video', 'audio', 'packet']);
  for (const [role, name] of Object.entries({ file: 'campaign.mp4', video: 'picture.mp4', audio: 'soundtrack-original.mp4' })) {
    assert(restored[role] instanceof File);
    assert.equal(restored[role].name, name);
    assert.deepEqual(await restored[role].arrayBuffer(), await input[role].arrayBuffer());
  }
  assert.equal(restored.packet.purchases.audio, purchaseTx);
  assert.equal((await verifyCompositionRelease(restored, { client: purchaseClient(), now })).code, 'MISSING_EXPECTATION');
  const result = await verifyCompositionRelease({ ...restored, placement, expected }, { client: purchaseClient(), now });
  assert.equal(result.status, 'verified');
  assert.equal(result.components.audio.purchase.tx, purchaseTx);
});

test('opens the cut and its identical receipt when both originals travel separately', async () => {
  const annotated = structuredClone(paid);
  annotated.approvals.video.internalAssetNotes = 'private attachment metadata';
  annotated.approvals.audio.terms.deliveryNotes = 'private delivery notes';
  const request = { ...input, packet: annotated };
  const options = { client: purchaseClient(), now };
  const [full, handoff] = await Promise.all([
    packageCompositionRelease(request, options), packageCompositionHandoff(request, options),
  ]);
  const fullEntries = unzipSync(new Uint8Array(await full.arrayBuffer()));
  const handoffEntries = unzipSync(new Uint8Array(await handoff.arrayBuffer()));
  assert.equal(handoff.type, 'application/zip');
  assert.deepEqual(Object.keys(handoffEntries).sort(), ['campaign.mp4', 'cleared-composition-receipt.json']);
  for (const [name, bytes] of Object.entries(handoffEntries)) assert.deepEqual(bytes, fullEntries[name]);
  const opened = await openCompositionPackage(handoff);
  assert.deepEqual(Object.keys(opened), ['file', 'packet']);
  assert.equal(opened.file.name, 'campaign.mp4');
  assert.deepEqual(await opened.file.arrayBuffer(), await file.arrayBuffer());
  assert.equal(opened.packet.approvals.video.internalAssetNotes, undefined);
  assert.equal(opened.packet.approvals.audio.terms.deliveryNotes, undefined);
  const brand = { ...opened, placement, expected };
  assert.equal((await verifyCompositionRelease(brand, options)).code, 'MISSING_MEDIA');
  assert.equal((await verifyCompositionRelease({ ...brand, video }, options)).code, 'MISSING_MEDIA');
  assert.equal((await verifyCompositionRelease({ ...brand, video, audio: new Blob([audio, 'changed']) }, options)).code, 'SOURCE_MISMATCH');
  assert.equal((await verifyCompositionRelease({ ...brand, video, audio }, options)).status, 'verified');
});

test('requires the original sources and matching brand scope before exporting the separate handoff', async () => {
  const request = { ...input, packet: paid };
  const options = { client: purchaseClient(), now };
  await assert.rejects(packageCompositionHandoff({ ...request, audio: undefined }, options), { code: 'INVALID_PACKAGE' });
  await assert.rejects(packageCompositionHandoff({ ...request, placement: { ...placement, territory: 'US' } }, options),
    { code: 'SCOPE_MISMATCH' });
});

test('rechecks copied files and current scope before exporting a composition package', async () => {
  class ChangedCut extends Blob {
    async arrayBuffer() { return super.slice(1).arrayBuffer(); }
  }
  const swapped = new ChangedCut([file]);
  const cases = [
    [{ file: swapped }, 'OUTPUT_MISMATCH'],
    [{ audio: new Blob([audio, 'modified']) }, 'SOURCE_MISMATCH'],
    [{ packet: unpaid }, 'MISSING_PURCHASE'],
    [{ placement: { ...placement, territory: 'US' } }, 'SCOPE_MISMATCH'],
  ];
  for (const [changes, code] of cases) {
    await assert.rejects(packageCompositionRelease({ ...input, packet: paid, ...changes }, { client: purchaseClient(), now }), { code });
  }
});

async function packageEntries() {
  return {
    'campaign.mp4': new Uint8Array(await file.arrayBuffer()),
    'picture.mp4': new Uint8Array(await video.arrayBuffer()),
    'soundtrack-original.mp4': new Uint8Array(await audio.arrayBuffer()),
    'cleared-composition-receipt.json': strToU8(JSON.stringify(paid)),
  };
}

function storeArchive(entries, level = 0) {
  return new Blob([zipSync(entries, { level })]);
}

test('rejects noncanonical ZIP structure before opening its contents', async () => {
  const entries = await packageEntries();
  const { 'picture.mp4': picture, ...missing } = entries;
  const split = { 'campaign.mp4': entries['campaign.mp4'], 'cleared-composition-receipt.json': entries['cleared-composition-receipt.json'] };
  const badLocalMethod = new Uint8Array(await storeArchive(entries).arrayBuffer());
  new DataView(badLocalMethod.buffer).setUint16(8, 8, true);
  const oversize = new Blob();
  Object.defineProperty(oversize, 'size', { value: MAX_COMPOSITION_PACKAGE_BYTES + 1 });
  const archive = storeArchive(entries);
  for (const malformed of [storeArchive(entries, 6), storeArchive(missing),
    storeArchive({ ...missing, 'another.mp4': picture }), new Blob([badLocalMethod]),
    archive.slice(0, -1), oversize, storeArchive(split, 6),
    storeArchive({ 'new-track.mp4': picture, 'cleared-composition-receipt.json': split['cleared-composition-receipt.json'] }),
    storeArchive({ ...split, 'picture.mp4': picture }),
  ]) await assert.rejects(openCompositionPackage(malformed), { code: 'INVALID_PACKAGE' });
});

test('rejects a repeated name even when the ZIP has four entries and the expected directory size', async () => {
  const entries = await packageEntries();
  const duplicateFixture = storeArchive({
    'campaign.mp4': entries['campaign.mp4'],
    'pictured.mp4': entries['picture.mp4'],
    'soundtrack-originl.mp4': entries['soundtrack-original.mp4'],
    'cleared-composition-receipt.json': entries['cleared-composition-receipt.json'],
  });
  const bytes = new Uint8Array(await duplicateFixture.arrayBuffer());
  const directory = new DataView(bytes.buffer).getUint32(bytes.length - 22 + 16, true);
  const secondName = directory + 46 + 'campaign.mp4'.length + 46;
  bytes.set(strToU8('campaign.mp4'), secondName);
  await assert.rejects(openCompositionPackage(new Blob([bytes])), /duplicate file/);
});

test('opening a structurally valid package cannot clear modified or downgraded evidence', async () => {
  const entries = await packageEntries();
  const substituted = await openCompositionPackage(storeArchive({ ...entries, 'soundtrack-original.mp4': strToU8('different original') }));
  const changed = await verifyCompositionRelease({ ...substituted, placement, expected }, { client: purchaseClient(), now });
  assert.equal(changed.status, 'denied');
  assert.equal(changed.code, 'SOURCE_MISMATCH');

  const downgrade = structuredClone(paid);
  delete downgrade.approvals.audio.terms.purchaseTermsDigest;
  downgrade.approvals.audio.format = COMPONENT_RIGHTS_FORMAT;
  delete downgrade.purchases;
  const downgraded = { ...entries, 'cleared-composition-receipt.json': strToU8(JSON.stringify(downgrade)) };
  const reopened = await openCompositionPackage(storeArchive(downgraded));
  const blocked = await verifyCompositionRelease({ ...reopened, placement, expected }, { client: purchaseClient(), now });
  assert.equal(blocked.status, 'denied');
  assert.equal(blocked.code, 'INVALID_SIGNATURE');

  const unrelated = { ...entries, 'cleared-composition-receipt.json': strToU8(JSON.stringify({ format: 'cleared.release/1' })) };
  await assert.rejects(openCompositionPackage(storeArchive(unrelated)), { code: 'INVALID_PACKAGE' });
});

test('verifies a reproduced cut with two separately issued component permissions and the brand’s own plan', async () => {
  const recoveredPacket = JSON.parse(JSON.stringify(packet));
  const verdict = await check({ packet: recoveredPacket, placement: { ...placement, start: '2026-12-02' } });
  assert.equal(verdict.status, 'verified');
  assert.equal(verdict.placement.start, '2026-12-02');
  assert.equal(verdict.recipe.outputSha256, recipe.outputSha256);
  assert.equal(verdict.components.audio.assetHash, recipe.audioSha256);
  assert.equal(verdict.components.audio.creator, expected.audio.creator);
  assert.notEqual(verdict.components.video.creator, verdict.components.audio.creator);
});

test('uses one finalized credential snapshot even if the node head advances and a component key rotates', async () => {
  const latestBlock = BlockHash.fromHexString('fe'.repeat(32));
  const replacement = creator(8, expected.audio.agreementRef);
  let consensusReads = 0;
  const credentialBlocks = [];
  const advancingClient = {
    ...client,
    getConsensusStatus: async () => ({
      genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: consensusReads++ === 0 ? blockHash : latestBlock,
    }),
    getBlockInfo: async (reference) => ({ finalized: true, blockHash: reference, blockSlotTime: new Date(now) }),
    getAccountInfo: async (account, reference) => {
      credentialBlocks.push(BlockHash.toHexString(reference));
      if (reference === latestBlock && AccountAddress.toBase58(account) === expected.audio.creator) return replacement.credentials;
      return client.getAccountInfo(account);
    },
  };
  const checked = await check({}, { client: advancingClient });
  assert.equal(checked.status, 'verified');
  assert.equal(consensusReads, 1);
  assert.deepEqual(credentialBlocks, Array(2).fill(BlockHash.toHexString(blockHash)));
  assert.equal(checked.components.video.blockHash, checked.components.audio.blockHash);

  const afterRotation = await check({ packet: unpaid }, { client: advancingClient });
  assert.equal(afterRotation.status, 'denied');
  assert.equal(afterRotation.code, 'INVALID_SIGNATURE');
  assert.equal(afterRotation.pendingPurchases, undefined);
  assert.equal(consensusReads, 2);
});

test('withholds purchase actions and release when a credential snapshot cannot be confirmed', async () => {
  for (const blockResult of [
    { finalized: false, blockHash, blockSlotTime: new Date(now) },
    { finalized: true, blockHash: BlockHash.fromHexString('fd'.repeat(32)), blockSlotTime: new Date(now) },
  ]) {
    const unavailable = {
      ...client, getBlockInfo: async () => blockResult,
      getAccountInfo: async () => assert.fail('unconfirmed credential block must not be queried'),
    };
    const outcome = await check({ packet: unpaid }, { client: unavailable });
    assert.equal(outcome.status, 'incomplete');
    assert.equal(outcome.code, 'NOT_FINALIZED');
    assert.equal(outcome.pendingPurchases, undefined);
  }
});

test('blocks on missing originals, missing permission, missing brand expectation or unavailable chain', async () => {
  const { status, code, components } = await check({ audio: undefined });
  assert.deepEqual({ status, code, components }, { status: 'incomplete', code: 'MISSING_MEDIA', components: undefined });
  assert.equal((await check({ packet: createCompositionPacket({ recipe, approvals: { video: approvals.video } }) })).status, 'incomplete');
  assert.equal((await check({ expected: { video: expected.video } })).code, 'MISSING_EXPECTATION');
  const offline = { ...client, getConsensusStatus: async () => { throw new Error('offline'); } };
  const failed = await check({}, { client: offline });
  assert.equal(failed.status, 'incomplete');
  assert.equal(failed.code, 'CHAIN_UNAVAILABLE');
});

test('denies substituted sources, complete output changes, creator changes and placement outside signed scope', async () => {
  const cases = [
    [{ audio: new Blob([audio, 'different']) }, 'SOURCE_MISMATCH'],
    [{ file: new Blob([file, 'different']) }, 'OUTPUT_MISMATCH'],
    [{ expected: { ...expected, audio: expected.video } }, 'SIGNER_MISMATCH'],
    [{ placement: { ...placement, territory: 'US' } }, 'SCOPE_MISMATCH'],
    [{ placement: { ...placement, endExclusive: '2026-12-22' } }, 'SCOPE_MISMATCH'],
  ];
  for (const [changes, code] of cases) {
    const verdict = await check(changes);
    assert.equal(verdict.status, 'denied');
    assert.equal(verdict.code, code);
  }
  assert.equal((await check({}, { now: Date.parse('2026-12-21T00:00:00Z') })).code, 'EXPIRED');
});

test('an exact-file approval and a re-labelled signature cannot authorize a source edit', async () => {
  const terms = await prepareExistingRights({ file: audio, ...placement, ...expected.audio });
  const legacy = await signExistingRights({ wallet: creators.audio.wallet, terms }, { client });
  const legacyPacket = createCompositionPacket({ recipe, approvals: { ...approvals, audio: legacy } });
  assert.equal((await check({ packet: legacyPacket })).code, 'INVALID_PROOF');
  const relabelled = createCompositionPacket({ recipe, approvals: {
    ...approvals, audio: { ...approvals.audio, signature: legacy.signature },
  } });
  assert.equal((await check({ packet: relabelled })).code, 'INVALID_SIGNATURE');
  const broadened = structuredClone(packet);
  broadened.approvals.audio.terms.edit = 'unlimited-reuse';
  assert.equal((await check({ packet: broadened })).code, 'INVALID_PROOF');
});

async function signPair(role, source, counterpartFile, purchaseTermsDigest) {
  const terms = await prepareComponentRights({ file: source, role, scope: { ...placement, ...expected[role] },
    counterpartFile, purchaseTermsDigest });
  return signComponentRights({ wallet: creators[role].wallet, terms }, { client });
}

test('both signed counterparts survive a packaged handoff and reject a newly licensed replacement pair', async () => {
  const pair = {
    video: await signPair('video', video, audio),
    audio: await signPair('audio', audio, video),
  };
  const strict = Object.fromEntries(Object.entries(expected).map(([role, authority]) =>
    [role, { ...authority, requireExactPair: true }]));
  const exact = createCompositionPacket({ recipe, approvals: pair });
  const checked = await check({ packet: exact, expected: strict });
  assert.equal(checked.status, 'verified');
  assert.equal(checked.components.video.counterpartSha256, recipe.audioSha256);
  assert.equal(checked.components.audio.counterpartSha256, recipe.videoSha256);
  const handoff = await openCompositionPackage(await packageCompositionHandoff({ ...input, packet: exact, expected: strict }, { client, now }));
  assert.deepEqual(handoff.packet.approvals, pair);

  const withNewContainerBytes = (source) => new Blob([source, new Uint8Array([0, 0, 0, 8, 102, 114, 101, 101])]);
  for (const [role, sources] of [['video', { video, audio: withNewContainerBytes(audio) }],
    ['audio', { video: withNewContainerBytes(video), audio }]]) {
    const other = role === 'video' ? 'audio' : 'video';
    const rendered = await renderCut(sources);
    assert.notEqual(rendered.recipe[`${other}Sha256`], recipe[`${other}Sha256`]);
    const replacement = await signPair(other, sources[other], sources[role]);
    const revised = createCompositionPacket({ recipe: rendered.recipe, approvals: { [role]: pair[role], [other]: replacement } });
    const verdict = await check({ ...sources, file: rendered.file, packet: revised });
    assert.equal(verdict.code, 'PAIR_MISMATCH');
    assert.equal(verdict.pendingPurchases, undefined);
  }
});

test('brand pairing policy stays independent and a counterpart cannot be changed or dropped after signing', async () => {
  const strict = { ...expected, video: { ...expected.video, requireExactPair: true } };
  const untrustedPacket = { ...packet, expected: { ...strict, video: { ...strict.video, requireExactPair: false } } };
  assert.equal((await check({ packet: untrustedPacket, expected: strict })).code, 'PAIR_PERMISSION_REQUIRED');
  assert.equal((await check({ packet })).status, 'verified');

  const authorization = await signPair('video', video, audio);
  for (const counterfeit of ['remove', 'alter', 'add']) {
    const adjusted = structuredClone(counterfeit === 'add' ? approvals.video : authorization);
    if (counterfeit === 'remove') delete adjusted.terms.counterpartSha256;
    else adjusted.terms.counterpartSha256 = counterfeit === 'add' ? recipe.audioSha256 : '00'.repeat(32);
    const forged = createCompositionPacket({ recipe, approvals: { ...approvals, video: adjusted } });
    assert.equal((await check({ packet: forged })).code, 'INVALID_SIGNATURE');
  }
});

test('a paid pairing requires its exact purchase and checks the counterpart before offering to buy', async () => {
  const signed = await signPair('audio', audio, video, offerTerms.termsDigest);
  assert.equal(signed.format, PAID_COMPONENT_RIGHTS_FORMAT);
  const signedPair = { ...approvals, audio: signed };
  const incomplete = await check({ packet: createCompositionPacket({ recipe, approvals: signedPair }) });
  assert.equal(incomplete.code, 'MISSING_PURCHASE');
  const settled = await check({ packet: createCompositionPacket({ recipe, approvals: signedPair, purchases: { audio: purchaseTx } }) },
    { client: purchaseClient() });
  assert.equal(settled.status, 'verified');
  assert.equal(settled.components.audio.counterpartSha256, recipe.videoSha256);

  const revised = await renderCut({ video: file, audio });
  const replacement = await signPair('video', file, audio);
  const wrongPair = createCompositionPacket({ recipe: revised.recipe, approvals: { video: replacement, audio: signed } });
  const denied = await check({ packet: wrongPair, file: revised.file, video: file });
  assert.equal(denied.code, 'PAIR_MISMATCH');
  assert.equal(denied.pendingPurchases, undefined);
});

test('exposes a requested purchase only after reproducing the cut and validating every other permission', async () => {
  assert.equal(conditionalApproval.format, PAID_COMPONENT_RIGHTS_FORMAT);
  const verdict = await check({ packet: unpaid });
  assert.equal(verdict.status, 'incomplete');
  assert.deepEqual(verdict.pendingPurchases, [{ role: 'audio', termsDigest: offerTerms.termsDigest }]);
  for (const input of [
    { packet: unpaid, file: new Blob([file, 'different cut']) },
    { packet: unpaid, video: undefined },
    { packet: createCompositionPacket({ recipe, approvals: { ...conditionalApprovals, video: { ...approvals.video, signature: {} } } }) },
    { packet: unpaid, expected: { ...expected, audio: expected.video } },
  ]) assert.equal((await check(input)).pendingPurchases, undefined);
});

test('a valid finalized exact-source purchase activates the signed edit permission', async () => {
  const outcome = await check({ packet: paid }, { client: purchaseClient() });
  assert.equal(outcome.status, 'verified');
  assert.equal(outcome.components.audio.purchase.tx, purchaseTx);
  assert.equal(outcome.components.audio.purchase.assetHash, recipe.audioSha256);
  assert.equal(outcome.components.audio.purchase.licensee, placement.licensee);
  assert.equal(outcome.components.video.purchase, undefined);
});

test('exposes only authenticated pending and paid source context for a mixed composition', async () => {
  const pictureOffer = await buildTerms(await validateBrief({ ...placement, ...expected.video, assetHash: recipe.videoSha256 }), 22n, 5n);
  const pictureTerms = await prepareComponentRights({
    file: video, role: 'video', scope: { ...placement, ...expected.video }, purchaseTermsDigest: pictureOffer.termsDigest,
  });
  const pictureApproval = await signComponentRights({ wallet: creators.video.wallet, terms: pictureTerms }, { client });
  const mixed = createCompositionPacket({
    recipe, approvals: { ...conditionalApprovals, video: pictureApproval }, purchases: { audio: purchaseTx },
  });
  const checked = await check({ packet: mixed }, { client: purchaseClient() });
  assert.equal(checked.code, 'MISSING_PURCHASE');
  assert.deepEqual(checked.pendingPurchases, [{ role: 'video', termsDigest: pictureOffer.termsDigest }]);
  assert.deepEqual(checked.paidPurchases, [{
    role: 'audio', tx: purchaseTx, offerId: '9',
    principal: AccountAddress.toBase58(AccountAddress.fromBuffer(Buffer.alloc(32, 9))),
    termsDigest: offerTerms.termsDigest, paidMicroCcd: '1000000',
  }]);
  assert.deepEqual(checked.recipe, recipe);
  assert.deepEqual(checked.placement, placement);

  const during = await check({ packet: mixed }, { client: purchaseClient(), now: Number(pictureOffer.runStart) });
  assert.equal(during.code, 'PURCHASE_RECOVERY_REQUIRED');
  assert.equal(during.pendingPurchases, undefined);
  assert.deepEqual(during.recoverablePurchases, [{ role: 'video', termsDigest: pictureOffer.termsDigest }]);
  assert.deepEqual(during.paidPurchases, checked.paidPurchases);

  const { purchases, ...noPurchases } = mixed;
  const bothPending = await check({ packet: noPurchases });
  assert.deepEqual(bothPending.pendingPurchases, [
    { role: 'video', termsDigest: pictureOffer.termsDigest }, { role: 'audio', termsDigest: offerTerms.termsDigest },
  ]);
  assert.deepEqual(bothPending.paidPurchases, []);

  const tampered = structuredClone(mixed);
  tampered.approvals.video.terms.purchaseTermsDigest = '12'.repeat(32);
  const denied = await check({ packet: tampered }, { client: purchaseClient(), now: Number(pictureOffer.runStart) });
  assert.equal(denied.code, 'INVALID_SIGNATURE');
  assert.equal(denied.pendingPurchases, undefined);
  assert.equal(denied.recoverablePurchases, undefined);
  assert.equal(denied.paidPurchases, undefined);
});

test('a started placement permits only read-only recovery until the exclusive end', async () => {
  const start = Number(offerTerms.runStart);
  const beforeStart = await check({ packet: unpaid }, { now: start - 1 });
  assert.equal(beforeStart.code, 'MISSING_PURCHASE');
  assert.equal(beforeStart.recoverablePurchases, undefined);
  const onChainStart = {
    ...client, getBlockInfo: async () => ({ finalized: true, blockHash, blockSlotTime: new Date(start) }),
  };
  for (const options of [{ now: start }, { now: start + 1 }, { client: onChainStart }]) {
    const verdict = await check({ packet: unpaid }, options);
    assert.equal(verdict.status, 'incomplete');
    assert.equal(verdict.code, 'PURCHASE_RECOVERY_REQUIRED');
    assert.equal(verdict.pendingPurchases, undefined);
    assert.deepEqual(verdict.recoverablePurchases, [{ role: 'audio', termsDigest: offerTerms.termsDigest }]);
  }
  const settled = await check({ packet: paid }, { client: purchaseClient({ grantedAt: start }), now: start + 1 });
  assert.equal(settled.status, 'verified');
  assert.equal(settled.components.audio.purchase.grantedAtMs, String(start));
  const expired = await check({ packet: unpaid }, { now: Number(offerTerms.runEnd) });
  assert.equal(expired.status, 'denied');
  assert.equal(expired.code, 'EXPIRED');
  assert.equal(expired.recoverablePurchases, undefined);
});

test('a wrong transaction, exact terms mismatch, wrong placement or pre-purchase start cannot activate permission', async () => {
  const badDigest = await buildTerms(offerBrief, 20n, 7n);
  const wrongAsset = await buildTerms({ ...offerBrief, assetHash: recipe.videoSha256 }, 19n, 7n);
  const wrongBrand = await validateBrief({ ...placement, ...expected.audio, assetHash: recipe.audioSha256, licensee: 'Different Brand' });
  const wrongScope = await buildTerms(wrongBrand, 19n, 7n);
  const cases = [
    [{ packet: { ...paid, purchases: { audio: '31'.repeat(32) } } }, {}, 'INVALID_PROOF'],
    [{ packet: paid }, { terms: badDigest }, 'PURCHASE_TERMS_MISMATCH'],
    [{ packet: paid }, { terms: wrongAsset }, 'FILE_MISMATCH'],
    [{ packet: paid }, { terms: wrongScope }, 'SCOPE_MISMATCH'],
    [{ packet: paid }, { grantedAt: Number(offerTerms.runStart) + 1 }, 'PURCHASE_AFTER_START'],
    [{ packet: paid }, { status: 'committed' }, 'NOT_FINALIZED'],
  ];
  for (const [inputs, clientOptions, code] of cases) {
    const result = await check(inputs, { client: purchaseClient(clientOptions) });
    assert.equal(result.status, code === 'NOT_FINALIZED' ? 'incomplete' : 'denied');
    assert.equal(result.code, code);
    assert.equal(result.pendingPurchases, undefined);
  }
});

test('a serialized packet cannot remove or move a signed purchase requirement', async () => {
  const edited = structuredClone(unpaid);
  delete edited.approvals.audio.terms.purchaseTermsDigest;
  assert.equal((await check({ packet: edited })).code, 'INVALID_PROOF');
  edited.approvals.audio.format = COMPONENT_RIGHTS_FORMAT;
  assert.equal((await check({ packet: edited })).code, 'INVALID_SIGNATURE');
  const invented = structuredClone(packet);
  invented.approvals.audio.terms.purchaseTermsDigest = offerTerms.termsDigest;
  assert.equal((await check({ packet: invented })).code, 'INVALID_PROOF');
  const misplaced = createCompositionPacket({ recipe, approvals: conditionalApprovals, purchases: { video: purchaseTx } });
  const verdict = await check({ packet: misplaced }, { client: purchaseClient() });
  assert.equal(verdict.code, 'UNEXPECTED_PURCHASE');
  assert.equal(verdict.pendingPurchases, undefined);
});

test('three revisions recheck placement, recover one paid permission and retain the unaffected source', async () => {
  const firstPlacement = { ...placement, territory: 'EU' };
  async function approvalFor(role, source, intended) {
    const terms = await prepareComponentRights({ file: source, role, scope: { ...intended, ...expected[role] } });
    return signComponentRights({ wallet: creators[role].wallet, terms }, { client });
  }
  async function recordFor(receipt, intended) {
    const components = {};
    for (const role of ['video', 'audio']) {
      const approval = receipt.approvals[role];
      components[role] = { ...expected[role], assetHash: approval.terms.assetHash,
        approvalRef: await hashCampaignFile(new Blob([JSON.stringify(approval)])),
        purchaseTx: receipt.purchases?.[role] ?? null };
    }
    return { placement: intended, components, outputHash: receipt.recipe.outputSha256 };
  }
  const firstReceipt = createCompositionPacket({ recipe, approvals: {
    video: await approvalFor('video', video, firstPlacement), audio: await approvalFor('audio', audio, firstPlacement),
  } });
  const first = await createCampaignProject({ projectId: 'Revised campaign', ...await recordFor(firstReceipt, firstPlacement) });
  const initial = await check({ packet: firstReceipt, placement: firstPlacement });
  assert.equal(initial.status, 'verified');
  assert.equal(initial.components.audio.purchase, undefined);
  assert.equal((await check({ packet: firstReceipt })).code, 'SCOPE_MISMATCH');
  assert.deepEqual((await check({ packet: unpaid })).pendingPurchases, [{ role: 'audio', termsDigest: offerTerms.termsDigest }]);
  assert.equal((await check({ packet: paid }, { client: purchaseClient() })).status, 'verified');
  const second = await reviseCampaignProject(first, { expectedHead: first.headId, ...await recordFor(paid, placement) });
  const saved = await readCampaignProject(JSON.stringify(second));
  assert.equal(planCampaignRevision(saved).revision.components.audio.purchaseTx, purchaseTx);
  assert.deepEqual(planCampaignRevision(saved).affected, ['video', 'audio']);

  const alternate = await renderCut({ video, audio: video });
  const finalReceipt = createCompositionPacket({ recipe: alternate.recipe, approvals: {
    video: approvals.video, audio: await approvalFor('audio', video, placement),
  } });
  const third = await reviseCampaignProject(saved, { expectedHead: saved.headId, ...await recordFor(finalReceipt, placement) });
  assert.deepEqual(planCampaignRevision(third).affected, ['audio']);
  assert.equal(planCampaignRevision(third).components.video.status, 'retained-approval');
  assert.equal((await check({ packet: finalReceipt, file: alternate.file, audio: video })).status, 'verified');
  assert.equal((await check({ packet: finalReceipt, file: alternate.file, audio: undefined })).status, 'incomplete');
});
