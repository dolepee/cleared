// Stages a second clip-bound set for the live selection run: a cheaper wrong
// territory offer, an over-cap offer, a valid offer, and a fresh mandate.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress } from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { send } from './tx.mjs';
import { encodeTerms } from './cleared-v2-codec.mjs';

const CONTRACT = 13096n;
const CREATOR = '2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q';
const AGENCY = '4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy';
const AGENT = '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg';
const RUN_START = 1796083200000, RUN_END = 1798675200000;

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const addrBytes = (b58) => Buffer.from(AccountAddress.fromBase58(b58).decodedAddress);

const CLIP = process.env.CLIP ?? 'demo/assets/clip.mp4';
const OUT = process.env.OUT ?? 'evidence/v2/selection-stage.json';
const clipHash = createHash('sha256').update(readFileSync(CLIP)).digest();
const licensee = createHash('sha256').update('Shadow Demo Agency Ltd').digest();
const base = {
  creator: CREATOR, agentTokenId: 1294n, expectedWalletNonce: 2n,
  assetHash: clipHash.toString('hex'), licensee: licensee.toString('hex'),
  channel: 'paid-social', territory: 'EU', runStart: RUN_START, runEnd: RUN_END,
};
const termsFor = (territory) => ({ ...base, territory });

async function post(label, payload, account, credNum) {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
  const hash = await send(AccountTransactionType.Update, payload, BigInt(String(info.accountNonce)), AccountAddress.fromBase58(account), credNum);
  const a = Buffer.from(hash).toString('utf8');
  const hex = /^[0-9a-f]{64}$/.test(a) ? a : Buffer.from(hash).toString('hex');
  let sum = null;
  for (let i = 0; i < 90; i += 1) {
    const st = await client.getBlockItemStatus(hex);
    const s = JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    if (s.status === 'finalized') { sum = s.outcome?.summary ?? {}; break; }
    await sleep(2000);
  }
  console.log(JSON.stringify({ label, hash: hex, outcome: sum?.transactionType, reject: sum?.rejectReason ?? null }));
  return hex;
}

const out = {};
out.us = await post('offer-us-cheaper-clip', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createOffer'),
  message: Parameter.fromBuffer(Buffer.concat([encodeTerms(termsFor('US')), u64(600_000), u64(Date.now() + 7 * 86400000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, CREATOR, 0);

out.overCap = await post('offer-eu-over-cap-clip', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createOffer'),
  message: Parameter.fromBuffer(Buffer.concat([encodeTerms(termsFor('EU')), u64(2_000_000), u64(Date.now() + 7 * 86400000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, CREATOR, 0);

out.valid = await post('offer-eu-valid-clip', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createOffer'),
  message: Parameter.fromBuffer(Buffer.concat([encodeTerms(termsFor('EU')), u64(1_000_000), u64(Date.now() + 7 * 86400000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, CREATOR, 0);

out.mandate = await post('mandate-selection', {
  amount: CcdAmount.fromMicroCcd(1_500_000n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createMandate'),
  message: Parameter.fromBuffer(Buffer.concat([encodeTerms(termsFor('EU')), addrBytes(AGENT), u64(Date.now() + 2 * 3600000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, AGENCY, 1);

writeFileSync(OUT, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ wrote: OUT }));
process.exit(0);
