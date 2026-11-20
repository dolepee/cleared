// The purchase proof: one valid redemption, one replay refusal, one escrow
// check. Contract 13096; offers 0 (EU, 1 CCD), 1 (US, 0.6 CCD), 2 (EU, 2 CCD)
// are already staged by v2-flow.mjs, and mandate 0 is open with 1.5 CCD escrow.
import { readFileSync, writeFileSync } from 'node:fs';
import {
  AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { send } from './tx.mjs';

const CONTRACT = BigInt(process.env.CONTRACT ?? '13096');
const AGENT = '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg';
const AGENCY = '4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy';
const CREATOR = '2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q';

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const out = { contract: CONTRACT.toString(), steps: [] };

// Custom contract rejects come back as -(code + 1).
const customCode = (reason) => (reason && typeof reason.rejectReason === 'number' && reason.rejectReason < 0
  ? -reason.rejectReason - 1 : null);

async function submit(label, payload, nonce, account, credNum, energy = 20000n) {
  const type = AccountTransactionType.Update;
  let hash;
  try {
    hash = await send(type, payload, nonce, AccountAddress.fromBase58(account), credNum);
  } catch (e) {
    const ascii = /nonce/i.test(e.message) ? '' : '';
    throw e;
  }
  const a = Buffer.from(hash).toString('utf8');
  const hex = /^[0-9a-f]{64}$/.test(a) ? a : Buffer.from(hash).toString('hex');
  let sum = null;
  for (let i = 0; i < 90; i += 1) {
    const st = await client.getBlockItemStatus(hex);
    const s = JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    if (s.status === 'finalized') { sum = s.outcome?.summary ?? {}; break; }
    await sleep(2000);
  }
  if (!sum) throw new Error('not finalised: ' + hex);
  const step = {
    label,
    hash: hex,
    outcome: sum.transactionType,
    rejectReason: sum.rejectReason ?? null,
    code: customCode(sum.rejectReason),
    energyCost: sum.energyCost,
  };
  out.steps.push({ ...step, summary: sum });
  console.log(JSON.stringify(step));
  return step;
}

async function nonce(account) {
  const i = await client.getAccountInfo(AccountAddress.fromBase58(account));
  return BigInt(String(i.accountNonce));
}

async function balance() {
  const cs = await client.getConsensusStatus();
  const info = await client.getInstanceInfo(ContractAddress.create(CONTRACT, 0), cs.bestBlock.hash ?? cs.bestBlock);
  const b = info?.amount;
  return String(b?.microCcdAmount ?? b?.value ?? b ?? 'unknown');
}

async function invoke(name, param) {
  const cs = await client.getConsensusStatus();
  const r = await client.invokeContract(
    { contract: ContractAddress.create(CONTRACT, 0), method: name, parameter: param },
    cs.bestBlock.hash ?? cs.bestBlock,
  );
  return { tag: r.tag, hex: r.returnValue ? Buffer.from(r.returnValue).toString('hex') : null };
}

async function redeem(label, mandateId, offerId, account, credNum) {
  return submit(label, {
    amount: CcdAmount.fromMicroCcd(0n),
    address: ContractAddress.create(CONTRACT, 0),
    receiveName: ReceiveName.fromString('cleared.redeem'),
    message: Parameter.fromBuffer(Buffer.concat([u64(mandateId), u64(offerId)])),
    maxContractExecutionEnergy: { value: 20000n },
  }, await nonce(account), account, credNum);
}

const agencyBefore = (await client.getAccountInfo(AccountAddress.fromBase58(AGENCY))).accountAmount;
const creatorBefore = (await client.getAccountInfo(AccountAddress.fromBase58(CREATOR))).accountAmount;
out.before = { agency: String(agencyBefore), creator: String(creatorBefore), contract: await balance() };

await redeem('redeem-eu-valid', 0, 0, AGENT, 2);

const agencyAfter = (await client.getAccountInfo(AccountAddress.fromBase58(AGENCY))).accountAmount;
const creatorAfter = (await client.getAccountInfo(AccountAddress.fromBase58(CREATOR))).accountAmount;
out.after = { agency: String(agencyAfter), creator: String(creatorAfter), contract: await balance() };
out.delta = {
  creator: String(BigInt(String(creatorAfter)) - BigInt(String(creatorBefore))),
  agency: String(BigInt(String(agencyAfter)) - BigInt(String(agencyBefore))),
};

out.grant = await invoke('cleared.getGrant', u64(0));
out.mandate = await invoke('cleared.getMandate', u64(0));
out.offer = await invoke('cleared.getOffer', u64(0));

await redeem('redeem-replay-mandate', 0, 0, AGENT, 2);

writeFileSync('evidence/v2/redeem.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify({ wrote: 'evidence/v2/redeem.json', delta: out.delta, contract: out.after.contract }));
process.exit(0);
