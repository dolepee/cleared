import { AccountAddress, BlockHash, verifyMessageSignature } from '@concordium/web-sdk';
import { createReadClient, TESTNET_GENESIS, verifyRelease } from './chain.mjs';
import { sha256Hex } from './buyer.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { checkReleaseWindow, ensure as requireThat, normalizeRightsScope, plainObject, utcDay, VerificationError } from './rights-scope.mjs';

export const EXISTING_RIGHTS_FORMAT = 'cleared.existing-rights/1';
export const FINISHED_EXTENSION_FORMAT = 'cleared.finished-extension/1';
export const COMPONENT_RIGHTS_FORMAT = 'cleared.component-rights/1';
export const PAID_COMPONENT_RIGHTS_FORMAT = 'cleared.component-rights/2';
const scopeFields = ['creator', 'licensee', 'channel', 'territory', 'agreementRef'];
const componentEdits = Object.freeze({
  video: 'preserve-avc-picture-and-replace-soundtrack',
  audio: 'trim-aac-soundtrack-to-picture-and-mux',
});

function scope(input) {
  return normalizeRightsScope(input, { requireAgreement: true });
}

function canonicalTerms(input) {
  requireThat(typeof input?.assetHash === 'string' && /^[a-f0-9]{64}$/.test(input.assetHash),
    'INVALID_PROOF', 'The signed rights record must include a SHA-256 file fingerprint.');
  return Object.freeze({ ...scope(input), assetHash: input.assetHash });
}

function message(terms, format = EXISTING_RIGHTS_FORMAT) {
  const extension = format === FINISHED_EXTENSION_FORMAT;
  return [
    format,
    extension
      ? 'I authorize this exact ad for the following campaign only after a finalized Cleared purchase matches the required terms.'
      : 'I confirm that the referenced agreement covers this exact ad for the following campaign.',
    `Concordium testnet genesis: ${TESTNET_GENESIS}`,
    `Creator account: ${terms.creator}`,
    `Licensee: ${terms.licensee}`,
    `Channel: ${terms.channel}`,
    `Territory: ${terms.territory}`,
    `Start date (UTC): ${terms.start}`,
    `End date (UTC, exclusive): ${terms.endExclusive}`,
    `Agreement reference: ${terms.agreementRef}`,
    `Ad SHA-256: ${terms.assetHash}`,
    ...(extension ? [`Required purchase terms SHA-256: ${terms.purchaseTermsDigest}`] : []),
  ].join('\n');
}

function componentEdit(role) {
  requireThat(typeof role === 'string' && Object.hasOwn(componentEdits, role),
    'INVALID_COMPONENT', 'Choose the original picture or the replacement soundtrack.');
  return componentEdits[role];
}

function purchaseDigest(value) {
  requireThat(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    'INVALID_PROOF', 'Enter the exact 64-character terms digest of the required purchase.');
  return value;
}

function canonicalComponentTerms(input, format) {
  const edit = componentEdit(input?.role);
  requireThat(input.edit === edit, 'INVALID_PROOF', 'The signed permission names an unsupported edit for this component.');
  const paid = format === PAID_COMPONENT_RIGHTS_FORMAT;
  requireThat(paid || !Object.hasOwn(input, 'purchaseTermsDigest'),
    'INVALID_PROOF', 'Only a signed purchase-conditioned permission can name a purchase requirement.');
  const paired = Object.hasOwn(input, 'counterpartSha256');
  requireThat(!paired || (typeof input.counterpartSha256 === 'string' && /^[a-f0-9]{64}$/.test(input.counterpartSha256)),
    'INVALID_PROOF', 'The signed counterpart fingerprint must be a lowercase SHA-256.');
  return Object.freeze({
    ...canonicalTerms(input), role: input.role, edit,
    ...(paid ? { purchaseTermsDigest: purchaseDigest(input.purchaseTermsDigest) } : {}),
    ...(paired ? { counterpartSha256: input.counterpartSha256 } : {}),
  });
}

function componentMessage(format, terms) {
  return [
    format,
    'I authorize this exact source file and the named edit under the referenced agreement for this placement.',
    `Concordium testnet genesis: ${TESTNET_GENESIS}`,
    `Creator account: ${terms.creator}`,
    `Licensee: ${terms.licensee}`,
    `Channel: ${terms.channel}`,
    `Territory: ${terms.territory}`,
    `Start date (UTC): ${terms.start}`,
    `End date (UTC, exclusive): ${terms.endExclusive}`,
    `Agreement reference: ${terms.agreementRef}`,
    `Component role: ${terms.role}`,
    `Permitted edit: ${terms.edit}`,
    `Source SHA-256: ${terms.assetHash}`,
    ...(terms.counterpartSha256 ? [`Authorized counterpart source SHA-256: ${terms.counterpartSha256}`] : []),
    ...(format === PAID_COMPONENT_RIGHTS_FORMAT ? [
      'This permission applies only after a finalized Cleared purchase matches the exact source and named use.',
      `Required purchase terms SHA-256: ${terms.purchaseTermsDigest}`,
    ] : []),
  ].join('\n');
}

async function fileHash(file, label = 'ad') {
  requireThat(file instanceof Blob && file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES,
    'INVALID_INPUT', `Choose a nonempty ${label} file no larger than 128 MiB.`);
  return sha256Hex(await file.arrayBuffer());
}

export async function prepareExistingRights({ file, ...input }) {
  const terms = scope(input);
  return Object.freeze({ ...terms, assetHash: await fileHash(file) });
}

export async function prepareComponentRights({ file, role, scope: input, purchaseTermsDigest, counterpartFile }) {
  const edit = componentEdit(role);
  const terms = scope(input);
  const condition = purchaseTermsDigest === undefined ? {} : { purchaseTermsDigest: purchaseDigest(purchaseTermsDigest) };
  const assetHash = await fileHash(file, 'source');
  const pair = counterpartFile === undefined ? {} : { counterpartSha256: await fileHash(counterpartFile, 'counterpart source') };
  return Object.freeze({ ...terms, assetHash, role, edit, ...condition, ...pair });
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

async function readRightsSnapshot(client, requestedBlock) {
  try {
    const consensus = await client.getConsensusStatus();
    requireThat(BlockHash.toHexString(consensus.genesisBlock) === TESTNET_GENESIS,
      'WRONG_NETWORK', 'The node is not on Concordium testnet.');
    requireThat(consensus.lastFinalizedBlock, 'NOT_FINALIZED', 'The node did not provide a finalized block.');
    const reference = requestedBlock ? BlockHash.fromHexString(requestedBlock) : consensus.lastFinalizedBlock;
    const block = await client.getBlockInfo(reference);
    const blockHash = BlockHash.toHexString(block.blockHash);
    requireThat(block.finalized === true && blockHash === BlockHash.toHexString(reference),
      'NOT_FINALIZED', 'The node did not confirm the account’s finalized block.');
    const blockTimeMs = block.blockSlotTime?.getTime?.();
    requireThat(Number.isSafeInteger(blockTimeMs) && blockTimeMs >= 0, 'INVALID_PROOF',
      'The node did not provide a valid time for the creator’s finalized credential block.');
    return { block: block.blockHash, blockHash, blockTimeMs };
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError('CHAIN_UNAVAILABLE',
      'Could not read the finalized Concordium testnet credential block.', { cause: error });
  }
}

async function verifySignatureAt(creator, statement, signature, client, { block, blockHash, blockTimeMs }) {
  let credentials;
  try {
    credentials = await client.getAccountInfo(AccountAddress.fromBase58(creator), block);
    requireThat(AccountAddress.toBase58(credentials.accountAddress) === creator,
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
    valid = await verifyMessageSignature(statement, signature, credentials);
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError('INVALID_SIGNATURE',
      'The signature could not be verified against the creator’s current account keys.', { cause: error });
  }
  requireThat(valid === true, 'INVALID_SIGNATURE', 'The signature does not match the creator’s current account keys.');
  return { blockHash, blockTimeMs };
}

async function verifySignature(creator, statement, signature, client, requestedBlock) {
  return verifySignatureAt(creator, statement, signature, client, await readRightsSnapshot(client, requestedBlock));
}

async function signRights(wallet, creator, statement, client) {
  requireThat(typeof wallet?.signMessage === 'function' && typeof wallet?.getSelectedChain === 'function',
    'WALLET_UNAVAILABLE', 'Connect Concordium Wallet for Web to sign the rights confirmation.');
  requireThat(await wallet.getSelectedChain() === TESTNET_GENESIS, 'WRONG_NETWORK', 'Select Testnet in Concordium Wallet.');
  const signature = canonicalSignature(await wallet.signMessage(creator, statement));
  await verifySignature(creator, statement, signature, client);
  return signature;
}

export async function signExistingRights({ wallet, terms: input }, { client = createReadClient() } = {}) {
  const terms = canonicalTerms(input);
  const signature = await signRights(wallet, terms.creator, message(terms), client);
  return { format: EXISTING_RIGHTS_FORMAT, terms, signature };
}

function canonicalExtension(input) {
  return Object.freeze({ ...canonicalTerms(input), purchaseTermsDigest: purchaseDigest(input.purchaseTermsDigest) });
}

export async function signFinishedExtension({ wallet, terms: input }, { client = createReadClient() } = {}) {
  const terms = canonicalExtension(input);
  const signature = await signRights(wallet, terms.creator, message(terms, FINISHED_EXTENSION_FORMAT), client);
  return { format: FINISHED_EXTENSION_FORMAT, terms, signature };
}

export async function verifyFinishedExtensionTerms({ approval, scope: input, assetHash, termsDigest }, {
  client = createReadClient(), block,
} = {}) {
  requireThat(plainObject(approval) && approval.format === FINISHED_EXTENSION_FORMAT && plainObject(approval.terms),
    'INVALID_PROOF', 'Supply the licensor’s signed, purchase-conditioned finished-ad extension.');
  const intended = scope(input);
  const terms = canonicalExtension(approval.terms);
  const signature = canonicalSignature(approval.signature);
  requireThat(scopeFields.every((key) => intended[key] === terms[key]) &&
    intended.start === terms.start && intended.endExclusive === terms.endExclusive &&
    assetHash === terms.assetHash && termsDigest === terms.purchaseTermsDigest,
  'SCOPE_MISMATCH', 'The signed extension differs from the intended licensor, exact placement or purchase terms.');
  const provenance = await verifySignature(terms.creator, message(terms, FINISHED_EXTENSION_FORMAT), signature, client, block);
  return { ...terms, ...provenance };
}

export async function verifyFinishedExtension({ approval, scope: input, purchase }, options) {
  requireThat(purchase.creator === scope(input).creator, 'SCOPE_MISMATCH',
    'The finalized purchase names a different licensor than the brand expects.');
  const historical = options?.mode === 'historical';
  const block = historical ? purchase.blockHash : undefined;
  requireThat(!historical || (typeof block === 'string' && /^[a-f0-9]{64}$/.test(block)),
    'INVALID_PROOF', 'Historical signature verification requires the finalized purchase block.');
  // The historical credential snapshot comes from the verified purchase.
  // The separate statement remains off chain.
  return verifyFinishedExtensionTerms({ approval, scope: input, assetHash: purchase.assetHash,
    termsDigest: purchase.termsDigest }, { client: options?.client, block });
}

export async function signComponentRights({ wallet, terms: input }, { client = createReadClient() } = {}) {
  const format = Object.hasOwn(input ?? {}, 'purchaseTermsDigest') ? PAID_COMPONENT_RIGHTS_FORMAT : COMPONENT_RIGHTS_FORMAT;
  const terms = canonicalComponentTerms(input, format);
  const signature = await signRights(wallet, terms.creator, componentMessage(format, terms), client);
  return { format, terms, signature };
}

export function readComponentPermission(approval) {
  requireThat(plainObject(approval) && [COMPONENT_RIGHTS_FORMAT, PAID_COMPONENT_RIGHTS_FORMAT].includes(approval.format) && plainObject(approval.terms),
    'INVALID_PROOF', 'Choose a signed Cleared permission for this original media component.');
  const { format } = approval;
  return { format, terms: canonicalComponentTerms(approval.terms, format), signature: canonicalSignature(approval.signature) };
}

async function verifyComponentRightsAtSnapshot({ approval, file, role, scope: input, purchaseTx, counterpartSha256, requireExactPair }, options, readSnapshot) {
  const { client, mode = 'release' } = options;
  requireThat(mode === 'release', 'HISTORICAL_UNAVAILABLE', 'Component permissions are checked against current keys and the intended placement.');
  const edit = componentEdit(role);
  const intended = scope(input);
  const { format, terms, signature } = readComponentPermission(approval);
  requireThat(intended.creator === terms.creator, 'SIGNER_MISMATCH', 'The permission comes from a different creator than the brand expected.');
  const provenance = await verifySignatureAt(terms.creator, componentMessage(format, terms), signature, client, await readSnapshot());
  requireThat(terms.role === role && terms.edit === edit && scopeFields.every((key) => intended[key] === terms[key]) &&
    intended.start >= terms.start && intended.endExclusive <= terms.endExclusive,
  'SCOPE_MISMATCH', 'The original component’s permission does not cover this edit, agreement or placement.');
  requireThat(await fileHash(file, 'source') === terms.assetHash, 'FILE_MISMATCH', 'The original component differs from the source in the signed permission.');
  requireThat(!requireExactPair || terms.counterpartSha256, 'PAIR_PERMISSION_REQUIRED',
    'The brand agreement requires permission signed for this exact picture and soundtrack pair.');
  requireThat(!terms.counterpartSha256 || terms.counterpartSha256 === counterpartSha256, 'PAIR_MISMATCH',
    'The paired source differs from the counterpart authorized by this signed permission.');
  const { now = Date.now() } = options;
  checkReleaseWindow(utcDay(intended.endExclusive), { ...options, now, chainTimeMs: provenance.blockTimeMs });
  if (format === COMPONENT_RIGHTS_FORMAT) {
    requireThat(purchaseTx === undefined, 'UNEXPECTED_PURCHASE', 'This permission does not require a purchase reference.');
    return { ...terms, ...provenance, mode };
  }
  if (purchaseTx === undefined) {
    const started = utcDay(intended.start) <= BigInt(Math.max(now, provenance.blockTimeMs));
    const error = started
      ? new VerificationError('PURCHASE_RECOVERY_REQUIRED', 'Recover the matching purchase that finalized by the placement start.')
      : new VerificationError('MISSING_PURCHASE', 'This component needs the exact finalized purchase specified by its creator.');
    error[started ? 'recoverablePurchase' : 'pendingPurchase'] = { role, termsDigest: terms.purchaseTermsDigest };
    error.blockTimeMs = provenance.blockTimeMs;
    throw error;
  }
  const purchase = await verifyRelease({ ...intended, tx: purchaseTx, file }, { ...options, client });
  requireThat(purchase.termsDigest === terms.purchaseTermsDigest, 'PURCHASE_TERMS_MISMATCH',
    'The finalized purchase does not use the exact terms required by the signed component permission.');
  requireThat(BigInt(purchase.grantedAtMs) <= utcDay(intended.start), 'PURCHASE_AFTER_START',
    'The paid permission cannot cover a placement that began before this purchase.');
  return { ...terms, ...provenance, mode, purchase };
}

export function verifyComponentRights(input, { client = createReadClient(), ...options } = {}) {
  return verifyComponentRightsAtSnapshot(input, { ...options, client }, () => readRightsSnapshot(client));
}

export function verifyComponentRightsTogether(inputs, { client = createReadClient(), ...options } = {}) {
  // Read one current finalized block for every signature in this release.
  // Individual purchases still verify at their own settlement blocks.
  let snapshot;
  const readSnapshot = () => snapshot ??= readRightsSnapshot(client);
  return Promise.allSettled(inputs.map((input) => verifyComponentRightsAtSnapshot(input, { ...options, client }, readSnapshot)));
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
  return verifySignature(terms.creator, message(terms), signature, client, blockHash);
}

export async function verifyExistingRights({ evidence, file, ...input }, options = {}) {
  const { client = createReadClient(), mode = 'release' } = options;
  requireThat(mode === 'release', 'HISTORICAL_UNAVAILABLE', 'A signed approval has no historical signing timestamp. Use a finalized purchase for historical verification.');
  const intended = scope(input);
  const { terms, signature } = readApproval(evidence);
  // Check authority before classifying this as a scope or file mismatch. A
  // campaign may look for a new offer after an authentic approval stops covering
  // the brief, but it must stop when the evidence cannot be authenticated.
  const provenance = await verifySignature(terms.creator, message(terms), signature, client);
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
