import { verifyComponentRightsTogether } from './existing-rights.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, plainObject, utcDay, VerificationError } from './rights-scope.mjs';

export const COMPOSITION_RELEASE_FORMAT = 'cleared.composition-release/1';
const roles = ['video', 'audio'];
const missingPurchaseCodes = new Set(['MISSING_PURCHASE', 'PURCHASE_RECOVERY_REQUIRED']);
const incompleteCodes = new Set([
  'MISSING_MEDIA', 'MISSING_PERMISSION', 'MISSING_EXPECTATION', 'PAIR_PERMISSION_REQUIRED', ...missingPurchaseCodes,
  'CHAIN_UNAVAILABLE', 'NOT_FINALIZED', 'WRONG_NETWORK',
]);

function checkShape(packet) {
  ensure(plainObject(packet) && packet.format === COMPOSITION_RELEASE_FORMAT &&
    plainObject(packet.recipe) && plainObject(packet.approvals) &&
    Object.keys(packet.approvals).every((role) => roles.includes(role)),
  'INVALID_PROOF', 'Choose a Cleared composition packet with the picture and soundtrack permissions.');
  if (Object.hasOwn(packet, 'purchases')) {
    ensure(plainObject(packet.purchases) && Object.entries(packet.purchases).every(([role, hash]) =>
      roles.includes(role) && typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash)),
    'INVALID_PROOF', 'Purchase references must be Concordium transaction hashes for the picture or soundtrack.');
  }
}

export function createCompositionPacket({ recipe, approvals = {}, purchases }) {
  const packet = { format: COMPOSITION_RELEASE_FORMAT, recipe, approvals, ...(purchases === undefined ? {} : { purchases }) };
  checkShape(packet);
  return structuredClone(packet);
}

function hasMedia(file) {
  return file instanceof Blob && file.size > 0;
}

function brandScope(placement, authority, role) {
  ensure(plainObject(authority) && authority.creator && authority.agreementRef,
    'MISSING_EXPECTATION', `Enter the creator account and agreement you expect for the ${role} source.`);
  ensure(!Object.hasOwn(authority, 'requireExactPair') || typeof authority.requireExactPair === 'boolean',
    'INVALID_INPUT', `Choose whether the ${role} agreement requires permission for the exact pairing.`);
  return normalizeRightsScope({ ...placement, creator: authority.creator, agreementRef: authority.agreementRef },
    { requireAgreement: true });
}

function paidPurchases(results) {
  return results.flatMap((result, index) => {
    const purchase = result.status === 'fulfilled' ? result.value.purchase : undefined;
    if (!purchase) return [];
    const { tx, offerId, principal, termsDigest, paidMicroCcd } = purchase;
    return [{ role: roles[index], tx, offerId, principal, termsDigest, paidMicroCcd }];
  });
}

export async function verifyCompositionRelease({ packet, file, video, audio, placement, expected }, options = {}) {
  try {
    checkShape(packet);
    const sources = { video, audio };
    ensure(hasMedia(file) && roles.every((role) => hasMedia(sources[role])), 'MISSING_MEDIA',
      'Choose the finished MP4 and both original sources. The packet alone cannot prove the composition.');
    ensure(plainObject(placement) && plainObject(expected), 'MISSING_EXPECTATION',
      'Enter the brand’s placement and expected creator agreements independently of the packet.');
    const scopes = Object.fromEntries(roles.map((role) => [role, brandScope(placement, expected[role], role)]));
    const { licensee, channel, territory, start, endExclusive } = scopes.video;
    const releasePlacement = { licensee, channel, territory, start, endExclusive };
    checkReleaseWindow(utcDay(endExclusive), options);
    ensure(roles.every((role) => Object.hasOwn(packet.approvals, role) && packet.approvals[role] != null),
      'MISSING_PERMISSION', 'A creator must supply a signed permission for every source in this composition.');

    const { verifyCutRecipe } = await import('./render-cut.mjs');
    const recipe = await verifyCutRecipe({ recipe: packet.recipe, file, video, audio });
    const counterparts = { video: recipe.audioSha256, audio: recipe.videoSha256 };
    const results = await verifyComponentRightsTogether(roles.map((role) => ({
      approval: packet.approvals[role], file: sources[role], role, scope: scopes[role], purchaseTx: packet.purchases?.[role],
      counterpartSha256: counterparts[role], requireExactPair: expected[role].requireExactPair,
    })), options);
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    const missingPurchase = (error) => error instanceof VerificationError && missingPurchaseCodes.has(error.code);
    // A missing purchase is actionable only if every other permission passed.
    // Report invalid evidence ahead of incomplete data when both are present.
    if (!failures.every(missingPurchase)) throw failures.find((error) => !incompleteCodes.has(error?.code)) ??
      failures.find((error) => !missingPurchase(error));
    const chainTimeMs = Math.max(...results.map((result) => result.status === 'fulfilled'
      ? Math.max(result.value.blockTimeMs, result.value.purchase?.latestFinalizedTimeMs ?? 0) : result.reason.blockTimeMs));
    const { now = Date.now() } = options;
    checkReleaseWindow(utcDay(endExclusive), { ...options, now, chainTimeMs });
    if (failures.length) {
      // Verification can cross midnight. At that point all missing references
      // are recovery-only, even when a component finished before the cutoff.
      const recovery = utcDay(start) <= BigInt(Math.max(now, chainTimeMs)) ||
        failures.some((error) => error.code === 'PURCHASE_RECOVERY_REQUIRED');
      const requirements = failures.map((error) => error.pendingPurchase ?? error.recoverablePurchase);
      return {
        status: 'incomplete', recipe, placement: releasePlacement, paidPurchases: paidPurchases(results),
        ...(recovery ? {
          code: 'PURCHASE_RECOVERY_REQUIRED', recoverablePurchases: requirements,
          message: 'This placement has started. Recover matching purchases that finalized by the start before releasing this cut.',
        } : {
          code: 'MISSING_PURCHASE', pendingPurchases: requirements,
          message: 'The sources reproduce the delivered cut. Finalize the exact creator-approved purchases before release.',
        }),
      };
    }
    const components = Object.fromEntries(roles.map((role, index) => [role, results[index].value]));
    return {
      status: 'verified', code: 'COMPOSITION_VERIFIED',
      message: 'Both sources reproduce the delivered cut and have signed permission for this placement.',
      recipe, placement: releasePlacement, components, paidPurchases: paidPurchases(results),
    };
  } catch (error) {
    if (!(error instanceof VerificationError) && error?.name !== 'CutError') throw error;
    return {
      status: incompleteCodes.has(error.code) ? 'incomplete' : 'denied', code: error.code, message: error.message,
    };
  }
}
