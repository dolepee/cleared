import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { PAID_EVIDENCE, SIGNED_EVIDENCE, parseEvidenceAttachment, verifyEvidence } from './release-evidence.mjs';
import { verifyFinishedExtension } from './existing-rights.mjs';
import { ensure, normalizeRightsScope, plainObject, utcDay } from './rights-scope.mjs';
import { verifyFinishedReleaseAuthority } from './finished-release-authority.mjs';
import { verifyReleaseBadge } from './badge-gate.mjs';

export async function checkFinishedRelease({ file, tx, evidence, authorization, card, config, requested }, {
  verify = verifyEvidence, verifyAuthorization = verifyFinishedExtension, verifyAuthority = verifyFinishedReleaseAuthority,
  verifyBadge = verifyReleaseBadge, now, mode = 'release', readGrant, badgeOptions,
}) {
  const { placement, expected, evidence: evidenceKind } = config ?? {};
  const paid = evidenceKind === 'paid';
  ensure(plainObject(placement) && plainObject(expected) && (paid || evidenceKind === 'signed'),
    'INVALID_BRIEF', 'Configure the brand’s placement, expected licensor and paid or signed evidence.');
  ensure(file instanceof Blob, 'MISSING_RELEASE_FILE', 'Provide the finished MP4.');
  ensure(tx || evidence, 'MISSING_RELEASE_EVIDENCE', 'Provide the required release evidence.');
  ensure(!paid || card, 'MISSING_AGENT_CARD', 'Provide the Agent Card pinned by the brand.');
  ensure(!paid || authorization, 'MISSING_RELEASE_EVIDENCE', 'Provide the licensor’s signed extension authorization.');
  ensure(Boolean(tx) !== Boolean(evidence) && (paid || evidence && !card && !authorization),
    'INVALID_INPUT', 'Provide exactly the evidence required by the brand’s policy.');
  ensure(!paid || (typeof expected.termsDigest === 'string' && /^[a-f0-9]{64}$/.test(expected.termsDigest) &&
    plainObject(expected.agent)), 'INVALID_BRIEF', 'Use the brand’s expected terms digest and agency agent for a paid release.');

  const scope = normalizeRightsScope({ ...placement, creator: expected.creator, agreementRef: expected.agreementRef },
    { requireAgreement: true });
  if (requested !== undefined) {
    const intended = normalizeRightsScope({ ...requested, agreementRef: expected.agreementRef }, { requireAgreement: true });
    ensure(Object.keys(scope).every((key) => scope[key] === intended[key]), 'SCOPE_MISMATCH',
      'The campaign brief differs from the brand’s approved placement or licensor.');
  }
  ensure(file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES, 'INVALID_INPUT',
    'Choose a nonempty finished MP4 within the supported size limit.');
  const approval = await parseEvidenceAttachment(evidence);
  const result = await verify({ ...scope, file, tx, evidence: approval }, { now, mode, readGrant });
  ensure(result?.evidence === (paid ? PAID_EVIDENCE : SIGNED_EVIDENCE), 'UNEXPECTED_EVIDENCE',
    'The proof does not satisfy the brand’s evidence policy.');

  const { proof } = result;
  const { creator, agreementRef, ...releasePlacement } = scope;
  const verification = { kind: evidenceKind, creator };
  if (!paid) {
    return {
      file, outputSha256: proof.assetHash, placement: releasePlacement, purchases: [],
      verification: { ...verification, agreementRef }, chainTimeMs: proof.blockTimeMs,
    };
  }

  const start = utcDay(releasePlacement.start);
  const end = utcDay(releasePlacement.endExclusive);
  ensure(proof.termsDigest === expected.termsDigest && proof.runStartMs === start.toString() &&
    proof.runEndMs === end.toString() && BigInt(proof.grantedAtMs) < start, 'SCOPE_MISMATCH',
  'The purchase must match the approved terms and exact placement window and finalize before it starts.');
  const [issuer, agent] = await Promise.all([
    parseEvidenceAttachment(authorization).then((approval) => verifyAuthorization({ approval, scope, purchase: proof }, { mode })),
    verifyAuthority({ grant: proof, card, expected: expected.agent }),
  ]);
  // A current release is refused unless Concordium reports a valid badge for
  // the buyer agent that actually settled this grant. Historical checks keep
  // the advisory answer in the replay rather than failing on current state.
  const badge = mode === 'historical' ? undefined : await verifyBadge(
    { principal: proof.principal, buyerTokenId: proof.buyerTokenId },
    { policy: 'require', ...badgeOptions },
  );
  return {
    file, outputSha256: proof.assetHash, placement: releasePlacement,
    purchases: [{ tx: proof.tx, termsDigest: proof.termsDigest, paidMicroCcd: proof.paidMicroCcd }],
    verification: { ...verification, agreementRef: issuer.agreementRef, termsDigest: proof.termsDigest, blockHash: proof.blockHash, agent },
    badge,
    issuerBlock: issuer.blockHash, chainTimeMs: Math.max(proof.latestFinalizedTimeMs, issuer.blockTimeMs),
  };
}
