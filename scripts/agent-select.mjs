// The agent's selection, run against the live contract: read every offer, decide
// against the mandate it holds, and (with --execute) redeem the one it picked.
//
//   node scripts/agent-select.mjs --mandate 4 --from 0 --to 8
//   node scripts/agent-select.mjs --mandate 4 --from 0 --to 8 --execute
//
// The decision is printed in full, including the offers it rejects and why, so a
// reviewer can check the reasoning against the on-chain terms rather than trust
// the outcome.
import { AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Parameter, AccountAddress } from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { decodeOffer, decodeMandate } from './cleared-v2-codec.mjs';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
};
const CONTRACT = BigInt(arg('contract', process.env.CONTRACT ?? '13096'));
const MANDATE_ID = BigInt(arg('mandate', '4'));
const FROM = Number(arg('from', '0'));
const TO = Number(arg('to', '8'));
const EXECUTE = process.argv.includes('--execute');
const AGENT = arg('agent', '31b48e8CwvGaD8wF1WEwXGv2QMfVPxwFtoXARJukdgKJZomsHg');
const BLOCK_ARG = arg('block', '');
const CRED = Number(arg('cred', '2'));

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

// Every decision read happens at one block, named in the output, so the
// selection can be replayed against exactly the state it saw.
async function pinBlock() {
  if (BLOCK_ARG) return BLOCK_ARG;
  const cs = await client.getConsensusStatus();
  return cs.lastFinalizedBlock;
}

async function invokeAt(method, param, block) {
  const r = await client.invokeContract(
    { contract: ContractAddress.create(CONTRACT, 0), method, parameter: param },
    block,
  );
  return r.tag === 'success' ? r.returnValue : null;
}

async function invokeLive(method, param) {
  const cs = await client.getConsensusStatus();
  const block = cs.bestBlock.hash ?? cs.bestBlock;
  return invokeAt(method, param, block);
}

const block = await pinBlock();
const blockInfo = await client.getBlockInfo(block);
if (!blockInfo.finalized) throw new Error('Selection requires a finalized block');
const snapshotTime = BigInt(blockInfo.blockSlotTime.getTime());
const mandate = decodeMandate(await invokeAt('cleared.getMandate', u64(MANDATE_ID), block));
const sameTerms = (a, b) => JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
  === JSON.stringify(b, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

console.log(JSON.stringify({
  pinnedBlock: block,
  mandate: String(MANDATE_ID),
  principal: mandate.principal,
  agent: mandate.agent,
  cap: String(mandate.maxPrice),
  redeemBy: new Date(Number(mandate.redeemBy)).toISOString(),
  term: `${mandate.terms.channel} / ${mandate.terms.territory} / ${new Date(Number(mandate.terms.runStart)).toISOString().slice(0, 10)}–${new Date(Number(mandate.terms.runEnd)).toISOString().slice(0, 10)}`,
  asset: mandate.terms.assetHash,
  alreadyRedeemed: mandate.redeemedOffer ? String(mandate.redeemedOffer) : null,
}));

const decisions = [];
for (let id = FROM; id <= TO; id += 1) {
  const raw = await invokeAt('cleared.getOffer', u64(id), block);
  if (!raw) continue;
  const offer = decodeOffer(raw);
  let verdict = 'eligible';
  if (offer.purchasedBy !== null || !offer.active) verdict = 'sold';
  else if (offer.expiry <= snapshotTime) verdict = 'expired';
  else if (!sameTerms(offer.terms, mandate.terms)) {
    verdict = offer.terms.territory !== mandate.terms.territory ? 'wrong territory'
      : offer.terms.channel !== mandate.terms.channel ? 'wrong channel'
      : offer.terms.assetHash !== mandate.terms.assetHash ? 'different asset'
      : 'terms differ';
  } else if (offer.price > mandate.maxPrice) verdict = 'over cap';
  decisions.push({ offer: id, price: String(offer.price), territory: offer.terms.territory, channel: offer.terms.channel, verdict });
}

for (const d of decisions) console.log(JSON.stringify(d));

if (mandate.redeemedOffer !== null) {
  console.log(JSON.stringify({ decision: 'nothing to do', reason: 'mandate already redeemed' }));
  process.exit(0);
}
const eligible = decisions.filter((d) => d.verdict === 'eligible').sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? -1 : 1));
if (!eligible.length) {
  console.log(JSON.stringify({ decision: 'refuse', reason: 'no eligible offer inside the mandate' }));
  process.exit(0);
}
const pick = eligible[0];
console.log(JSON.stringify({ decision: 'redeem', offer: pick.offer, price: pick.price, reason: 'cheapest offer matching the approved terms' }));

if (!EXECUTE) process.exit(0);

// Last gate before signing: the mandate must still be open and unexpired *now*,
// not merely at the pinned block. A closed or expired mandate must cost nothing.
const live = decodeMandate(await invokeLive('cleared.getMandate', u64(MANDATE_ID)));
if (live.redeemedOffer !== null || live.refunded || BigInt(Date.now()) > live.redeemBy) {
  const reason = live.redeemedOffer !== null ? 'already redeemed'
    : live.refunded ? 'refunded' : 'expired';
  console.log(JSON.stringify({ decision: 'refuse before signing', reason }));
  process.exit(0);
}

// Imported here, not at the top: tx.mjs loads the signing seed when it is
// imported, and the read-only path must run on a clean checkout with no key.
const { send } = await import('./tx.mjs');
const info = await client.getAccountInfo(AccountAddress.fromBase58(AGENT));
const hash = await send(AccountTransactionType.Update, {
  amount: CcdAmount.fromMicroCcd(0n),
  address: ContractAddress.create(CONTRACT, 0),
  receiveName: ReceiveName.fromString('cleared.redeem'),
  message: Parameter.fromBuffer(Buffer.concat([u64(MANDATE_ID), u64(pick.offer)])),
  maxContractExecutionEnergy: { value: 20000n },
}, BigInt(String(info.accountNonce)), AccountAddress.fromBase58(AGENT), CRED);
const a = Buffer.from(hash).toString('utf8');
const tx = /^[0-9a-f]{64}$/.test(a) ? a : Buffer.from(hash).toString('hex');
let sum = null;
for (let i = 0; i < 90; i += 1) {
  const st = await client.getBlockItemStatus(tx);
  const s = JSON.parse(JSON.stringify(st, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  if (s.status === 'finalized') { sum = s.outcome?.summary ?? {}; break; }
  await sleep(2000);
}
console.log(JSON.stringify({ executed: tx, outcome: sum?.transactionType, reject: sum?.rejectReason ?? null }));
