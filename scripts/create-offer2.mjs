import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { call } from './call.mjs';

const hash = process.env.ASSET_HASH;
const bytes = Buffer.from(hash, 'hex');
const parts = [];
const tid = Buffer.alloc(8); tid.writeBigUInt64LE(BigInt(process.env.TOKEN ?? '1294'));
parts.push(tid);
const nonce = Buffer.alloc(8); nonce.writeBigUInt64LE(BigInt(process.env.TOKEN_NONCE ?? '0'));
parts.push(nonce);
parts.push(bytes);                                   // asset hash, 32 bytes
const scope = Buffer.from(process.env.SCOPE ?? 'paid-social:EU:30d');
const slen = Buffer.alloc(4); slen.writeUInt32LE(scope.length);
parts.push(slen, scope);
const price = Buffer.alloc(8); price.writeBigUInt64LE(BigInt(process.env.PRICE ?? '1000000'));
parts.push(price);
const expiry = Buffer.alloc(8); expiry.writeBigUInt64LE(BigInt(process.env.EXPIRY ?? '1797531426939'));
parts.push(expiry);
const param = Buffer.concat(parts);
const h = await call(BigInt(process.env.CONTRACT ?? '13086'), 'cleared.createOffer', param, BigInt(process.env.NONCE ?? '0'));
console.log('offer submitted:', h);
process.exit(0);
