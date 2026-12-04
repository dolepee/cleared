// The canonical uint64 spelling, in one place.
//
// The planner and the purchase flow both have to agree on which offer ids can
// be addressed. They disagreed twice in review: first on whether an id existed
// at all, then on padding and leading zeroes. Duplicated rules drift, so the
// rule lives here and both sides import it.

export const MAX_U64 = (1n << 64n) - 1n;
export const CANONICAL_U64 = /^(0|[1-9]\d{0,19})$/;

/**
 * The canonical spelling of a uint64 id, or null when it has none.
 * Numbers are accepted as values; strings must already be canonical, because
 * the purchase flow validates the untrimmed text it was given.
 */
export function parseOfferId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value) <= MAX_U64 ? String(value) : null;
  }
  if (typeof value === 'bigint') {
    return value >= 0n && value <= MAX_U64 ? value.toString() : null;
  }
  if (typeof value === 'string' && CANONICAL_U64.test(value)) {
    return BigInt(value) <= MAX_U64 ? value : null;
  }
  return null;
}
