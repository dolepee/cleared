import { call } from './call.mjs';

const token = BigInt(process.env.TOKEN ?? '0');
const nonceValue = BigInt(process.env.NONCE_VALUE ?? '0');
const price = BigInt(process.env.PRICE ?? '1000000');

const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const body = Buffer.from(s, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(body.length); return Buffer.concat([l, body]); };

const param = Buffer.concat([
  u64(token),
  u64(nonceValue),
  Buffer.alloc(32, 0x11),
  str('paid-social:EU:30d'),
  u64(price),
  u64(Date.parse('2026-12-19T23:59:00Z')),
]);

const hash = await call(BigInt(process.env.CONTRACT ?? '13072'), 'cleared.createOffer', param, BigInt(process.env.TX_NONCE ?? '4'), 0n, 20000n);
console.log('createOffer submitted:', hash);
