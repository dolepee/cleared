import {
  AccountAddress, AccountTransactionType, BlockHash, CcdAmount, ContractAddress, ContractEvent, Energy,
  Parameter, ReceiveName, TransactionHash, convertEnergyToMicroCcd, getEnergyCost,
} from '@concordium/web-sdk';
import { serializeSchemaType, serializeTypeValue } from '@concordium/web-sdk/schema';
import { connectWallet, readSellerAuthority } from './buyer.mjs';
import { createReadClient, TESTNET_GENESIS } from './chain.mjs';
import { TESTNET_REGISTRY } from './deployments.mjs';
import { bindingParameter, createBindingRequest, readBindingProof } from './registry-binding.mjs';
import { ensure, VerificationError } from './rights-scope.mjs';

const methods = { register: 'CIS-8004.register', bind: 'CIS-8004.setAgentWallet' };
const registration = '0000000000000000';
const maxQuoteAge = 120_000;
const hashPattern = /^[a-f0-9]{64}$/i;
const notPayable = -2147483636;

function methodFor(kind) {
  ensure(Object.hasOwn(methods, kind), 'REGISTRY_ACTION', 'Choose registration or delegate binding.');
  return ReceiveName.fromString(methods[kind]);
}

function walletAddress(value) {
  try { return AccountAddress.fromBase58(String(value ?? '').trim()); }
  catch { throw new VerificationError('REGISTRY_ACCOUNT', 'Choose a valid Concordium testnet account.'); }
}

function addressHex(address) {
  return Array.from(AccountAddress.toBuffer(address), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function checkedToken(value) {
  const id = String(value ?? '').trim();
  ensure(/^(0|[1-9]\d{0,19})$/.test(id) && BigInt(id) < 2n ** 64n, 'REGISTRY_TOKEN', 'Enter the registry agent ID.');
  return id;
}

function tokenFromWire(hex) {
  ensure(/^[a-f0-9]{16}$/.test(hex), 'REGISTRY_RECEIPT', 'The registry receipt has no valid agent ID.');
  const bytes = Uint8Array.from(hex.match(/../g), (pair) => Number.parseInt(pair, 16));
  return new DataView(bytes.buffer).getBigUint64(0, true).toString();
}

function walletSchema(parameter) {
  const schema = Uint8Array.from(serializeSchemaType({ type: 'ByteArray', size: parameter.length / 2 }));
  ensure(Parameter.toHexString(serializeTypeValue(parameter, schema.buffer, true)) === parameter,
    'REGISTRY_PARAMETER', 'The wallet schema could not preserve the exact transaction bytes.');
  return { type: 'parameter', value: btoa(String.fromCharCode(...schema)) };
}

function fees(simulation, parameters, payload, message) {
  const used = simulation.usedEnergy?.value;
  const limit = parameters.blockEnergyLimit?.value;
  ensure(typeof used === 'bigint' && typeof limit === 'bigint' && used > 0n && used <= limit,
    'REGISTRY_FEE_UNAVAILABLE', 'The node returned no valid registry energy estimate.');
  const execution = used + (used + 4n) / 5n;
  ensure(execution <= limit, 'REGISTRY_FEE_UNAVAILABLE', 'The registry execution exceeds the block energy limit.');
  const overhead = getEnergyCost(AccountTransactionType.Update,
    { ...payload, message, maxContractExecutionEnergy: Energy.create(execution) }, 1n);
  ensure(overhead.value <= limit, 'REGISTRY_FEE_UNAVAILABLE', 'The registry transaction exceeds the block energy limit.');
  return { execution, fee: convertEnergyToMicroCcd(overhead, parameters).microCcdAmount };
}

async function registrySnapshot({ client, block }) {
  const [network, info] = await Promise.all([client.getConsensusStatus(), client.getBlockInfo(block)]);
  ensure(BlockHash.toHexString(network.genesisBlock) === TESTNET_GENESIS, 'WRONG_NETWORK', 'Use Concordium testnet.');
  ensure(info.finalized && (!block || BlockHash.equals(info.blockHash, block)), 'NOT_FINALIZED',
    'Wait for the registry transaction to finalize.');
  return { block: info.blockHash, parent: info.blockParent, height: info.blockHeight, blockTimeMs: info.blockSlotTime.getTime() };
}

async function matchLostApproval({ client, snapshot, account, finalized, summary, tx, method, parameter, intent }) {
  ensure(
    typeof intent.blockHash === 'string' && hashPattern.test(intent.blockHash) &&
    typeof intent.accountNonce === 'string' && /^(0|[1-9]\d{0,19})$/.test(intent.accountNonce) &&
    typeof intent.parameter === 'string' && /^(?:[a-f0-9]{2}){8,122}$/.test(intent.parameter),
    'REGISTRY_APPROVAL_MISMATCH', 'The saved approval has no verifiable block, account nonce or transaction bytes.',
  );
  const mismatch = 'The transaction does not match the outstanding approval. Keep its reference and check the wallet.';
  const anchor = await snapshot({ client, block: BlockHash.fromHexString(intent.blockHash) });
  ensure(anchor.height < finalized.height && parameter === intent.parameter, 'REGISTRY_APPROVAL_MISMATCH', mismatch);
  const [atReview, before, after] = await Promise.all([
    client.getAccountInfo(account, anchor.block), client.getAccountInfo(account, finalized.parent),
    client.getAccountInfo(account, finalized.block),
  ]);
  const nonce = BigInt(intent.accountNonce);
  const first = before.accountNonce?.value;
  const next = after.accountNonce?.value;
  ensure(atReview.accountNonce?.value === nonce && typeof first === 'bigint' && typeof next === 'bigint' &&
    first <= nonce && nonce < next, 'REGISTRY_APPROVAL_MISMATCH', mismatch);
  let cursor = first;
  let matched = false;
  for await (const item of client.getBlockTransactionEvents(finalized.block)) {
    if (typeof item?.transactionType !== 'string' || !item.sender || !AccountAddress.isAlias(item.sender, account)) continue;
    if (cursor === nonce && TransactionHash.toHexString(item.hash) === tx) matched = true;
    cursor += 1n;
  }
  ensure(matched && cursor === next, 'REGISTRY_APPROVAL_MISMATCH', mismatch);
  if (summary.transactionType === 'failed') {
    const refused = summary.rejectReason;
    ensure(summary.failedTransactionType === 'update' && refused?.tag === 'RejectedReceive' &&
      ContractAddress.instanceOf(refused.contractAddress) && ReceiveName.instanceOf(refused.receiveName) &&
      ContractAddress.equals(refused.contractAddress, TESTNET_REGISTRY) &&
      ReceiveName.toString(refused.receiveName) === ReceiveName.toString(method) &&
      Number.isInteger(refused.rejectReason) && refused.rejectReason < 0 && refused.rejectReason !== notPayable,
    'REGISTRY_APPROVAL_MISMATCH', mismatch);
  }
}

export function createRegistryActions(client = createReadClient(), options = {}) {
  const { now = Date.now, snapshot = registrySnapshot, readAgent = readSellerAuthority } = options;
  const issuedQuotes = new WeakMap();

  async function ownedAgent(owner, tokenId, block) {
    const agent = await readAgent(checkedToken(tokenId), { block, client });
    ensure(agent.owner === AccountAddress.toBase58(owner) && agent.status === 0, 'REGISTRY_OWNER',
      'Select an active registry agent owned by this connected account.');
    return { tokenId: agent.agentTokenId, owner: agent.owner, wallet: agent.wallet, nonce: agent.nonce };
  }

  async function lookup({ owner, tokenId }) {
    const { block } = await snapshot({ client });
    return ownedAgent(walletAddress(owner), tokenId, block);
  }

  async function primaryDelegate(owner, input, block) {
    const address = walletAddress(input);
    const target = AccountAddress.toBase58(address);
    const info = await client.getAccountInfo(address, block);
    ensure(AccountAddress.toBase58(info.accountAddress) === target && target !== owner,
      'REGISTRY_DELEGATE', 'Use the primary address of a separate, existing testnet delegate account.');
    return target;
  }

  async function requestBinding({ owner, tokenId, delegate }) {
    const account = walletAddress(owner);
    const { block } = await snapshot({ client });
    const [agent, target] = await Promise.all([
      ownedAgent(account, tokenId, block), primaryDelegate(AccountAddress.toBase58(account), delegate, block),
    ]);
    ensure(agent.wallet !== target, 'REGISTRY_ALREADY_BOUND', 'This agent already uses the selected delegate. Use the existing binding.');
    return createBindingRequest({ ...agent, delegate: target }, now());
  }

  async function quote(input) {
    const { kind, proof, tokenId, delegate } = input;
    const method = methodFor(kind);
    const invoker = walletAddress(input.owner);
    const owner = AccountAddress.toBase58(invoker);
    const { block, blockTimeMs } = await snapshot({ client });
    let parameter = registration;
    let reviewed = { owner, kind };
    if (kind === 'bind') {
      const signed = readBindingProof(proof, now());
      const expected = signed.request;
      ensure(expected.owner === owner && expected.tokenId === checkedToken(tokenId) &&
        expected.delegate === AccountAddress.toBase58(walletAddress(delegate)),
      'REGISTRY_PROOF_MISMATCH', 'The proof does not match this owner, agent ID and delegate.');
      const [agent] = await Promise.all([
        ownedAgent(invoker, expected.tokenId, block), primaryDelegate(owner, expected.delegate, block),
      ]);
      ensure(agent.nonce === expected.nonce && agent.wallet !== expected.delegate,
        'REGISTRY_BINDING_CHANGED', 'The registry wallet or nonce changed. Create a new request or use the current binding.');
      reviewed = { ...reviewed, tokenId: expected.tokenId, delegate: expected.delegate, proof: signed };
      parameter = bindingParameter(signed, now());
    }
    const payload = { address: TESTNET_REGISTRY, receiveName: method, amount: CcdAmount.zero() };
    const message = Parameter.fromHexString(parameter);
    const [simulation, parameters, info, nonce] = await Promise.all([
      client.invokeContract({ invoker, contract: payload.address, method, parameter: message, amount: payload.amount }, block),
      client.getBlockChainParameters(block), client.getAccountInfo(invoker, block), client.getNextAccountNonce(invoker),
    ]);
    const age = now() - blockTimeMs;
    ensure(Number.isSafeInteger(age) && age >= -5_000 && age <= maxQuoteAge, 'REGISTRY_QUOTE_STALE',
      'The finalized node snapshot is too old. Check the fee again.');
    ensure(info?.accountAddress && AccountAddress.equals(info.accountAddress, invoker) &&
      typeof info.accountAvailableBalance?.microCcdAmount === 'bigint', 'REGISTRY_BALANCE',
    'Could not confirm the funding account and spendable test CCD.');
    ensure(nonce?.allFinal && nonce.nonce?.value === info.accountNonce?.value &&
      typeof nonce.nonce?.value === 'bigint', 'REGISTRY_OWNER_PENDING',
    'Wait for the earlier testnet wallet transaction to finalize before approving another.');
    const credentials = info.accountCredentials;
    const keys = credentials?.[0]?.value?.contents?.credentialPublicKeys;
    ensure(info.accountThreshold === 1 && keys?.threshold === 1 && typeof keys.keys?.[0]?.verifyKey === 'string',
      'REGISTRY_FEE_UNAVAILABLE', 'Fee estimation requires a testnet wallet account with one signing key.');
    ensure(simulation?.tag === 'success', 'REGISTRY_REFUSED',
      'The registry refused this transaction in simulation. Check the active agent and current proof.');
    const { execution, fee } = fees(simulation, parameters, payload, message);
    const available = info.accountAvailableBalance.microCcdAmount;
    const result = Object.freeze({ ...reviewed, proof: undefined, feeMicroCcd: fee.toString(),
      availableMicroCcd: available.toString(), maxExecutionEnergy: execution.toString(), canAfford: available >= fee });
    issuedQuotes.set(result, { reviewed, parameter, payload, execution, fee, at: now(),
      blockHash: BlockHash.toHexString(block), accountNonce: nonce.nonce.value.toString() });
    return result;
  }

  async function submit({ wallet, quote: previous, stillCurrent = () => true, beforeSend }) {
    const initial = issuedQuotes.get(previous);
    ensure(initial && previous.canAfford && now() - initial.at <= maxQuoteAge && stillCurrent(),
      'REGISTRY_REVIEW_REQUIRED', 'Check and review the current fee before opening the wallet.');
    issuedQuotes.delete(previous);
    const { provider, accounts } = await connectWallet(wallet);
    const selected = await provider.getMostRecentlySelectedAccount?.();
    ensure(accounts.includes(previous.owner) && (!selected || selected === previous.owner),
      'REGISTRY_OWNER', 'Select the account that reviewed this transaction in Concordium Wallet for Web.');
    const refreshed = await quote(initial.reviewed);
    const latest = issuedQuotes.get(refreshed);
    issuedQuotes.delete(refreshed);
    ensure(refreshed.canAfford && latest.fee <= initial.fee && latest.parameter === initial.parameter && stillCurrent(),
      'REGISTRY_REVIEW_CHANGED', 'The fee, balance or selected registry action changed. Review again before approving.');
    const schema = walletSchema(latest.parameter);
    beforeSend?.({ blockHash: latest.blockHash, accountNonce: latest.accountNonce, parameter: latest.parameter });
    let txHash;
    try {
      txHash = await provider.sendTransaction(previous.owner, AccountTransactionType.Update,
        { ...latest.payload, maxContractExecutionEnergy: Energy.create(latest.execution) }, latest.parameter, schema);
    } catch (cause) {
      if (cause?.code === 4001 || cause?.code === '4001') {
        throw new VerificationError('WALLET_DECLINED', 'The wallet approval was declined.', { cause });
      }
      throw new VerificationError('APPROVAL_UNCERTAIN', 'The wallet did not confirm submission. Check its transaction history before sending again.', { cause });
    }
    ensure(typeof txHash === 'string' && hashPattern.test(txHash), 'APPROVAL_UNCERTAIN',
      'The wallet response did not contain a valid hash. Check its history before sending again.');
    return { txHash: txHash.toLowerCase() };
  }

  async function recover({ owner, kind, txHash, tokenId, delegate, intent }) {
    const method = methodFor(kind);
    const account = walletAddress(owner);
    const tx = String(txHash ?? '').trim().toLowerCase();
    ensure(hashPattern.test(tx), 'REGISTRY_TRANSACTION', 'Enter the wallet’s registry transaction hash.');
    await snapshot({ client });
    let outcome;
    try { outcome = await client.getBlockItemStatus(TransactionHash.fromHexString(tx)); }
    catch (error) { if (error?.code !== 'NOT_FOUND') throw error; }
    if (outcome?.status !== 'finalized') return { status: 'pending', txHash: tx };
    const { summary, blockHash } = outcome.outcome;
    ensure(summary?.hash && TransactionHash.toHexString(summary.hash) === tx && summary.sender &&
      AccountAddress.equals(summary.sender, account), 'REGISTRY_TRANSACTION', 'The finalized transaction belongs to a different wallet.');
    const finalized = await snapshot({ client, block: blockHash });
    if (summary.transactionType === 'failed') {
      if (intent) {
        const rejectedParameter = summary.rejectReason?.parameter;
        await matchLostApproval({ client, snapshot, account, finalized, summary, tx, method, intent,
          parameter: Parameter.instanceOf(rejectedParameter) ? Parameter.toHexString(rejectedParameter) : undefined });
      }
      return { status: 'rejected', txHash: tx, ...(intent && { matchesPending: true }) };
    }
    const update = summary.events?.find((event) => event.tag === 'Updated' &&
      ContractAddress.equals(event.address, TESTNET_REGISTRY) && ReceiveName.toString(event.receiveName) === ReceiveName.toString(method) &&
      event.instigator?.type === 'AddressAccount' && AccountAddress.equals(event.instigator.address, account) &&
      event.amount?.microCcdAmount === 0n);
    ensure(summary.transactionType === 'update' && update, 'REGISTRY_TRANSACTION', 'Choose a direct update for the selected registry action.');
    const parameter = Parameter.toHexString(update.message);
    if (intent) await matchLostApproval({ client, snapshot, account, finalized, summary, tx, method, parameter, intent });
    let id;
    let target;
    if (kind === 'register') {
      const events = (update.events ?? []).map(ContractEvent.toHexString)
        .filter((event) => event.startsWith('f008') && event.slice(20, 84) === addressHex(account));
      ensure(parameter === registration && events.length === 1, 'REGISTRY_RECEIPT',
        'The transaction does not contain one direct native agent registration for this account.');
      id = tokenFromWire(events[0].slice(4, 20));
    } else {
      target = AccountAddress.toBase58(walletAddress(delegate));
      id = checkedToken(tokenId);
      ensure(parameter.length === 244 && parameter.startsWith('08') && tokenFromWire(parameter.slice(2, 18)) === id &&
        parameter.slice(18, 82) === addressHex(walletAddress(target)), 'REGISTRY_RECEIPT',
      'The transaction does not match this agent and delegate.');
    }
    const matched = intent ? { matchesPending: true } : {};
    const stale = { status: 'stale', txHash: tx, tokenId: id, ...matched };
    try {
      const [atSettlement, latest] = await Promise.all([
        ownedAgent(account, id, finalized.block), lookup({ owner, tokenId: id }),
      ]);
      if (target && (atSettlement.wallet !== target || latest.wallet !== target || latest.nonce !== atSettlement.nonce)) return stale;
      return { ...latest, status: 'finalized', txHash: tx, ...matched };
    } catch (error) {
      if (error.code === 'REGISTRY_OWNER') return stale;
      throw error;
    }
  }

  return { lookup, requestBinding, quote, submit, recover };
}
