import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountAddress } from '@concordium/web-sdk';
import { encodePurchaseCall } from '../buyer.mjs';
import test from 'node:test';
import { creatorPermitMessage, permitMessageHex, permitSignatures, CREATOR_PERMIT_DOMAIN } from '../creator-permit.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/creator-permit-message.json', import.meta.url), 'utf8'));

test('the site encoding is byte-for-byte the contract encoding', () => {
  assert.equal(permitMessageHex(fixture.input), fixture.hex);
});

test('the domain string is prefixed with its little-endian length', () => {
  const bytes = creatorPermitMessage(fixture.input);
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  assert.equal(length, CREATOR_PERMIT_DOMAIN.length);
  assert.equal(new TextDecoder().decode(bytes.slice(4, 4 + length)), CREATOR_PERMIT_DOMAIN);
});

test('each bound field changes the bytes', () => {
  const base = permitMessageHex(fixture.input);
  const changes = [
    { priceMicroCcd: '650001' },
    { offerExpiryMs: '1795694400001' },
    { permitExpiryMs: '1795608000001' },
    { termsDigest: 'cd'.repeat(32) },
    { creator: '03'.repeat(32) },
    { delegate: '04'.repeat(32) },
    { contract: { index: 13100, subindex: 0 } },
  ];
  for (const change of changes) {
    assert.notEqual(permitMessageHex({ ...fixture.input, ...change }), base, JSON.stringify(change));
  }
});

test('malformed inputs are refused rather than encoded', () => {
  assert.throws(() => permitMessageHex({ ...fixture.input, creator: 'nothex' }), (e) => e.code === 'INVALID_INPUT');
  assert.throws(() => permitMessageHex({ ...fixture.input, priceMicroCcd: '-1' }), (e) => e.code === 'INVALID_INPUT');
  assert.throws(() => permitMessageHex({ ...fixture.input, permitExpiryMs: '18446744073709551616' }),
    (e) => e.code === 'INVALID_INPUT');
});

test('the wallet publish parameter writes sorted credential indexes and tagged Ed25519 signatures', () => {
  const creator = AccountAddress.fromBuffer(Buffer.alloc(32, 1)).address;
  const delegate = AccountAddress.fromBuffer(Buffer.alloc(32, 2)).address;
  const expiry = '2026-12-06T00:00:00Z';
  const terms = {
    creator, agent_token_id: 1320n, expected_wallet_nonce: 0n,
    asset_hash: 'a8'.repeat(32), licensee: 'ce'.repeat(32), channel: 'paid-social', territory: 'US',
    run_start: '2026-12-12T00:00:00Z', run_end: '2026-12-19T00:00:00Z', terms_digest: '55'.repeat(32),
  };
  const offer = { terms, price: '650000', expiry };
  const permitExpiry = Buffer.alloc(8);
  permitExpiry.writeBigUInt64LE(BigInt(Date.parse(expiry)));
  const signatures = { 8: { 0: '44'.repeat(64) }, 0: { 9: '33'.repeat(64), 1: '22'.repeat(64) } };
  const actual = encodePurchaseCall('createOfferWithPermit', {
    ...offer, permit: { creator, delegate, permit_expiry: expiry, signatures: permitSignatures(signatures) },
  });
  assert.equal(actual, encodePurchaseCall('createOffer', offer) + '01'.repeat(32) + '02'.repeat(32) +
    permitExpiry.toString('hex') + '0200020100' + '22'.repeat(64) + '0900' + '33'.repeat(64) +
    '08010000' + '44'.repeat(64));
});

test('permit export rejects noncanonical indexes and invalid signatures', () => {
  for (const value of [{}, { '01': { 0: 'a'.repeat(128) } }, { 0: { 256: 'a'.repeat(128) } }, { 0: { 0: 'bad' } }]) {
    assert.throws(() => permitSignatures(value), { code: 'INVALID_SIGNATURE' });
  }
});
