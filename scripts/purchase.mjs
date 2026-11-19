import { AccountAddress } from '@concordium/web-sdk';
import { call } from './call.mjs';
const buyer = AccountAddress.fromBase58('4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy');
const param = Buffer.alloc(8);
param.writeBigUInt64LE(BigInt(process.env.OFFER_ID ?? '0'));
const n = BigInt(process.env.NONCE ?? '0');
const hash = await call(BigInt(process.env.CONTRACT ?? '13072'), 'cleared.purchase', param, n, 1000000n, 20000n, buyer, 1);
console.log('purchase submitted:', hash);
