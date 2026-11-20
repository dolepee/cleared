// Escrow evidence: fund one mandate, be refused on a cheaper wrong-territory
// offer, and show the contract's balance unchanged. Contract 13096.
import { writeFileSync } from 'node:fs';
import { AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress } from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { send } from './tx.mjs';

const CONTRACT = 13096n;
const AGENCY = '4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy';
const AGENT = '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg';
const CREATOR = '2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q';
const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const evidence = { steps: [] };

async function post(label, payload, nonce, account, credNum, energy = 20000n) {
  const hash = await send(AccountTransactionType.Update, payload, nonce, AccountAddress.fromBase58(account), credNum);
  const a = Buffer.from(hash).toString('utf8');
  const hex = /^[0-9a-f]{64}$/.test(a) ? a : Buffer.from(hash).toString('hex');
  let sum = null;
  for (let i = 0; i < 90; i += 1) {
    const st = await client.getBlockItemStatus(hex);
    const s = JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    if (s.status === 'finalized') { sum = s.outcome?.summary ?? {}; break; }
    await sleep(2000);
  }
  const reason = sum?.rejectReason ?? null;
  const step = { label, hash: hex, outcome: sum?.transactionType, code: reason && reason.rejectReason < 0 ? -reason.rejectReason - 1 : null };
  evidence.steps.push({ ...step, summary: sum });
  console.log(JSON.stringify(step));
}

const nonceOf = async (a) => BigInt(String((await client.getAccountInfo(AccountAddress.fromBase58(a))).accountNonce));
async function amount() {
  const cs = await client.getConsensusStatus();
  const i = await client.getInstanceInfo(ContractAddress.create(CONTRACT, 0), cs.bestBlock.hash ?? cs.bestBlock);
  return String(i.amount?.microCcdAmount ?? i.amount?.value ?? i.amount);
}

// Read mandate 0's stored terms by deserialising is overkill here; the terms
// bytes are reproducible from the fixed window the flow script uses.
const RUN_START = 1796083200000, RUN_END = 1798675200000;
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const addrBytes = (b58) => Buffer.from(AccountAddress.fromBase58(b58).decodedAddress);
const { createHash } = await import('node:crypto');
function termsSer(territory, channel = 'paid-social') {
  const head = Buffer.concat([
    addrBytes(CREATOR), u64(1294), u64(2), Buffer.alloc(32, 7), Buffer.alloc(32, 9),
    str(channel), str(territory), u64(RUN_START), u64(RUN_END),
  ]);
  const digest = createHash('sha256').update(Buffer.concat([Buffer.from('CLEAREDTERMS1\n'), Buffer.from([1]), head])).digest();
  return Buffer.concat([head, digest]);
}

const redeemBy = Date.now() + 3 * 60 * 60 * 1000;
await post('mandate-2', {
  amount: CcdAmount.fromMicroCcd(1_500_000n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.createMandate'),
  message: Parameter.fromBuffer(Buffer.concat([termsSer('EU'), addrBytes(AGENT), u64(redeemBy)])),
  maxContractExecutionEnergy: { value: 20000n },
}, await nonceOf(AGENCY), AGENCY, 1);

evidence.amountAfterEscrow = await amount();

await post('redeem-wrong-territory-2', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.redeem'),
  message: Parameter.fromBuffer(Buffer.concat([u64(2), u64(1)])),
  maxContractExecutionEnergy: { value: 20000n },
}, await nonceOf(AGENT), AGENT, 2);

await post('redeem-over-cap-2', {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.redeem'),
  message: Parameter.fromBuffer(Buffer.concat([u64(2), u64(2)])),
  maxContractExecutionEnergy: { value: 20000n },
}, await nonceOf(AGENT), AGENT, 2);

evidence.amountAfterRefusals = await amount();
writeFileSync('evidence/v2/escrow.json', JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ wrote: 'evidence/v2/escrow.json', amountAfterEscrow: evidence.amountAfterEscrow, amountAfterRefusals: evidence.amountAfterRefusals }));
process.exit(0);
