import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { badgeUrl, checkBadge, checkBadgeAdvisory, gateReleaseBadge, verifyReleaseBadge } from '../badge-gate.mjs';
import { checkFinishedRelease } from '../check-finished-release.mjs';
import { PAID_EVIDENCE } from '../release-evidence.mjs';

const principal = '3sEfMd2vtYC3dMr3umw7d5geh1CKkBMHrd3yE1kuspdmXyusBn';
const other = '4dxuzjaQ2EsKTocyfwxZrReNCrP5z5gtDHacfXnXERJ2zcjvJb';

function document({ valid = true, present = true, active = true, conformant = true, owner = principal } = {}) {
  return {
    badge_valid: valid,
    issues: [],
    on_chain: { owner_account: owner, status: active ? 'Active' : 'Suspended' },
    checks: {
      status_active: active, badge_present: present, badge_well_formed: present,
      extension_conformant: conformant, on_chain_agent_found: true, hash_matches_on_chain: true,
    },
  };
}

function stub(body, { status = 200, fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (fail) throw new Error('socket closed');
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetchImpl, calls };
}

test('accepts a valid badge and asks Concordium’s own service', async () => {
  const { fetchImpl, calls } = stub(document());
  const result = await checkBadge({ buyerTokenId: '1389', principal, fetchImpl });
  assert.equal(result.valid, true);
  assert.equal(result.checked, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/agent-registry-mcp\.concordium\.com\/v1\/check-badge\/[1-9A-HJ-NP-Za-km-z]+\?network=testnet$/);
  assert.equal(calls[0], badgeUrl('1389'));
});

test('the deployed browser policy permits the official badge lookup path', async () => {
  const headers = await readFile(new URL('../_headers', import.meta.url), 'utf8');
  const connectSources = headers.match(/\bconnect-src ([^;]+)/)?.[1].split(/\s+/) ?? [];
  const lookup = new URL(badgeUrl('1389'));
  const lookupPrefix = lookup.href.slice(0, lookup.href.lastIndexOf('/') + 1);
  assert.ok(connectSources.includes(lookupPrefix), `connect-src must allow ${lookupPrefix}`);
});

test('refuses an invalid badge, a suspended agent, a missing badge or a malformed extension', async () => {
  for (const body of [document({ valid: false }), document({ active: false }), document({ present: false }), document({ conformant: false })]) {
    await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(body).fetchImpl }), { code: 'BADGE_INVALID' });
  }
});

test('refuses a badge whose owner is not the agency principal', async () => {
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(document({ owner: other })).fetchImpl }),
    { code: 'BADGE_OWNER_MISMATCH' });
});

test('fails closed when the badge service is missing, broken or slow', async () => {
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(null, { status: 503 }).fetchImpl }),
    { code: 'BADGE_UNAVAILABLE' });
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(null, { fail: true }).fetchImpl }),
    { code: 'BADGE_UNAVAILABLE' });
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub({ unexpected: true }).fetchImpl }),
    { code: 'BADGE_UNAVAILABLE' });
});

test('rejects a token ID that is not a decimal string', async () => {
  for (const id of ['', '01389', '-1', '1.5', '18446744073709551616', 1389]) {
    await assert.rejects(checkBadge({ buyerTokenId: id, principal, fetchImpl: stub(document()).fetchImpl }),
      { code: 'BADGE_REQUEST' });
  }
});

test('a current release is gated, a historical grant is advisory', async () => {
  const verification = { agent: { principal, buyerTokenId: "1389" } };
  const bad = stub(document({ valid: false }));
  await assert.rejects(verifyReleaseBadge({ verification }, { fetchImpl: bad.fetchImpl }), { code: 'BADGE_INVALID' });
  const advisory = await verifyReleaseBadge({ verification }, { policy: 'advisory', fetchImpl: bad.fetchImpl });
  assert.equal(advisory.valid, false);
  assert.equal(advisory.advisory, true);
});

test('advisory mode records an unreachable service instead of failing the grant', async () => {
  const result = await checkBadgeAdvisory({ buyerTokenId: '1389', principal }, { fetchImpl: stub(null, { status: 500 }).fetchImpl });
  assert.equal(result.valid, false);
  assert.equal(result.code, 'BADGE_UNAVAILABLE');
});

test('keeps the timeout armed while the badge response body stalls', async () => {
  const fetchImpl = async (url, { signal }) => ({
    ok: true,
    json: () => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  const started = Date.now();
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl, timeoutMs: 25 }),
    { code: 'BADGE_UNAVAILABLE' });
  assert.ok(Date.now() - started < 2000, 'the stalled body should abort near the timeout');
});

test('gates a finalized grant by its settlement principal and buyer token', async () => {
  const proof = { principal, buyerTokenId: '1389' };
  const ok = await gateReleaseBadge(proof, { fetchImpl: stub(document()).fetchImpl });
  assert.equal(ok.valid, true);
  await assert.rejects(gateReleaseBadge({ ...proof, buyerTokenId: null }, { fetchImpl: stub(document()).fetchImpl }),
    { code: 'BADGE_REQUEST' });
});

test('historical verification preserves legacy grants without a buyer token', async () => {
  const fetchImpl = () => assert.fail('A legacy grant has no badge to resolve.');
  for (const proof of [{ principal }, { principal, buyerTokenId: null }]) {
    const result = await gateReleaseBadge(proof, { policy: 'advisory', fetchImpl });
    assert.equal(result.checked, false);
    assert.equal(result.advisory, true);
    assert.equal(result.code, 'BADGE_NOT_APPLICABLE');
    await assert.rejects(gateReleaseBadge(proof, { fetchImpl }), { code: 'BADGE_REQUEST' });
  }
});

test('the finished-ad release check gates on the finalized settlement badge', async () => {
  const placement = { licensee: 'Brand', channel: 'paid-social', territory: 'US',
    start: '2027-01-01', endExclusive: '2027-01-08' };
  const termsDigest = 'ab'.repeat(32);
  const config = { mode: 'finished-file', evidence: 'paid', placement,
    expected: { creator: principal, agreementRef: 'Agreement', termsDigest,
      agent: { principal, buyerTokenId: '1389', cardSha256: 'cd'.repeat(32) } } };
  const proof = { tx: 'ef'.repeat(32), assetHash: '12'.repeat(32), termsDigest,
    runStartMs: String(Date.parse('2027-01-01T00:00:00Z')), runEndMs: String(Date.parse('2027-01-08T00:00:00Z')),
    grantedAtMs: String(Date.parse('2026-12-31T00:00:00Z')), paidMicroCcd: '1', principal, buyerTokenId: '1389',
    blockHash: '34'.repeat(32), latestFinalizedTimeMs: Date.parse('2026-12-01T00:00:00Z') };
  const input = { file: new Blob(['x']), tx: proof.tx, authorization: new Blob(['{}']), card: new Blob(['{}']), config };
  const options = () => ({
    now: Date.parse('2026-12-02T00:00:00Z'),
    verify: async () => ({ proof, evidence: PAID_EVIDENCE }),
    verifyAuthorization: async () => ({ agreementRef: 'Agreement', blockHash: '56'.repeat(32),
      blockTimeMs: Date.parse('2026-11-01T00:00:00Z') }),
    verifyAuthority: async () => ({ principal, buyerTokenId: '1389', cardSha256: 'cd'.repeat(32) }),
  });
  const seen = [];
  const result = await checkFinishedRelease(input, { ...options(),
    verifyBadge: async (grant) => { seen.push(grant); return { checked: true, valid: true, owner: principal }; } });
  assert.deepEqual(seen, [{ principal, buyerTokenId: '1389' }]);
  assert.equal(result.badge.valid, true);

  const invalid = Object.assign(new Error('The badge service reports the badge as invalid.'), { code: 'BADGE_INVALID' });
  await assert.rejects(checkFinishedRelease(input, { ...options(), verifyBadge: async () => { throw invalid; } }),
    { code: 'BADGE_INVALID' });

  const historical = await checkFinishedRelease(input, { ...options(), mode: 'historical',
    verifyBadge: async () => assert.fail('A historical check must not gate on current badge state.') });
  assert.equal(historical.badge, undefined);
});

test('reports an unregistered agent separately from an owner mismatch', async () => {
  const missing = document();
  missing.checks.on_chain_agent_found = false;
  delete missing.on_chain;
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(missing).fetchImpl }),
    { code: 'BADGE_UNREGISTERED' });
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: stub(document({ owner: other })).fetchImpl }),
    { code: 'BADGE_OWNER_MISMATCH' });
});

test('a timeout is reported as a timeout, not as a malformed answer', async () => {
  const aborting = async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; };
  await assert.rejects(checkBadge({ buyerTokenId: '1389', principal, fetchImpl: aborting, timeoutMs: 25 }),
    { code: 'BADGE_UNAVAILABLE', message: /timed out after 25 ms/ });
});

test('refuses a mainnet badge lookup until a mainnet registry address exists', () => {
  assert.throws(() => badgeUrl('1389', { network: 'mainnet' }), { code: 'BADGE_REQUEST' });
});

test('a current release cannot be pointed at another badge service', async () => {
  const verification = { agent: { principal, buyerTokenId: '1389' } };
  await assert.rejects(verifyReleaseBadge({ verification }, { policy: 'require', endpoint: 'https://example.test/check' }),
    { code: 'BADGE_REQUEST' });
  const advisory = await verifyReleaseBadge({ verification }, { policy: 'advisory', endpoint: 'https://example.test/check',
    fetchImpl: stub(document()).fetchImpl });
  assert.equal(advisory.valid, true);
});
