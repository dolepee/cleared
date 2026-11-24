import { buildTerms, validateBrief } from './buyer.mjs';
import { prepareExistingRights, verifyFinishedExtensionTerms } from './existing-rights.mjs';
import { parseEvidenceAttachment } from './release-evidence.mjs';
import { ensure, plainObject, utcDay } from './rights-scope.mjs';

function redemptionDeadline(value) {
  const ms = typeof value === 'string' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value);
  ensure(['number', 'bigint', 'string'].includes(typeof value) && Number.isSafeInteger(ms) && ms > 0,
    'INVALID_INPUT', 'Choose a valid deadline for the delegate to redeem the extension.');
  return ms;
}

export async function checkFinishedPurchase({ file, authorization, placement, expected, terms, redeemBy }, {
  client, now = Date.now, block,
} = {}) {
  ensure(authorization !== undefined && authorization !== null, 'MISSING_RELEASE_EVIDENCE',
    'Provide the licensor’s signed finished-ad extension before funding or paying.');
  ensure(plainObject(placement) && plainObject(expected) && plainObject(terms), 'INVALID_BRIEF',
    'Provide the intended placement, expected licensor and agreement, and exact purchase offer.');
  const deadlineMs = redemptionDeadline(redeemBy);
  const approved = await prepareExistingRights({ ...placement, file, creator: expected.creator, agreementRef: expected.agreementRef });
  const start = utcDay(approved.start);
  const clock = () => typeof now === 'function' ? now() : now;
  const checkWindow = (chainTimeMs = 0) => {
    const current = clock();
    ensure(Number.isSafeInteger(current) && current >= 0, 'INVALID_INPUT', 'The verification clock is unavailable.');
    ensure(BigInt(deadlineMs) <= start, 'EXTENSION_DEADLINE_AFTER_START',
      'Require redemption to finish before the extension begins.');
    ensure(deadlineMs > Math.max(current, chainTimeMs), 'EXTENSION_TOO_LATE',
      'The redemption deadline for this extension has passed.');
  };
  checkWindow();
  ensure(approved.assetHash === terms.assetHash, 'FILE_MISMATCH', 'The finished ad differs from the file in this offer.');
  const brief = await validateBrief(approved);
  const recomputed = await buildTerms(brief, terms.agentTokenId, terms.expectedWalletNonce);
  ensure(['creator', 'licensee', 'channel', 'territory', 'runStart', 'runEnd', 'termsDigest'].every((key) =>
    String(recomputed[key]) === String(terms[key])) && (expected.termsDigest === undefined || expected.termsDigest === terms.termsDigest),
  'SCOPE_MISMATCH', 'The offer does not match the exact finished-ad placement and pinned purchase terms.');
  const approval = authorization instanceof Blob ? await parseEvidenceAttachment(authorization) : authorization;
  const proof = await verifyFinishedExtensionTerms({ approval, scope: approved, assetHash: approved.assetHash,
    termsDigest: terms.termsDigest }, { client, block });
  checkWindow(proof.blockTimeMs);
  return proof;
}
