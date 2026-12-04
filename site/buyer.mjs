import {
  AccountAddress, AccountTransactionType, BlockHash, CcdAmount, ContractAddress, Energy,
  Parameter, ReceiveName, TransactionHash, convertEnergyToMicroCcd, getEnergyCost,
} from '@concordium/web-sdk';
import { serializeTypeValue } from '@concordium/web-sdk/schema';
import {
  TESTNET_GENESIS, createReadClient, invokeBytes,
  readMandate, readOffer, readOffers, readSnapshot, recoverMandateGrant,
} from './chain.mjs';
import { DEFAULT_DEPLOYMENT, TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { CREATOR_PERMIT_DOMAIN, permitMessageHex, permitSignatures } from './creator-permit.mjs';
import { MAX_LICENSEE_BYTES } from './limits.mjs';
import { matchesApproval, matchesApprovalRejection, recordApproval, searchApprovalHistory, validateApproval } from './transaction-recovery.mjs';
import { MAX_U64, parseOfferId } from './offer-id.mjs';
import { hex, sha256Hex } from './hash.mjs';

const encoder = new TextEncoder();
const REGISTRY = ContractAddress.create(12802, 0);
const MAX_DISCOVERY = 256;
const MAX_NEW_RECORDS = 64;
const MAX_IO = 8;
const MAX_FUNDING_QUOTE_AGE_MS = 120_000;

export class PurchaseError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'PurchaseError';
    this.code = code;
  }
}

function requireThat(condition, code, message) {
  if (!condition) throw new PurchaseError(code, message);
}

function concat(parts) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function uint64(value, name) {
  const parsed = parseOfferId(typeof value === 'bigint' ? value : String(value));
  requireThat(parsed !== null, 'INVALID_INPUT', `Enter a valid ${name}.`);
  return BigInt(parsed);
}

function u64(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
}

function u32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function readU64(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
}

function readU32(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
}

function stringBytes(value) {
  const bytes = encoder.encode(value);
  return concat([u32(bytes.length), bytes]);
}

function hashField(value, label) {
  const normalized = String(value ?? '').trim().toLowerCase();
  requireThat(/^[a-f0-9]{64}$/.test(normalized), 'INVALID_INPUT', `Enter the SHA-256 hash for ${label}.`);
  return normalized;
}

function hexBytes(value) {
  return Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));
}

// The hash a brief's brand is stored under, in one place for both the purchase
// flow and the preview page.
export { sha256Hex };

function address(value, label = 'Concordium account address') {
  try {
    return AccountAddress.toBase58(AccountAddress.fromBase58(String(value ?? '').trim()));
  } catch (error) {
    throw new PurchaseError('INVALID_INPUT', `Enter a valid ${label}.`, { cause: error });
  }
}

function accountBytes(value) {
  return AccountAddress.toBuffer(AccountAddress.fromBase58(value));
}

function accountsMatch(left, right) {
  // Account aliases share their initial 29 bytes. Offer ownership uses the
  // literal address, while comparing two distinct roles must reject aliases.
  const leftBytes = accountBytes(left).subarray(0, 29);
  const rightBytes = accountBytes(right);
  return leftBytes.every((byte, index) => byte === rightBytes[index]);
}

function label(value, name, limit) {
  const normalized = String(value ?? '').trim();
  requireThat(normalized && encoder.encode(normalized).length <= limit && !/[\u0000-\u001f\u007f]/.test(normalized),
    'INVALID_INPUT', `Enter ${name} using up to ${limit} bytes.`);
  return normalized;
}

function calendarDay(value, name) {
  const date = new Date(`${value}T00:00:00.000Z`);
  requireThat(/^\d{4}-\d{2}-\d{2}$/.test(String(value)) && Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value && date.getTime() >= 0,
    'INVALID_INPUT', `Enter a valid ${name}.`);
  return BigInt(date.getTime());
}

function timestamp(value, name) {
  requireThat(typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || value instanceof Date,
    'INVALID_INPUT', `Enter a valid ${name}.`);
  const millis = value instanceof Date ? value.getTime() : typeof value === 'string' && !/^\d+$/.test(value)
    ? Date.parse(value) : Number(value);
  requireThat(Number.isSafeInteger(millis) && millis >= 0 && millis <= 8_640_000_000_000_000,
    'INVALID_INPUT', `Enter a valid ${name}.`);
  return BigInt(millis);
}

export function parseCcd(value) {
  const match = /^(\d{1,20})(?:\.(\d{1,6}))?$/.exec(String(value ?? '').trim());
  requireThat(match, 'INVALID_INPUT', 'Enter an amount in CCD using at most six decimal places.');
  return uint64(BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0')), 'CCD amount');
}

export async function validateBrief({ creator, assetHash, licensee, channel, territory, start, endExclusive, cap }) {
  const licenseeName = label(licensee, 'the brand or licensee name', MAX_LICENSEE_BYTES);
  const brief = {
    creator: address(creator, 'creator account address'),
    assetHash: hashField(assetHash, 'the creative'),
    licenseeName,
    licensee: await sha256Hex(encoder.encode(licenseeName)),
    channel: label(channel, 'the usage channel', 32),
    territory: label(territory, 'the territory', 32),
    runStart: calendarDay(start, 'start date'),
    runEnd: calendarDay(endExclusive, 'end date'),
    start,
    endExclusive,
    capMicroCcd: cap === undefined ? undefined : parseCcd(cap),
  };
  requireThat(brief.runStart < brief.runEnd, 'INVALID_INPUT', 'The end date must be after the start date.');
  if (brief.capMicroCcd !== undefined) {
    requireThat(brief.capMicroCcd > 0n, 'INVALID_INPUT', 'The spending cap must be greater than zero.');
  }
  return brief;
}

function sameBrief(left, right) {
  return ['creator', 'assetHash', 'licensee', 'channel', 'territory', 'runStart', 'runEnd']
    .every((field) => String(left[field]) === String(right[field]));
}

function choiceReason(brief, offer, now) {
  if (offer.purchasedBy !== null) return 'sold';
  if (!offer.active) return 'revoked';
  if (BigInt(offer.expiry) <= now) return 'expired';
  const terms = offer.terms;
  if (terms.territory !== brief.territory) return 'wrong territory';
  if (terms.channel !== brief.channel) return 'wrong channel';
  if (terms.licensee !== brief.licensee) return 'different licensee';
  if (BigInt(terms.runStart) !== BigInt(brief.runStart) || BigInt(terms.runEnd) !== BigInt(brief.runEnd)) return 'different dates';
  if (brief.termsDigest && terms.termsDigest !== brief.termsDigest) return 'different authority';
  if (brief.capMicroCcd !== undefined && BigInt(offer.price) > BigInt(brief.capMicroCcd)) return 'over cap';
  if (offer.authorityValid === false) return 'creator authority changed';
  return 'eligible';
}

export function rankOffers(brief, offers, blockTime) {
  const now = BigInt(blockTime);
  const choices = offers.filter((offer) => offer?.terms.creator === brief.creator && offer.terms.assetHash === brief.assetHash)
    .map((offer) => ({ ...offer, reason: choiceReason(brief, offer, now) }));
  const eligible = choices.filter(({ reason }) => reason === 'eligible');
  eligible.sort((left, right) => {
    const price = BigInt(left.price) - BigInt(right.price);
    const comparison = price === 0n ? BigInt(left.id) - BigInt(right.id) : price;
    if (comparison === 0n) return 0;
    return comparison < 0n ? -1 : 1;
  });
  return { choices, selected: eligible[0] ?? null };
}

// Concordium's schema type bytes describe the Rust fields in ABI order. The
// wallet receives readable parameters and serializes the exact same payload.
const S = {
  u64: Uint8Array.of(5), amount: Uint8Array.of(10), account: Uint8Array.of(11),
  timestamp: Uint8Array.of(13), text: Uint8Array.of(22, 2), bytes32: concat([Uint8Array.of(30), u32(32)]),
};
const struct = (fields) => concat([Uint8Array.of(20, 0), u32(fields.length),
  ...fields.flatMap(([name, type]) => [stringBytes(name), type])]);
const termsSchema = struct([
  ['creator', S.account], ['agent_token_id', S.u64], ['expected_wallet_nonce', S.u64],
  ['asset_hash', S.bytes32], ['licensee', S.bytes32], ['channel', S.text], ['territory', S.text],
  ['run_start', S.timestamp], ['run_end', S.timestamp], ['terms_digest', S.bytes32],
]);
const schemas = Object.freeze({
  createOffer: struct([['terms', termsSchema], ['price', S.amount], ['expiry', S.timestamp]]),
  createOfferWithPermit: struct([
    ['terms', termsSchema], ['price', S.amount], ['expiry', S.timestamp],
    ['permit', struct([
      ['creator', S.account], ['delegate', S.account], ['permit_expiry', S.timestamp],
      ['signatures', concat([Uint8Array.of(18, 0, 2, 18, 0, 2, 21), u32(1), stringBytes('Ed25519'),
        Uint8Array.of(1), u32(1), Uint8Array.of(30), u32(64)])],
    ])],
  ]),
  createMandate: struct([['terms', termsSchema], ['agent', S.account], ['redeem_by', S.timestamp]]),
  redeem: concat([Uint8Array.of(15), S.u64, S.u64]),
  refund: S.u64,
  cancel: S.u64,
  revokeOffer: S.u64,
});
const buyerMandateSchema = struct([
  ['terms', termsSchema], ['agent', S.account], ['redeem_by', S.timestamp],
  ['buyer', struct([['token_id', S.u64], ['wallet_nonce', S.u64]])],
]);
const schemaFor = (entrypoint, params) => entrypoint === 'createMandate' && params?.buyer
  ? buyerMandateSchema : schemas[entrypoint];

const iso = (value) => new Date(Number(value)).toISOString();

function schemaTerms(terms) {
  return {
    creator: terms.creator,
    agent_token_id: BigInt(terms.agentTokenId),
    expected_wallet_nonce: BigInt(terms.expectedWalletNonce),
    asset_hash: terms.assetHash,
    licensee: terms.licensee,
    channel: terms.channel,
    territory: terms.territory,
    run_start: iso(terms.runStart),
    run_end: iso(terms.runEnd),
    terms_digest: terms.termsDigest,
  };
}

function termsFields(terms) {
  return concat([
    accountBytes(terms.creator), u64(terms.agentTokenId), u64(terms.expectedWalletNonce), hexBytes(terms.assetHash), hexBytes(terms.licensee),
    stringBytes(terms.channel), stringBytes(terms.territory), u64(terms.runStart), u64(terms.runEnd),
  ]);
}

export async function buildTerms(brief, agentTokenId, walletNonce) {
  const terms = {
    ...brief,
    agentTokenId: uint64(agentTokenId, 'seller agent ID').toString(),
    expectedWalletNonce: uint64(walletNonce, 'wallet nonce').toString(),
  };
  return { ...terms, termsDigest: await sha256Hex(concat([encoder.encode('CLEAREDTERMS1\n'), Uint8Array.of(1), termsFields(terms)])) };
}

function serialized(entrypoint, params) {
  return serializeTypeValue(params, schemaFor(entrypoint, params).buffer, true);
}

export function encodePurchaseCall(entrypoint, params) {
  requireThat(Object.hasOwn(schemas, entrypoint), 'INVALID_INPUT', 'Unknown Cleared transaction.');
  return Parameter.toHexString(serialized(entrypoint, params));
}

async function testnetWallet(provider) {
  requireThat(provider?.requestAccounts && provider?.sendTransaction && provider?.getSelectedChain,
    'WALLET_UNAVAILABLE', 'Open Concordium Wallet for Web and connect a testnet account.');
  const chain = await provider.getSelectedChain();
  requireThat(chain === TESTNET_GENESIS, 'WRONG_NETWORK', 'Unlock Concordium Wallet for Web and select Testnet.');
  return provider;
}

export async function connectWallet(provider = globalThis.window?.concordium) {
  const connected = await testnetWallet(provider);
  const accounts = (await connected.requestAccounts()).map((account) => address(account));
  requireThat(accounts.length > 0, 'WALLET_UNAVAILABLE', 'Connect an account in Concordium Wallet for Web.');
  return { provider: connected, accounts };
}

function updatePayload(contract, entrypoint, attached, maxExecutionEnergy = 20_000n) {
  return {
    address: contract,
    receiveName: ReceiveName.fromString(`cleared.${entrypoint}`),
    amount: CcdAmount.fromMicroCcd(attached),
    maxContractExecutionEnergy: Energy.create(maxExecutionEnergy),
  };
}

async function sign(wallet, account, contract, entrypoint, params, attached = 0n, record, beforeSend, maxExecutionEnergy) {
  const provider = await testnetWallet(wallet);
  // Validate locally before any approval prompt. The identical schema gets
  // passed to the wallet so the user can inspect all transaction parameters.
  const parameter = Parameter.toHexString(serialized(entrypoint, params));
  if (record) await record(parameter);
  try {
    if (record) await testnetWallet(provider);
    beforeSend?.();
  } catch (cause) {
    throw new PurchaseError('WALLET_NOT_REQUESTED', cause?.message ?? 'The wallet request was stopped before signing.', { cause });
  }
  let txHash;
  try {
    txHash = await provider.sendTransaction(account, AccountTransactionType.Update,
      updatePayload(contract, entrypoint, attached, maxExecutionEnergy), params,
      { type: 'parameter', value: btoa(String.fromCharCode(...schemaFor(entrypoint, params))) });
  } catch (error) {
    // Wallet for Web 2.12.2 returns this untyped error from its Reject callback.
    // Reject is also available while sending, so this is not proof of non-submission.
    if (error instanceof Error && error.message === 'Signing was rejected') {
      throw new PurchaseError('WALLET_DISMISSED', 'The Concordium wallet dismissed the request.', { cause: error });
    }
    throw error;
  }
  return hashField(txHash, 'the wallet transaction');
}

function readRegistryAgent(bytes, agentTokenId) {
  let offset = bytes[0] === 1 ? 1 : 0;
  function take(size) {
    const end = offset + size;
    requireThat(end <= bytes.length, 'REGISTRY_RESPONSE', 'The registry returned an incomplete agent record.');
    const value = bytes.subarray(offset, end);
    offset = end;
    return value;
  }
  function optional(read) {
    const tag = take(1)[0];
    requireThat(tag === 0 || tag === 1, 'REGISTRY_RESPONSE', 'The registry returned an invalid field.');
    return tag ? read() : null;
  }
  function skipText() { take(readU32(take(4))); }
  const readAccount = () => AccountAddress.toBase58(AccountAddress.fromBuffer(take(32)));
  requireThat(take(1)[0] === 8 && readU64(take(8)) === agentTokenId,
    'REGISTRY_RESPONSE', 'The registry could not verify this agent ID.');
  const owner = readAccount();
  optional(skipText);
  optional(() => take(32));
  optional(() => { take(17); skipText(); });
  const wallet = optional(readAccount);
  const status = take(1)[0];
  return { owner, wallet, status };
}

export async function readSellerAuthority(agentTokenId, { block, client } = {}) {
  const token = uint64(agentTokenId, 'seller agent ID');
  const parameter = concat([Uint8Array.of(8), u64(token)]);
  const [record, nonce] = await Promise.all([
    invokeBytes({ contract: REGISTRY, method: 'CIS-8004.agentOf', parameter, block, client }),
    invokeBytes({ contract: REGISTRY, method: 'CIS-8004.getAgentWalletNonce', parameter, block, client }),
  ]);
  const agent = readRegistryAgent(record, token);
  const value = nonce.length === 9 && nonce[0] === 1 ? nonce.subarray(1) : nonce;
  requireThat(value.length === 8, 'REGISTRY_RESPONSE', 'The registry could not verify this agent’s wallet nonce.');
  return { ...agent, agentTokenId: token.toString(), nonce: readU64(value).toString() };
}

async function checkSellerAuthority(terms, block, client) {
  try {
    const seller = await readSellerAuthority(terms.agentTokenId, { block, client });
    return seller.status === 0 && seller.owner === terms.creator && seller.nonce === terms.expectedWalletNonce;
  } catch (error) {
    if (error.code === 'REGISTRY_RESPONSE') return false;
    throw error;
  }
}

export async function rankOffersAtSnapshot(brief, offers, { block, blockTimeMs, client }) {
  const rankings = rankOffers(brief, offers, blockTimeMs);
  const authorities = new Map();
  for (const choice of rankings.choices) {
    if (choice.reason !== 'eligible') continue;
    const key = `${choice.terms.agentTokenId}:${choice.terms.expectedWalletNonce}`;
    if (!authorities.has(key)) authorities.set(key, await checkSellerAuthority(choice.terms, block, client));
    choice.authorityValid = authorities.get(key);
  }
  return rankOffers(brief, rankings.choices, blockTimeMs);
}

function entryFor(summary, entrypoint, contract) {
  return summary?.events?.find((entry) => entry?.tag === 'Updated' &&
    ContractAddress.equals(entry.address, contract) && ReceiveName.toString(entry.receiveName) === `cleared.${entrypoint}`);
}

async function readIndexedMandate({ deployment, client, block, principal, termsBytes }) {
  const indexed = await invokeBytes({ client, block, contract: deployment.contract,
    method: 'cleared.getMandateByPurchase', parameter: concat([accountBytes(principal), termsBytes]),
  });
  if (indexed.length === 1 && indexed[0] === 0) return null;
  requireThat(indexed.length === 9 && indexed[0] === 1, 'INVALID_RESPONSE', 'The contract returned an invalid purchase index.');
  return readU64(indexed.subarray(1)).toString();
}

async function countRecords(read) {
  if (!(await read(0))) return 0;
  let low = 0;
  let high = 1;
  while (await read(high)) {
    low = high;
    high *= 2;
    requireThat(high <= Number.MAX_SAFE_INTEGER, 'DISCOVERY_LIMIT', 'Contract records exceed the supported range.');
  }
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (await read(middle)) low = middle;
    else high = middle;
  }
  return high;
}

export function canonicalOfferIds(offerIds) {
  if (offerIds === undefined) return undefined;
  const ids = [...new Set(offerIds.map((id) => uint64(id, 'offer ID').toString()))];
  requireThat(ids.length <= MAX_DISCOVERY, 'DISCOVERY_LIMIT', `Compare up to ${MAX_DISCOVERY} offers at once.`);
  return ids;
}

export async function availableOffers(options, offerIds) {
  let requested = canonicalOfferIds(offerIds);
  if (requested === undefined) {
    const count = await countRecords(async (id) => (await readOffers([id], options))[0]);
    requireThat(count <= MAX_DISCOVERY, 'DISCOVERY_LIMIT', 'Enter the specific offer IDs for this larger catalogue.');
    requested = Array.from({ length: count }, (_value, index) => index);
  }
  const offers = [];
  for (let start = 0; start < requested.length; start += MAX_IO) {
    offers.push(...await readOffers(requested.slice(start, start + MAX_IO), options));
  }
  return offers;
}

async function findCreated({ client, deployment, kind, status, entry, snapshot }) {
  const isOffer = kind === 'offer';
  const options = { client, deployment: deployment.id };
  const read = (id, block) => isOffer ? readOffers([id], { ...options, block }).then(([offer]) => offer)
    : readMandate(id, { ...options, block });
  const [before, after] = await Promise.all([
    countRecords((id) => read(id, snapshot.parentHash)),
    countRecords((id) => read(id, snapshot.block)),
  ]);
  requireThat(after > before && after - before <= MAX_NEW_RECORDS, 'RECOVERY_UNAVAILABLE',
    'The finalized block did not expose a recoverable record range. Keep the transaction reference.');
  const permit = isOffer && ReceiveName.toString(entry.receiveName) === 'cleared.createOfferWithPermit';
  const entrypoint = isOffer ? 'createOffer' : 'createMandate';
  const signature = Parameter.toHexString(entry.message);
  const sender = AccountAddress.toBase58(status.outcome.summary.sender);
  const matches = [];
  for (let id = before; id < after; id += 1) {
    const record = await read(id, snapshot.block);
    if (!record || (!permit && (isOffer ? record.terms.creator : record.principal) !== sender)) continue;
    const params = isOffer ? {
      terms: schemaTerms(record.terms), price: record.price, expiry: iso(record.expiry),
    } : {
      terms: schemaTerms(record.terms), agent: record.agent, redeem_by: iso(record.redeemBy),
    };
    if (!isOffer && record.buyerTokenId != null) params.buyer = {
      token_id: BigInt(record.buyerTokenId), wallet_nonce: BigInt(record.buyerWalletNonce),
    };
    if (!isOffer && BigInt(record.maxPrice) !== entry.amount.microCcdAmount) continue;
    const prefix = Parameter.toHexString(serialized(entrypoint, params));
    if (permit ? signature.startsWith(prefix) : signature === prefix) matches.push({ ...record, id: String(id) });
  }
  if (matches.length === 1) return matches[0];
  if (isOffer && deployment.creatorPermits && matches.length > 1) {
    // Every successful direct or permit publication appends exactly one offer.
    // Use the full block order when different publications share a terms prefix.
    const publications = [];
    for await (const summary of client.getBlockTransactionEvents(snapshot.block)) {
      if (summary?.transactionType !== 'update') continue;
      const update = entryFor(summary, 'createOffer', deployment.contract) ??
        entryFor(summary, 'createOfferWithPermit', deployment.contract);
      if (update?.instigator?.type === 'AddressAccount' && AccountAddress.equals(update.instigator.address, summary.sender)) {
        publications.push(TransactionHash.toHexString(summary.hash));
      }
    }
    const index = publications.indexOf(TransactionHash.toHexString(status.outcome.summary.hash));
    if (publications.length === after - before && index >= 0) {
      const record = matches.find(({ id }) => id === String(before + index));
      if (record) return record;
    }
  } else if (matches.length > 1) {
    // Identical app submissions can finalize in the same block. Their order
    // in the finalized transaction stream follows their appended record IDs.
    const hashes = [];
    for await (const summary of client.getBlockTransactionEvents(snapshot.block)) {
      if (summary?.transactionType !== 'update' || !AccountAddress.equals(summary.sender, status.outcome.summary.sender)) continue;
      const update = entryFor(summary, entrypoint, deployment.contract);
      if (update && update.instigator?.type === 'AddressAccount' && update.amount.microCcdAmount === entry.amount.microCcdAmount &&
          Parameter.toHexString(update.message) === signature) {
        hashes.push(TransactionHash.toHexString(summary.hash));
      }
    }
    const index = hashes.indexOf(TransactionHash.toHexString(status.outcome.summary.hash));
    if (hashes.length === matches.length && index >= 0) return matches[index];
  }
  throw new PurchaseError('RECOVERY_UNAVAILABLE', 'Could not identify a unique record for this transaction. Keep the transaction reference.');
}

async function indexedPurchaseMandate(principal, terms, { deployment, client, block }) {
  const indexedId = await readIndexedMandate({ deployment, client, block, principal,
    termsBytes: concat([termsFields(terms), hexBytes(terms.termsDigest)]),
  });
  if (indexedId === null) return null;
  const mandate = await readMandate(indexedId, { client, deployment: deployment.id, block });
  // The chain’s purchase key normalizes principal and creator aliases and
  // excludes the seller’s token and nonce. Their rotation cannot hide escrow.
  requireThat(mandate && accountsMatch(mandate.principal, principal) && accountsMatch(mandate.terms.creator, terms.creator) &&
    sameBrief({ ...mandate.terms, creator: terms.creator }, terms), 'INVALID_RESPONSE',
  'The indexed mandate does not match this agency and purchase scope.');
  return mandate.refunded ? null : mandate;
}

export async function findPurchaseMandate({ account, offerId, brief, expectedTermsDigest }, {
  client = createReadClient(), deployment = DEFAULT_DEPLOYMENT, findSettlementBlock,
} = {}) {
  requireThat(TRUSTED_DEPLOYMENTS.includes(deployment), 'WRONG_CONTRACT', 'Choose an installed Cleared deployment.');
  const readOptions = { client, deployment: deployment.id };
  requireThat(deployment.purchaseIndex === true, 'PURCHASE_INDEX_UNAVAILABLE',
    'Choose a Cleared deployment with indexed purchase history.');
  requireThat((offerId === undefined) !== (brief === undefined), 'INVALID_INPUT',
    'Choose one published offer or supply its validated purchase scope.');
  const principal = address(account, 'agency account address');
  const digest = hashField(expectedTermsDigest, 'the signed offer terms');
  const id = offerId === undefined ? null : uint64(offerId, 'offer ID');
  let exact;
  if (brief !== undefined) {
    const validated = await validateBrief({ ...brief, licensee: brief?.licenseeName });
    requireThat(sameBrief(validated, brief), 'INVALID_INPUT', 'Use a validated purchase scope.');
    // The index only uses scope, so this read remains possible after the
    // purchased offer is sold or drops out of the active catalogue.
    exact = await buildTerms(validated, 0n, 0n);
  }
  const snapshot = await readSnapshot(readOptions);
  const { block } = snapshot;
  if (id !== null) {
    const offer = await readOffer(id, { ...readOptions, block });
    requireThat(offer?.terms.termsDigest === digest, 'OFFER_CHANGED',
      'The referenced offer does not match the signed purchase terms.');
    exact = offer.terms;
    const checked = await buildTerms(exact, exact.agentTokenId, exact.expectedWalletNonce);
    requireThat(checked.termsDigest === digest, 'INVALID_RESPONSE', 'The published offer does not match its terms fingerprint.');
  }
  const mandate = await indexedPurchaseMandate(principal, exact, { deployment, client, block });
  if (!mandate) return null;
  const termsMatch = mandate.terms.termsDigest === digest;
  if (!termsMatch || mandate.redeemedOffer === null) return { ...mandate, termsMatch };
  const grant = await recoverMandateGrant(mandate, { client, snapshot, findSettlementBlock });
  requireThat(grant.principal === mandate.principal && grant.agent === mandate.agent &&
    grant.termsDigest === mandate.terms.termsDigest, 'INVALID_PROOF',
  'The recovered grant does not match the indexed agency mandate.');
  return { ...mandate, termsMatch, txHash: grant.tx };
}

export function createBuyerActions(client = createReadClient(), deployment = DEFAULT_DEPLOYMENT) {
  requireThat(TRUSTED_DEPLOYMENTS.includes(deployment), 'WRONG_CONTRACT', 'Choose an installed Cleared deployment.');
  const readOptions = { client, deployment: deployment.id };
  function send(wallet, account, entrypoint, params, attached = 0n, { beforeApproval, beforeSend, targetId, expiresAtMs, maxExecutionEnergy } = {}) {
    const record = beforeApproval && (async (parameter) => {
      const snapshot = await readSnapshot(readOptions);
      const intent = await recordApproval({ client, deployment, snapshot, sender: account, entrypoint, parameter, attached, targetId, expiresAtMs });
      await beforeApproval(intent);
    });
    return sign(wallet, account, deployment.contract, entrypoint, params, attached, record, beforeSend, maxExecutionEnergy);
  }
  async function plan(brief, { offerIds } = {}) {
    const snapshot = await readSnapshot(readOptions);
    const offers = await availableOffers({ ...readOptions, block: snapshot.block }, offerIds);
    return { ...await rankOffersAtSnapshot(brief, offers, { ...snapshot, client }), snapshot: snapshot.hash };
  }

  async function publishOffer({ wallet, account, brief, agentTokenId, price, expiry, beforeApproval }) {
    const creator = address(account);
    requireThat(creator === brief.creator, 'WALLET_ROLE', 'Connect the creator account in the brief to publish its offer.');
    const { block, blockTimeMs } = await readSnapshot(readOptions);
    const authority = await readSellerAuthority(agentTokenId, { block, client });
    requireThat(authority.status === 0 && authority.owner === creator, 'SELLER_AUTHORITY',
      'The connected creator does not own this active CIS-8004 agent.');
    const expiresAt = timestamp(expiry, 'offer expiry');
    requireThat(expiresAt > BigInt(blockTimeMs) && brief.runEnd > BigInt(blockTimeMs), 'INVALID_INPUT',
      'Choose a future offer expiry and campaign end date.');
    const microCcd = parseCcd(price);
    requireThat(microCcd > 0n, 'INVALID_INPUT', 'The offer price must be greater than zero.');
    const terms = await buildTerms(brief, agentTokenId, authority.nonce);
    const txHash = await send(wallet, creator, 'createOffer', {
      terms: schemaTerms(terms), price: microCcd.toString(), expiry: iso(expiresAt),
    }, 0n, { beforeApproval, expiresAtMs: expiresAt });
    return { txHash, terms, price: microCcd.toString(), expiry: expiresAt.toString() };
  }

  function checkPermitDeployment() {
    requireThat(deployment.creatorPermits, 'PERMIT_UNAVAILABLE', 'Open the creator permit Testnet workspace.');
  }

  async function preparePermit(input, snapshot) {
    checkPermitDeployment();
    const brief = await validateBrief(input);
    const delegate = address(input.delegate, 'delegate account address');
    requireThat(!accountsMatch(delegate, brief.creator), 'WALLET_ROLE', 'Name a separate delegate account.');
    const [offerExpiry, permitExpiry] = [timestamp(input.offerExpiry, 'offer expiry'), timestamp(input.permitExpiry, 'permit expiry')];
    requireThat(permitExpiry > BigInt(snapshot.blockTimeMs) && offerExpiry >= permitExpiry &&
      brief.runEnd > BigInt(snapshot.blockTimeMs), 'PERMIT_EXPIRED', 'Use a future permit expiry at or before the offer expiry.');
    const price = parseCcd(input.price);
    requireThat(price > 0n, 'INVALID_INPUT', 'The offer price must be greater than zero.');
    const authority = await readSellerAuthority(input.agentTokenId, { block: snapshot.block, client });
    requireThat(authority.status === 0 && authority.owner === brief.creator &&
      (input.walletNonce === undefined || String(input.walletNonce) === authority.nonce),
      'SELLER_AUTHORITY', 'The creator agent must still be active under the approved owner and wallet nonce.');
    const terms = await buildTerms(brief, input.agentTokenId, authority.nonce);
    const record = {
      format: CREATOR_PERMIT_DOMAIN, deployment: deployment.id, creator: brief.creator, delegate,
      assetHash: brief.assetHash, licensee: brief.licenseeName, channel: brief.channel, territory: brief.territory,
      start: brief.start, endExclusive: brief.endExclusive, price: input.price, agentTokenId: terms.agentTokenId,
      walletNonce: terms.expectedWalletNonce, offerExpiry: iso(offerExpiry), permitExpiry: iso(permitExpiry),
    };
    const message = permitMessageHex({
      contract: deployment.contract, creator: hex(accountBytes(brief.creator)), delegate: hex(accountBytes(delegate)),
      termsDigest: terms.termsDigest, priceMicroCcd: price, offerExpiryMs: offerExpiry, permitExpiryMs: permitExpiry,
    });
    return { record, message, terms, price, offerExpiry, permitExpiry };
  }

  async function signCreatorPermit({ wallet, account, ...input }) {
    const provider = await testnetWallet(wallet);
    requireThat(typeof provider.signMessage === 'function', 'WALLET_UNAVAILABLE', 'Connect a wallet that can sign messages.');
    const snapshot = await readSnapshot(readOptions);
    const { record, message } = await preparePermit({ ...input, creator: account }, snapshot);
    requireThat(await provider.getSelectedChain() === TESTNET_GENESIS, 'WRONG_NETWORK', 'Select Testnet in the wallet.');
    const signatures = await provider.signMessage(record.creator, message);
    permitSignatures(signatures);
    return { ...record, signatures };
  }

  async function quoteCreatorPermit(input) {
    checkPermitDeployment();
    requireThat(input?.format === CREATOR_PERMIT_DOMAIN && input.deployment === deployment.id && typeof input.walletNonce === 'string',
      'INVALID_PERMIT', 'Choose a creator permit for this Testnet contract.');
    const snapshot = await readSnapshot(readOptions);
    const { record, terms, price, offerExpiry, permitExpiry } = await preparePermit(input, snapshot);
    const params = {
      terms: schemaTerms(terms), price: price.toString(), expiry: iso(offerExpiry),
      permit: { creator: record.creator, delegate: record.delegate, permit_expiry: iso(permitExpiry),
        signatures: permitSignatures(input.signatures) },
    };
    const message = serialized('createOfferWithPermit', params);
    const payload = updatePayload(deployment.contract, 'createOfferWithPermit', 0n);
    const invoker = AccountAddress.fromBase58(record.delegate);
    const [simulation, rates, sender, nonce] = await Promise.all([
      client.invokeContract({ invoker, contract: payload.address, method: payload.receiveName, parameter: message }, snapshot.block),
      client.getBlockChainParameters(snapshot.block), client.getAccountInfo(invoker, snapshot.block),
      client.getNextAccountNonce(invoker),
    ]);
    requireThat(simulation.tag === 'success', 'PERMIT_REFUSED',
      'Testnet refused this permit. It may be invalid, expired, or already used.');
    const used = simulation.usedEnergy?.value;
    requireThat(typeof used === 'bigint' && used > 0n, 'FEE_UNAVAILABLE', 'The node did not provide execution energy.');
    const limit = used + (used + 4n) / 5n;
    const keys = Object.values(sender.accountCredentials ?? {}).flatMap(({ value }) =>
      Object.keys(value?.contents?.credentialPublicKeys?.keys ?? {}));
    requireThat(keys.length > 0 && nonce.allFinal && nonce.nonce.value === sender.accountNonce?.value,
      'FEE_UNAVAILABLE', 'Wait for the delegate’s pending transactions to finalize, then check the fee again.');
    const energy = getEnergyCost(AccountTransactionType.Update, { ...payload, message, maxContractExecutionEnergy: Energy.create(limit) },
      BigInt(keys.length));
    requireThat(energy.value <= rates.blockEnergyLimit.value, 'FEE_UNAVAILABLE', 'The permit exceeds the block energy limit.');
    const fee = convertEnergyToMicroCcd(energy, rates).microCcdAmount;
    return { record, fee, limit, params, canAfford: sender.accountAvailableBalance.microCcdAmount >= fee };
  }

  async function publishCreatorPermit({ wallet, account, permit, maxFee, beforeSend }) {
    const quote = await quoteCreatorPermit(permit);
    requireThat(address(account) === quote.record.delegate, 'WALLET_ROLE', 'Select the delegate named in the permit.');
    requireThat(quote.canAfford && quote.fee <= maxFee, 'FEE_CHANGED',
      'The fee exceeds the prior quote or the delegate balance. Check the fee again.');
    const txHash = await send(wallet, account, 'createOfferWithPermit', quote.params, 0n, { maxExecutionEnergy: quote.limit, beforeSend });
    return { txHash };
  }

  async function recoverCreatorPermit(txHash) {
    checkPermitDeployment();
    return resolveCreation(await checkTransaction({ txHash, entrypoint: 'createOfferWithPermit' }), 'offer');
  }

  async function checkBuyerAuthority({ token, nonce, principal, agent, block }) {
    const tokenId = uint64(token, 'buyer agent ID');
    const authority = await readSellerAuthority(tokenId, { block, client });
    requireThat(authority.status === 0 && accountsMatch(authority.owner, principal) && authority.wallet === agent &&
      (nonce === undefined || authority.nonce === nonce), 'BUYER_AUTHORITY_CHANGED',
    'The active buyer agent must belong to the agency and have the same delegate wallet and nonce.');
    return { token_id: tokenId, wallet_nonce: BigInt(authority.nonce) };
  }

  async function inspectMandate(id) {
    const { block, blockTimeMs } = await readSnapshot(readOptions);
    const mandate = await readMandate(id, { ...readOptions, block });
    if (!mandate) return null;
    const isOpen = mandate.redeemedOffer === null && !mandate.refunded;
    const expired = BigInt(mandate.redeemBy) <= BigInt(blockTimeMs);
    let authority = null;
    if (deployment.buyerAuthority && isOpen && !expired) {
      try {
        await checkBuyerAuthority({ token: mandate.buyerTokenId, nonce: mandate.buyerWalletNonce,
          principal: mandate.principal, agent: mandate.agent, block });
        authority = 'current';
      } catch (error) {
        authority = error?.code === 'BUYER_AUTHORITY_CHANGED' ? 'changed' : 'unavailable';
      }
    }
    return { mandate, isOpen, expired, authority };
  }

  async function prepareFunding({ account, delegate, buyerTokenId, brief, plan: selection, redeemBy }) {
    const principal = address(account, 'agency account address');
    const agent = address(delegate, 'delegate account address');
    requireThat(!accountsMatch(principal, agent), 'WALLET_ROLE', 'Choose a delegate account distinct from the agency account.');
    const cap = uint64(brief.capMicroCcd, 'spending cap');
    requireThat(cap > 0n, 'INVALID_INPUT', 'Enter a spending cap before authorizing the mandate.');
    const checked = await plan(brief, { offerIds: selection?.choices.map((offer) => offer.id) });
    const chosen = checked.selected;
    requireThat(chosen && chosen.id === selection?.selected?.id && sameBrief(chosen.terms, brief),
      'OFFER_CHANGED', 'The eligible offer changed. Review the latest offers before funding.');
    const snapshot = await readSnapshot({ ...readOptions, block: checked.snapshot });
    const { block, blockTimeMs } = snapshot;
    const deadline = timestamp(redeemBy, 'redemption deadline');
    requireThat(deadline > BigInt(blockTimeMs) && deadline <= BigInt(chosen.expiry) && deadline <= brief.runEnd,
      'INVALID_INPUT', 'The redemption deadline must be in the future and within the approved offer and campaign.');
    if (deployment.purchaseIndex === true) {
      const existing = await indexedPurchaseMandate(principal, chosen.terms, { deployment, client, block });
      if (existing) throw new PurchaseError('PURCHASE_EXISTS',
        `Mandate ${existing.id} already funds or settles this exact scope. Look it up before approving.`);
    }
    let delegateInfo;
    try {
      delegateInfo = await client.getAccountInfo(AccountAddress.fromBase58(agent), block);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
      throw new PurchaseError('WALLET_ROLE', 'The delegate account must exist on Concordium testnet.', { cause: error });
    }
    requireThat(AccountAddress.toBase58(delegateInfo.accountAddress) === agent,
      'WALLET_ROLE', 'Use the delegate’s primary account address rather than an alias.');
    const params = { terms: schemaTerms(chosen.terms), agent, redeem_by: iso(deadline) };
    if (deployment.buyerAuthority) params.buyer = await checkBuyerAuthority({ token: buyerTokenId, principal, agent, block });
    return { principal, agent, params, cap, deadline, snapshot };
  }

  function checkFundingWindow(blockTimeMs, deadline) {
    const now = Date.now();
    const age = now - blockTimeMs;
    requireThat(Number.isSafeInteger(blockTimeMs) && age >= -5_000 && age <= MAX_FUNDING_QUOTE_AGE_MS,
      'FUNDING_FEE_STALE', 'The finalized funding estimate is outside the allowed time window. Check funding cost again.');
    requireThat(deadline > BigInt(now), 'FUNDING_DEADLINE_PASSED', 'The redemption deadline passed before signing. Check the current offer again.');
  }

  async function fundingQuote({ principal, params, cap, deadline, snapshot }) {
    const { block, hash, blockTimeMs } = snapshot;
    const invoker = AccountAddress.fromBase58(principal);
    const message = serialized('createMandate', params);
    const payload = updatePayload(deployment.contract, 'createMandate', cap);
    const [simulation, rates, agency, nonce] = await Promise.all([
      client.invokeContract({ invoker, contract: payload.address, method: payload.receiveName, parameter: message, amount: payload.amount }, block),
      client.getBlockChainParameters(block),
      client.getAccountInfo(invoker, block),
      client.getNextAccountNonce(invoker),
    ]).catch((cause) => { throw new PurchaseError('FUNDING_FEE_UNAVAILABLE', 'Could not estimate the exact agency funding transaction.', { cause }); });
    checkFundingWindow(blockTimeMs, deadline);
    requireThat(AccountAddress.instanceOf(agency?.accountAddress) && AccountAddress.equals(agency.accountAddress, invoker),
      'AGENCY_ACCOUNT_MISMATCH', 'The node did not confirm the connected funding account.');
    const available = agency.accountAvailableBalance?.microCcdAmount;
    requireThat(typeof available === 'bigint' && available >= 0n, 'AGENCY_BALANCE_UNAVAILABLE',
      'Could not confirm the agency’s spendable CCD.');
    requireThat(available >= cap, 'AGENCY_INSUFFICIENT_BALANCE', 'The agency does not have enough spendable CCD to fund the escrow.');
    requireThat(nonce?.allFinal === true && typeof nonce.nonce?.value === 'bigint' && nonce.nonce.value > 0n &&
      nonce.nonce.value <= MAX_U64 && nonce.nonce.value === agency.accountNonce?.value,
    'AGENCY_NONCE_NOT_FINAL', 'An earlier agency transaction may still change the available balance. Wait for finality and refresh the fee.');
    const keys = agency.accountCredentials?.[0]?.value?.contents?.credentialPublicKeys;
    requireThat(agency.accountThreshold === 1 && keys?.threshold === 1 && typeof keys.keys?.[0]?.verifyKey === 'string',
      'AGENCY_SIGNATURE_COUNT_UNAVAILABLE', 'Fee estimation requires an agency wallet account with one signing key.');
    requireThat(simulation?.tag !== 'failure', 'FUNDING_SIMULATION_REJECTED',
      'The node refused the exact funding simulation. Check the available escrow and the current offer and authority.');
    const usedEnergy = simulation?.usedEnergy?.value;
    const blockLimit = rates?.blockEnergyLimit?.value;
    requireThat(simulation?.tag === 'success' && typeof usedEnergy === 'bigint' && usedEnergy > 0n &&
      typeof blockLimit === 'bigint' && blockLimit <= MAX_U64 && usedEnergy <= blockLimit,
    'INVALID_FUNDING_FEE', 'The node did not provide a valid execution cost.');
    const maxExecutionEnergy = usedEnergy + (usedEnergy + 4n) / 5n;
    requireThat(maxExecutionEnergy <= blockLimit, 'FUNDING_BLOCK_ENERGY_EXCEEDED',
      'The funding transaction would exceed the available block energy.');
    const totalEnergy = (limit) => getEnergyCost(AccountTransactionType.Update, {
      ...payload, message, maxContractExecutionEnergy: Energy.create(limit),
    }, 1n);
    const maximum = totalEnergy(maxExecutionEnergy);
    requireThat(maximum.value <= blockLimit, 'FUNDING_BLOCK_ENERGY_EXCEEDED',
      'Transaction overhead would put funding above the available block energy.');
    const fee = convertEnergyToMicroCcd(maximum, rates).microCcdAmount;
    const expectedFee = convertEnergyToMicroCcd(totalEnergy(usedEnergy), rates).microCcdAmount;
    const required = cap + fee;
    return {
      feeMicroCcd: fee.toString(), expectedFeeMicroCcd: expectedFee.toString(), capMicroCcd: cap.toString(),
      availableMicroCcd: available.toString(), requiredMicroCcd: required.toString(), maxExecutionEnergy: maxExecutionEnergy.toString(),
      blockHash: hash, blockTimeMs, redeemBy: deadline.toString(), canAfford: available >= required,
    };
  }

  async function quoteMandateFunding(input) {
    return fundingQuote(await prepareFunding(input));
  }

  async function fundMandate({ wallet, beforeApproval, beforeSend, maxFundingFeeMicroCcd, ...input }) {
    const maxFee = maxFundingFeeMicroCcd === undefined ? null : uint64(maxFundingFeeMicroCcd, 'maximum funding fee');
    const funding = await prepareFunding(input);
    const { principal, agent, params, cap, deadline } = funding;
    let quote;
    if (maxFee !== null) {
      quote = await fundingQuote(funding);
      requireThat(BigInt(quote.feeMicroCcd) <= maxFee, 'FUNDING_FEE_CHANGED',
        'The funding fee estimate rose above the reviewed amount. Refresh the estimate before approving.');
      requireThat(quote.canAfford, 'AGENCY_INSUFFICIENT_BALANCE',
        'The agency does not have enough spendable CCD for both escrow and the estimated funding fee.');
    }
    const checkBeforeSend = () => {
      if (quote) checkFundingWindow(quote.blockTimeMs, deadline);
      beforeSend?.();
    };
    const txHash = await send(wallet, principal, 'createMandate', params, cap, {
      beforeApproval, beforeSend: checkBeforeSend, expiresAtMs: deadline,
      maxExecutionEnergy: quote ? BigInt(quote.maxExecutionEnergy) : undefined,
    });
    return { txHash, principal, delegate: agent, cap: cap.toString(), redeemBy: deadline.toString() };
  }

  async function revokeOffer({ wallet, account, offerId, beforeApproval }) {
    const creator = address(account);
    const id = uint64(offerId, 'offer ID');
    const { block } = await readSnapshot(readOptions);
    const [offer] = await readOffers([id], { ...readOptions, block });
    requireThat(offer?.terms.creator === creator && offer.active && offer.purchasedBy === null,
      'OFFER_CHANGED', 'Only the creator can revoke an active, unsold offer.');
    return { txHash: await send(wallet, creator, 'revokeOffer', id, 0n, { beforeApproval, targetId: id }), offerId: id.toString() };
  }

  async function redeem({ wallet, account, mandateId, offerIds, beforeApproval }) {
    const agent = address(account);
    const id = uint64(mandateId, 'mandate ID');
    const { block, blockTimeMs } = await readSnapshot(readOptions);
    const record = await readMandate(id, { ...readOptions, block });
    requireThat(record?.agent === agent, 'WALLET_ROLE', 'Connect the delegate named in this mandate.');
    requireThat(record.redeemedOffer === null && !record.refunded && BigInt(record.redeemBy) > BigInt(blockTimeMs),
      'MANDATE_CLOSED', 'This mandate has closed. Check its grant or refund status.');
    const selection = await plan({ ...record.terms, capMicroCcd: record.maxPrice }, { offerIds });
    requireThat(selection.selected, 'NO_MATCH', 'No active offer matches this mandate within its cap.');
    const current = await readMandate(id, { ...readOptions, block: selection.snapshot });
    requireThat(current?.redeemedOffer === null && !current.refunded &&
      BigInt(current.redeemBy) > BigInt(Math.max(Date.now(), blockTimeMs)),
      'MANDATE_CLOSED', 'This mandate closed before the wallet request.');
    if (deployment.buyerAuthority) await checkBuyerAuthority({
      token: current.buyerTokenId, nonce: current.buyerWalletNonce,
      principal: current.principal, agent, block: selection.snapshot,
    });
    const offerId = uint64(selection.selected.id, 'offer ID');
    const txHash = await send(wallet, agent, 'redeem', [id, offerId], 0n, {
      beforeApproval, targetId: id, expiresAtMs: Math.min(Number(current.redeemBy), Number(selection.selected.expiry)),
    });
    return { txHash, mandateId: id.toString(), offerId: offerId.toString() };
  }

  async function refund({ wallet, account, mandateId, beforeApproval }) {
    const principal = address(account);
    const id = uint64(mandateId, 'mandate ID');
    const { block, blockTimeMs } = await readSnapshot(readOptions);
    const record = await readMandate(id, { ...readOptions, block });
    requireThat(record?.principal === principal, 'WALLET_ROLE', 'Connect the agency that funded this mandate to request its refund.');
    requireThat(record.redeemedOffer === null && !record.refunded && BigInt(record.redeemBy) <= BigInt(blockTimeMs),
      'REFUND_UNAVAILABLE', 'Only unused mandates can be refunded after their redemption deadline.');
    return { txHash: await send(wallet, principal, 'refund', id, 0n, { beforeApproval, targetId: id }), mandateId: id.toString() };
  }

  async function cancel({ wallet, account, mandateId, beforeApproval }) {
    requireThat(deployment.buyerAuthority, 'CANCEL_UNAVAILABLE', 'This deployment returns unused escrow after its deadline.');
    const principal = address(account);
    const id = uint64(mandateId, 'mandate ID');
    const record = await readMandate(id, readOptions);
    requireThat(record?.principal === principal, 'WALLET_ROLE', 'Connect the agency that funded this mandate.');
    requireThat(record.redeemedOffer === null && !record.refunded, 'MANDATE_CLOSED', 'This mandate has already closed.');
    return { txHash: await send(wallet, principal, 'cancel', id, 0n, { beforeApproval, targetId: id }), mandateId: id.toString() };
  }

  async function checkTransaction({ txHash, entrypoint, intent }) {
    requireThat(Object.hasOwn(schemas, entrypoint), 'INVALID_INPUT', 'Unknown Cleared transaction.');
    const hash = hashField(txHash, 'the transaction');
    let status;
    try {
      status = await client.getBlockItemStatus(TransactionHash.fromHexString(hash));
    } catch (error) {
      if (error.code === 'NOT_FOUND') return { status: 'pending', txHash: hash };
      throw new PurchaseError('CHAIN_UNAVAILABLE', 'Could not check this transaction on testnet. Keep its reference.', { cause: error });
    }
    if (status.status !== 'finalized') return { status: 'pending', txHash: hash };
    const summary = status.outcome.summary;
    requireThat(summary && TransactionHash.toHexString(summary.hash) === hash, 'INVALID_TRANSACTION', 'Testnet did not return this transaction.');
    const snapshot = await readSnapshot({ ...readOptions, block: status.outcome.blockHash });
    if (intent) {
      const anchorHash = BlockHash.fromHexString(intent.blockHash);
      const [anchor, finalized] = await Promise.all([client.getBlockInfo(anchorHash), client.getBlockInfo(snapshot.block)]);
      requireThat(anchor.finalized && BlockHash.equals(anchorHash, anchor.blockHash) && anchor.blockSlotTime.getTime() === intent.blockTimeMs &&
        finalized.finalized && BlockHash.equals(snapshot.block, finalized.blockHash) && finalized.blockHeight > anchor.blockHeight,
      'INVALID_TRANSACTION', 'The transaction did not finalize after this saved approval.');
    }
    if (summary.transactionType === 'failed') {
      if (intent && !matchesApprovalRejection(summary, intent, deployment)) {
        return { status: 'pending', txHash: hash, reason: 'The node could not match this rejection to the saved approval.' };
      }
      return { status: 'rejected', txHash: hash, reason: summary.rejectReason?.tag ?? 'Rejected' };
    }
    const entry = entryFor(summary, entrypoint, deployment.contract);
    requireThat(summary.transactionType === 'update' && entry && entry.instigator?.type === 'AddressAccount' &&
      AccountAddress.equals(entry.instigator.address, summary.sender), 'INVALID_TRANSACTION',
    'The reference does not identify a direct update of this Cleared action.');
    requireThat(!intent || matchesApproval(summary, intent, deployment), 'INVALID_TRANSACTION',
      'The transaction does not match the sender, escrow, and parameters of this approval.');
    return { status: 'finalized', txHash: hash, blockHash: snapshot.hash, parameter: Parameter.toHexString(entry.message), statusDetail: status, snapshot, entry };
  }

  async function resolveCreation(transaction, kind) {
    if (transaction.status !== 'finalized') return transaction;
    const record = await findCreated({ client, deployment, kind, status: transaction.statusDetail, entry: transaction.entry, snapshot: transaction.snapshot });
    return { status: 'finalized', txHash: transaction.txHash, blockHash: transaction.blockHash, id: record.id, record };
  }

  async function recoverCreation({ txHash, kind }) {
    requireThat(kind === 'offer' || kind === 'mandate', 'INVALID_INPUT', 'Choose an offer or mandate transaction.');
    const transaction = await checkTransaction({ txHash, entrypoint: kind === 'offer' ? 'createOffer' : 'createMandate' });
    return resolveCreation(transaction, kind);
  }

  async function checkEffectiveExpiry(intent) {
    const parameter = hexBytes(intent.parameter);
    let expiry;
    if (intent.kind === 'offer' || intent.kind === 'mandate') {
      const suffix = intent.kind === 'mandate' && deployment.buyerAuthority ? 24 : 8;
      requireThat(parameter.length > suffix, 'INVALID_APPROVAL', 'The saved approval is missing its contract deadline.');
      expiry = readU64(parameter.subarray(-suffix));
    } else if (intent.kind === 'redeem') {
      requireThat(parameter.length === 16, 'INVALID_APPROVAL', 'The saved approval is missing the mandate and offer references.');
      const mandateId = readU64(parameter);
      const offerId = readU64(parameter.subarray(8));
      const atApproval = { ...readOptions, block: intent.blockHash };
      const [mandate, [offer]] = await Promise.all([readMandate(mandateId, atApproval), readOffers([offerId], atApproval)]);
      requireThat(mandate && offer, 'INVALID_APPROVAL', 'The mandate or offer was unavailable at the saved approval block.');
      const mandateDeadline = BigInt(mandate.redeemBy);
      const offerDeadline = BigInt(offer.expiry);
      expiry = mandateDeadline < offerDeadline ? mandateDeadline : offerDeadline;
    }
    requireThat(expiry === BigInt(intent.expiresAtMs), 'INVALID_APPROVAL', 'The saved deadline does not match the contract rules for this approval.');
  }

  async function recoverApproval({ intent, txHash, repeated }) {
    validateApproval(intent, deployment);
    const resolve = (tx) => intent.kind === 'offer' || intent.kind === 'mandate' ? resolveCreation(tx, intent.kind) : tx;
    if (txHash) {
      const result = await checkTransaction({ txHash, entrypoint: intent.entrypoint, intent });
      if (result.status !== 'pending') return resolve(result);
    }
    const latest = await readSnapshot(readOptions);
    const recovered = await searchApprovalHistory({ client, deployment, intent, latest });
    if (recovered.status === 'expired') await checkEffectiveExpiry(intent);
    if (recovered.status !== 'found') {
      let existingMandateId = null;
      if (deployment.purchaseIndex === true && intent.kind === 'mandate') {
        // createMandate ends with agent account (32 B), deadline (8 B) and
        // buyer token plus nonce (16 B). The prefix is the approved Terms.
        const parameter = hexBytes(intent.parameter);
        requireThat(parameter.length > 56, 'INVALID_APPROVAL', 'The saved approval is missing its exact terms.');
        const indexedId = await readIndexedMandate({ deployment, client, block: latest.block, principal: intent.sender,
          termsBytes: parameter.subarray(0, -56),
        });
        if (indexedId !== null) {
          const indexed = await readMandate(indexedId, { ...readOptions, block: latest.block });
          if (indexed && !indexed.refunded) existingMandateId = indexedId;
        }
      }
      return { ...recovered, ...(txHash ? { txHash } : {}), ...(existingMandateId !== null ? { existingMandateId } : {}) };
    }
    const checked = await checkTransaction({ txHash: recovered.txHash, entrypoint: intent.entrypoint, intent });
    if (repeated && checked.status === 'rejected') {
      // A history match could be an earlier attempt, rather than the latest one.
      return { status: 'pending', ...(txHash ? { txHash } : {}) };
    }
    return resolve(checked);
  }

  return {
    plan, publishOffer, signCreatorPermit, quoteCreatorPermit, publishCreatorPermit, recoverCreatorPermit, inspectMandate, findPurchaseMandate: (input) => findPurchaseMandate(input, { client, deployment }),
    quoteMandateFunding, fundMandate, revokeOffer, redeem, refund, cancel, checkTransaction, recoverCreation, recoverApproval,
  };
}
