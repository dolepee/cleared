import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountAddress, BlockHash, CcdAmount, ContractAddress, ModuleReference, Parameter, ReceiveName, ReturnValue, TransactionHash,
} from '@concordium/web-sdk';
import { buildTerms, sha256Hex } from '../buyer.mjs';
import { createFinalizedGrantReader, TESTNET_GENESIS } from '../chain.mjs';
import { checkFinishedRelease } from '../check-finished-release.mjs';
import { PURCHASE_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';
import { checkOfferDecision } from '../offer-decision.mjs';

const deployment = PURCHASE_DEPLOYMENT;
const tx = 'dd'.repeat(32);
const parent = 'aa'.repeat(32);
const earlier = 'bb'.repeat(32);
const settled = 'cc'.repeat(32);
const settlementTime = Date.parse('2026-11-22T16:00:00Z');
const buyerToken = '20';
const buyerNonce = '4';
const sellerToken = '30';
const sellerNonce = '8';
const account = (fill) => AccountAddress.fromBuffer(Buffer.alloc(32, fill));
const principal = account(7);
const delegate = account(8);
const creator = account(9);
const display = AccountAddress.toBase58;
const media = new Blob(['The recorded ad']);
const licenseeName = 'Replay agency';
const brief = {
  creator: display(creator), assetHash: await sha256Hex(await media.arrayBuffer()),
  licensee: await sha256Hex(new TextEncoder().encode(licenseeName)), channel: 'paid-social', territory: 'US',
  runStart: String(Date.parse('2026-12-08T00:00:00Z')), runEnd: String(Date.parse('2026-12-15T00:00:00Z')),
};
const paidTerms = await buildTerms(brief, sellerToken, sellerNonce);
const organicTerms = await buildTerms({ ...brief, channel: 'organic' }, sellerToken, sellerNonce);
const otherLicenseeTerms = await buildTerms({ ...brief, licensee: '26'.repeat(32) }, sellerToken, sellerNonce);
const request = { tx, offerIds: ['10', '11'] };

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function text(value) {
  const field = Buffer.from(value);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(field.length);
  return Buffer.concat([size, field]);
}

const hashBytes = (hex) => Buffer.from(hex, 'hex');
const addressBytes = AccountAddress.toBuffer;
const succeeded = (fields) => ({ tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat(fields)) });

function encodeTerms(terms) {
  return [
    addressBytes(AccountAddress.fromBase58(terms.creator)), u64(terms.agentTokenId), u64(terms.expectedWalletNonce),
    hashBytes(terms.assetHash), hashBytes(terms.licensee), text(terms.channel), text(terms.territory),
    u64(terms.runStart), u64(terms.runEnd), hashBytes(terms.termsDigest),
  ];
}

function fixture({
  comparisonFinalized = true, blockSubstitution = false, pending = false, mandate = {}, offer10 = {}, offer11 = {},
  agencyOwner = principal, agencyNonce = buyerNonce, currentSellerNonce = sellerNonce, catalogue = false,
} = {}) {
  const requests = [];
  const blocks = {
    [earlier]: { parentHash: 'ee'.repeat(32), height: 8n, time: settlementTime - 2_000 },
    [parent]: { parentHash: earlier, height: 9n, time: settlementTime - 1_000 },
    [settled]: { parentHash: parent, height: 10n, time: settlementTime },
  };
  const offers = {
    ...(catalogue && Object.fromEntries(Array.from({ length: 10 }, (_, id) =>
      [id, { terms: paidTerms, price: 900000n, active: true }]))),
    ...(catalogue && { '0': { terms: otherLicenseeTerms, price: 100000n, active: true } }),
    '10': { terms: organicTerms, price: 400000n, active: true, ...offer10 },
    '11': { terms: paidTerms, price: 650000n, active: true, ...offer11 },
    '12': { terms: paidTerms, price: 600000n, active: true },
  };
  const summary = {
    hash: TransactionHash.fromHexString(tx), sender: delegate, type: 'accountTransaction', transactionType: 'update', cost: 1000n,
    events: [
      { tag: 'Transferred', from: deployment.contract, to: creator, amount: CcdAmount.fromMicroCcd(650000n) },
      { tag: 'Updated', address: deployment.contract, receiveName: ReceiveName.fromString('cleared.redeem'),
        instigator: { type: 'AddressAccount', address: delegate }, message: Parameter.fromBuffer(Buffer.concat([u64(9), u64(11)])) },
    ],
  };
  return { requests, client: {
    async getConsensusStatus() {
      return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedTime: new Date(settlementTime) };
    },
    async getBlockItemStatus() {
      requests.push(['getBlockItemStatus', settled]);
      return { status: pending ? 'committed' : 'finalized', outcome: { blockHash: BlockHash.fromHexString(settled), summary } };
    },
    async getBlockInfo(hash) {
      const hex = BlockHash.toHexString(hash);
      requests.push(['getBlockInfo', hex]);
      const { parentHash, height, time } = blocks[hex];
      return { blockHash: blockSubstitution && hex === parent ? BlockHash.fromHexString(earlier) : hash,
        blockParent: BlockHash.fromHexString(parentHash), blockHeight: height, blockSlotTime: new Date(time),
        finalized: hex === settled || comparisonFinalized };
    },
    async getInstanceInfo(contract) {
      assert.ok(ContractAddress.equals(contract, deployment.contract));
      return { sourceModule: ModuleReference.fromHexString(deployment.moduleRef) };
    },
    async invokeContract({ contract, method, parameter }, hash) {
      const hex = BlockHash.toHexString(hash);
      const entrypoint = ReceiveName.toString(method);
      requests.push([entrypoint, hex]);
      if (entrypoint.startsWith('CIS-8004.')) {
        assert.ok(ContractAddress.equals(contract, TESTNET_REGISTRY));
        const raw = Buffer.from(Parameter.toBuffer(parameter));
        assert.equal(raw[0], 8);
        const token = raw.readBigUInt64LE(1).toString();
        const buyer = token === buyerToken;
        assert.ok(buyer || token === sellerToken);
        if (entrypoint === 'CIS-8004.getAgentWalletNonce') {
          return succeeded([Buffer.from([1]), u64(buyer ? agencyNonce : currentSellerNonce)]);
        }
        assert.equal(entrypoint, 'CIS-8004.agentOf');
        return succeeded([Buffer.from([1, 8]), u64(token), addressBytes(buyer ? agencyOwner : creator),
          Buffer.from([0, 0, 0, Number(buyer)]), ...(buyer ? [addressBytes(delegate)] : []), Buffer.from([0])]);
      }
      assert.ok(ContractAddress.equals(contract, deployment.contract));
      if (entrypoint === 'cleared.getRegistry') return succeeded([u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)]);
      const id = Buffer.from(Parameter.toBuffer(parameter)).readBigUInt64LE().toString();
      if (entrypoint === 'cleared.getOffer') {
        const offer = offers[id];
        if (!offer) return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: contract, receiveName: method, rejectReason: -2 } };
        return succeeded([...encodeTerms(offer.terms), u64(offer.price), u64(settlementTime + 1000),
          Buffer.from([Number(offer.active), 0])]);
      }
      if (entrypoint === 'cleared.getMandate') {
        assert.equal(id, '9');
        const record = hex === settled ? {} : mandate;
        return succeeded([addressBytes(principal), addressBytes(record.agent ?? delegate), ...encodeTerms(record.terms ?? paidTerms),
          u64(record.cap ?? 650000n), u64(record.redeemBy ?? settlementTime + 2000),
          ...(hex === settled ? [Buffer.from([1]), u64(11)] : [Buffer.from([0])]), Buffer.from([Number(record.refunded ?? false)]),
          u64(buyerToken), u64(buyerNonce)]);
      }
      assert.equal(entrypoint, 'cleared.getGrant');
      assert.equal(id, '11');
      assert.equal(hex, settled);
      return succeeded([u64(11), u64(9), addressBytes(principal), addressBytes(delegate), addressBytes(creator),
        u64(sellerToken), u64(sellerNonce), hashBytes(brief.licensee), hashBytes(brief.assetHash), hashBytes(paidTerms.termsDigest),
        text(brief.channel), text(brief.territory), u64(brief.runStart), u64(brief.runEnd), u64(650000), u64(settlementTime),
        u64(buyerToken), u64(buyerNonce)]);
    },
  } };
}

test('uses the same agency account alias rule as the settled contract', async () => {
  const agencyAlias = AccountAddress.getAlias(principal, 5);
  assert.notEqual(display(agencyAlias), display(principal));
  const result = await checkOfferDecision(request, fixture({ agencyOwner: agencyAlias }));
  assert.equal(result.matches, true);
  await assert.rejects(checkOfferDecision(request, fixture({ agencyOwner: creator })), { code: 'BUYER_AUTHORITY_CHANGED' });
});

test('reconstructs the paid choice and organic refusal at the finalized parent without a wallet', async () => {
  const { client, requests } = fixture();
  const result = await checkOfferDecision(request, { client });
  assert.equal(result.grant.tx, tx);
  assert.equal(result.grant.offerId, '11');
  assert.equal(result.comparisonBlock, parent);
  assert.equal(result.comparisonTimeMs, settlementTime - 1000);
  assert.equal(result.capMicroCcd, '650000');
  assert.equal(result.selectedOfferId, '11');
  assert.equal(result.matches, true);
  assert.deepEqual(result.choices, [
    { id: '10', price: '400000', channel: 'organic', territory: 'US', reason: 'wrong channel' },
    { id: '11', price: '650000', channel: 'paid-social', territory: 'US', reason: 'eligible' },
  ]);
  assert.ok(requests.filter(([name]) => name === 'cleared.getOffer' || name.startsWith('CIS-8004.'))
    .every(([, block]) => block === parent));
});

test('shares one pinned finalized grant between the decision, the finished release and the EU recheck', async () => {
  const { client, requests } = fixture({ catalogue: true });
  const readGrant = createFinalizedGrantReader(tx, { client });
  const placement = { licensee: licenseeName, channel: brief.channel, territory: brief.territory,
    start: '2026-12-08', endExclusive: '2026-12-15' };
  const config = { placement, expected: { creator: brief.creator, agreementRef: 'campaign-agreement',
    termsDigest: paidTerms.termsDigest, agent: { buyerTokenId: buyerToken } }, evidence: 'paid' };
  const input = { file: media, tx, config, authorization: new Blob(['{}']), card: new Blob(['{}']) };
  const authorityChecks = [];
  const options = {
    readGrant, mode: 'historical',
    async verifyAuthorization({ purchase }) {
      authorityChecks.push(purchase.tx);
      return { agreementRef: 'campaign-agreement', blockHash: settled, blockTimeMs: settlementTime };
    },
    async verifyAuthority({ grant }) {
      authorityChecks.push(grant.tx);
      return { buyerTokenId: grant.buyerTokenId };
    },
  };
  const [decision, release] = await Promise.all([
    checkOfferDecision(request, { client, readGrant }),
    checkFinishedRelease(input, options),
  ]);
  assert.equal(decision.matches, true);
  assert.equal(decision.choices.length, 2);
  assert.equal(release.outputSha256, brief.assetHash);
  assert.equal(release.purchases[0].tx, tx);
  assert.equal(await readGrant(tx.toUpperCase()), decision.grant);
  const beforeRecheck = [...requests];
  await assert.rejects(checkFinishedRelease({ ...input,
    config: { ...config, placement: { ...placement, territory: 'EU' } } }, options), { code: 'SCOPE_MISMATCH' });
  await assert.rejects(checkFinishedRelease({ ...input, tx: 'ff'.repeat(32) }, options), { code: 'INVALID_PROOF' });
  assert.deepEqual(authorityChecks, [tx, tx]);
  assert.deepEqual(requests, beforeRecheck);
  assert.equal(requests.filter(([name]) => name === 'getBlockItemStatus').length, 1);
  assert.equal(requests.filter(([name]) => name === 'cleared.getGrant').length, 1);
  assert.equal(requests.filter(([name]) => name === 'cleared.getOffer').length, 2);
});

test('allows an earlier finalized comparison and reports a different reconstructed selection', async () => {
  const { client } = fixture();
  const result = await checkOfferDecision({ ...request, comparisonBlock: earlier, offerIds: ['10', '11', '12'] }, { client });
  assert.equal(result.comparisonBlock, earlier);
  assert.equal(result.grant.offerId, '11');
  assert.equal(result.selectedOfferId, '12');
  assert.equal(result.matches, false);
  const noEligible = await checkOfferDecision(request, fixture({ currentSellerNonce: '9' }));
  assert.equal(noEligible.selectedOfferId, null);
  assert.equal(noEligible.choices[1].reason, 'creator authority changed');
  assert.equal(noEligible.matches, false);
});

test('discovers the full finalized catalogue and finds a cheaper eligible offer omitted by a shortlist', async () => {
  const { client, requests } = fixture({ catalogue: true });
  const result = await checkOfferDecision({ tx, comparisonBlock: earlier, discover: true }, { client });
  assert.equal(result.choices.length, 13);
  assert.equal(result.choices[0].reason, 'different licensee');
  assert.deepEqual(result.placementOfferIds, result.choices.slice(1).map(({ id }) => id));
  assert.equal(result.choices.find(({ id }) => id === '10')?.reason, 'wrong channel');
  assert.ok(result.placementOfferIds.includes('10'));
  assert.equal(result.grant.offerId, '11');
  assert.equal(result.selectedOfferId, '12');
  assert.equal(result.matches, false);
  assert.ok(requests.filter(([name]) => name === 'cleared.getOffer' || name.startsWith('CIS-8004.'))
    .every(([, block]) => block === earlier));
  await assert.rejects(checkOfferDecision({ ...request, discover: true }, { client }), { code: 'INVALID_INPUT' });
});

test('refuses incomplete shortlists, substituted blocks and unavailable historical state', async () => {
  for (const [input, options, code] of [
    [{ offerIds: ['10', 10] }, {}, 'INVALID_INPUT'],
    [{ offerIds: ['10', '12'] }, {}, 'INVALID_INPUT'],
    [{ offerIds: ['10', '11', '100'] }, {}, 'OFFER_NOT_FOUND'],
    [{ comparisonBlock: settled }, {}, 'INVALID_COMPARISON_BLOCK'],
    [{}, { blockSubstitution: true }, 'INVALID_COMPARISON_BLOCK'],
    [{}, { comparisonFinalized: false }, 'NOT_FINALIZED'],
    [{}, { pending: true }, 'NOT_FINALIZED'],
    [{}, { mandate: { refunded: true } }, 'MANDATE_NOT_OPEN'],
    [{}, { mandate: { redeemBy: settlementTime - 1000 } }, 'MANDATE_NOT_OPEN'],
    [{}, { mandate: { cap: 660000n } }, 'INVALID_PROOF'],
    [{}, { mandate: { agent: creator } }, 'INVALID_PROOF'],
    [{}, { mandate: { terms: organicTerms } }, 'INVALID_PROOF'],
    [{}, { offer11: { terms: { ...paidTerms, channel: 'organic' } } }, 'INVALID_PROOF'],
    [{}, { agencyNonce: '5' }, 'BUYER_AUTHORITY_CHANGED'],
  ]) {
    await assert.rejects(checkOfferDecision({ ...request, ...input }, fixture(options)), { code });
  }
});
