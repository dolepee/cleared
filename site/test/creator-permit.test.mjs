import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { creatorPermitMessage, permitMessageHex, CREATOR_PERMIT_DOMAIN } from '../creator-permit.mjs';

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
