// Binds the committed demo asset: the grant's asset hash is the SHA-256 of the
// file as shipped. That file is a three-second title card, kept as fixture
// evidence only — it is not the creator-approved video. Contract 13096; offers
// 0-2 and mandates 0-2 already exist.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress } from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { send } from './tx.mjs';

const CONTRACT = 13096n;
const CREATOR = '2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q';
const AGENCY = '4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy';
const AGENT = '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg';
const RUN_START = 1796083200000, RUN_END = 1798675200000;

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const addrBytes = (b58) => Buffer.from(AccountAddress.fromBase58(b58).decodedAddress);

const clip = readFileSync('demo/assets/clip.mp4');
const assetHash = createHash('sha256').update(clip).digest();
const licensee = createHash('sha256').update('Shadow Demo Agency Ltd').digest();

const head = Buffer.concat([
  addrBytes(CREATOR), u64(1294), u64(2), assetHash, licensee,
  str('paid-social'), str('EU'), u64(RUN_START), u64(RUN_END),
]);
const doc = Buffer.concat([Buffer.from('CLEAREDTERMS1\n'), Buffer.from([1]), head]);
const digest = createHash('sha256').update(doc).digest();
const termsSer = Buffer.concat([head, digest]);

async function post(label, payload, account, credNum, energy = 20000n) {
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
  console.log(JSON.stringify({ label, hash: hex, outcome: sum?.transactionType }));
  return { label, hash: hex, summary: sum };
}

async function invoke(name, param) {
  const cs = await client.getConsensusStatus();
  const r = await client.invokeContract({ contract: ContractAddress.create(CONTRACT, 0), method: name, parameter: param }, cs.bestBlock.hash ?? cs.bestBlock);
  return r.returnValue ? Buffer.from(r.returnValue).toString('hex') : null;
}

const steps = [];
steps.push(await post('offer-clip', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createOffer'),
  message: Parameter.fromBuffer(Buffer.concat([termsSer, u64(1_000_000), u64(Date.now() + 7 * 86400000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, CREATOR, 0));

steps.push(await post('mandate-clip', {
  amount: CcdAmount.fromMicroCcd(1_500_000n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createMandate'),
  message: Parameter.fromBuffer(Buffer.concat([termsSer, addrBytes(AGENT), u64(Date.now() + 2 * 3600000)])),
  maxContractExecutionEnergy: { value: 20000n },
}, AGENCY, 1));

steps.push(await post('redeem-clip', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.redeem'),
  message: Parameter.fromBuffer(Buffer.concat([u64(3), u64(3)])),
  maxContractExecutionEnergy: { value: 20000n },
}, AGENT, 2));

const grantHex = await invoke('cleared.getGrant', u64(3));
const mandateHex = await invoke('cleared.getMandate', u64(3));

writeFileSync('evidence/v2/asset.json', JSON.stringify({
  contract: CONTRACT.toString(), assetHash: assetHash.toString('hex'), licensee: licensee.toString('hex'),
  termsDoc: doc.toString('hex'), termsDigest: digest.toString('hex'), steps, grantHex, mandateHex,
}, null, 2));
console.log(JSON.stringify({ wrote: 'evidence/v2/asset.json', grant: grantHex ? grantHex.slice(0, 24) : null }));
process.exit(0);
