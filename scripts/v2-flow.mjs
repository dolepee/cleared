// v2 testnet flow against contract 13095, with real accounts and real CCD.
// One JSON line per step; evidence is written to evidence/v2/flow.json.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { send } from './tx.mjs';

const CONTRACT = BigInt(process.env.CONTRACT ?? '13095');
const TOKEN = 1294n;
const CREATOR = '2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q';
const AGENCY = '4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy';
const AGENT = '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg';

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nonceCache = new Map();
async function take(account) {
  if (!nonceCache.has(account)) {
    const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
    nonceCache.set(account, BigInt(String(info.accountNonce)));
  }
  const n = nonceCache.get(account);
  nonceCache.set(account, n + 1n);
  return n;
}

const evidence = { contract: CONTRACT.toString(), token: TOKEN.toString(), steps: [] };

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u32(b.length), b]); };
const addrBytes = (b58) => Buffer.from(AccountAddress.fromBase58(b58).decodedAddress);

function terms({ creator, channel, territory, runStart, runEnd }) {
  const t = {
    creator, agentTokenId: TOKEN, nonce: 2n,
    assetHash: Buffer.alloc(32, 7), licensee: Buffer.alloc(32, 9),
    channel, territory, runStart, runEnd,
  };
  const doc = Buffer.concat([
    Buffer.from('CLEAREDTERMS1\n'), Buffer.from([1]),
    addrBytes(creator), u64(t.agentTokenId), u64(t.nonce),
    t.assetHash, t.licensee,
    str(channel), str(territory), u64(runStart), u64(runEnd),
  ]);
  const digest = createHash('sha256').update(doc).digest();
  const ser = Buffer.concat([doc.slice(14 + 1), digest]);
  return { t, doc, digest, ser };
}

async function submit(label, type, payload, nonce, account, credNum) {
  let hash;
  try {
    hash = await send(type, payload, nonce, AccountAddress.fromBase58(account), credNum);
  } catch (e) {
    if (!/nonce/i.test(e.message)) throw e;
    // The node's view can lag a finalised transaction by a moment; re-read the
    // account nonce and try once more rather than guessing.
    const info = await client.getAccountInfo(AccountAddress.fromBase58(account));
    const fresh = BigInt(String(info.accountNonce));
    nonceCache.set(account, fresh + 1n);
    console.log(JSON.stringify({ label, note: 'retry after nonce race', nonce: String(fresh) }));
    hash = await send(type, payload, fresh, AccountAddress.fromBase58(account), credNum);
  }
  const ascii = Buffer.from(hash).toString('utf8');
  const hex = /^[0-9a-f]{64}$/.test(ascii) ? ascii : Buffer.from(hash).toString('hex');
  // Poll the block item status rather than using the SDK's long-poll helper,
  // whose internal deadline has fired mid-flow on a slow finalisation.
  let sum = null;
  for (let i = 0; i < 90; i += 1) {
    const st = await client.getBlockItemStatus(hex);
    const s = JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    if (s.status === 'finalized') { sum = s.outcome?.summary ?? {}; break; }
    await sleep(2000);
  }
  if (!sum) throw new Error('not finalised: ' + hex);
  const executed = sum.contractUpdate?.tag ?? sum.rejected?.tag ?? sum.type ?? 'unknown';
  const step = { label, hash: hex, executed, summary: sum };
  evidence.steps.push(step);
  console.log(JSON.stringify({ label, hash: hex, executed }));
  return step;
}

async function update(name, param, nonce, account, credNum, amount = 0n, energy = 60000n) {
  return {
    type: AccountTransactionType.Update,
    payload: {
      amount: CcdAmount.fromMicroCcd(amount),
      address: ContractAddress.create(CONTRACT, 0),
      receiveName: ReceiveName.fromString(name),
      message: Parameter.fromBuffer(param),
      maxContractExecutionEnergy: { value: energy },
    },
    nonce, account, credNum,
  };
}

async function call(label, name, param, nonce, account, credNum, amount, energy) {
  const u = await update(name, param, nonce, account, credNum, amount, energy);
  return submit(label, u.type, u.payload, nonce, account, credNum);
}

async function contractBalance() {
  const cs = await client.getConsensusStatus();
  const info = await client.getInstanceInfo(ContractAddress.create(CONTRACT, 0), cs.bestBlock.hash ?? cs.bestBlock);
  const bal = info?.balance?.microCcdAmount ?? info?.balance ?? 'unknown';
  return String(bal);
}

async function exists(kind, id) {
  const r = await invoke(`cleared.get${kind}`, u64(id));
  return r.tag === 'success';
}

async function invoke(name, param) {
  const cs = await client.getConsensusStatus();
  const r = await client.invokeContract(
    { contract: ContractAddress.create(CONTRACT, 0), method: name, parameter: param },
    cs.bestBlock.hash ?? cs.bestBlock,
  );
  return { tag: r.tag, hex: r.returnValue ? Buffer.from(r.returnValue).toString('hex') : null, reason: r.reason ?? null };
}

// Fixed campaign window, so the terms digest is stable across runs and can be
// quoted in the evidence bundle rather than changing every time the script runs.
const RUN_START = 1796083200000; // 2026-12-01T00:00:00Z
const RUN_END = 1798675200000;   // 2026-12-31T00:00:00Z
const now = Date.now();
const runStart = RUN_START;
const runEnd = RUN_END;
const redeemBy = now + 2 * 60 * 60 * 1000;
const expiry = now + 7 * 24 * 60 * 60 * 1000;

const eu = terms({ creator: CREATOR, channel: 'paid-social', territory: 'EU', runStart, runEnd });
const us = terms({ creator: CREATOR, channel: 'paid-social', territory: 'US', runStart, runEnd });

const offerParam = (x, price) => Buffer.concat([x.ser, u64(price), u64(expiry)]);
const mandateParam = (x, agent, redeemAt) => Buffer.concat([x.ser, addrBytes(agent), u64(redeemAt)]);

async function main() {
  console.log(JSON.stringify({ termsDigestEU: eu.digest.toString('hex'), termsDigestUS: us.digest.toString('hex') }));
  evidence.termsEU = eu.doc.toString('hex');
  evidence.termsDigestEU = eu.digest.toString('hex');
  evidence.termsUS = us.doc.toString('hex');
  evidence.termsDigestUS = us.digest.toString('hex');

  // Fund the agent's own gas budget from the creator account, once.
  const agentInfo = await client.getAccountInfo(AccountAddress.fromBase58(AGENT));
  if (BigInt(String(agentInfo.accountAmount)) < 1_000_000n) {
    await submit('fund-agent', AccountTransactionType.Transfer,
      { amount: CcdAmount.fromMicroCcd(2_000_000n), toAddress: AccountAddress.fromBase58(AGENT) },
      await take(CREATOR), CREATOR, 0);
  }

  if (!(await exists('Offer', 0))) {
    await call('offer-eu', 'cleared.createOffer', offerParam(eu, 1_000_000n), await take(CREATOR), CREATOR, 0);
    await call('offer-us-cheaper', 'cleared.createOffer', offerParam(us, 600_000n), await take(CREATOR), CREATOR, 0);
    await call('offer-eu-over-cap', 'cleared.createOffer', offerParam(eu, 2_000_000n), await take(CREATOR), CREATOR, 0);
  } else {
    console.log(JSON.stringify({ note: 'offers already staged, reusing 0/1/2' }));
  }
  evidence.balanceAfterOffers = await contractBalance();

  if (!(await exists('Mandate', 0))) {
    await call('mandate-0', 'cleared.createMandate', mandateParam(eu, AGENT, redeemBy), await take(AGENCY), AGENCY, 1, 1_500_000n);
  }
  evidence.balanceAfterEscrow = await contractBalance();

  await call('redeem-wrong-territory', 'cleared.redeem', Buffer.concat([u64(0), u64(1)]), await take(AGENT), AGENT, 2, 0n, 3000n);
  await call('redeem-over-cap', 'cleared.redeem', Buffer.concat([u64(0), u64(2)]), await take(AGENT), AGENT, 2, 0n, 3000n);
  evidence.balanceAfterRefusals = await contractBalance();

  await call('redeem-eu', 'cleared.redeem', Buffer.concat([u64(0), u64(0)]), await take(AGENT), AGENT, 2, 0n, 3000n);
  evidence.balanceAfterRedeem = await contractBalance();
  evidence.grantHex = (await invoke('cleared.getGrant', u64(0))).hex;
  evidence.mandateHex = (await invoke('cleared.getMandate', u64(0))).hex;

  await call('redeem-replay', 'cleared.redeem', Buffer.concat([u64(0), u64(0)]), await take(AGENT), AGENT, 2, 0n, 3000n);

  const shortRedeemBy = Date.now() + 90_000;
  await call('mandate-1-short', 'cleared.createMandate', mandateParam(eu, AGENT, shortRedeemBy), await take(AGENCY), AGENCY, 1, 500_000n);
  evidence.balanceBeforeRefund = await contractBalance();

  console.log(JSON.stringify({ sleeping_for_refund_ms: 100000 }));
  await sleep(100_000);

  await call('refund-1', 'cleared.refund', u64(1), await take(CREATOR), CREATOR, 0);
  evidence.balanceAfterRefund = await contractBalance();

  await call('redeem-after-refund', 'cleared.redeem', Buffer.concat([u64(1), u64(0)]), await take(AGENT), AGENT, 2, 0n, 3000n);

  mkdirSync('evidence/v2', { recursive: true });
  writeFileSync('evidence/v2/flow.json', JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ wrote: 'evidence/v2/flow.json', steps: evidence.steps.length }));
  process.exit(0);
}

main().catch((e) => { console.error('FLOW FAILED:', e.message); console.log(JSON.stringify(evidence.steps.map((s) => ({ l: s.label, h: s.hash, e: s.executed })))); process.exit(1); });
