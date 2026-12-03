import {
  AccountAddress,
  BlockHash,
  ConcordiumGRPCWebClient,
  ContractAddress,
  ModuleReference,
  Parameter,
  ReceiveName,
  ReturnValue,
  TransactionHash,
} from '@concordium/web-sdk';
import { DEFAULT_DEPLOYMENT, TESTNET_REGISTRY, TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, utcDay, VerificationError } from './rights-scope.mjs';

export { VerificationError } from './rights-scope.mjs';

export const TESTNET_NODE = 'https://grpc.testnet.concordium.com:20000';
export const READ_TIMEOUT_MS = 10_000;
export const RETRY_DELAY_MS = 400;
export const RETRY_BUDGET_MS = 22_000;
export const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
export const CLEARED_CONTRACT = DEFAULT_DEPLOYMENT.contract;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function createReadClient() {
  const url = new URL(TESTNET_NODE);
  return new ConcordiumGRPCWebClient(`${url.protocol}//${url.hostname}`, Number(url.port), { timeout: READ_TIMEOUT_MS });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A public read can fail once for reasons that say nothing about the record: a
// dropped connection, a browser-level fetch failure or a deadline. Retry that
// class exactly once, inside a fixed wall-clock budget. Never retry a decision
// this module already made, so a scope refusal stays a refusal.
//
// Everything passed to this function is a read or a read-only contract
// simulation. No signer, wallet or submission is involved, so a retry cannot
// send a transaction.
export function isTransientReadError(error) {
  if (!error || error instanceof VerificationError) return false;
  const rawCode = error.code ?? error.cause?.code;
  // The browser SDK surfaces a protobuf-ts RpcError, whose code is the string
  // form of the gRPC enum; a numeric code can arrive from other callers.
  const code = typeof rawCode === 'string' ? rawCode.toUpperCase() : rawCode;
  if (code === 14 || code === 4 || code === 'UNAVAILABLE' || code === 'DEADLINE_EXCEEDED') return true;
  const message = `${error.message ?? ''} ${error.cause?.message ?? ''}`;
  return /failed to fetch|network ?error|load failed|fetch failed|connection (closed|reset)|socket|aborted|timed? ?out|UNAVAILABLE|DEADLINE_EXCEEDED/i.test(message);
}

export async function query(operation, {
  delayMs = RETRY_DELAY_MS,
  budgetMs = RETRY_BUDGET_MS,
  now = Date.now,
  wait: pause = wait,
} = {}) {
  const startedAt = now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error?.code === 'NOT_FOUND') {
        throw new VerificationError('NOT_FOUND', 'The record was not found on Concordium testnet. Check its reference and try again.');
      }
      // A verification decision already reached by the read is not a transport
      // problem. Surface it unchanged and never retry it.
      if (error instanceof VerificationError) throw error;
      const remaining = budgetMs - (now() - startedAt);
      if (attempt === 0 && isTransientReadError(error) && remaining > delayMs) {
        await pause(delayMs);
        continue;
      }
      throw new VerificationError('CHAIN_UNAVAILABLE', 'Could not reach Concordium testnet. Try again shortly.', { cause: error });
    }
  }
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(bytes) {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}

function concatenate(parts) {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function u64(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function textField(value) {
  const bytes = encoder.encode(value);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, bytes.length, true);
  return [size, bytes];
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  take(size) {
    const end = this.offset + size;
    ensure(end <= this.bytes.length, 'INVALID_PROOF', 'The contract returned an incomplete record.');
    const remaining = this.bytes.subarray(this.offset, end);
    this.offset = end;
    return remaining;
  }

  u64() {
    const bytes = this.take(8);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
  }

  address() {
    return AccountAddress.fromBuffer(this.take(32));
  }

  flag() {
    const value = this.take(1)[0];
    ensure(value === 0 || value === 1, 'INVALID_PROOF', 'The contract returned an invalid state flag.');
    return value === 1;
  }

  text() {
    const bytes = this.take(4);
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
    ensure(length > 0 && length <= 32, 'INVALID_PROOF', 'The contract returned an invalid scope field.');
    try {
      return decoder.decode(this.take(length));
    } catch (error) {
      throw new VerificationError('INVALID_PROOF', 'The contract returned an invalid scope field.', { cause: error });
    }
  }

  finish() {
    ensure(this.offset === this.bytes.length, 'INVALID_PROOF', 'The contract returned an unexpected record format.');
  }
}

function decodeTerms(record) {
  return {
    creator: AccountAddress.toBase58(record.address()),
    agentTokenId: String(record.u64()),
    expectedWalletNonce: String(record.u64()),
    assetHash: toHex(record.take(32)),
    licensee: toHex(record.take(32)),
    channel: record.text(),
    territory: record.text(),
    runStart: String(record.u64()),
    runEnd: String(record.u64()),
    termsDigest: toHex(record.take(32)),
  };
}

function decodeBuyerPin(record, deployment) {
  if (!deployment.buyerAuthority) return { buyerTokenId: null, buyerWalletNonce: null };
  return { buyerTokenId: String(record.u64()), buyerWalletNonce: String(record.u64()) };
}

function decodeGrant(bytes, deployment) {
  const record = new Reader(bytes);
  const grant = {
    offerId: record.u64(),
    mandateId: record.u64(),
    principal: record.address(),
    agent: record.address(),
    creator: record.address(),
    agentTokenId: record.u64(),
    walletNonce: record.u64(),
    licenseeHash: record.take(32),
    assetHash: record.take(32),
    termsDigest: record.take(32),
    channel: record.text(),
    territory: record.text(),
    runStartMs: record.u64(),
    runEndMs: record.u64(),
    paid: record.u64(),
    grantedAt: record.u64(),
    ...decodeBuyerPin(record, deployment),
  };
  record.finish();
  return grant;
}

function canonicalTerms(grant) {
  return concatenate([
    encoder.encode('CLEAREDTERMS1\n'),
    new Uint8Array([1]),
    AccountAddress.toBuffer(grant.creator),
    u64(grant.agentTokenId),
    u64(grant.walletNonce),
    grant.assetHash,
    grant.licenseeHash,
    ...textField(grant.channel),
    ...textField(grant.territory),
    u64(grant.runStartMs),
    u64(grant.runEndMs),
  ]);
}

function displayDay(milliseconds) {
  const date = new Date(Number(milliseconds));
  ensure(Number.isFinite(+date), 'INVALID_PROOF', 'The grant contains an unsupported date.');
  return date.toISOString().slice(0, 10);
}

function deploymentById(id = DEFAULT_DEPLOYMENT.id) {
  const deployment = TRUSTED_DEPLOYMENTS.find((candidate) => candidate.id === id);
  ensure(deployment, 'WRONG_CONTRACT', 'Cleared does not recognize this contract deployment.');
  return deployment;
}

function deploymentAtAddress(address) {
  return TRUSTED_DEPLOYMENTS.find(({ contract }) => ContractAddress.equals(contract, address));
}

async function verifyDeploymentAt(client, deployment, block) {
  const { contract, moduleRef, buyerAuthority } = deployment;
  const [instance, registry] = await Promise.all([
    query(() => client.getInstanceInfo(contract, block)),
    buyerAuthority ? invokeBytes({ contract, client, block, method: 'cleared.getRegistry' }) : null,
  ]);
  const source = ModuleReference.toHexString(instance.sourceModule);
  ensure(source === moduleRef || source === `00000020${moduleRef}`, 'WRONG_CONTRACT',
    'Concordium returned an unexpected Cleared contract module.');
  if (buyerAuthority) {
    const id = new Reader(registry);
    const registryAddress = ContractAddress.create(id.u64(), id.u64());
    id.finish();
    ensure(ContractAddress.equals(registryAddress, TESTNET_REGISTRY), 'WRONG_CONTRACT',
      'Cleared’s buyer authority was checked against an unexpected registry.');
  }
}

function blockReference(block) {
  return typeof block === 'string' ? BlockHash.fromHexString(block) : block;
}

export async function readSnapshot({ block, client = createReadClient(), deployment } = {}) {
  const pin = deploymentById(deployment);
  const [network, snapshot] = await query(() => Promise.all([
    client.getConsensusStatus(),
    client.getBlockInfo(blockReference(block)),
  ]));
  ensure(BlockHash.toHexString(network.genesisBlock) === TESTNET_GENESIS, 'WRONG_CONTRACT', 'Unexpected Concordium network.');
  ensure(snapshot.finalized, 'NOT_FINALIZED', 'Choose a finalized block for this check.');
  await verifyDeploymentAt(client, pin, snapshot.blockHash);
  return {
    block: snapshot.blockHash,
    hash: BlockHash.toHexString(snapshot.blockHash),
    parentHash: BlockHash.toHexString(snapshot.blockParent),
    blockTimeMs: snapshot.blockSlotTime.getTime(),
    blockHeight: snapshot.blockHeight,
    deployment: pin.id,
  };
}

export async function invokeBytes({ contract = CLEARED_CONTRACT, method, parameter = new Uint8Array(), block, client = createReadClient(), notFoundCode }) {
  const result = await query(() => client.invokeContract({
    contract,
    method: ReceiveName.fromString(method),
    parameter: Parameter.instanceOf(parameter) ? parameter : Parameter.fromBuffer(parameter),
  }, blockReference(block)));
  if (result?.tag === 'success' && result.returnValue) return ReturnValue.toBuffer(result.returnValue);
  const rejected = result?.reason;
  if (notFoundCode !== undefined && rejected?.tag === 'RejectedReceive' && rejected.rejectReason === notFoundCode &&
    ContractAddress.equals(rejected.contractAddress, contract) && ReceiveName.toString(rejected.receiveName) === method) return null;
  throw new VerificationError('READ_REJECTED', `${method} did not return the expected contract record.`);
}

function readSlot(method, id, { block, client }, { contract }) {
  ensure(typeof id === 'bigint' || (Number.isSafeInteger(id) && id >= 0) || (typeof id === 'string' && /^\d+$/.test(id)),
    'INVALID_INPUT', 'Enter a nonnegative integer record identifier.');
  const value = BigInt(id);
  ensure(value >= 0n && value < 2n ** 64n, 'INVALID_INPUT', 'The record identifier is outside the supported range.');
  return invokeBytes({ contract, method, parameter: u64(value), block, client, notFoundCode: -2 });
}

export async function readOffer(id, options = {}) {
  const pin = deploymentById(options.deployment);
  const bytes = await readSlot('cleared.getOffer', id, options, pin);
  if (bytes === null) return null;
  const record = new Reader(bytes);
  const offer = {
    id: String(id),
    terms: decodeTerms(record),
    price: String(record.u64()),
    expiry: String(record.u64()),
    active: record.flag(),
    purchasedBy: record.flag() ? AccountAddress.toBase58(record.address()) : null,
    deployment: pin.id,
  };
  record.finish();
  return offer;
}

export async function readOffers(ids, { block, client = createReadClient(), deployment } = {}) {
  const finalized = block ?? (await readSnapshot({ client, deployment })).block;
  return Promise.all(ids.map((id) => readOffer(id, { block: finalized, client, deployment })));
}

export async function readMandate(id, options = {}) {
  const pin = deploymentById(options.deployment);
  const bytes = await readSlot('cleared.getMandate', id, options, pin);
  if (bytes === null) return null;
  const record = new Reader(bytes);
  const mandate = {
    id: String(id),
    principal: AccountAddress.toBase58(record.address()),
    agent: AccountAddress.toBase58(record.address()),
    terms: decodeTerms(record),
    maxPrice: String(record.u64()),
    redeemBy: String(record.u64()),
    redeemedOffer: record.flag() ? String(record.u64()) : null,
    refunded: record.flag(),
    ...decodeBuyerPin(record, pin),
    deployment: pin.id,
  };
  record.finish();
  return mandate;
}

export async function recoverMandateGrant(mandate, { client, snapshot, findSettlementBlock }) {
  const pin = deploymentById(snapshot.deployment);
  ensure(mandate.deployment === pin.id && mandate.redeemedOffer !== null && !mandate.refunded,
    'INVALID_PROOF', 'The finalized mandate has no settled grant.');
  const mandateId = BigInt(mandate.id);
  const offerId = BigInt(mandate.redeemedOffer);
  const bytes = await readSlot('cleared.getGrant', offerId, { client, block: snapshot.block }, pin);
  ensure(bytes, 'INVALID_PROOF', 'The settled mandate has no matching grant.');
  const grant = decodeGrant(bytes, pin);
  const agent = AccountAddress.fromBase58(mandate.agent);
  ensure(grant.mandateId === mandateId && grant.offerId === offerId && AccountAddress.equals(grant.agent, agent),
    'INVALID_PROOF', 'The finalized grant belongs to a different mandate.');

  // granted_at is the contract's block slot time. Look up that finalized
  // block instead of scanning transactions across the delegate's history.
  const time = new Date(Number(grant.grantedAt));
  const block = await query(() => findSettlementBlock
    ? findSettlementBlock(time, { client, snapshot })
    : client.findFirstFinalizedBlockNoLaterThan(time, 0n, snapshot.blockHeight));
  ensure(block?.finalized && +block.blockSlotTime === +time, 'RECOVERY_UNAVAILABLE',
    'The node could not locate the finalized settlement block.');
  const parameter = toHex(concatenate([u64(mandateId), u64(offerId)]));
  const tx = await query(async () => {
    for await (const summary of client.getBlockTransactionEvents(block.blockHash)) {
      if (summary?.type !== 'accountTransaction' || summary.transactionType !== 'update' ||
        !AccountAddress.equals(summary.sender, agent)) continue;
      const redeem = summary.events?.find((event) => event?.tag === 'Updated' &&
        ContractAddress.equals(event.address, pin.contract) && ReceiveName.toString(event.receiveName) === 'cleared.redeem' &&
        event.instigator?.type === 'AddressAccount' && AccountAddress.equals(event.instigator.address, agent) &&
        Parameter.toHexString(event.message) === parameter);
      if (redeem) return TransactionHash.toHexString(summary.hash);
    }
    return null;
  });
  ensure(tx, 'RECOVERY_UNAVAILABLE', 'The settlement transaction is missing from the finalized block.');
  const verified = await getFinalizedGrant(tx, { client });
  ensure(verified.deployment === pin.id && verified.mandateId === mandate.id && verified.offerId === mandate.redeemedOffer &&
    verified.blockHash === BlockHash.toHexString(block.blockHash), 'INVALID_PROOF',
    'The recovered transaction does not prove this mandate settlement.');
  return verified;
}

// The proof is fetched from the testnet node. Its chain, contract and module are
// pinned here so a substituted receipt cannot nominate its own authority.
function grantHash(tx) {
  ensure(typeof tx === 'string' && /^[0-9a-f]{64}$/i.test(tx.trim()), 'INVALID_INPUT',
    'Enter the 64-character Concordium transaction hash.');
  return tx.trim().toLowerCase();
}

// One replay can share the exact finalized proof across its independent checks.
export function createFinalizedGrantReader(tx, options) {
  const pinnedTx = grantHash(tx);
  let pending;
  return (requested) => {
    ensure(grantHash(requested) === pinnedTx, 'INVALID_PROOF', 'The replay requested a different purchase transaction.');
    pending ??= getFinalizedGrant(pinnedTx, options).then(Object.freeze);
    return pending;
  };
}

export async function getFinalizedGrant(tx, { client = createReadClient() } = {}) {
  const hash = TransactionHash.fromHexString(grantHash(tx));
  const [consensus, status] = await query(() => Promise.all([
    client.getConsensusStatus(),
    client.getBlockItemStatus(hash),
  ]));
  ensure(BlockHash.toHexString(consensus.genesisBlock) === TESTNET_GENESIS, 'WRONG_CONTRACT', 'Unexpected Concordium network.');
  ensure(status?.status === 'finalized', 'NOT_FINALIZED', 'The transaction is still awaiting finality on Concordium testnet.');

  const { blockHash, summary } = status.outcome;
  ensure(summary?.hash && TransactionHash.toHexString(summary.hash) === TransactionHash.toHexString(hash),
    'INVALID_PROOF', 'The node returned a different transaction.');
  ensure(summary.transactionType !== 'failed', 'REJECTED', 'Concordium finalized the transaction as rejected.');
  ensure(summary.type === 'accountTransaction' && summary.transactionType === 'update', 'WRONG_CONTRACT',
    'This transaction does not redeem a Cleared grant.');

  ensure(Array.isArray(summary.events), 'INVALID_PROOF', 'The node returned no readable redemption trace.');
  const redemption = summary.events.find((event) => event?.tag === 'Updated' &&
    ReceiveName.toString(event.receiveName) === 'cleared.redeem' && deploymentAtAddress(event.address));
  ensure(redemption?.instigator.type === 'AddressAccount' &&
    AccountAddress.equals(redemption.instigator.address, summary.sender), 'WRONG_CONTRACT',
    'This transaction did not redeem a grant on the trusted Cleared contract.');
  const pin = deploymentAtAddress(redemption.address);
  const parameters = Parameter.toBuffer(redemption.message);
  ensure(parameters.length === 16, 'INVALID_PROOF', 'The redemption parameters did not match the expected offer and mandate.');
  const ids = new Reader(parameters);
  const mandateId = ids.u64();
  const offerId = ids.u64();

  const [result, mandate] = await Promise.all([
    query(() => client.invokeContract({
      contract: pin.contract,
      method: ReceiveName.fromString('cleared.getGrant'),
      parameter: Parameter.fromBuffer(u64(offerId)),
    }, blockHash)),
    pin.buyerAuthority ? readMandate(mandateId, { client, block: blockHash, deployment: pin.id }) : null,
    verifyDeploymentAt(client, pin, blockHash),
  ]);
  ensure(result?.tag === 'success' && result.returnValue, 'INVALID_PROOF', 'The grant is missing in the finalized purchase block.');

  const grant = decodeGrant(ReturnValue.toBuffer(result.returnValue), pin);
  ensure(grant.offerId === offerId && grant.mandateId === mandateId && AccountAddress.equals(grant.agent, summary.sender),
    'INVALID_PROOF', 'The grant belongs to a different redemption.');
  ensure(grant.runStartMs < grant.runEndMs && await sha256(canonicalTerms(grant)) === toHex(grant.termsDigest),
    'INVALID_PROOF', 'The approved terms do not match the finalized grant.');
  ensure(grant.grantedAt < grant.runEndMs, 'INVALID_PROOF',
    'The grant was issued at or after the end of the approved licence period.');
  const transfers = summary.events.filter((event) => event?.tag === 'Transferred' && ContractAddress.equals(event.from, pin.contract));
  const creatorPayment = transfers[0];
  const remainder = transfers[1];
  ensure(transfers.length <= 2 && creatorPayment && AccountAddress.equals(creatorPayment.to, grant.creator) &&
    creatorPayment.amount.microCcdAmount === grant.paid && (!remainder || AccountAddress.equals(remainder.to, grant.principal)),
    'INVALID_PROOF', 'The settlement transfers do not match the grant.');
  if (pin.buyerAuthority) {
    ensure(mandate && !mandate.refunded && mandate.redeemedOffer === String(offerId) &&
      mandate.principal === AccountAddress.toBase58(grant.principal) && mandate.agent === AccountAddress.toBase58(grant.agent) &&
      mandate.buyerTokenId === grant.buyerTokenId && mandate.buyerWalletNonce === grant.buyerWalletNonce &&
      mandate.terms.termsDigest === toHex(grant.termsDigest), 'INVALID_PROOF',
      'The grant does not match the agency’s finalized mandate and buyer authority.');
    ensure(grant.paid + (remainder?.amount.microCcdAmount ?? 0n) === BigInt(mandate.maxPrice), 'INVALID_PROOF',
      'The purchase and return do not account for the funded mandate.');
  }

  return {
    tx: TransactionHash.toHexString(hash),
    blockHash: BlockHash.toHexString(blockHash),
    offerId: String(offerId),
    mandateId: String(mandateId),
    principal: AccountAddress.toBase58(grant.principal),
    agent: AccountAddress.toBase58(grant.agent),
    creator: AccountAddress.toBase58(grant.creator),
    assetHash: toHex(grant.assetHash),
    licenseeHash: toHex(grant.licenseeHash),
    termsDigest: toHex(grant.termsDigest),
    sellerTokenId: String(grant.agentTokenId),
    sellerWalletNonce: String(grant.walletNonce),
    buyerTokenId: grant.buyerTokenId,
    buyerWalletNonce: grant.buyerWalletNonce,
    deployment: pin.id,
    contract: `${pin.contract.index},${pin.contract.subindex}`,
    channel: grant.channel,
    territory: grant.territory,
    runStart: displayDay(grant.runStartMs),
    runEnd: displayDay(grant.runEndMs),
    runStartMs: String(grant.runStartMs),
    runEndMs: String(grant.runEndMs),
    grantedAtMs: String(grant.grantedAt),
    latestFinalizedTimeMs: consensus.lastFinalizedTime?.getTime?.(),
    paidMicroCcd: String(grant.paid),
    feeMicroCcd: String(summary.cost),
    refundMicroCcd: String(remainder?.amount.microCcdAmount ?? 0n),
  };
}

export async function verifyRelease({ tx, file, ...brief }, options = {}) {
  ensure(file instanceof Blob && file.size > 0, 'INVALID_INPUT', 'Choose the ad file to verify.');
  const { creator, licensee, channel, territory, start, endExclusive } = normalizeRightsScope(brief);
  const from = utcDay(start);
  const until = utcDay(endExclusive);
  const { readGrant = getFinalizedGrant } = options;
  const grant = await readGrant(tx, options);
  await options.confirmPacket?.(grant);
  const [fileHash, licenseeHash] = await Promise.all([
    file.arrayBuffer().then(sha256),
    sha256(encoder.encode(licensee)),
  ]);
  ensure(fileHash === grant.assetHash, 'FILE_MISMATCH', 'This file differs from the ad approved in the grant.');
  ensure(creator === grant.creator, 'SCOPE_MISMATCH', 'The grant came from a different creator account.');
  ensure(licenseeHash === grant.licenseeHash, 'SCOPE_MISMATCH', 'The requested licensee differs from the grant.');
  ensure(channel === grant.channel, 'SCOPE_MISMATCH', 'The requested channel is outside the approved scope.');
  ensure(territory === grant.territory, 'SCOPE_MISMATCH', 'The requested territory is outside the approved scope.');
  ensure(from >= BigInt(grant.runStartMs) && until <= BigInt(grant.runEndMs), 'SCOPE_MISMATCH',
    'The campaign dates exceed the approved licence period.');
  ensure(BigInt(grant.grantedAtMs) < until, 'SCOPE_MISMATCH', 'The grant was issued after the requested campaign ended.');
  checkReleaseWindow(until, { ...options, chainTimeMs: grant.latestFinalizedTimeMs });
  return { ...grant, licensee, mode: options.mode ?? 'release' };
}
