// Deploys the v2 module from the current build.
import { readFileSync } from 'node:fs';
import { AccountTransactionType } from '@concordium/web-sdk';
import { send, ACCOUNT } from './tx.mjs';

const mod = readFileSync('build/cleared_v2.wasm.v1');
const version = mod.readUInt32BE(0);
const source = new Uint8Array(mod.slice(8));
const nonce = BigInt(process.env.NONCE ?? '0');
const hash = await send(AccountTransactionType.DeployModule, { source, version }, nonce, ACCOUNT, 0);
console.log('deploy submitted:', Buffer.from(hash).toString('hex'));
