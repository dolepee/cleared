// One canonical definition of a rights scope.
//
// Every scope bug this branch produced had the same shape: a field the purchase
// path compares exactly was compared differently, or not at all, somewhere in
// the planner. The fix is structural rather than per-field: one normaliser, one
// comparison, one field list, used everywhere a scope is read or matched.
//
// SCOPE_FIELDS is the contract. `site/test/scope-contract.test.mjs` reads the
// purchase path and fails if it compares a scope field this list does not name.

import { AccountAddress } from '@concordium/web-sdk';
import { ensure } from './rights-scope.mjs';

// The fields the purchase path compares when it decides whether an offer or a
// grant is in scope. Order matters only for readability.
export const SCOPE_FIELDS = Object.freeze(['assetHash', 'creator', 'licensee', 'channel', 'territory']);

// Only the asset hash folds case, because it is hex. Everything else is an
// identifier: Concordium Base58 addresses and brand names are case-sensitive,
// and the purchase path compares them exactly.
const EXACT_FIELDS = new Set(['creator', 'licensee', 'channel', 'territory']);
const HEX = /^[0-9a-f]{64}$/i;

// A creator is an account, and the purchase flow parses it as one. Accepting any
// nonempty string here would let a typo match nothing on chain while the plan
// still called itself complete.
export function isAccountAddress(text) {
  try {
    AccountAddress.fromBase58(text);
    return true;
  } catch {
    return false;
  }
}

export function foldField(field, value) {
  const text = String(value ?? '').trim();
  return EXACT_FIELDS.has(field) ? text : text.toLowerCase();
}

export function sameScope(left, right) {
  return SCOPE_FIELDS.every((field) => foldField(field, left?.[field]) === foldField(field, right?.[field]));
}

const REASON = {
  assetHash: 'ASSET', creator: 'CREATOR', licensee: 'LICENSEE', channel: 'CHANNEL', territory: 'TERRITORY',
};

// Which scope field disagrees, in SCOPE_FIELDS order, or null when they match.
export function scopeMismatch(left, right) {
  for (const field of SCOPE_FIELDS) {
    if (foldField(field, left?.[field]) !== foldField(field, right?.[field])) return REASON[field];
  }
  return null;
}

export function scopeKey(scope) {
  return SCOPE_FIELDS.map((field) => foldField(field, scope?.[field])).join('\u0000');
}

export function normalizeScope(input, label = 'the scope') {
  const assetHash = String(input?.assetHash ?? '').trim();
  ensure(HEX.test(assetHash), 'INVALID_INPUT', `${label} must name a 32-byte asset hash.`);
  const creator = String(input?.creator ?? '').trim();
  ensure(creator, 'INVALID_INPUT', `${label} must name the creator it is for.`);
  ensure(isAccountAddress(creator), 'INVALID_INPUT', `${label} must use a valid creator account address.`);
  const licensee = String(input?.licensee ?? '').trim();
  ensure(licensee, 'INVALID_INPUT', `${label} must name the licensee (brand) it is for.`);
  const channel = String(input?.channel ?? '').trim();
  ensure(channel, 'INVALID_INPUT', `${label} must name the channel.`);
  const territory = String(input?.territory ?? '').trim();
  ensure(territory, 'INVALID_INPUT', `${label} must name the territory.`);
  return { assetHash, creator, licensee, channel, territory };
}
