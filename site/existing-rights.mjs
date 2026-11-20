import { AccountAddress, BlockHash, verifyMessageSignature } from '@concordium/web-sdk';
import { createReadClient, TESTNET_GENESIS } from './chain.mjs';
import { sha256Hex } from './buyer.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { checkReleaseWindow, ensure as requireThat, normalizeRightsScope, plainObject, utcDay, VerificationError } from './rights-scope.mjs';

export const EXISTING_RIGHTS_FORMAT = 'cleared.existing-rights/1';
const scopeFields = ['creator', 'licensee', 'channel', 'territory', 'agreementRef'];

function scope(input) {
  return normalizeRightsScope(input, { requireAgreement: true });
}

function canonicalTerms(input) {
  requireThat(typeof input?.assetHash === 'string' && /^[a-f0-9]{64}$/.test(input.assetHash),
    'INVALID_PROOF', 'The signed rights record must include a SHA-256 file fingerprint.');
  return Object.freeze({ ...scope(input), assetHash: input.assetHash });
}

function message(terms) {
  return [
    EXISTING_RIGHTS_FORMAT,
    'I confirm that the referenced agreement covers this exact ad for the following campaign.',
    `Concordium testnet genesis: ${TESTNET_GENESIS}`,
    `Creator account: ${terms.creator}`,
    `Licensee: ${terms.licensee}`,
    `Channel: ${terms.channel}`,
    `Territory: ${terms.territory}`,
    `Start date (UTC): ${terms.start}`,
    `End date (UTC, exclusive): ${terms.endExclusive}`,
    `Agreement reference: ${terms.agreementRef}`,
    `Ad SHA-256: ${terms.assetHash}`,
  ].join('\n');
}

async function fileHash(file) {
  requireThat(file instanceof Blob && file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES,
    'INVALID_INPUT', 'Choose a nonempty ad file no larger than 128 MiB.');
  return sha256Hex(await file.arrayBuffer());
}

export async function prepareExistingRights({ file, ...input }) {
  const terms = scope(input);
  return Object.freeze({ ...terms, assetHash: await fileHash(file) });
}

function signatureIndices(value) {
  requireThat(plainObject(value), 'INVALID_PROOF', 'The rights record contains an invalid wallet signature.');
  const entries = Object.entries(value);
  // The SDK counts object keys, then casts indexes to numbers. Canonical
  // decimal indexes stop alternate spellings from counting the same key twice.
  requireThat(entries.length > 0 && entries.every(([index]) => /^(0|[1-9]\d{0,2})$/.test(index) && +index <= 255),
    'INVALID_PROOF', 'The wallet signature contains an invalid credential or key index.');
  return entries;
}

function canonicalSignature(value) {
  return Object.fromEntries(signatureIndices(value).map(([credential, keys]) => [credential,
    Object.fromEntries(signatureIndices(keys).map(([key, signature]) => {
      requireThat(typeof signature === 'string' && /^[a-f0-9]{128}$/i.test(signature),
        'INVALID_PROOF', 'The wallet signature contains invalid Ed25519 bytes.');
      return [key, signature.toLowerCase()];
    })),
  ]));
}

function validThreshold(value) {
  return Number.isInteger(value) && value >= 1 && value <= 255;
}

async function verifySignature(terms, signature, client, requestedBlock) {
  let credentials;
  let blockHash;
  let blockTimeMs;
  try {
    const consensus = await client.getConsensusStatus();
    requireThat(BlockHash.toHexString(consensus.genesisBlock) === TESTNET_GENESIS,
      'WRONG_NETWORK', 'The node is not on Concordium testnet.');
    requireThat(consensus.lastFinalizedBlock, 'NOT_FINALIZED', 'The node did not provide a finalized block.');
    const reference = requestedBlock ? BlockHash.fromHexString(requestedBlock) : consensus.lastFinalizedBlock;
    const block = await client.getBlockInfo(reference);
    blockHash = BlockHash.toHexString(block.blockHash);
    requireThat(block.finalized === true && blockHash === BlockHash.toHexString(reference),
      'NOT_FINALIZED', 'The node did not confirm the account’s finalized block.');
    blockTimeMs = block.blockSlotTime?.getTime?.();
    requireThat(Number.isSafeInteger(blockTimeMs) && blockTimeMs >= 0, 'INVALID_PROOF',
      'The node did not provide a valid time for the creator’s finalized credential block.');
    credentials = await client.getAccountInfo(AccountAddress.fromBase58(terms.creator), block.blockHash);
    requireThat(AccountAddress.toBase58(credentials.accountAddress) === terms.creator,
      'SIGNER_MISMATCH', 'Use the creator’s primary account address as shown in Concordium Wallet.');
    requireThat(validThreshold(credentials.accountThreshold), 'INVALID_PROOF',
      'The node returned invalid credential requirements for this creator.');
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError('CHAIN_UNAVAILABLE',
      'Could not read the creator’s current finalized Concordium testnet credentials.', { cause: error });
  }

  let valid;
  try {
    for (const credential of Object.keys(signature)) {
      const keys = credentials.accountCredentials?.[credential]?.value?.contents?.credentialPublicKeys;
      requireThat(validThreshold(keys?.threshold), 'INVALID_SIGNATURE',
        'A credential in the signature is unavailable or lacks a valid threshold in the current account keys.');
    }
    valid = await verifyMessageSignature(message(terms), signature, credentials);
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError('INVALID_SIGNATURE',
      'The signature could not be verified against the creator’s current account keys.', { cause: error });
  }
  requireThat(valid === true, 'INVALID_SIGNATURE', 'The signature does not match the creator’s current account keys.');
  return { blockHash, blockTimeMs };
}

export async function signExistingRights({ wallet, terms: input }, { client = createReadClient() } = {}) {
  const terms = canonicalTerms(input);
  requireThat(typeof wallet?.signMessage === 'function' && typeof wallet?.getSelectedChain === 'function',
    'WALLET_UNAVAILABLE', 'Connect Concordium Wallet for Web to sign the rights confirmation.');
  requireThat(await wallet.getSelectedChain() === TESTNET_GENESIS, 'WRONG_NETWORK', 'Select Testnet in Concordium Wallet.');
  const signature = canonicalSignature(await wallet.signMessage(terms.creator, message(terms)));
  await verifySignature(terms, signature, client);
  return { format: EXISTING_RIGHTS_FORMAT, terms, signature };
}

function readApproval(evidence) {
  requireThat(plainObject(evidence) && evidence.format === EXISTING_RIGHTS_FORMAT && plainObject(evidence.terms),
    'INVALID_PROOF', 'Choose a signed Cleared existing-rights record.');
  return { terms: canonicalTerms(evidence.terms), signature: canonicalSignature(evidence.signature) };
}

export async function checkExistingRightsProvenance(evidence, blockHash, { client = createReadClient() } = {}) {
  requireThat(typeof blockHash === 'string' && /^[a-f0-9]{64}$/.test(blockHash), 'INVALID_PROOF',
    'The packet does not name a valid creator credential block.');
  const { terms, signature } = readApproval(evidence);
  // Verifying the old snapshot checks the packet's provenance claim. It does
  // not establish a signing timestamp or substitute for the current key check.
  return verifySignature(terms, signature, client, blockHash);
}

export async function verifyExistingRights({ evidence, file, ...input }, options = {}) {
  const { client = createReadClient(), mode = 'release' } = options;
  requireThat(mode === 'release', 'HISTORICAL_UNAVAILABLE', 'A signed approval has no historical signing timestamp. Use a finalized purchase for historical verification.');
  const intended = scope(input);
  const { terms, signature } = readApproval(evidence);
  // Check authority before classifying this as a scope or file mismatch. A
  // campaign may look for a new offer after an authentic approval stops covering
  // the brief, but it must stop when the evidence cannot be authenticated.
  const provenance = await verifySignature(terms, signature, client);
  await options.confirmPacket?.({ ...terms, ...provenance });
  requireThat(scopeFields.every((key) => intended[key] === terms[key]) &&
    intended.start >= terms.start && intended.endExclusive <= terms.endExclusive,
    'SCOPE_MISMATCH', 'The creator, licensee, market, channel, dates or agreement do not match the signed scope.');
  requireThat(await fileHash(file) === terms.assetHash, 'FILE_MISMATCH', 'This file differs from the ad in the signed confirmation.');
  checkReleaseWindow(utcDay(intended.endExclusive), { ...options, chainTimeMs: provenance.blockTimeMs });

  // The latest finalized keys prove present authority for this exact text.
  // An off-chain signature has no trusted signing time. Key rotation can
  // invalidate older evidence, and the signer’s statement is not the agreement.
  return { ...terms, ...provenance, mode };
}
