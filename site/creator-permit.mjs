// The exact bytes a creator signs to authorise a delegate.
//
// This must match `contract-v2::creator_permit_message` byte for byte. The
// contract re-derives these bytes and checks the signature against them, so a
// single stray byte here turns every permit into a refusal. The fixture test in
// site/test/creator-permit.test.mjs pins the two encodings together.

import { ensure, plainObject } from './rights-scope.mjs';

export const CREATOR_PERMIT_DOMAIN = 'cleared.creator-permit/1';

const encoder = new TextEncoder();

function u64(value, label) {
  let big;
  try {
    big = BigInt(value);
  } catch {
    ensure(false, 'INVALID_INPUT', `${label} must be a whole number.`);
  }
  ensure(big >= 0n && big <= 0xffffffffffffffffn, 'INVALID_INPUT', `${label} does not fit in 64 bits.`);
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, big, true);
  return bytes;
}

function hex32(value, label) {
  ensure(typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value), 'INVALID_INPUT',
    `${label} must be 32 bytes of hex.`);
  return Uint8Array.from(value.match(/../g).map((pair) => Number.parseInt(pair, 16)));
}

function contractAddress({ index, subindex = 0 } = {}) {
  return new Uint8Array([...u64(index, 'the contract index'), ...u64(subindex, 'the contract subindex')]);
}

export function creatorPermitMessage({
  contract,
  creator,
  delegate,
  termsDigest,
  priceMicroCcd,
  offerExpiryMs,
  permitExpiryMs,
} = {}) {
  const domain = encoder.encode(CREATOR_PERMIT_DOMAIN);
  ensure(domain.length <= 0xffffffff, 'INVALID_INPUT', 'The domain is too long.');
  // concordium-std serialises a String as a u32 length followed by UTF-8 bytes.
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, domain.length, true);

  const parts = [
    length,
    domain,
    contractAddress(contract),
    hex32(creator, 'the creator address'),
    hex32(delegate, 'the delegate address'),
    hex32(termsDigest, 'the terms digest'),
    u64(priceMicroCcd, 'the price'),
    u64(offerExpiryMs, 'the offer expiry'),
    u64(permitExpiryMs, 'the permit expiry'),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export const permitMessageHex = (input) =>
  Array.from(creatorPermitMessage(input), (byte) => byte.toString(16).padStart(2, '0')).join('');

// Wallet for Web returns indexed Ed25519 signatures. The contract ABI uses
// nested maps ordered by unsigned index and a tagged signature variant.
export function permitSignatures(value) {
  function entries(map) {
    ensure(plainObject(map), 'INVALID_SIGNATURE', 'The permit must contain wallet signatures.');
    const result = Object.entries(map);
    ensure(result.length > 0 && result.length <= 255 &&
      result.every(([key]) => /^(0|[1-9]\d{0,2})$/.test(key) && Number(key) <= 255),
      'INVALID_SIGNATURE', 'The wallet signature contains invalid credential or key indexes.');
    return result;
  }
  return entries(value).map(([credential, keys]) => [Number(credential), entries(keys).map(([key, signature]) => {
    ensure(typeof signature === 'string' && /^[a-f0-9]{128}$/i.test(signature),
      'INVALID_SIGNATURE', 'The permit requires Ed25519 wallet signatures.');
    return [Number(key), { Ed25519: [signature.toLowerCase()] }];
  })]);
}
