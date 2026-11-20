// Decoders for Cleared v2 contract responses, shared by the tooling scripts.
//
// Contract return values come back as raw bytes. The node SDK hands them over as
// a buffer whose contents are the ASCII hex of the payload, so `peel` strips both
// layers before anything is parsed.
import { createHash } from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';

export const peel = (raw) => {
  if (!raw) return Buffer.alloc(0);
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const ascii = bytes.toString('utf8');
  if (/^[0-9a-f]+$/i.test(ascii) && ascii.length % 2 === 0) return Buffer.from(ascii, 'hex');
  return bytes;
};

export class Reader {
  constructor(buf) { this.buf = buf; this.o = 0; }
  u8() { const v = this.buf.readUInt8(this.o); this.o += 1; return v; }
  u32() { const v = this.buf.readUInt32LE(this.o); this.o += 4; return v; }
  u64() { const v = this.buf.readBigUInt64LE(this.o); this.o += 8; return v; }
  take(n) { const v = Buffer.from(this.buf.subarray(this.o, this.o + n)); this.o += n; return v; }
  str() { const n = this.u32(); return this.take(n).toString('utf8'); }
  addr() { return AccountAddress.fromBuffer(this.take(32)).address; }
  optAddr() { return this.u8() === 0 ? null : this.addr(); }
  optU64() { return this.u8() === 0 ? null : this.u64(); }
  bool() { return this.u8() !== 0; }
  done() { if (this.o !== this.buf.length) throw new Error(`trailing ${this.buf.length - this.o} bytes`); }
}

export function decodeTerms(r) {
  return {
    creator: r.addr(),
    agentTokenId: r.u64(),
    expectedWalletNonce: r.u64(),
    assetHash: r.take(32).toString('hex'),
    licensee: r.take(32).toString('hex'),
    channel: r.str(),
    territory: r.str(),
    runStart: r.u64(),
    runEnd: r.u64(),
    termsDigest: r.take(32).toString('hex'),
  };
}

export function decodeOffer(raw) {
  const r = new Reader(peel(raw));
  const offer = {
    terms: decodeTerms(r),
    price: r.u64(),
    expiry: r.u64(),
    active: r.bool(),
    purchasedBy: r.optAddr(),
  };
  r.done();
  return offer;
}

export function decodeMandate(raw) {
  const r = new Reader(peel(raw));
  const mandate = {
    principal: r.addr(),
    agent: r.addr(),
    terms: decodeTerms(r),
    maxPrice: r.u64(),
    redeemBy: r.u64(),
    redeemedOffer: r.optU64(),
    refunded: r.bool(),
  };
  r.done();
  return mandate;
}

export function decodeGrant(raw) {
  const r = new Reader(peel(raw));
  const grant = {
    offerId: r.u64(),
    mandateId: r.u64(),
    principal: r.addr(),
    agent: r.addr(),
    creator: r.addr(),
    agentTokenId: r.u64(),
    expectedWalletNonce: r.u64(),
    licensee: r.take(32).toString('hex'),
    assetHash: r.take(32).toString('hex'),
    termsDigest: r.take(32).toString('hex'),
    channel: r.str(),
    territory: r.str(),
    runStart: r.u64(),
    runEnd: r.u64(),
    paid: r.u64(),
    grantedAt: r.u64(),
  };
  r.done();
  return grant;
}

const p = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const s = (v) => { const b = Buffer.from(v, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };

/// The canonical `cleared.terms/1` bytes for a decoded term set.
export function canonicalTerms(t) {
  return Buffer.concat([
    Buffer.from('CLEAREDTERMS1\n'), Buffer.from([1]),
    Buffer.from(AccountAddress.fromBase58(t.creator).decodedAddress),
    p(t.agentTokenId), p(t.expectedWalletNonce),
    Buffer.from(t.assetHash, 'hex'), Buffer.from(t.licensee, 'hex'),
    s(t.channel), s(t.territory), p(t.runStart), p(t.runEnd),
  ]);
}

export const termsDigest = (t) => createHash('sha256').update(canonicalTerms(t)).digest('hex');

/// Serialised Terms for a createOffer/createMandate parameter.
export function encodeTerms(t, digest = termsDigest(t)) {
  return Buffer.concat([canonicalTerms(t).subarray(15), Buffer.from(digest, 'hex')]);
}
