import assert from 'node:assert/strict';
import test from 'node:test';
import { badgeUrl, checkBadge, checkBadgeAdvisory, verifyReleaseBadge } from '../badge-gate.mjs';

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
