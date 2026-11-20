import { verifyRelease } from './chain.mjs';
import { sha256Hex } from './buyer.mjs';
import { TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { checkExistingRightsProvenance, verifyExistingRights } from './existing-rights.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, plainObject, utcDay, VerificationError } from './rights-scope.mjs';

export const RELEASE_PACKET_FORMAT = 'cleared.release/1';
export const RELEASE_NETWORK = 'concordium-testnet';
export const PAID_EVIDENCE = 'finalized purchase';
export const SIGNED_EVIDENCE = 'signed existing rights';

export async function parseEvidenceAttachment(file) {
  if (file === undefined) return undefined;
  ensure(file instanceof Blob && file.size > 0 && file.size <= 262_144, 'INVALID_PROOF',
    'Choose a nonempty rights evidence JSON file up to 256 KB.');
  let value;
  try {
    value = JSON.parse(await file.text());
  } catch (error) {
    throw new VerificationError('INVALID_PROOF', 'The rights evidence file is not valid JSON.', { cause: error });
  }
  ensure(plainObject(value), 'INVALID_PROOF', 'The rights evidence file must contain one JSON object.');
  return value;
}

export function releaseProvenance(proof, evidence) {
  return evidence === PAID_EVIDENCE
    ? { kind: 'settlement', blockHash: proof.blockHash, blockTimeMs: Number(proof.grantedAtMs), deployment: proof.deployment }
    : { kind: 'creator-keys', blockHash: proof.blockHash, blockTimeMs: proof.blockTimeMs };
}

async function checkPacket(packet, evidence, approval, proof, options) {
  ensure(packet.network === RELEASE_NETWORK && packet.evidence === evidence && packet.assetHash === proof.assetHash,
    'INVALID_PROOF', 'The packet network, evidence type or media fingerprint differs from its proof.');
  let claimed;
  try {
    ensure(plainObject(packet.scope), 'INVALID_PROOF', 'The packet has no readable campaign scope.');
    claimed = normalizeRightsScope(packet.scope, { requireAgreement: Object.hasOwn(packet.scope, 'agreementRef') });
  } catch (error) {
    throw new VerificationError('INVALID_PROOF', 'The packet contains an invalid campaign scope.', { cause: error });
  }
  const grant = evidence === PAID_EVIDENCE;
  const licensee = grant
    ? await sha256Hex(new TextEncoder().encode(claimed.licensee)) === proof.licenseeHash
    : claimed.licensee === proof.licensee;
  const from = grant ? BigInt(proof.runStartMs) : utcDay(proof.start);
  const until = grant ? BigInt(proof.runEndMs) : utcDay(proof.endExclusive);
  ensure(licensee && claimed.creator === proof.creator && claimed.channel === proof.channel && claimed.territory === proof.territory &&
    utcDay(claimed.start) >= from && utcDay(claimed.endExclusive) <= until &&
    (!grant || BigInt(proof.grantedAtMs) < utcDay(claimed.endExclusive)) &&
    (claimed.agreementRef === undefined || claimed.agreementRef === proof.agreementRef), 'INVALID_PROOF',
  'The packet’s campaign scope differs from its proof.');

  const provenance = packet.provenance;
  const actual = releaseProvenance(proof, evidence);
  ensure(provenance.kind === actual.kind &&
    Number.isSafeInteger(provenance.blockTimeMs) && provenance.blockTimeMs >= 0 &&
    provenance.deployment === actual.deployment, 'INVALID_PROOF', 'The packet has invalid verification provenance.');
  if (grant) {
    ensure(provenance.blockHash === actual.blockHash && provenance.blockTimeMs === actual.blockTimeMs, 'INVALID_PROOF',
      'The packet’s settlement block or time differs from the finalized purchase.');
    return;
  }
  const recorded = provenance.blockHash === actual.blockHash ? actual
    : await checkExistingRightsProvenance(approval, provenance.blockHash, options);
  ensure(provenance.blockTimeMs === recorded.blockTimeMs, 'INVALID_PROOF',
    'The packet’s credential snapshot time differs from its finalized block.');
}

export async function verifyEvidence({ evidence, tx, file, ...scope }, options = {}) {
  ensure(tx === undefined || typeof tx === 'string', 'INVALID_INPUT', 'Enter a valid Concordium purchase transaction hash.');
  const suppliedTx = tx?.trim();
  ensure(evidence === undefined || plainObject(evidence), 'INVALID_PROOF', 'The rights evidence file must contain one JSON object.');
  ensure(evidence === undefined || !suppliedTx, 'INVALID_PROOF', 'Choose either a purchase transaction or a rights evidence file.');
  const packet = evidence?.format === RELEASE_PACKET_FORMAT ? evidence : null;
  const authorization = packet ? packet.authorization : evidence;
  const purchaseTx = packet ? packet.purchaseTx : suppliedTx;
  if (packet) {
    const blockHash = packet.provenance?.blockHash;
    ensure(plainObject(packet.provenance) && typeof blockHash === 'string' && /^[a-f0-9]{64}$/.test(blockHash),
      'INVALID_PROOF', 'The portable release packet must include its finalized evidence block hash.');
    ensure(Object.hasOwn(packet, 'authorization') !== Object.hasOwn(packet, 'purchaseTx'), 'INVALID_PROOF',
      'The release package must identify exactly one purchase or signed approval.');
    ensure(Object.hasOwn(packet, 'authorization') ? plainObject(authorization)
      : typeof purchaseTx === 'string' && /^[0-9a-f]{64}$/i.test(purchaseTx), 'INVALID_PROOF',
    'The release package must include a valid purchase hash or signed approval.');
    if (purchaseTx) {
      ensure(typeof packet.provenance.deployment === 'string' && packet.provenance.deployment.length > 0,
        'INVALID_PROOF', 'The paid receipt must name its settlement deployment.');
      ensure(TRUSTED_DEPLOYMENTS.some(({ id }) => id === packet.provenance.deployment),
        'RECEIPT_DEPLOYMENT_UNTRUSTED', 'This receipt names a deployment outside this verifier’s trusted list.');
    }
  }
  if (authorization !== undefined) {
    const proof = await verifyExistingRights({ ...scope, file, evidence: authorization }, {
      ...options, confirmPacket: packet ? (proof) => checkPacket(packet, SIGNED_EVIDENCE, authorization, proof, options) : undefined,
    });
    return { proof, authorization, evidence: SIGNED_EVIDENCE };
  }
  if (purchaseTx) {
    const proof = await verifyRelease({ ...scope, file, tx: purchaseTx }, {
      ...options, confirmPacket: packet ? (proof) => checkPacket(packet, PAID_EVIDENCE, undefined, proof, options) : undefined,
    });
    return { proof, evidence: PAID_EVIDENCE };
  }
  // An omitted attachment is the only condition that lets an uncovered brief
  // proceed without first authenticating supplied evidence.
  if (options.mode !== 'historical') checkReleaseWindow(utcDay(normalizeRightsScope(scope).endExclusive), options);
  return null;
}
