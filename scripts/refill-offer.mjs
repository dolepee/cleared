// Operator refill for the judge-facing offer pool.
//
// Creates creator-approved testnet offers (fixed clip, scope, price and term)
// and registers them with the preview service. Bounded by design:
//
//   - it refuses when the service already holds CLEARED_POOL_TARGET unsold offers
//   - it creates at most two offers per invocation
//   - price and scope are fixed, not arguments
//   - the seed stays in the file you point at; nothing here prints it
//
//   CLEARED_SEED_FILE=/secure/seed.hex \
//   CLEARED_SERVICE_URL=https://cleared-preview.vercel.app \
//   CLEARED_ADMIN_TOKEN=... \
//   node scripts/refill-offer.mjs [--count 1] [--dry-run]
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  AccountAddress, CcdAmount, ContractAddress, ReceiveName, Parameter,
  ConcordiumHdWallet, buildBasicAccountSigner, signTransaction,
  serializeAccountTransactionPayload, getAccountTransactionHandler,
  calculateEnergyCost, AccountTransactionType, TransactionExpiry,
} from "@concordium/web-sdk";

const ENDPOINT = process.env.CLEARED_NODE ?? "grpc.testnet.concordium.com:20000";
const PROXY = process.env.CLEARED_PROXY ?? "https://wallet-proxy.testnet.concordium.com";
const SERVICE = process.env.CLEARED_SERVICE_URL ?? "http://localhost:8787";
const TOKEN = process.env.CLEARED_ADMIN_TOKEN;
const CONTRACT = BigInt(process.env.CLEARED_CONTRACT ?? "13087");
const AGENT_TOKEN = Number(process.env.CLEARED_TOKEN_ID ?? "1294");
// The account that publishes offers is not necessarily the account that buys
// them: in the two-account deployment they differ, and signing with the wrong
// credential would publish nothing or publish as the wrong creator.
const CREATOR = process.env.CLEARED_CREATOR_ADDRESS ?? process.env.CLEARED_BUYER ?? "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy";
const CREATOR_CRED = Number(process.env.CLEARED_CREATOR_CRED ?? "1");
const REGISTRY = BigInt(process.env.CLEARED_REGISTRY ?? "12802");
const SEED_FILE = process.env.CLEARED_SEED_FILE;
const PRICE = BigInt(process.env.CLEARED_OFFER_PRICE ?? "1000000");
const TERM_DAYS = Number(process.env.CLEARED_TERM_DAYS ?? "30");
const CLIP = process.env.CLEARED_CLIP_HASH ?? createHash("sha256").update(readFileSync("demo/assets/clip.mp4")).digest("hex");
const POOL_TARGET = Number(process.env.CLEARED_POOL_TARGET ?? "3");
const MAX_PER_RUN = 2;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const countAt = args.indexOf("--count");
const wanted = Math.min(countAt >= 0 ? Number(args[countAt + 1] ?? 1) : 1, MAX_PER_RUN);

const fail = (message) => {
  console.error(`refill: ${message}`);
  process.exit(1);
};

const sdk = async () => {
  const { createConcordiumClient } = await import("@concordium/node-sdk");
  const { credentials } = await import("@grpc/grpc-js");
  const [host, port] = ENDPOINT.split(":");
  return createConcordiumClient(host, Number(port ?? 20000), credentials.createSsl());
};

async function chainOffer(id) {
  const client = await sdk();
  const { bestBlock } = await client.getConsensusStatus();
  const param = Buffer.alloc(8);
  param.writeBigUInt64LE(BigInt(id));
  const res = await client.invokeContract(
    { contract: { index: CONTRACT, subindex: 0n }, method: "cleared.getOffer", parameter: param },
    bestBlock,
  );
  return res.tag === "success" ? res.returnValue : null;
}

async function nextOfferId() {
  // Offers are contiguous from 0 and ids are never reused, so the next id is the
  // first that does not exist. Find the range by doubling, then bisect: no
  // lifetime ceiling, and no linear scan of every offer ever created.
  const exists = async (id) => Boolean(await chainOffer(id));
  if (!(await exists(0))) return 0;

  let hi = 1;
  while (await exists(hi)) {
    hi *= 2;
    if (hi > 4_000_000_000) fail("offer id search exceeded its bound");
  }
  let lo = Math.floor(hi / 2);
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (await exists(mid)) lo = mid;
    else hi = mid;
  }
  return hi;
}

async function walletNonce() {
  const client = await sdk();
  const { bestBlock } = await client.getConsensusStatus();
  // The registry expects `<tag 8> <u64 LE token id>`, so the configured token
  // must be serialised here rather than assumed to be 1294.
  const tokenArg = Buffer.alloc(9);
  tokenArg[0] = 0x08;
  tokenArg.writeBigUInt64LE(BigInt(AGENT_TOKEN), 1);
  const param = tokenArg;
  const res = await client.invokeContract(
    { contract: { index: REGISTRY, subindex: 0n }, method: "CIS-8004.getAgentWalletNonce", parameter: param },
    bestBlock,
  );
  if (res.tag !== "success") fail("could not read the agent wallet nonce");
  const hex = typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue).toString("hex");
  return BigInt(`0x${Buffer.from(hex.slice(2), "hex").reverse().toString("hex")}`);
}

async function accountNonce() {
  const res = await fetch(`${PROXY}/v1/accBalance/${CREATOR}`);
  if (!res.ok) fail(`balance lookup answered ${res.status}`);
  const json = await res.json();
  return BigInt(json.finalizedBalance.accountNonce);
}

async function createOffer(walletPin) {
  const seed = readFileSync(SEED_FILE, "utf8").trim();
  const wallet = ConcordiumHdWallet.fromHex(seed, "Testnet");
  const creator = AccountAddress.fromBase58(CREATOR);
  const signingKey = wallet.getAccountSigningKey(0, 0, CREATOR_CRED).toString("hex");

  const parts = [];
  const tid = Buffer.alloc(8); tid.writeBigUInt64LE(BigInt(AGENT_TOKEN)); parts.push(tid);
  const pin = Buffer.alloc(8); pin.writeBigUInt64LE(BigInt(walletPin)); parts.push(pin);
  parts.push(Buffer.from(CLIP, "hex"));
  const scope = Buffer.from(`paid-social:EU:${TERM_DAYS}d`);
  const slen = Buffer.alloc(4); slen.writeUInt32LE(scope.length); parts.push(slen, scope);
  const price = Buffer.alloc(8); price.writeBigUInt64LE(PRICE); parts.push(price);
  const expiryMs = Date.now() + TERM_DAYS * 86_400_000;
  const expiry = Buffer.alloc(8); expiry.writeBigUInt64LE(BigInt(expiryMs)); parts.push(expiry);

  const payload = {
    amount: CcdAmount.fromMicroCcd(0n),
    address: ContractAddress.create(CONTRACT, 0n),
    receiveName: ReceiveName.fromString("cleared.createOffer"),
    message: Parameter.fromBuffer(Buffer.concat(parts)),
    maxContractExecutionEnergy: { value: 20000n },
  };
  const type = AccountTransactionType.Update;
  const handler = getAccountTransactionHandler(type);
  const raw = Buffer.from(serializeAccountTransactionPayload({ type, payload }));
  const energy = BigInt(calculateEnergyCost(1n, BigInt(raw.length), handler.getBaseEnergyCost(payload)));
  const txExpiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
  const nonce = await accountNonce();
  const header = { sender: creator, nonce: { value: nonce }, energyAmount: { value: energy }, expiry: txExpiry };
  const signature = await signTransaction({ header, type, payload }, buildBasicAccountSigner(signingKey));
  const client = await sdk();
  return client.sendRawAccountTransaction({ sender: creator, nonce, expiry: txExpiry }, energy, raw, signature);
}

async function waitFinal(hash) {
  const client = await sdk();
  for (let i = 0; i < 40; i += 1) {
    const status = await client.getBlockItemStatus(hash);
    if (status?.status === "finalized") {
      // Finalized is not the same as accepted: a contract rejection finalizes too.
      const summary = status.outcome?.summary ?? {};
      const rejected = summary.rejectReason !== undefined || status.outcome?.tag === "reject";
      return { status, rejected, reject: summary.rejectReason ?? null };
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  return null;
}

async function main() {
  if (!SEED_FILE) fail("CLEARED_SEED_FILE is required");
  if (!TOKEN) fail("CLEARED_ADMIN_TOKEN is required");
  if (PRICE !== 1_000_000n) fail(`refill only creates the approved price, not ${PRICE}`);

  const health = await fetch(`${SERVICE}/api/health`).then((r) => r.json());
  if (health.clipHash !== CLIP) fail(`service clip ${health.clipHash} is not ${CLIP}`);

  const poolRes = await fetch(`${SERVICE}/api/admin/pool`, { headers: { "x-cleared-admin": TOKEN } });
  if (poolRes.status === 503) fail("pool administration is not configured on the service");
  if (poolRes.status === 403) fail("admin token refused");
  const pool = await poolRes.json();
  const unsold = pool.unsold ?? [];
  const slots = Number(pool.slots ?? 0);
  if (unsold.length >= POOL_TARGET || slots <= 0) {
    console.log(`refill: pool already holds ${unsold.length} unsold offers (target ${POOL_TARGET}); nothing to do`);
    return;
  }

  const remaining = Math.max(0, Math.min(wanted, POOL_TARGET - unsold.length, slots));
  const pin = await walletNonce();
  const first = await nextOfferId();
  if (remaining === 0) {
    console.log(`refill: no free pool slots (${unsold.length}/${POOL_TARGET} unsold, ${slots} slots); nothing to do`);
    return;
  }
  console.log(`refill: ${unsold.length}/${POOL_TARGET} unsold, ${slots} slots; creating ${remaining} from offer ${first}`);

  if (dryRun) {
    console.log(`refill: would create offers ${first}..${first + remaining - 1}, wallet nonce ${pin}, ${PRICE} microCCD, paid-social:EU:${TERM_DAYS}d`);
    return;
  }

  const created = [];
  for (let i = 0; i < remaining; i += 1) {
    const tx = await createOffer(pin);
    const status = await waitFinal(tx);
    if (!status) fail(`offer transaction ${tx} did not finalize`);
    if (status.rejected) fail(`offer transaction ${tx} was rejected on chain: ${JSON.stringify(status.reject)}`);
    created.push(first + i);
    console.log(`refill: offer ${first + i} created in ${tx}`);
  }

  const reg = await fetch(`${SERVICE}/api/admin/pool`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cleared-admin": TOKEN },
    body: JSON.stringify({ offers: created }),
  });
  const body = await reg.json();
  if (!reg.ok) fail(`registration refused: ${JSON.stringify(body)}`);
  console.log(`refill: registered ${body.accepted.length} offer(s); rejected ${body.rejected.length}`);
  if (body.rejected.length) console.log(`refill: rejected ${JSON.stringify(body.rejected)}`);
}

await main();
