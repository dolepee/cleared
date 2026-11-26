import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import {
  AccountAddress, AccountTransactionType, BlockHash, CcdAmount, ContractAddress, Energy, ModuleReference,
  Parameter, ReceiveName, ReturnValue, SequenceNumber, TransactionExpiry, TransactionHash, getAccountTransactionHash,
  getEnergyCost,
} from '@concordium/web-sdk';
import { DEFAULT_DEPLOYMENT, LEGACY_V2_DEPLOYMENT, TRUSTED_DEPLOYMENTS } from '../deployments.mjs';
import { TESTNET_GENESIS } from '../chain.mjs';
import { encodePurchaseCall } from '../buyer.mjs';
import { createJournal, runMandate } from '../../scripts/exercise-mandate.mjs';
import { readFinishedPurchaseJob } from '../../scripts/exercise-finished-mandate.mjs';

const delegate = AccountAddress.fromBuffer(Buffer.alloc(32, 7));
const block = BlockHash.fromHexString('44'.repeat(32));
const deposit = {
  agent: AccountAddress.toBase58(delegate), maxPrice: '1500000', redeemedOffer: null, refunded: false,
  redeemBy: String(Date.now() + 600_000),
};
const mandateId = '4';
const offerId = '8';
const fakeHash = '3f'.repeat(32);
const explicitTarget = { deployment: DEFAULT_DEPLOYMENT.id };
const originalPurchase = TRUSTED_DEPLOYMENTS.find(({ id }) => id === 'campaign-purchase');
const addressLabel = ({ contract }) => `${contract.index}/${contract.subindex}`;
const basePayload = {
  address: DEFAULT_DEPLOYMENT.contract, receiveName: ReceiveName.fromString('cleared.redeem'),
  amount: CcdAmount.zero(), maxContractExecutionEnergy: Energy.create(20_000n),
};
const unitFeeRates = {
  euroPerEnergy: { numerator: 1n, denominator: 1n }, microGTUPerEuro: { numerator: 1n, denominator: 1n },
  blockEnergyLimit: Energy.create(1_000_000n),
};

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-agent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, journal: createJournal(join(directory, 'state')) };
}

function fakeOps(overrides = {}) {
  return {
    selectedChain: async () => TESTNET_GENESIS,
    read: async () => ({ record: deposit, snapshot: { blockTimeMs: Date.now() } }),
    redeem: async ({ wallet, account }) => wallet.sendTransaction(account, AccountTransactionType.Update, basePayload, [4n, 8n]),
    checkTransaction: async () => ({ status: 'pending' }),
    ...overrides,
  };
}

function preflightClient(simulate = async () => ({ tag: 'success', usedEnergy: Energy.create(7609n) })) {
  const registryBytes = Buffer.alloc(16);
  registryBytes.writeBigUInt64LE(12802n);
  return {
    async getConsensusStatus() { return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS) }; },
    async getBlockInfo() { return { blockHash: block, blockParent: block, blockSlotTime: new Date(), finalized: true }; },
    async getInstanceInfo() { return { sourceModule: ModuleReference.fromHexString(DEFAULT_DEPLOYMENT.moduleRef) }; },
    async invokeContract(request, anchor) {
      assert.equal(anchor, block);
      if (ReceiveName.toString(request.method) === 'cleared.getRegistry') {
        return { tag: 'success', returnValue: ReturnValue.fromBuffer(registryBytes) };
      }
      return simulate(request);
    },
    async getBlockChainParameters(anchor) { assert.equal(anchor, block); return unitFeeRates; },
    async sendAccountTransaction() { assert.fail('blocked preflight cannot broadcast'); },
  };
}

test('default inspection runs through the approved redemption call with no signer or broadcast', async (t) => {
  const { journal } = await workspace(t);
  const outcome = await runMandate({ mandate: mandateId, signerPath: '/never/open' }, {
    client: { sendAccountTransaction: () => assert.fail('inspect cannot broadcast') },
    journal, ops: fakeOps(), prepare: () => assert.fail('inspect cannot prepare a signature'),
  });
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.deployment, DEFAULT_DEPLOYMENT.id);
  assert.equal(outcome.contract, addressLabel(DEFAULT_DEPLOYMENT));
  assert.equal(outcome.offerId, offerId);
  assert.equal(outcome.capMicroCcd, '1500000');
  assert.equal(await journal.read(mandateId), null);
});

test('inspection can quote the exact redemption fee without loading a signer or writing', async () => {
  const message = encodePurchaseCall('redeem', [4n, 8n]);
  const client = preflightClient(async ({ invoker, parameter }) => {
    assert.ok(AccountAddress.equals(invoker, delegate));
    assert.equal(Parameter.toHexString(parameter), message);
    return { tag: 'success', usedEnergy: Energy.create(7609n) };
  });
  const outcome = await runMandate({ ...explicitTarget, mandate: mandateId, quoteFee: true }, {
    client,
    journal: { read: async () => null, begin: () => assert.fail('inspection cannot journal a submission') },
    ops: fakeOps(),
    prepare: () => assert.fail('inspection cannot prepare a signature'),
  });
  const expected = getEnergyCost(AccountTransactionType.Update, {
    ...basePayload, message: Parameter.fromHexString(message), maxContractExecutionEnergy: Energy.create(9131n),
  }).value;
  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.offerId, offerId);
  assert.equal(outcome.maximumFeeAtQuoteMicroCcd, expected.toString());
});

test('wrong network, malformed ID and invalid redemption request cannot reach the signer', async (t) => {
  const { journal } = await workspace(t);
  const deps = { client: {}, journal, prepare: () => assert.fail('invalid operation must not sign') };
  await assert.rejects(runMandate({ ...explicitTarget, mandate: '18446744073709551616', execute: true }, {
    ...deps, ops: fakeOps(),
  }), { code: 'INVALID_MANDATE_ID' });
  await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute: true }, {
    ...deps, ops: fakeOps({ selectedChain: async () => '00'.repeat(32) }),
  }), { code: 'WRONG_NETWORK' });
  await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute: true }, {
    ...deps, ops: fakeOps({ redeem: ({ wallet, account }) => wallet.sendTransaction(account, 2, {
      ...basePayload, amount: CcdAmount.fromMicroCcd(1n),
    }, [4n, 8n]) }),
  }), { code: 'UNEXPECTED_WRITE_REQUEST' });
});

test('confirmed submission uses the dedicated signer, exact SDK hash, and never stores private material', async (t) => {
  const { directory, journal } = await workspace(t);
  const signerPath = join(directory, 'test-signer.json');
  const signingKey = randomBytes(32).toString('hex');
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(signingKey, 'hex')]);
  const privateKey = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
  const verifyKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  await writeFile(signerPath, JSON.stringify({ network: 'testnet', address: deposit.agent, signingKey }), { mode: 0o600 });
  let signedHash;
  let broadcasts = 0;
  const guardExpiry = Math.floor(Date.now() / 1000) * 1000 + 45_000;
  const invocation = { message: encodePurchaseCall('redeem', [4n, 8n]), limit: 9131n };
  const simulated = preflightClient(async ({ invoker, contract, method, parameter, amount }) => {
    assert.ok(AccountAddress.equals(invoker, delegate));
    assert.equal(contract, basePayload.address);
    assert.equal(method, basePayload.receiveName);
    assert.equal(Parameter.toHexString(parameter), invocation.message);
    assert.equal(amount.microCcdAmount, 0n);
    return { tag: 'success', usedEnergy: Energy.create(7609n) };
  });
  const expectedEnergy = getEnergyCost(AccountTransactionType.Update, {
    ...basePayload, message: Parameter.fromHexString(invocation.message), maxContractExecutionEnergy: Energy.create(invocation.limit),
  }).value;
  const client = {
    ...simulated,
    async getAccountInfo(sender, anchor) {
      assert.ok(AccountAddress.equals(sender, delegate));
      assert.equal(anchor, block);
      return {
        accountAddress: delegate, accountThreshold: 1,
        accountNonce: SequenceNumber.create(1), accountAvailableBalance: CcdAmount.fromMicroCcd(expectedEnergy),
        accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } } } } } },
      };
    },
    async getNextAccountNonce() { return { nonce: SequenceNumber.create(1), allFinal: true }; },
    async sendAccountTransaction(tx, signature) {
      ++broadcasts;
      signedHash = getAccountTransactionHash(tx, signature);
      assert.equal((await journal.read(mandateId)).txHash, signedHash);
      assert.equal(tx.payload.amount.microCcdAmount, 0n);
      assert.equal(Parameter.toHexString(tx.payload.message), invocation.message);
      assert.equal(tx.payload.maxContractExecutionEnergy.value, invocation.limit);
      assert.equal(+TransactionExpiry.toDate(tx.header.expiry), guardExpiry);
      return TransactionHash.fromHexString(signedHash);
    },
  };
  // This covers the execution allowance but omits the transaction overhead.
  await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute: true, signerPath, maxFee: '0.009131' }, {
    client, journal, executionEnabled: true, ops: fakeOps(),
  }), { code: 'NETWORK_FEE_BUDGET_EXCEEDED' });
  assert.equal(await journal.read(mandateId), null);
  // The former fixed allowance exceeds this budget. The exact quotation fits.
  const outcome = await runMandate({ ...explicitTarget, mandate: mandateId, execute: true, signerPath, maxFee: '0.010' }, {
    client, journal, executionEnabled: true, checkRedemption: async () => guardExpiry,
    ops: fakeOps({ checkTransaction: async ({ txHash }) => {
      assert.equal(txHash, signedHash);
      return { status: 'finalized', blockHash: '44'.repeat(32), parameter: encodePurchaseCall('redeem', [4n, 8n]),
        statusDetail: { outcome: { summary: { cost: 8142n } } } };
    } }),
  });
  const [entry] = await readdir(join(directory, 'state'));
  const text = await readFile(join(directory, 'state', entry), 'utf8');
  assert.equal(outcome.status, 'finalized');
  assert.equal(outcome.txHash, signedHash);
  assert.equal(JSON.parse(text).contract, addressLabel(DEFAULT_DEPLOYMENT));
  assert.equal(Date.parse(JSON.parse(text).expiresAt), guardExpiry);
  assert.equal(outcome.maximumFeeAtQuoteMicroCcd, expectedEnergy.toString());
  assert.equal(outcome.feeMicroCcd, '8142');
  assert.equal(outcome.releasePath, `/workspace/?view=release&tx=${signedHash}`);
  assert.equal(broadcasts, 1);
  assert.ok(!text.includes(signingKey));
  assert.doesNotMatch(text, /signature|signingKey|payload/);
});

test('fee preflight fails closed before opening the signer or journaling', async (t) => {
  const { journal } = await workspace(t);
  const request = { ...explicitTarget, mandate: mandateId, execute: true, signerPath: '/never/open', maxFee: '1' };
  const options = { journal, executionEnabled: true, ops: fakeOps() };
  for (const [simulate, code] of [
    [async () => { throw Error('node offline'); }, 'FEE_PREFLIGHT_UNAVAILABLE'],
    [async () => ({ tag: 'failure', usedEnergy: Energy.create(900n) }), 'REDEEM_SIMULATION_REJECTED'],
    [async () => ({ tag: 'success' }), 'INVALID_FEE_PREFLIGHT'],
    [async () => ({ tag: 'success', usedEnergy: Energy.create(0n) }), 'INVALID_FEE_PREFLIGHT'],
    [async () => ({ tag: 'success', usedEnergy: Energy.create(1_000_001n) }), 'INVALID_FEE_PREFLIGHT'],
    // The margin fits on its own, but the signed transaction would not.
    [async () => ({ tag: 'success', usedEnergy: Energy.create(833_333n) }), 'BLOCK_ENERGY_LIMIT_EXCEEDED'],
  ]) {
    await assert.rejects(runMandate(request, { ...options, client: preflightClient(simulate) }), { code });
  }
  assert.equal(await journal.read(mandateId), null);
});

test('finished-ad verification runs after fee preflight but before opening a signer or journaling', async (t) => {
  const { journal } = await workspace(t);
  let checks = 0;
  const client = {
    ...preflightClient(),
    async getAccountInfo() {
      return { accountAddress: delegate, accountThreshold: 1, accountNonce: SequenceNumber.create(1),
        accountAvailableBalance: CcdAmount.fromCcd(1),
        accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: '42'.repeat(32) } } } } } } },
      };
    },
    async getNextAccountNonce() { return { nonce: SequenceNumber.create(1), allFinal: true }; },
  };
  for (const execute of [true, false]) {
    await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute, quoteFee: !execute,
      signerPath: '/never/open', maxFee: '1' }, {
      client, journal, ops: fakeOps(), async checkRedemption(value) {
        ++checks;
        assert.equal(value.block, block);
        assert.equal(value.offerId, offerId);
        assert.ok(value.feeQuote > 0n);
        throw Object.assign(new Error('The signed extension expired'), { code: 'EXTENSION_TOO_LATE' });
      },
    }), { code: 'EXTENSION_TOO_LATE' });
  }
  assert.equal(checks, 2);
  assert.equal(await journal.read(mandateId), null);
});

test('finished-ad job preserves the exact approved Card bytes and requires a real redemption reserve', async () => {
  const card = '{"name":"Test agency"}\n';
  const job = { format: 'cleared.finished-purchase/1', policy: { mode: 'finished-file', evidence: 'paid',
    placement: {}, expected: { agent: {}, termsDigest: '42'.repeat(32) } }, authorization: {},
    cardBase64: Buffer.from(card).toString('base64'), maxRedemptionFeeMicroCcd: '60000000' };
  const read = readFinishedPurchaseJob(job);
  assert.equal(await read.card.text(), card);
  assert.equal(read.maxRedemptionFeeMicroCcd, 60_000_000n);
  for (const changes of [{ cardBase64: `${job.cardBase64}\n` }, { maxRedemptionFeeMicroCcd: '0' }, { maxRedemptionFeeMicroCcd: '18446744073709551616' }]) {
    assert.throws(() => readFinishedPurchaseJob({ ...job, ...changes }), { code: 'INVALID_FINISHED_JOB' });
  }
});

test('execution checks available balance and the finalized account before loading a signer', async (t) => {
  const { journal } = await workspace(t);
  const request = { ...explicitTarget, mandate: mandateId, execute: true, signerPath: '/never/open', maxFee: '1' };
  const accountInfo = {
    accountAddress: delegate, accountAmount: CcdAmount.fromCcd(10),
    accountNonce: SequenceNumber.create(1), accountAvailableBalance: CcdAmount.fromCcd(10),
  };
  for (const [accountOverride, liveNonce, code] of [
    [{ accountAvailableBalance: CcdAmount.fromMicroCcd(9131n) }, 1, 'DELEGATE_INSUFFICIENT_BALANCE'],
    [{ accountAvailableBalance: undefined }, 1, 'DELEGATE_BALANCE_UNAVAILABLE'],
    [{ accountAddress: AccountAddress.fromBuffer(Buffer.alloc(32, 8)) }, 1, 'DELEGATE_ACCOUNT_MISMATCH'],
    [{}, 2, 'DELEGATE_NONCE_NOT_FINAL'],
  ]) {
    const client = {
      ...preflightClient(),
      async getAccountInfo() { return { ...accountInfo, ...accountOverride }; },
      async getNextAccountNonce() { return { nonce: SequenceNumber.create(liveNonce), allFinal: true }; },
    };
    await assert.rejects(runMandate(request, { client, journal, ops: fakeOps() }), { code });
  }
  const stale = {
    ...preflightClient(),
    async getBlockInfo() {
      return { blockHash: block, blockParent: block, blockSlotTime: new Date(Date.now() - 121_000), finalized: true };
    },
  };
  await assert.rejects(runMandate(request, { client: stale, journal, ops: fakeOps() }), { code: 'FEE_PREFLIGHT_STALE' });
  assert.equal(await journal.read(mandateId), null);
});

test('duplicate numeric IDs and module references stay scoped to explicitly selected execution contracts', async (t) => {
  const { directory, journal } = await workspace(t);
  const another = { ...DEFAULT_DEPLOYMENT, id: 'keyed-purchase-fixture', contract: ContractAddress.create(13100, 0) };
  const deployments = [DEFAULT_DEPLOYMENT, another];
  const otherJournal = createJournal(join(directory, 'state'), another);
  await claimInterruptedAttempt(journal, Date.now() + 60_000);
  const request = { mandate: mandateId, execute: true, maxFee: '1' };
  await assert.rejects(runMandate(request, { journal, client: {}, ops: fakeOps() }), { code: 'DEPLOYMENT_REQUIRED' });
  await assert.rejects(runMandate(request, { deployments, journal, client: {}, ops: fakeOps() }), { code: 'DEPLOYMENT_REQUIRED' });
  await assert.rejects(runMandate({ ...request, deployment: 'unknown' }, { deployments, journal, client: {}, ops: fakeOps() }),
    { code: 'UNKNOWN_DEPLOYMENT' });
  assert.equal(await otherJournal.read(mandateId), null);
  const otherHash = '4f'.repeat(32);
  const outcome = await runMandate({ ...request, deployment: another.id }, {
    deployments, journal: otherJournal, client: { async sendAccountTransaction() {} }, finalityChecks: 1,
    ops: fakeOps({ redeem: ({ wallet, account }) => wallet.sendTransaction(account, AccountTransactionType.Update,
      { ...basePayload, address: another.contract }, [4n, 8n]) }),
    prepare: async ({ deployment }) => {
      assert.equal(deployment, another);
      return { hash: otherHash, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
  });
  assert.equal(outcome.contract, '13100/0');
  assert.equal((await otherJournal.read(mandateId)).txHash, otherHash);
  assert.equal((await journal.read(mandateId)).txHash, fakeHash);
});

test('an explicitly selected legacy mandate can be inspected or recovered without authorizing execution', async (t) => {
  const { directory } = await workspace(t);
  const deployment = LEGACY_V2_DEPLOYMENT;
  const journal = createJournal(join(directory, 'state'), deployment);
  const request = { mandate: mandateId, deployment: deployment.id };
  const deps = { client: {}, journal, prepare: () => assert.fail('legacy mandate must not sign') };
  const ops = fakeOps({ redeem: ({ wallet, account }) => wallet.sendTransaction(account, AccountTransactionType.Update,
    { ...basePayload, address: deployment.contract }, [4n, 8n]) });
  const ready = await runMandate(request, { ...deps, ops });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.deployment, deployment.id);
  await assert.rejects(runMandate({ ...request, execute: true, maxFee: '1' }, { ...deps, ops }),
    { code: 'CAMPAIGN_PURCHASE_GUARD_REQUIRED' });
  const recovered = await runMandate(request, {
    ...deps, ops: fakeOps({
      read: async () => ({ record: { ...deposit, redeemedOffer: offerId }, snapshot: { blockTimeMs: Date.now() } }),
      recoverGrant: async () => ({ offerId, tx: fakeHash, blockHash: BlockHash.toHexString(block) }),
    }),
  });
  assert.equal(recovered.status, 'already_redeemed');
  assert.equal(recovered.contract, '13096/0');
  assert.equal(recovered.txHash, fakeHash);
});

test('the original purchase pin still reconciles a pre-promotion module-only journal', async (t) => {
  const { directory, journal } = await workspace(t);
  assert.equal(addressLabel(originalPurchase), '13099/0');
  const stateDir = join(directory, 'state');
  const previous = createJournal(stateDir, originalPurchase);
  await previous.begin({
    network: 'testnet', moduleRef: originalPurchase.moduleRef, mandateId, offerId,
    txHash: fakeHash, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.deepEqual(await readdir(stateDir), [`${originalPurchase.moduleRef}-${mandateId}.json`]);
  assert.equal(await journal.read(mandateId), null);
  const result = await runMandate({ mandate: mandateId, deployment: originalPurchase.id }, {
    journal: previous, client: {}, prepare: () => assert.fail('recovery must not sign'),
    ops: fakeOps({ checkTransaction: async ({ txHash }) => {
      assert.equal(txHash, fakeHash);
      return { status: 'finalized', blockHash: BlockHash.toHexString(block), parameter: encodePurchaseCall('redeem', [4n, 8n]) };
    } }),
  });
  assert.equal(result.status, 'finalized');
  assert.equal(result.contract, '13099/0');
  assert.equal(result.txHash, fakeHash);
});

test('ambiguous broadcasts and simultaneous operators reconcile one stored hash without another send', async (t) => {
  const { journal } = await workspace(t);
  let broadcasts = 0;
  const client = { async sendAccountTransaction() { ++broadcasts; throw Error('timeout after request'); } };
  const ops = fakeOps();
  const deps = {
    client, journal, ops, finalityChecks: 1, executionEnabled: true,
    prepare: async () => ({ hash: fakeHash, expiresAt: new Date(Date.now() + 120000).toISOString() }),
  };
  const first = await Promise.all([
    runMandate({ ...explicitTarget, mandate: mandateId, execute: true, maxFee: '1' }, deps),
    runMandate({ ...explicitTarget, mandate: mandateId, execute: true, maxFee: '1' }, deps),
  ]);
  assert.ok(first.every((item) => item.status === 'uncertain' && item.txHash === fakeHash));
  const second = await runMandate({ mandate: mandateId }, {
    ...deps,
    ops: fakeOps({ selectedChain: async () => { throw Error('network down'); } }),
    prepare: () => assert.fail('retry cannot use the signer'),
  });
  assert.equal(second.txHash, fakeHash);
  assert.equal(broadcasts, 1);
});

test('execution requires duplicate protection and an explicit network-fee budget', async (t) => {
  const { journal } = await workspace(t);
  const deps = { client: {}, journal, ops: fakeOps(), prepare: () => assert.fail('unapproved execution must not sign') };
  await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute: true, maxFee: '1' }, {
    ...deps, executionEnabled: false,
  }), { code: 'CAMPAIGN_PURCHASE_GUARD_REQUIRED' });
  await assert.rejects(runMandate({ ...explicitTarget, mandate: mandateId, execute: true }, {
    ...deps, executionEnabled: true,
  }), { code: 'NETWORK_FEE_BUDGET_REQUIRED' });
});

async function claimInterruptedAttempt(journal, expiresAt) {
  assert.equal(await journal.begin({
    network: 'testnet', moduleRef: DEFAULT_DEPLOYMENT.moduleRef, mandateId, offerId,
    contract: addressLabel(DEFAULT_DEPLOYMENT),
    txHash: fakeHash, expiresAt: new Date(expiresAt).toISOString(),
  }), true);
}

test('a crash before broadcast can be retried only after a finalized post-expiry snapshot proves unused escrow', async (t) => {
  const { journal } = await workspace(t);
  const expiresAt = Date.now() - 1000;
  await claimInterruptedAttempt(journal, expiresAt);
  let finalizedTime = expiresAt;
  let broadcasts = 0;
  const newHash = '4f'.repeat(32);
  const deps = {
    client: { async sendAccountTransaction() { ++broadcasts; } },
    ops: fakeOps({
      read: async () => ({ record: deposit, snapshot: { blockTimeMs: finalizedTime } }),
      checkTransaction: async ({ txHash }) => txHash === fakeHash ? { status: 'pending' } : {
        status: 'finalized', blockHash: '44'.repeat(32), parameter: encodePurchaseCall('redeem', [4n, 8n]),
      },
    }),
    journal, finalityChecks: 1, executionEnabled: true,
    prepare: async () => ({ hash: newHash, expiresAt: new Date(Date.now() + 120000).toISOString() }),
  };
  const command = { ...explicitTarget, mandate: mandateId, execute: true, maxFee: '1', retry: true };
  assert.equal((await runMandate(command, deps)).status, 'uncertain');
  assert.equal(broadcasts, 0);
  finalizedTime += 1;
  const expired = await runMandate({ ...command, retry: false }, deps);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.retryAvailable, true);
  assert.equal(broadcasts, 0);
  const results = await Promise.all([runMandate(command, deps), runMandate(command, deps)]);
  assert.ok(results.every((result) => result.status === 'finalized' && result.txHash === newHash));
  assert.equal((await journal.read(mandateId)).previousTxHash, fakeHash);
  assert.equal(broadcasts, 1);
});

test('a finalized rejection exposes paid retry only with explicit execution and unused escrow', async (t) => {
  const { journal } = await workspace(t);
  await claimInterruptedAttempt(journal, Date.now() + 10000);
  let broadcasts = 0;
  const newHash = '9f'.repeat(32);
  const ops = fakeOps({
    checkTransaction: async ({ txHash }) => txHash === fakeHash
      ? { status: 'rejected', reason: 'RejectedReceive' } : { status: 'pending' },
  });
  const deps = {
    client: { async sendAccountTransaction() { ++broadcasts; } },
    journal, ops, executionEnabled: true, finalityChecks: 1,
    prepare: async () => ({ hash: newHash, expiresAt: new Date(Date.now() + 120000).toISOString() }),
  };
  const request = { ...explicitTarget, mandate: mandateId, execute: true, maxFee: '1' };
  assert.equal((await runMandate(request, deps)).retryAvailable, true);
  assert.equal(broadcasts, 0);
  const returned = await runMandate({ ...request, retry: true }, {
    ...deps, ops: { ...ops, read: async () => ({ record: { ...deposit, refunded: true }, snapshot: { blockTimeMs: Date.now() } }) },
  });
  assert.equal(returned.status, 'returned');
  assert.equal(broadcasts, 0);
  assert.equal((await runMandate({ ...request, retry: true }, deps)).txHash, newHash);
  assert.equal(broadcasts, 1);
});

test('a settled mandate can return its verified brand link and fee on a clean machine', async (t) => {
  const { journal } = await workspace(t);
  const record = { ...deposit, redeemedOffer: offerId };
  const snapshot = { blockTimeMs: Date.now() };
  const outcome = await runMandate({ ...explicitTarget, mandate: mandateId, execute: true }, {
    client: {}, journal, prepare: () => assert.fail('brand recovery cannot sign'),
    ops: fakeOps({
      read: async () => ({ record, snapshot }),
      recoverGrant: async (actual, anchor) => {
        assert.equal(actual, record);
        assert.equal(anchor, snapshot);
        return { offerId, tx: fakeHash, blockHash: '44'.repeat(32), feeMicroCcd: '8142' };
      },
    }),
  });
  assert.equal(outcome.status, 'already_redeemed');
  assert.equal(outcome.releasePath, `/workspace/?view=release&tx=${fakeHash}`);
  assert.equal(outcome.feeMicroCcd, '8142');
});

test('the delegate forwards explicit offer candidates when inspecting a large catalogue', async (t) => {
  const { journal } = await workspace(t);
  const offerIds = ['256', '257'];
  const outcome = await runMandate({ mandate: mandateId, offerIds }, {
    client: {}, journal,
    ops: fakeOps({
      redeem: async (args) => {
        assert.deepEqual(args.offerIds, offerIds);
        return fakeOps().redeem(args);
      },
    }),
  });
  assert.equal(outcome.status, 'ready');
});
