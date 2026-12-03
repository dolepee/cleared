// Proof only. Replaces the badge verdict while leaving every other renewal check
// in place: the finalized purchase, creator authorization, Agent Card and registry
// authority are verified before the badge step runs.
//
// A deployment enables this only with BRAND_PROOF_MODE=1. Production never imports
// it into a code path, and the current release gate still refuses endpoint overrides.

import { verifyReleaseBadge } from '../site/badge-gate.mjs';

export const FAULT_COUNT_KEY = 'proof-badge-fault-count';

export function parseFaultSpec(spec) {
  const parts = String(spec).split(':');
  if (parts.length > 2) throw new Error('BRAND_BADGE_FAULT must be invalid, outage, or outage:N');
  const [kind, limit] = parts;
  if (!['invalid', 'outage'].includes(kind)) {
    throw new Error('BRAND_BADGE_FAULT must be invalid, outage, or outage:N');
  }
  if (kind === 'invalid') {
    if (limit !== undefined) throw new Error('BRAND_BADGE_FAULT invalid takes no limit');
    return { kind, max: Infinity };
  }
  if (limit === undefined) return { kind, max: Infinity };
  // A count must be a positive whole number: 'outage:', 'outage:-1' and 'outage:2.5'
  // would otherwise become 0, -1 and 2.5, so the trial would inject no outage or
  // one more failure than the operator asked for.
  if (!/^[1-9][0-9]*$/.test(limit)) {
    throw new Error('BRAND_BADGE_FAULT outage limit must be a positive whole number');
  }
  return { kind, max: Number(limit) };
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
