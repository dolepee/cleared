// Proof only. Replaces the badge verdict while leaving every other renewal check
// in place: the finalized purchase, creator authorization, Agent Card and registry
// authority are verified before the badge step runs.
//
// A deployment enables this only with BRAND_PROOF_MODE=1. Production never imports
// it into a code path, and the current release gate still refuses endpoint overrides.

import { verifyReleaseBadge } from '../site/badge-gate.mjs';

export const FAULT_COUNT_KEY = 'proof-badge-fault-count';

export function parseFaultSpec(spec) {
  const [kind, limit] = String(spec).split(':');
  const max = limit === undefined ? Infinity : Number(limit);
  if (!['invalid', 'outage'].includes(kind) || (kind === 'outage' && !Number.isFinite(max) && max !== Infinity)) {
    throw new Error('BRAND_BADGE_FAULT must be invalid, outage, or outage:N');
  }
  if (kind === 'outage' && Number.isNaN(max)) throw new Error('BRAND_BADGE_FAULT outage limit must be a number');
  if (kind === 'invalid' && limit !== undefined) throw new Error('BRAND_BADGE_FAULT invalid takes no limit');
  return { kind, max };
}

export function proofBadgeFault(storage, spec, gate = verifyReleaseBadge) {
  const { kind, max } = parseFaultSpec(spec);
  return async (proof, options = {}) => {
    if (kind === 'invalid') {
      throw Object.assign(new Error('Proof fault: the badge service rejects this badge.'), { code: 'BADGE_INVALID' });
    }
    const seen = (await storage.get(FAULT_COUNT_KEY)) ?? 0;
    if (seen < max) {
      await storage.put(FAULT_COUNT_KEY, seen + 1);
      throw Object.assign(new Error('Proof fault: the badge service is unavailable.'), { code: 'BADGE_UNAVAILABLE' });
    }
    return gate(proof, options);
  };
}
