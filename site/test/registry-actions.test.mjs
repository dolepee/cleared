import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccountAddress, AccountTransactionType, CcdAmount, ContractEvent, Energy, Parameter, ReceiveName, SequenceNumber, TransactionHash,
} from '@concordium/web-sdk';
import { serializeTypeValue } from '@concordium/web-sdk/schema';
import { TESTNET_GENESIS } from '../chain.mjs';
import { TESTNET_REGISTRY } from '../deployments.mjs';
import { createRegistryActions } from '../registry-actions.mjs';
import { bindingParameter, BINDING_PROOF, createBindingRequest } from '../registry-binding.mjs';

const now = Date.parse('2026-11-21T12:00:00Z');
const actor = (value) => AccountAddress.fromBuffer(Buffer.alloc(32, value));
const owner = AccountAddress.toBase58(actor(7));
const delegate = AccountAddress.toBase58(actor(8));
const tokenId = '1324';
const register = { owner, kind: 'register' };
const request = createBindingRequest({ owner, delegate, tokenId, nonce: '0' }, now);
const proof = { format: BINDING_PROOF, request, signature: 'ba'.repeat(64) };
const bind = { owner, kind: 'bind', tokenId, delegate, proof };
const txHash = '42'.repeat(32);

function fixture() {
  const state = { time: now, nonce: '0', wallet: null, rate: 1n, signed: 0 };
  const client = {
    async getAccountInfo(address) {
      return { accountAddress: address, accountNonce: SequenceNumber.create(1), accountThreshold: 1,
        accountAvailableBalance: CcdAmount.fromCcd(100), accountCredentials: { 0: { value: { contents: {
          credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: 'aa'.repeat(32) } } },
        } } } } };
    },
    async getBlockChainParameters() {
      return { blockEnergyLimit: Energy.create(100_000n), euroPerEnergy: { numerator: state.rate, denominator: 1n },
        microGTUPerEuro: { numerator: 1n, denominator: 1n } };
    },
    async getNextAccountNonce() { return { nonce: SequenceNumber.create(1), allFinal: true }; },
    async invokeContract(call) {
      state.simulation = call;
      return { tag: 'success', usedEnergy: Energy.create(100n) };
    },
    async getBlockItemStatus() { return state.outcome; },
  };
  const actions = createRegistryActions(client, {
    now: () => state.time,
    snapshot: async ({ block }) => ({ block: block ?? 'latest', blockTimeMs: state.time }),
    readAgent: async (id, { block }) => {
      assert.equal(id, tokenId);
      return { owner, status: 0, agentTokenId: id, nonce: block === 'historic' ? '1' : state.nonce,
        wallet: block === 'historic' ? delegate : state.wallet };
    },
  });
  const wallet = {
    getSelectedChain: async () => TESTNET_GENESIS,
    requestAccounts: async () => [owner],
    getMostRecentlySelectedAccount: async () => owner,
    async sendTransaction(account, kind, payload, parameter, schema) {
      state.signed += 1;
      state.sent = { account, kind, payload, parameter, schema };
      return txHash;
    },
  };
  return { actions, state, wallet };
}

test('sends only the simulated registry bytes with the reviewed fee and a zero attached amount', async () => {
  const { actions, state, wallet } = fixture();
  const reviewed = await actions.quote(bind);
  assert.equal(reviewed.maxExecutionEnergy, '120');
  assert.equal(reviewed.feeMicroCcd, '454');
  assert.equal(state.signed, 0);
  assert.deepEqual(await actions.submit({ wallet, quote: reviewed }), { txHash });
  const { account, kind, payload, parameter, schema } = state.sent;
  assert.equal(account, owner);
  assert.equal(kind, AccountTransactionType.Update);
  assert.equal(ReceiveName.toString(payload.receiveName), 'CIS-8004.setAgentWallet');
  assert.equal(payload.amount.microCcdAmount, 0n);
  assert.equal(parameter, bindingParameter(proof, now));
  assert.equal(Parameter.toHexString(state.simulation.parameter), parameter);
  const schemaBytes = Uint8Array.from(Buffer.from(schema.value, 'base64'));
  assert.equal(Parameter.toHexString(serializeTypeValue(parameter, schemaBytes.buffer, true)), parameter);
  await assert.rejects(actions.submit({ wallet, quote: reviewed }), { code: 'REGISTRY_REVIEW_REQUIRED' });
  assert.equal(state.signed, 1);
});

test('requires a fresh owner, exact proof and fee review before a wallet can send', async () => {
  const { actions, state, wallet } = fixture();
  await assert.rejects(actions.quote({ ...bind, delegate: owner }), { code: 'REGISTRY_PROOF_MISMATCH' });
  const approved = await actions.quote(bind);
  state.nonce = '1';
  await assert.rejects(actions.submit({ wallet, quote: approved }), { code: 'REGISTRY_BINDING_CHANGED' });
  const fresh = await actions.quote(register);
  state.rate = 2n;
  await assert.rejects(actions.submit({ wallet, quote: fresh }), { code: 'REGISTRY_REVIEW_CHANGED' });
  const reviewed = await actions.quote(register);
  await assert.rejects(actions.submit({ wallet: { ...wallet, getMostRecentlySelectedAccount: async () => delegate }, quote: reviewed }),
    { code: 'REGISTRY_OWNER' });
  assert.equal(state.signed, 0);
});

test('recovers only the finalized registry action for this owner and checks the current binding', async () => {
  const { actions, state } = fixture();
  const update = { tag: 'Updated', address: TESTNET_REGISTRY, amount: CcdAmount.zero(),
    instigator: { type: 'AddressAccount', address: actor(7) } };
  const summary = { hash: TransactionHash.fromHexString(txHash), sender: actor(7), transactionType: 'update' };
  state.outcome = { status: 'finalized', outcome: { blockHash: 'historic', summary } };
  const token = Buffer.alloc(8);
  token.writeBigUInt64LE(1324n);
  const event = ContractEvent.fromHexString('f008' + token.toString('hex') + '07'.repeat(32) + '000000');
  summary.events = [{ ...update, receiveName: ReceiveName.fromString('CIS-8004.register'),
    message: Parameter.fromHexString('0000000000000000'), events: [event] }];
  assert.equal((await actions.recover({ ...register, txHash })).tokenId, tokenId);
  await assert.rejects(actions.recover({ ...register, txHash, owner: delegate }), { code: 'REGISTRY_TRANSACTION' });

  summary.events = [{ ...update, receiveName: ReceiveName.fromString('CIS-8004.setAgentWallet'),
    message: Parameter.fromHexString(bindingParameter(proof, now)) }];
  state.wallet = delegate;
  state.nonce = '1';
  assert.equal((await actions.recover({ ...bind, txHash })).status, 'finalized');
  state.nonce = '3';
  assert.equal((await actions.recover({ ...bind, txHash })).status, 'stale');
  await assert.rejects(actions.recover({ ...bind, txHash, tokenId: '1325' }), { code: 'REGISTRY_RECEIPT' });
});
