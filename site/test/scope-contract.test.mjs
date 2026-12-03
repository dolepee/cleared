import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SCOPE_FIELDS, normalizeScope, sameScope, scopeMismatch } from '../scope.mjs';

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const base = {
  assetHash: 'ab'.repeat(32),
  creator: '3XBPKVWYZAMaDu4FGiixLmY16qKGxCnt8G5xuxjw5JSGPyiQdr',
  licensee: 'North Brisa Trial',
  channel: 'paid-social',
  territory: 'US',
};

// This is the structural test the branch was missing. Every scope bug so far
// was one field compared differently in one place, so the contract here is the
// field list itself: the purchase path may not compare a field this list does
// not name, and every named field must actually matter.
// Fields the purchase path also compares that are deliberately not scope: a
// derived hash, money, identity bookkeeping and offer identifiers. Anything
// compared that is not listed here must be a scope field, so a new field cannot
// slip through by being added to a hard-coded filter.
const NON_SCOPE = new Set([
  'termsDigest', 'capMicroCcd', 'principal', 'agent', 'paid',
  'buyerTokenId', 'buyerWalletNonce', 'licenseeHash', 'mandateId', 'offerId',
]);

test('the purchase path only compares scope fields this list names', () => {
  const compared = new Set();
  for (const file of ['../buyer.mjs', '../chain.mjs', '../finished-purchase.mjs']) {
    const text = source(file);
    for (const match of text.matchAll(/([A-Za-z_$][\w$]*)\s*(?:===|!==|==|!=)\s*(?:brief|grant)\.([A-Za-z_$][\w$]*)/g)) {
      compared.add(match[2]);
    }
    for (const match of text.matchAll(/(?:brief|grant)\.([A-Za-z_$][\w$]*)\s*(?:===|!==|==|!=)\s*([A-Za-z_$][\w$]*)/g)) {
      compared.add(match[1]);
    }
  }
  assert.ok(compared.size >= 5, `expected the purchase path to compare fields, saw ${[...compared]}`);
  const unclassified = [...compared].filter((field) => !SCOPE_FIELDS.includes(field) && !NON_SCOPE.has(field));
  assert.deepEqual(unclassified, [],
    `compared by the purchase path but neither a scope field nor declared non-scope: ${unclassified}`);
  for (const field of SCOPE_FIELDS) {
    assert.ok(compared.has(field), `expected the purchase path to compare ${field}`);
  }
});

test('changing any single scope field makes the scopes disagree', () => {
  for (const field of SCOPE_FIELDS) {
    const other = { ...base, [field]: field === 'assetHash' ? 'cd'.repeat(32) : `${base[field]}-other` };
    assert.equal(sameScope(base, other), false, field);
    assert.equal(scopeMismatch(base, other), {
      assetHash: 'ASSET', creator: 'CREATOR', licensee: 'LICENSEE', channel: 'CHANNEL', territory: 'TERRITORY',
    }[field], field);
  }
  assert.equal(sameScope(base, { ...base }), true);
});

test('only hex asset hashes fold case, identifiers do not', () => {
  assert.equal(sameScope(base, { ...base, assetHash: base.assetHash.toUpperCase() }), true);
  for (const field of ['creator', 'licensee', 'channel', 'territory']) {
    const value = base[field];
    const flipped = value === value.toUpperCase() ? value.toLowerCase() : value.toUpperCase();
    assert.notEqual(flipped, value, field);
    assert.equal(sameScope(base, { ...base, [field]: flipped }), false, field);
  }
});

test('a scope with a missing identifier is refused rather than matched', () => {
  for (const field of SCOPE_FIELDS) {
    const broken = { ...base };
    delete broken[field];
    assert.throws(() => normalizeScope(broken), (error) => error.code === 'INVALID_INPUT', field);
  }
});

test('scope matching ignores fields the list does not name', () => {
  // A field added to the data but not to SCOPE_FIELDS must not change matching,
  // which is why widening the comparison means widening the list on purpose.
  assert.equal(sameScope(base, { ...base, extra: 'ignored', price: 1 }), true);
});
