import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  AccountAddress, AccountTransactionType, BlockHash, CcdAmount, ContractAddress, Energy, ModuleReference, Parameter,
  ReceiveName, ReturnValue, SequenceNumber, TransactionHash, getEnergyCost,
} from '@concordium/web-sdk';
import { TESTNET_GENESIS } from '../chain.mjs';
import { CREATOR_PERMIT_DEPLOYMENT, LEGACY_V2_DEPLOYMENT, PURCHASE_DEPLOYMENT, TESTNET_REGISTRY } from '../deployments.mjs';
import { buildTerms, connectWallet, createBuyerActions, encodePurchaseCall, parseCcd, rankOffers, validateBrief } from '../buyer.mjs';

const proof = JSON.parse(await readFile(new URL('../../verify/bundle.json', import.meta.url), 'utf8'));
const CLEARED_CONTRACT = LEGACY_V2_DEPLOYMENT.contract;
const input = {
  creator: proof.grant.creator,
  assetHash: proof.grant.assetHash,
  licensee: proof.licenseeName,
  channel: proof.grant.channel,
  territory: proof.grant.territory,
  start: '2026-12-01',
  endExclusive: '2026-12-31',
  cap: '1.5',
};

test('browser approval uses the exact ABI of the settled v2 campaign', async () => {
  const brief = await validateBrief(input);
  const terms = await buildTerms(brief, proof.grant.agentTokenId, proof.grant.expectedWalletNonce);
  assert.equal(terms.termsDigest, proof.grant.termsDigest);
  const data = {
    creator: terms.creator,
    agent_token_id: BigInt(terms.agentTokenId),
    expected_wallet_nonce: BigInt(terms.expectedWalletNonce),
    asset_hash: terms.assetHash,
    licensee: terms.licensee,
    channel: terms.channel,
    territory: terms.territory,
    run_start: `${input.start}T00:00:00Z`,
    run_end: `${input.endExclusive}T00:00:00Z`,
    terms_digest: terms.termsDigest,
  };
  const termsOnChain = proof.termsDocumentHex.slice(30) + proof.grant.termsDigest;
  const priceAndExpiry = Buffer.alloc(16);
  priceAndExpiry.writeBigUInt64LE(1_000_000n);
  priceAndExpiry.writeBigUInt64LE(BigInt(Date.parse('2026-11-27T07:58:54.420Z')), 8);
  assert.equal(encodePurchaseCall('createOffer', {
    terms: data, price: '1000000', expiry: '2026-11-27T07:58:54.420Z',
  }), termsOnChain + priceAndExpiry.toString('hex'));
  assert.equal(encodePurchaseCall('redeem', [5n, 9n]), '05000000000000000900000000000000');
  assert.equal(encodePurchaseCall('refund', 5n), '0500000000000000');
  const mandate = { terms: data, agent: proof.grant.agent, redeem_by: '2026-11-27T07:58:54.420Z' };
  assert.equal(encodePurchaseCall('createMandate', { ...mandate, buyer: { token_id: 1321n, wallet_nonce: 1n } }),
    encodePurchaseCall('createMandate', mandate) + '29050000000000000100000000000000');
  assert.equal(encodePurchaseCall('cancel', 5n), '0500000000000000');
});

test('brief rejects impossible dates, blank boundaries and amounts that round or overflow', async () => {
  assert.equal(parseCcd('1.200001'), 1_200_001n);
  assert.throws(() => parseCcd('1.0000001'), { code: 'INVALID_INPUT' });
  assert.throws(() => parseCcd('18446744073709.551616'), { code: 'INVALID_INPUT' });
  assert.throws(() => parseCcd('1e2'), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, start: '2026-11-31' }), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, territory: '' }), { code: 'INVALID_INPUT' });
  await assert.rejects(validateBrief({ ...input, cap: '0' }), { code: 'INVALID_INPUT' });
});

test('offer selection rejects terms, authority and cap mismatch before picking the cheapest match', async () => {
  const brief = await validateBrief(input);
  const terms = await buildTerms(brief, proof.grant.agentTokenId, proof.grant.expectedWalletNonce);
  const makeOffer = (id, price, changes = {}) => ({
    id: String(id), price: String(price), terms, active: true, purchasedBy: null,
    expiry: '1795679934420', ...changes,
  });
  const offers = [
    makeOffer(7, 600_000, { terms: { ...terms, territory: 'US' } }),
    makeOffer(8, 2_000_000),
    makeOffer(9, 700_000, { purchasedBy: proof.grant.agent }),
    makeOffer(10, 600_000, { terms: { ...terms, runEnd: terms.runEnd + 1n } }),
    makeOffer(11, 600_000, { authorityValid: false }),
    makeOffer(12, 1_000_000),
    makeOffer(13, 950_000),
    makeOffer(14, 950_000),
  ];
  const result = rankOffers(brief, offers, 1795075134420);
  assert.equal(result.selected.id, '13');
  assert.deepEqual(result.choices.map((offer) => offer.reason), [
    'wrong territory', 'over cap', 'sold', 'different dates', 'creator authority changed', 'eligible', 'eligible', 'eligible',
  ]);
});

test('a signed source option excludes a cheaper offer with matching scope but different terms digest', async () => {
  const brief = await validateBrief(input);
  const seller = BigInt(proof.grant.agentTokenId);
  const nonce = BigInt(proof.grant.expectedWalletNonce);
  const terms = await buildTerms(brief, seller, nonce);
  const alternate = await buildTerms(brief, seller, nonce + 1n);
  const active = { active: true, purchasedBy: null, expiry: '1795679934420' };
  const offers = [
    { ...active, id: '1', price: '500000', terms: alternate },
    { ...active, id: '2', price: '1000000', terms },
  ];
  assert.equal(rankOffers(brief, offers, 1795075134420).selected.id, '1');
  const selection = rankOffers({ ...brief, termsDigest: terms.termsDigest }, offers, 1795075134420);
  assert.equal(selection.selected.id, '2');
  assert.deepEqual(selection.choices.map(({ reason }) => reason), ['different authority', 'eligible']);
});

test('mandate inspection distinguishes changed and unavailable buyer authority at the same finalized block', async () => {
  const now = Date.parse('2026-11-23T12:00:00Z');
  const block = BlockHash.fromHexString('12'.repeat(32));
  const parent = BlockHash.fromHexString('11'.repeat(32));
  const principal = AccountAddress.fromBase58(proof.grant.principal);
  const delegate = AccountAddress.fromBase58(proof.grant.agent);
  const buffer = (account) => Buffer.from(AccountAddress.toBuffer(account));
  const u64 = (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
  };
  const success = (...bytes) => ({ tag: 'success', returnValue: ReturnValue.fromBuffer(Buffer.concat(bytes)) });
  const buyerId = 46n;
  const pin = 5n;
  let nonce = pin;
  let owner = AccountAddress.getAlias(principal, 5);
  let wallet = delegate;
  let status = 0;
  let registryUnavailable = false;
  let registryReads = 0;
  let redeemed = false;
  let refunded = false;
  let redeemBy = now + 60_000;
  let deployment = PURCHASE_DEPLOYMENT;
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash: block, blockParent: parent, blockSlotTime: new Date(now), blockHeight: 8n, finalized: true }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(deployment.moduleRef) }; },
    async invokeContract({ contract, method, parameter }, atBlock) {
      assert.ok(BlockHash.equals(atBlock, block));
      const name = ReceiveName.toString(method);
      if (name === 'cleared.getRegistry') return success(u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex));
      if (name === 'cleared.getMandate') {
        return success(buffer(principal), buffer(delegate), Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest, 'hex'),
          u64(1_500_000n), u64(redeemBy), ...(redeemed ? [Buffer.from([1]), u64(9)] : [Buffer.from([0])]),
          Buffer.from([Number(refunded)]), ...(deployment.buyerAuthority ? [u64(buyerId), u64(pin)] : []));
      }
      assert.ok(ContractAddress.equals(contract, TESTNET_REGISTRY));
      assert.deepEqual(Buffer.from(Parameter.toBuffer(parameter)), Buffer.concat([Buffer.from([8]), u64(buyerId)]));
      registryReads += 1;
      if (registryUnavailable) throw new Error('Registry timed out');
      if (name === 'CIS-8004.getAgentWalletNonce') return success(Buffer.from([1]), u64(nonce));
      assert.equal(name, 'CIS-8004.agentOf');
      return success(Buffer.from([8]), u64(buyerId), buffer(owner), Buffer.from([0, 0, 0, 1]), buffer(wallet), Buffer.from([status]));
    },
  };
  const buyer = () => createBuyerActions(client, deployment);
  const inspect = async (expected) => assert.equal((await buyer().inspectMandate('0')).authority, expected);
  await inspect('current');
  nonce += 1n;
  await inspect('changed');
  nonce = pin;
  for (const [agency, binding, active] of [[delegate, delegate, 0], [owner, principal, 0], [owner, delegate, 1]]) {
    [owner, wallet, status] = [agency, binding, active];
    await inspect('changed');
  }
  registryUnavailable = true;
  const unavailable = await buyer().inspectMandate('0');
  assert.equal(unavailable.authority, 'unavailable');
  assert.equal(unavailable.isOpen, true);
  const reads = registryReads;
  redeemed = true;
  await inspect(null);
  redeemed = false;
  refunded = true;
  await inspect(null);
  refunded = false;
  redeemBy = now;
  const expired = await buyer().inspectMandate('0');
  assert.equal(expired.authority, null);
  assert.equal(expired.expired, true);
  deployment = LEGACY_V2_DEPLOYMENT;
  redeemBy = now + 60_000;
  await inspect(null);
  assert.equal(registryReads, reads);
});

test('funds and redeems a known offer in a catalogue of 257 lifetime records', async (t) => {
  const now = Date.parse('2026-11-23T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const deployment = PURCHASE_DEPLOYMENT;
  const principal = proof.grant.principal;
  const delegate = proof.grant.agent;
  const nonce = BigInt(proof.grant.expectedWalletNonce);
  const sellerId = BigInt(proof.grant.agentTokenId);
  const buyerId = sellerId + 1n;
  const knownOffer = '256';
  const cap = 1_500_000n;
  const price = 1_000_000n;
  const deadline = now + 60_000;
  const hash = BlockHash.fromHexString('12'.repeat(32));
  const settlementBlock = BlockHash.fromHexString('13'.repeat(32));
  const settlementTime = now - 10_000;
  const txHash = '44'.repeat(32);
  const redemptionTx = '45'.repeat(32);
  const u64 = (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
  };
  const bytesOf = (account) => Buffer.from(AccountAddress.toBuffer(AccountAddress.fromBase58(account)));
  const terms = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest, 'hex');
  const offer = Buffer.concat([terms, u64(price), u64(now + 120_000), Buffer.from([1, 0])]);
  const historicalOffer = Buffer.concat([offer.subarray(0, -2), Buffer.from([0, 0])]);
  const mandateBytes = ({ rawTerms = terms, agency = principal, purchased = null, refunded = false, redeemBy = deadline } = {}) => Buffer.concat([
    bytesOf(agency), bytesOf(delegate), rawTerms, u64(cap), u64(redeemBy),
    ...(purchased === null ? [Buffer.from([0])] : [Buffer.from([1]), u64(purchased)]),
    Buffer.from([Number(refunded)]), u64(buyerId), u64(nonce),
  ]);
  let mandate;
  let indexed = false;
  let indexQueries = 0;
  let offerReads = 0;
  const grantBlocks = [];
  let indexedTerms = terms;
  let wrongSettlement = false;
  let available = cap + 1_000_000n;
  let fundingEnergy = 7609n;
  let simulationFails = false;
  let nonceFinal = true;
  let fundingSimulations = 0;
  let walletEnergy;
  const success = (bytes) => ({ tag: 'success', returnValue: ReturnValue.fromBuffer(bytes) });
  const settlement = () => ({
    type: 'accountTransaction', transactionType: 'update', hash: TransactionHash.fromHexString(redemptionTx), cost: 1n,
    sender: AccountAddress.fromBase58(delegate), events: [{
      tag: 'Updated', address: deployment.contract, receiveName: ReceiveName.fromString('cleared.redeem'),
      message: Parameter.fromBuffer(Buffer.concat([u64(wrongSettlement ? 1 : 0), u64(knownOffer)])),
      instigator: { type: 'AddressAccount', address: AccountAddress.fromBase58(delegate) },
    }, {
      tag: 'Transferred', from: deployment.contract, to: AccountAddress.fromBase58(input.creator), amount: CcdAmount.fromMicroCcd(price),
    }, {
      tag: 'Transferred', from: deployment.contract, to: AccountAddress.fromBase58(principal), amount: CcdAmount.fromMicroCcd(cap - price),
    }],
  });
  const grantBytes = Buffer.concat([
    u64(knownOffer), u64(0), bytesOf(principal), bytesOf(delegate), terms.subarray(0, 48),
    terms.subarray(80, 112), terms.subarray(48, 80), terms.subarray(-32), terms.subarray(112, -32),
    u64(price), u64(settlementTime), u64(buyerId), u64(nonce),
  ]);
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(deployment.moduleRef) }; },
    async getBlockInfo() { return { blockHash: hash, blockParent: settlementBlock, blockSlotTime: new Date(now), blockHeight: 8n, finalized: true }; },
    async getAccountInfo(account, atBlock) {
      assert.ok(BlockHash.equals(atBlock, hash));
      return {
        accountAddress: account, accountNonce: SequenceNumber.create(1), accountThreshold: 1,
        accountAmount: CcdAmount.fromCcd(100), accountAvailableBalance: CcdAmount.fromMicroCcd(available),
        accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: 'aa'.repeat(32) } } } } } } },
      };
    },
    async getBlockChainParameters(atBlock) {
      assert.ok(BlockHash.equals(atBlock, hash));
      return { euroPerEnergy: { numerator: 1n, denominator: 1n }, microGTUPerEuro: { numerator: 1n, denominator: 1n },
        blockEnergyLimit: Energy.create(1_000_000n) };
    },
    async getNextAccountNonce(account) {
      assert.equal(AccountAddress.toBase58(account), principal);
      return { nonce: SequenceNumber.create(1), allFinal: nonceFinal };
    },
    async findFirstFinalizedBlockNoLaterThan(time, start, end) {
      assert.deepEqual([+time, start, end], [settlementTime, 0n, 8n]);
      return { blockHash: settlementBlock, blockSlotTime: time, finalized: true };
    },
    async *getBlockTransactionEvents(block) {
      assert.ok(BlockHash.equals(block, settlementBlock));
      yield settlement();
    },
    async getBlockItemStatus(hash) {
      assert.equal(TransactionHash.toHexString(hash), redemptionTx);
      return { status: 'finalized', outcome: { blockHash: settlementBlock, summary: settlement() } };
    },
    async invokeContract({ contract, method, parameter, invoker, amount }, block) {
      const name = ReceiveName.toString(method);
      assert.ok(BlockHash.equals(block, hash) || BlockHash.equals(block, settlementBlock));
      if (name === 'cleared.createMandate') {
        assert.ok(ContractAddress.equals(contract, deployment.contract) && BlockHash.equals(block, hash));
        assert.equal(AccountAddress.toBase58(invoker), principal);
        assert.equal(amount.microCcdAmount, cap);
        assert.deepEqual(Buffer.from(Parameter.toBuffer(parameter)),
          Buffer.concat([terms, bytesOf(delegate), u64(deadline), u64(buyerId), u64(nonce)]));
        fundingSimulations += 1;
        return simulationFails ? { tag: 'failure' } : { tag: 'success', usedEnergy: Energy.create(fundingEnergy) };
      }
      if (name === 'cleared.getRegistry') return success(Buffer.concat([u64(TESTNET_REGISTRY.index), u64(TESTNET_REGISTRY.subindex)]));
      if (name === 'cleared.getMandateByPurchase') {
        indexQueries += 1;
        assert.ok(ContractAddress.equals(contract, deployment.contract));
        assert.ok(BlockHash.equals(block, hash));
        assert.deepEqual(Buffer.from(Parameter.toBuffer(parameter)), Buffer.concat([bytesOf(principal), indexedTerms]));
        return success(indexed ? Buffer.concat([Buffer.from([1]), u64(0)]) : Buffer.from([0]));
      }
      const query = Buffer.from(Parameter.toBuffer(parameter));
      if (name === 'CIS-8004.agentOf') {
        const id = query.readBigUInt64LE(1);
        const isBuyer = id === buyerId;
        return success(Buffer.concat([Buffer.from([8]), u64(id), bytesOf(isBuyer ? principal : input.creator),
          Buffer.from([0, 0, 0]), isBuyer ? Buffer.concat([Buffer.from([1]), bytesOf(delegate)]) : Buffer.from([0]),
          Buffer.from([0])]));
      }
      if (name === 'CIS-8004.getAgentWalletNonce') return success(Buffer.concat([Buffer.from([1]), u64(nonce)]));
      const id = query.readBigUInt64LE();
      if (name === 'cleared.getOffer') {
        offerReads += 1;
        if (id <= BigInt(knownOffer)) return success(id === BigInt(knownOffer) ? offer : historicalOffer);
      }
      if (name === 'cleared.getMandate' && id === 0n && mandate) return success(mandate);
      if (name === 'cleared.getGrant' && id === BigInt(knownOffer)) {
        grantBlocks.push(BlockHash.toHexString(block));
        return success(grantBytes);
      }
      return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: contract, receiveName: method, rejectReason: -2 } };
    },
  };
  const requested = [];
  const wallet = {
    getSelectedChain: async () => TESTNET_GENESIS,
    requestAccounts: async () => [principal, delegate],
    async sendTransaction(account, _type, payload, params) {
      const entrypoint = ReceiveName.toString(payload.receiveName);
      requested.push([account, entrypoint, payload.amount.microCcdAmount]);
      if (entrypoint === 'cleared.createMandate') {
        assert.deepEqual(params.buyer, { token_id: buyerId, wallet_nonce: nonce });
        walletEnergy = payload.maxContractExecutionEnergy.value;
        mandate = mandateBytes();
      } else {
        assert.deepEqual(params, [0n, BigInt(knownOffer)]);
      }
      return txHash;
    },
  };

  const buyer = createBuyerActions(client, deployment);
  const brief = await validateBrief(input);
  await t.test('finds indexed escrow or settlement and refuses to guess when the reference is wrong', async () => {
    const lookup = { account: principal, offerId: knownOffer, expectedTermsDigest: proof.grant.termsDigest };
    await assert.rejects(buyer.findPurchaseMandate({ ...lookup, expectedTermsDigest: 'aa'.repeat(32) }), { code: 'OFFER_CHANGED' });
    await assert.rejects(buyer.findPurchaseMandate({ ...lookup, offerId: '257' }), { code: 'OFFER_CHANGED' });
    assert.equal(indexQueries, 0);
    assert.equal(await buyer.findPurchaseMandate(lookup), null);

    indexed = true;
    await assert.rejects(buyer.findPurchaseMandate(lookup), { code: 'INVALID_RESPONSE' });
    mandate = mandateBytes({ agency: delegate });
    await assert.rejects(buyer.findPurchaseMandate(lookup), { code: 'INVALID_RESPONSE' });

    const older = await buildTerms(brief, sellerId, nonce - 1n);
    const previousTerms = Buffer.from(terms);
    previousTerms.writeBigUInt64LE(nonce - 1n, 40);
    previousTerms.set(Buffer.from(older.termsDigest, 'hex'), previousTerms.length - 32);
    mandate = mandateBytes({ rawTerms: previousTerms });
    const open = await buyer.findPurchaseMandate(lookup);
    assert.equal(open.id, '0');
    assert.equal(open.terms.termsDigest, older.termsDigest);
    assert.equal(open.redeemedOffer, null);
    assert.equal(open.termsMatch, false);
    mandate = mandateBytes({ redeemBy: now - 1 });
    assert.equal((await buyer.findPurchaseMandate(lookup)).redeemBy, String(now - 1));
    mandate = mandateBytes({ rawTerms: previousTerms, purchased: knownOffer });
    const mismatched = await buyer.findPurchaseMandate(lookup);
    assert.equal(mismatched.termsMatch, false);
    assert.equal(mismatched.txHash, undefined);
    assert.deepEqual(grantBlocks, []);

    const placeholder = await buildTerms(brief, 0n, 0n);
    indexedTerms = Buffer.from(terms);
    indexedTerms.fill(0, 32, 48);
    indexedTerms.set(Buffer.from(placeholder.termsDigest, 'hex'), indexedTerms.length - 32);
    const withoutOffer = { account: principal, brief, expectedTermsDigest: proof.grant.termsDigest };
    const oldOfferReads = offerReads;
    mandate = mandateBytes({ purchased: knownOffer });
    const settled = await buyer.findPurchaseMandate(withoutOffer);
    assert.equal(settled.redeemedOffer, knownOffer);
    assert.equal(settled.termsMatch, true);
    assert.equal(settled.txHash, redemptionTx);
    assert.equal(offerReads, oldOfferReads);
    assert.deepEqual(grantBlocks, [hash, settlementBlock].map(BlockHash.toHexString));
    wrongSettlement = true;
    await assert.rejects(buyer.findPurchaseMandate(withoutOffer), { code: 'RECOVERY_UNAVAILABLE' });
    wrongSettlement = false;
    mandate = mandateBytes({ refunded: true });
    assert.equal(await buyer.findPurchaseMandate(withoutOffer), null);
    indexedTerms = terms;
    mandate = mandateBytes({ purchased: knownOffer });
    assert.equal((await buyer.findPurchaseMandate(lookup)).txHash, redemptionTx);
    indexed = false;
    mandate = undefined;
    assert.deepEqual(requested, []);
  });
  await assert.rejects(buyer.plan(brief), { code: 'DISCOVERY_LIMIT' });
  const plan = await buyer.plan(brief, { offerIds: [knownOffer] });
  assert.equal(plan.selected.id, knownOffer);
  const funding = { wallet, account: principal, delegate, buyerTokenId: buyerId, brief, plan, redeemBy: deadline };
  await t.test('quotes exact payable funding, rechecks the fee and passes the bounded allowance to the wallet', async () => {
    const quote = await buyer.quoteMandateFunding(funding);
    const message = Parameter.fromBuffer(Buffer.concat([terms, bytesOf(delegate), u64(deadline), u64(buyerId), u64(nonce)]));
    const feeEnergy = (limit) => getEnergyCost(AccountTransactionType.Update, {
      address: deployment.contract, receiveName: ReceiveName.fromString('cleared.createMandate'),
      amount: CcdAmount.fromMicroCcd(cap), message, maxContractExecutionEnergy: Energy.create(limit),
    }, 1n).value;
    assert.equal(quote.maxExecutionEnergy, '9131');
    assert.equal(quote.expectedFeeMicroCcd, feeEnergy(fundingEnergy).toString());
    assert.equal(quote.feeMicroCcd, feeEnergy(9131n).toString());
    assert.equal(quote.requiredMicroCcd, (cap + feeEnergy(9131n)).toString());
    assert.equal(quote.availableMicroCcd, available.toString());
    assert.equal(quote.canAfford, true);
    assert.equal(quote.blockHash, BlockHash.toHexString(hash));
    assert.equal(quote.redeemBy, String(deadline));
    assert.equal(fundingSimulations, 1);

    const reviewed = { ...funding, maxFundingFeeMicroCcd: quote.feeMicroCcd };
    const beforeApproval = () => assert.fail('an invalid preflight must not reserve a wallet request');
    fundingEnergy += 100n;
    await assert.rejects(buyer.fundMandate({ ...reviewed, beforeApproval }), { code: 'FUNDING_FEE_CHANGED' });
    fundingEnergy -= 100n;
    available = BigInt(quote.requiredMicroCcd) - 1n;
    assert.equal((await buyer.quoteMandateFunding(funding)).canAfford, false);
    await assert.rejects(buyer.fundMandate({ ...reviewed, beforeApproval }), { code: 'AGENCY_INSUFFICIENT_BALANCE' });
    available += 1n;
    simulationFails = true;
    await assert.rejects(buyer.fundMandate({ ...reviewed, beforeApproval }), { code: 'FUNDING_SIMULATION_REJECTED' });
    simulationFails = false;
    nonceFinal = false;
    await assert.rejects(buyer.fundMandate({ ...reviewed, beforeApproval }), { code: 'AGENCY_NONCE_NOT_FINAL' });
    nonceFinal = true;
    assert.deepEqual(requested, []);

    let switchedNetwork = false;
    await assert.rejects(buyer.fundMandate({
      ...reviewed, wallet: { ...wallet, getSelectedChain: async () => switchedNetwork ? 'mainnet' : TESTNET_GENESIS },
      beforeApproval() { switchedNetwork = true; },
    }), (error) => error.code === 'WALLET_NOT_REQUESTED' && error.cause?.code === 'WRONG_NETWORK');
    assert.deepEqual(requested, []);

    const result = await buyer.fundMandate(reviewed);
    assert.equal(result.txHash, txHash);
    assert.equal(walletEnergy, BigInt(quote.maxExecutionEnergy));
    assert.deepEqual(requested, [[principal, 'cleared.createMandate', cap]]);
    requested.length = 0;
    mandate = undefined;
  });
  await buyer.fundMandate(funding);
  assert.equal(walletEnergy, 20_000n);
  const redeem = { wallet, account: delegate, mandateId: '0' };
  await assert.rejects(buyer.redeem(redeem), { code: 'DISCOVERY_LIMIT' });
  await assert.rejects(buyer.redeem({ ...redeem, offerIds: ['255'] }), { code: 'NO_MATCH' });
  assert.deepEqual(await buyer.redeem({ ...redeem, offerIds: ['255', knownOffer] }),
    { txHash, mandateId: '0', offerId: knownOffer });
  assert.deepEqual(requested, [[principal, 'cleared.createMandate', cap], [delegate, 'cleared.redeem', 0n]]);
});

test('wallet checks the testnet genesis before requesting accounts', async () => {
  const wrongNetwork = {
    requestAccounts: () => assert.fail('Do not prompt on mainnet'),
    sendTransaction: () => assert.fail('Connecting cannot submit a transaction'),
    getSelectedChain: async () => '0000000000000000000000000000000000000000000000000000000000000000',
  };
  await assert.rejects(connectWallet(wrongNetwork), { code: 'WRONG_NETWORK' });
  const testnet = {
    ...wrongNetwork,
    requestAccounts: async () => [input.creator],
    getSelectedChain: async () => TESTNET_GENESIS,
  };
  assert.deepEqual((await connectWallet(testnet)).accounts, [input.creator]);
});

test('recovers the correct creation ID when identical transactions finalize together', async () => {
  const priceAndExpiry = Buffer.alloc(16);
  priceAndExpiry.writeBigUInt64LE(1_000_000n);
  priceAndExpiry.writeBigUInt64LE(1795679934420n, 8);
  const param = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest + priceAndExpiry.toString('hex'), 'hex');
  const returns = ReturnValue.fromBuffer(Buffer.concat([param, Buffer.from([1, 0])]));
  const creator = AccountAddress.fromBase58(input.creator);
  const receiveName = ReceiveName.fromString('cleared.createOffer');
  const hashes = ['01'.repeat(32), '02'.repeat(32)];
  const previousBlock = BlockHash.fromHexString('03'.repeat(32));
  const block = BlockHash.fromHexString('04'.repeat(32));
  const events = hashes.map((hash) => ({
    sender: creator,
    hash: TransactionHash.fromHexString(hash),
    transactionType: 'update',
    events: [{
      tag: 'Updated', address: CLEARED_CONTRACT, receiveName, amount: CcdAmount.fromMicroCcd(0n),
      instigator: { type: 'AddressAccount', address: creator }, message: Parameter.fromBuffer(param),
    }],
  }));
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash: block, blockParent: previousBlock, blockSlotTime: new Date(), finalized: true }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(proof.module) }; },
    async getBlockItemStatus() { return { status: 'finalized', outcome: { blockHash: block, summary: events[1] } }; },
    async *getBlockTransactionEvents() { yield* events; },
    async invokeContract({ method, parameter }, queriedBlock) {
      if (BlockHash.equals(queriedBlock, block) && Buffer.from(Parameter.toBuffer(parameter)).readBigUInt64LE() < 2n) {
        return { tag: 'success', returnValue: returns };
      }
      return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: CLEARED_CONTRACT, receiveName: method, rejectReason: -2 } };
    },
  };
  const result = await createBuyerActions(client, LEGACY_V2_DEPLOYMENT).recoverCreation({ txHash: hashes[1], kind: 'offer' });
  assert.equal(result.id, '1');
  assert.equal(result.txHash, hashes[1]);
});


test('recovers identical permit publications in order alongside a direct offer', async () => {
  const deployment = CREATOR_PERMIT_DEPLOYMENT;
  const priceAndExpiry = Buffer.alloc(16);
  priceAndExpiry.writeBigUInt64LE(650_000n);
  priceAndExpiry.writeBigUInt64LE(1795679934420n, 8);
  const prefix = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest + priceAndExpiry.toString('hex'), 'hex');
  const returns = ReturnValue.fromBuffer(Buffer.concat([prefix, Buffer.from([1, 0])]));
  const [creator, first, second] = [input.creator, proof.grant.agent, proof.grant.principal].map(AccountAddress.fromBase58);
  const prior = BlockHash.fromHexString('03'.repeat(32));
  const block = BlockHash.fromHexString('04'.repeat(32));
  const create = (index, sender, method, suffix = Buffer.alloc(0)) => ({
    sender, hash: TransactionHash.fromHexString(index.toString(16).padStart(64, '0')), transactionType: 'update',
    events: [{ tag: 'Updated', address: deployment.contract, receiveName: ReceiveName.fromString(`cleared.${method}`),
      instigator: { type: 'AddressAccount', address: sender }, amount: CcdAmount.fromMicroCcd(0n),
      message: Parameter.fromBuffer(Buffer.concat([prefix, suffix])) }],
  });
  const transactions = [create(1, first, 'createOfferWithPermit', Buffer.from([2])),
    create(2, creator, 'createOffer'), create(3, second, 'createOfferWithPermit', Buffer.from([3]))];
  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash: block, blockParent: prior, blockSlotTime: new Date(), finalized: true }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(deployment.moduleRef) }; },
    async getBlockItemStatus(hash) {
      const summary = transactions.find((tx) => TransactionHash.equals(tx.hash, hash));
      return { status: 'finalized', outcome: { blockHash: block, summary } };
    },
    async *getBlockTransactionEvents() { yield* transactions; },
    async invokeContract({ method, parameter }, queriedBlock) {
      if (ReceiveName.toString(method) === 'cleared.getRegistry') {
        const registry = Buffer.alloc(16);
        registry.writeBigUInt64LE(TESTNET_REGISTRY.index);
        registry.writeBigUInt64LE(TESTNET_REGISTRY.subindex, 8);
        return { tag: 'success', returnValue: ReturnValue.fromBuffer(registry) };
      }
      const count = BlockHash.equals(queriedBlock, block) ? 4n : 1n;
      if (Buffer.from(Parameter.toBuffer(parameter)).readBigUInt64LE() < count) {
        return { tag: 'success', returnValue: returns };
      }
      return { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: deployment.contract,
        receiveName: method, rejectReason: -2 } };
    },
  };
  const actions = createBuyerActions(client, deployment);
  const tx = (index) => TransactionHash.toHexString(transactions[index].hash);
  assert.equal((await actions.recoverCreatorPermit(tx(0))).id, '1');
  assert.equal((await actions.recoverCreation({ txHash: tx(1), kind: 'offer' })).id, '2');
  assert.equal((await actions.recoverCreatorPermit(tx(2))).id, '3');
});

test('persists exact approval before signing and recovers a funded mandate after the response is lost', async (t) => {
  const agency = AccountAddress.fromBase58(proof.grant.principal);
  const delegate = AccountAddress.fromBase58(proof.grant.agent);
  const issuer = AccountAddress.fromBase58(input.creator);
  const sender = AccountAddress.toBase58(agency);
  const agentToken = BigInt(proof.grant.agentTokenId);
  const nonce = BigInt(proof.grant.expectedWalletNonce);
  const price = 1_000_000n;
  const cap = 1_500_000n;
  const expiry = Date.parse('2026-11-25T12:00:00Z');
  const deadline = Date.parse('2026-11-24T12:00:00Z');
  const blocks = [0, 1, 2].map((index) => ({
    blockHash: BlockHash.fromHexString((index + 16).toString(16).repeat(32)),
    blockParent: BlockHash.fromHexString('10'.repeat(32)),
    blockHeight: BigInt(index + 10),
    blockSlotTime: new Date(index < 2 ? `2026-11-23T12:00:0${index}Z` : deadline + 1),
    finalized: true,
  }));
  const registry = ContractAddress.create(12802, 0);
  const toU64 = (value) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
  };
  const terms = Buffer.from(proof.termsDocumentHex.slice(30) + proof.grant.termsDigest, 'hex');
  const offerBytes = Buffer.concat([terms, toU64(price), toU64(expiry), Buffer.from([1, 0])]);
  const authorityBytes = Buffer.concat([Buffer.from([8]), toU64(agentToken), Buffer.from(AccountAddress.toBuffer(issuer)), Buffer.alloc(5)]);
  const txHash = '44'.repeat(32);
  let summary;
  let mandateBytes;
  let journal;
  let walletPrompts = 0;
  let head = blocks[0];

  const client = {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(proof.module) }; },
    async getBlockInfo(hash) { return hash ? blocks.find((block) => BlockHash.equals(block.blockHash, hash)) : head; },
    async getBlocksAtHeight(height) { return [blocks[Number(height - 10n)].blockHash]; },
    async getAccountInfo(account, hash) {
      const advanced = AccountAddress.equals(account, agency) && !BlockHash.equals(hash, blocks[0].blockHash);
      return { accountAddress: account, accountNonce: SequenceNumber.create(advanced ? 10 : 9) };
    },
    async getBlockItemStatus(hash) {
      assert.equal(TransactionHash.toHexString(hash), txHash);
      return { status: 'finalized', outcome: { blockHash: blocks[1].blockHash, summary } };
    },
    async *getBlockTransactionEvents(hash) { if (BlockHash.equals(hash, blocks[1].blockHash)) yield summary; },
    async invokeContract({ contract, method, parameter }, block) {
      const name = ReceiveName.toString(method);
      const id = name.startsWith('cleared.') && Buffer.from(Parameter.toBuffer(parameter)).readBigUInt64LE();
      let output;
      if (ContractAddress.equals(contract, registry)) output = name.endsWith('agentOf') ? authorityBytes : toU64(nonce);
      if (name === 'cleared.getOffer' && id === 0n) output = offerBytes;
      if (name === 'cleared.getMandate' && id === 0n && BlockHash.equals(block, blocks[1].blockHash)) output = mandateBytes;
      return output ? { tag: 'success', returnValue: ReturnValue.fromBuffer(output) }
        : { tag: 'failure', reason: { tag: 'RejectedReceive', contractAddress: contract, receiveName: method, rejectReason: -2 } };
    },
  };

  const wallet = {
    getSelectedChain: async () => TESTNET_GENESIS,
    requestAccounts: async () => [sender],
    async sendTransaction(account, _type, payload, object) {
      walletPrompts += 1;
      assert.equal(account, sender);
      assert(journal, 'approval must be durable before the wallet is called');
      const intent = JSON.parse(journal);
      assert.equal(intent.parameter, encodePurchaseCall('createMandate', object));
      assert.deepEqual([intent.sender, intent.accountNonce, intent.amountMicroCcd], [sender, '9', '1500000']);
      mandateBytes = Buffer.concat([
        Buffer.from(AccountAddress.toBuffer(agency)), Buffer.from(AccountAddress.toBuffer(delegate)),
        terms, toU64(cap), toU64(deadline), Buffer.from([0, 0]),
      ]);
      summary = {
        sender: agency, transactionType: 'update', hash: TransactionHash.fromHexString(txHash),
        events: [{ tag: 'Updated', address: payload.address, receiveName: payload.receiveName, amount: payload.amount,
          message: Parameter.fromBuffer(Buffer.from(intent.parameter, 'hex')), instigator: { type: 'AddressAccount', address: agency } }],
      };
      head = blocks[1];
      throw new Error('wallet channel disconnected after submission');
    },
  };

  const browser = createBuyerActions(client, LEGACY_V2_DEPLOYMENT);
  const brief = await validateBrief(input);
  const funding = { wallet, account: sender, delegate: AccountAddress.toBase58(delegate),
    brief, plan: await browser.plan(brief), redeemBy: deadline };
  await t.test('refuses a stale wallet prompt when the revision changes during approval reservation', async () => {
    let current = true;
    const changed = new Error('Campaign revision changed');
    await assert.rejects(browser.fundMandate({
      ...funding,
      async beforeApproval(intent) {
        await Promise.resolve();
        journal = JSON.stringify(intent);
        current = false;
      },
      beforeSend() {
        if (!current) throw changed;
      },
    }), (error) => error.code === 'WALLET_NOT_REQUESTED' && error.cause === changed);
    assert.equal(JSON.parse(journal).kind, 'mandate');
    assert.equal(walletPrompts, 0);
    assert.equal(mandateBytes, undefined);
    journal = undefined;
  });
  await assert.rejects(browser.fundMandate({
    ...funding,
    beforeApproval(intent) { journal = JSON.stringify(intent); },
  }), /wallet channel disconnected/);

  const reload = createBuyerActions(client, LEGACY_V2_DEPLOYMENT);
  const intent = JSON.parse(journal);
  const result = await reload.recoverApproval({ intent });
  assert.deepEqual([result.status, result.id, result.txHash, result.record.maxPrice], ['finalized', '0', txHash, '1500000']);
  await assert.rejects(reload.recoverApproval({ txHash, intent: {
    ...intent, blockHash: BlockHash.toHexString(head.blockHash), blockTimeMs: head.blockSlotTime.getTime(), accountNonce: '10',
  } }), { code: 'INVALID_TRANSACTION' });
  head = blocks[2];
  const unmatched = { ...intent, amountMicroCcd: '1700000' };
  assert.equal((await reload.recoverApproval({ intent: unmatched })).status, 'expired');
  await assert.rejects(reload.recoverApproval({ intent: { ...unmatched, expiresAtMs: deadline - 1 } }), { code: 'INVALID_APPROVAL' });
  assert.equal(walletPrompts, 1);

  head = blocks[1];
  const redeemIntent = { ...intent, kind: 'redeem', entrypoint: 'redeem', targetId: '0',
    amountMicroCcd: '0', parameter: encodePurchaseCall('redeem', [0n, 0n]),
  };
  summary = {
    sender: agency, transactionType: 'failed', failedTransactionType: 'update', hash: TransactionHash.fromHexString(txHash),
    rejectReason: { tag: 'RejectedReceive', contractAddress: CLEARED_CONTRACT, receiveName: ReceiveName.fromString('cleared.redeem'),
      parameter: Parameter.fromBuffer(Buffer.from(redeemIntent.parameter, 'hex')), rejectReason: -10,
    },
  };
  assert.deepEqual(await reload.recoverApproval({ intent: redeemIntent }), {
    status: 'rejected', txHash, reason: 'RejectedReceive',
  });
});
