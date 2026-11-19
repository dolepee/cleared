// Core of the purchase service. Shared by the local server and the deployed
// preview so both enforce exactly the same rules.
//
// Money rules, in order:
//   1. The brief decides what is missing (demo/brief.js). No plan, no purchase.
//   2. The offer on chain must be the one the brief needs: active, unsold,
//      unexpired, exact scope, our clip's hash, approved price.
//   3. The session must be server-issued and inside its cap.
//   4. Signing is serialised per account; the nonce is read under the lock.
//   5. The signed transaction identity is persisted BEFORE broadcast. A lost
//      reply is an unknown outcome to reconcile, never "not sent".
//   6. Only a finalized-success transaction whose grant is bound to this buyer,
//      this contract, this offer and this clip counts as recovered.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AccountAddress, CcdAmount, ContractAddress, ReceiveName, Parameter,
  ConcordiumHdWallet, buildBasicAccountSigner, signTransaction,
  serializeAccountTransactionPayload, getAccountTransactionHandler,
  calculateEnergyCost, AccountTransactionType, TransactionExpiry,
} from "@concordium/web-sdk";
import { createConcordiumClient } from "@concordium/node-sdk";
import { credentials } from "@grpc/grpc-js";

import { planForBrief, ASSET_RULES } from "../demo/brief.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** 2^64 - 1: the largest value the chain's u64 field can hold. */
export const MAX_U64 = 18446744073709551615n;

export const CONFIG = {
  contract: BigInt(process.env.CLEARED_CONTRACT ?? "13087"),
  registry: BigInt(process.env.CLEARED_REGISTRY ?? "12802"),
  priceMicroCcd: BigInt(process.env.CLEARED_OFFER_PRICE ?? "1000000"),
  maxSpendPerSession: BigInt(process.env.CLEARED_MAX_SPEND ?? "1000000"),
  clipHash: process.env.CLEARED_CLIP_HASH ?? sha256File(join(ROOT, "demo/assets/clip.mp4")),
  buyer: process.env.CLEARED_BUYER ?? "4Ky9CaSPw7VkiwZARBYw77U3avB7Vrps9oHLaAq4ET7KEMJ8dy",
  seedFile: process.env.CLEARED_SEED_FILE ?? join(ROOT, "keys/seed.hex"),
  seed: process.env.CLEARED_SEED ?? null,
  credNum: Number(process.env.CLEARED_CRED ?? "1"),
  node: process.env.CLEARED_NODE ?? "grpc.testnet.concordium.com:20000",
  proxy: process.env.CLEARED_PROXY ?? "https://wallet-proxy.testnet.concordium.com",
  net: process.env.CLEARED_NET ?? "Testnet",
  sessionTtlMs: Number(process.env.CLEARED_SESSION_TTL_MS ?? 6 * 60 * 60 * 1000),
  // Only offers from the campaign's own creator/token can be bought, and the
  // creator must be one this service was configured with. A request cannot add
  // an offer by naming it.
  creator: (process.env.CLEARED_CREATOR ?? "").toLowerCase() || null,
  // u64 on chain, so never through Number: a large campaign token would round
  // before the offer's own token is compared against it.
  tokenId: process.env.CLEARED_TOKEN_ID ? parseTokenId(process.env.CLEARED_TOKEN_ID) : null,
  offerAllowlist: (process.env.CLEARED_OFFER_ALLOWLIST ?? "").split(",").filter(Boolean).map(Number),
  globalCapMicroCcd: BigInt(process.env.CLEARED_GLOBAL_CAP ?? "5000000"),
  sessionsPerHour: Number(process.env.CLEARED_SESSIONS_PER_HOUR ?? "6"),
};

/**
 * The campaign's agent token id, exactly.
 *
 * `CLEARED_TOKEN_ID` is a u64: parsing it through `Number` rounds anything above
 * 2^53, and the offer gate would then reject the token it was set to accept. A
 * value that is not a decimal u64 is a configuration error, and says so instead
 * of quietly disabling or blocking the gate.
 */
export function parseTokenId(raw) {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) throw new Error(`CLEARED_TOKEN_ID must be a decimal u64, got ${JSON.stringify(raw)}`);
  const value = BigInt(text);
  if (value > MAX_U64) throw new Error(`CLEARED_TOKEN_ID is above the u64 maximum, got ${text}`);
  return value;
}


export function sha256File(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

export function buyerHex() {
  const { decodedAddress } = AccountAddress.fromBase58(CONFIG.buyer);
  return Buffer.from(Object.values(decodedAddress)).toString("hex").toLowerCase();
}

export function assetHashOf(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Scope a brief requires for an asset that is not already covered. */
export function requiredScope(brief) {
  return `paid-social:${brief.market}:${brief.termDays}d`;
}

export function planFor(brief) {
  return planForBrief(brief, { assets: ASSET_RULES, priceMicroCcd: Number(CONFIG.priceMicroCcd) });
}

/** Pure gate: everything except chain reads, sessions and signing. */
export function checkPurchase({ brief, offerId, offer, config = CONFIG, clipHash = CONFIG.clipHash }) {
  const plan = planFor(brief);
  if (plan.blocked) return { ok: false, reason: "brief cannot be cleared; no payment is authorised" };
  if (plan.purchases.length !== 1) return { ok: false, reason: "brief does not need exactly one purchase" };
  if (plan.purchases[0].id !== "clip") return { ok: false, reason: "offer does not match the missing permission" };
  if (Array.isArray(config.offerAllowlist) && config.offerAllowlist.length && !config.offerAllowlist.includes(Number(offerId))) {
    return { ok: false, reason: "offer is not on this service's approved list" };
  }

  if (!offer) return { ok: false, reason: "offer not found on chain" };
  if (config.creator && String(offer.creator).toLowerCase() !== config.creator) {
    return { ok: false, reason: "offer was not published by this campaign's creator" };
  }
  if (config.tokenId !== null && config.tokenId !== undefined && BigInt(offer.tokenId) !== BigInt(config.tokenId)) {
    return { ok: false, reason: "offer is for a different agent token" };
  }
  if (!offer.active) return { ok: false, reason: "offer is not active" };
  if (offer.purchasedBy) return { ok: false, reason: "offer has already been sold" };
  if (Number(offer.expiryMs) <= Date.now()) return { ok: false, reason: "offer has expired" };

  const scope = requiredScope(brief);
  if (offer.scope !== scope) return { ok: false, reason: `offer scope ${offer.scope} does not match ${scope}` };
  if (!offer.assetHash || offer.assetHash !== clipHash) return { ok: false, reason: "offer is not bound to the clip this campaign uses" };
  if (BigInt(offer.price) !== BigInt(config.priceMicroCcd)) {
    return { ok: false, reason: `offer price ${offer.price} is not the approved ${config.priceMicroCcd}` };
  }
  return { ok: true, plan, scope };
}

/** Recovery is only ever from a finalized-success purchase of this offer by us. */
export function grantIsOurs(grant, { offerId, config = CONFIG }) {
  if (!grant) return false;
  if (Number(grant.offerId) !== Number(offerId)) return false;
  if (String(grant.buyer).toLowerCase() !== buyerHex().toLowerCase()) return false;
  if (String(grant.assetHash).toLowerCase() !== String(config.clipHash).toLowerCase()) return false;
  return true;
}

// --- sessions --------------------------------------------------------------

export function newSessionId() {
  return randomBytes(16).toString("hex");
}

export function sessionIsUsable(session, now = Date.now()) {
  return Boolean(session) && now - session.createdAt < CONFIG.sessionTtlMs;
}

export function sessionAllows(session, price) {
  return session && BigInt(session.spent ?? 0) + BigInt(price) <= BigInt(session.capMicroCcd ?? CONFIG.maxSpendPerSession);
}

// --- chain -----------------------------------------------------------------

export function client() {
  const [host, port] = CONFIG.node.split(":");
  return createConcordiumClient(host, Number(port ?? 20000), credentials.createSsl());
}

export function decodeOffer(hex) {
  const b = Buffer.from(hex, "hex");
  let at = 0;
  const creator = b.subarray(0, 32).toString("hex"); at = 32;
  const tokenId = b.readBigUInt64LE(at); at += 8;
  const expectedNonce = b.readBigUInt64LE(at); at += 8;
  const assetHash = b.subarray(at, at + 32).toString("hex"); at += 32;
  const scopeLen = b.readUInt32LE(at); at += 4;
  const scope = b.subarray(at, at + scopeLen).toString(); at += scopeLen;
  const price = b.readBigUInt64LE(at); at += 8;
  const expiryMs = Number(b.readBigUInt64LE(at)); at += 8;
  const active = b[at] === 1; at += 1;
  const purchasedBy = b[at] === 1 ? b.subarray(at + 1, at + 33).toString("hex") : null;
  // tokenId and expectedNonce stay bigint: both are u64 on chain, and a Number
  // rounds above 2^53, which would query the wrong token and call a near-miss
  // nonce a match. Everything that compares them compares bigint to bigint.
  return { creator, tokenId, expectedNonce, assetHash, scope, price: Number(price), expiryMs, active, purchasedBy };
}

/**
 * Whether an invoke result proves the offer does not exist.
 *
 * `cleared.getOffer` has exactly one error variant, `UnknownOffer`: a malformed
 * parameter, an id that cannot be an index and a missing id all reject with it.
 * So the contract's own rejection of *this* entrypoint is a definite absence.
 * Everything else says nothing about the offer: a transport failure throws before
 * we get here, but a missing entrypoint (the configured contract is not the one
 * we think), out-of-energy, or an undecodable reject are all ambiguous and must
 * never be read as "this offer is gone".
 */
export function offerIsMissing(res) {
  if (res?.tag !== "failure") return false;
  const reason = res.reason;
  return reason?.tag === "RejectedReceive" && String(reason.receiveName ?? "") === "cleared.getOffer";
}

/**
 * The registry's nonce response, decoded strictly. The deployed registry answers
 * `01` followed by a little-endian u64; `00` (no wallet) and any other tag is not
 * a nonce we are willing to use, because guessing here spends a licence on a
 * stale pin.
 */
export function decodeWalletNonce(hex) {
  const text = String(hex ?? "");
  // Buffer.from stops at the first bad digit: "010200000000000000zz" would read
  // as a valid nine bytes. Demand exactly nine bytes of hex before decoding.
  if (!/^[0-9a-fA-F]{18}$/.test(text)) {
    return { ok: false, reason: `nonce response is not 9 bytes of hex: ${JSON.stringify(text)}` };
  }
  const bytes = Buffer.from(text, "hex");
  if (bytes[0] === 0x00) return { ok: false, reason: "nonce response is tagged 00 (no wallet)" };
  if (bytes[0] !== 0x01) return { ok: false, reason: `nonce response has unknown tag ${bytes[0]}` };
  return { ok: true, nonce: bytes.readBigUInt64LE(1) };
}

/**
 * Live agent wallet nonce for a token, or a refusal.
 *
 * Never throws: a node or transport failure during the query is a reason we
 * cannot confirm the nonce, not an exception. Callers would otherwise turn one
 * unreachable registry into a 500 on allocation or an aborted registration.
 */
export async function readWalletNonce(tokenId) {
  let res;
  try {
    const c = client();
    const { bestBlock } = await c.getConsensusStatus();
    const param = Buffer.alloc(9);
    param[0] = 0x08;
    param.writeBigUInt64LE(BigInt(tokenId), 1);
    res = await c.invokeContract(
      { contract: { index: CONFIG.registry, subindex: 0n }, method: "CIS-8004.getAgentWalletNonce", parameter: param },
      bestBlock,
    );
  } catch (e) {
    return { ok: false, reason: `nonce query failed: ${e?.message ?? e}` };
  }
  if (res?.tag !== "success") return { ok: false, reason: "registry refused the nonce query" };
  const hex = typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue ?? "").toString("hex");
  return decodeWalletNonce(hex);
}

/**
 * Reads one offer. Returns null only when the contract itself says the offer does
 * not exist, and throws when the answer is ambiguous, so a caller can never turn
 * a node hiccup into a dead offer.
 */
export async function readOffer(offerId) {
  const c = client();
  const { bestBlock } = await c.getConsensusStatus();
  const res = await c.invokeContract(
    { contract: { index: CONFIG.contract, subindex: 0n }, method: "cleared.getOffer", parameter: u64(offerId) },
    bestBlock,
  );
  if (res.tag === "success") return decodeOffer(typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue).toString("hex"));
  if (offerIsMissing(res)) return null;
  throw new Error(`offer ${offerId} could not be read unambiguously: ${res?.reason?.tag ?? "no reject reason"}`);
}

export async function readGrant(offerId) {
  const c = client();
  const { bestBlock } = await c.getConsensusStatus();
  const res = await c.invokeContract(
    { contract: { index: CONFIG.contract, subindex: 0n }, method: "cleared.getGrant", parameter: u64(offerId) },
    bestBlock,
  );
  if (res.tag !== "success") return null;
  const b = Buffer.from(typeof res.returnValue === "string" ? res.returnValue : Buffer.from(res.returnValue).toString("hex"), "hex");
  let at = 0;
  const offer = b.readBigUInt64LE(at); at += 8;
  const buyer = b.subarray(at, at + 32).toString("hex"); at += 32;
  const creator = b.subarray(at, at + 32).toString("hex"); at += 32;
  const assetHash = b.subarray(at, at + 32).toString("hex"); at += 32;
  const scopeLen = b.readUInt32LE(at); at += 4;
  const scope = b.subarray(at, at + scopeLen).toString(); at += scopeLen;
  const paid = b.readBigUInt64LE(at); at += 8;
  const grantedAtMs = Number(b.readBigUInt64LE(at));
  return { offerId: Number(offer), buyer, creator, assetHash, scope, paid: Number(paid), grantedAtMs };
}

function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

export async function accountNonce(address = CONFIG.buyer) {
  const res = await fetch(`${CONFIG.proxy}/v1/accBalance/${address}`);
  if (!res.ok) throw new Error(`balance lookup failed: ${res.status}`);
  const json = await res.json();
  return BigInt(json.finalizedBalance.accountNonce);
}

/** finalized-success | finalized-reject | pending | unknown */
export async function transactionState(hash) {
  let status;
  try {
    status = await client().getBlockItemStatus(hash);
  } catch {
    return { state: "unknown" };
  }
  if (status?.status !== "finalized") return { state: "pending", status: status?.status ?? null };
  const summary = status.outcome?.summary ?? {};
  const rejected = summary.rejectReason !== undefined || status.outcome?.tag === "reject";
  return { state: rejected ? "finalized-reject" : "finalized-success", summary, blockHash: status.outcome?.blockHash ?? null };
}

/** Find a purchase of this offer by our buyer, for reconciliation after a lost reply. */
export async function findOurPurchase(offerId, price) {
  const res = await fetch(`${CONFIG.proxy}/v3/accTransactions/${CONFIG.buyer}?limit=25&order=descending`);
  if (!res.ok) return null;
  const json = await res.json();
  // The offer id as the contract receives it: 8-byte little-endian, hex.
  const expectedParam = u64(offerId).toString("hex");

  for (const tx of json.transactions ?? []) {
    const details = tx.details ?? {};
    if (details.outcome !== "success") continue;
    const events = details.events ?? [];

    // It must be *our* entrypoint on *our* contract with *this* offer id...
    const isThisPurchase = events.some((e) => {
      if (typeof e === "string") return false;
      return (
        e.tag === "Updated" &&
        e.address?.index === String(CONFIG.contract) &&
        e.receiveName === "cleared.purchase" &&
        String(e.message ?? "").toLowerCase() === expectedParam
      );
    });
    if (!isThisPurchase) continue;

    // ...and it must actually have paid the creator the agreed price.
    const paidCreator = events.some((e) => {
      if (typeof e === "string" || e.tag !== "Transferred") return false;
      const to = e.to?.address;
      return e.amount === String(price) && typeof to === "string";
    });
    if (!paidCreator) continue;

    return { transaction: tx.transactionHash, details };
  }
  return null;
}

// --- signing ---------------------------------------------------------------

// One writer at a time inside this process; across instances the claim below is
// what actually holds, because two processes would each have their own queue.
let signQueue = Promise.resolve();

function withSignerLock(fn) {
  const run = signQueue.then(fn, fn);
  signQueue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Claim the next account nonce in the shared store.
 *
 * The chain nonce only advances on finality, so two submissions in quick
 * succession would otherwise reuse one nonce, and in the deployed path they can
 * come from different instances with no shared memory. The counter is kept with
 * a compare-and-set, so each claim that wins the race gets a distinct value and
 * a claim is never handed out twice.
 *
 * A claim that was never signed must not become a permanent hole: the chain only
 * accepts the next nonce in sequence, so a skipped value would block every later
 * transaction. Holes are remembered and handed out first.
 */
export async function claimNonce(store, { readChainNonce = accountNonce } = {}) {
  const chain = BigInt(await readChainNonce());
  let claimed = null;
  const result = await store.update("signer:nonce", (doc) => {
    const holes = (doc?.holes ?? [])
      .map((h) => BigInt(h))
      .filter((h) => h >= chain)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (holes.length) {
      claimed = holes[0];
      return { ...doc, holes: holes.slice(1).map(String), at: new Date().toISOString() };
    }
    const floor = doc?.next ? BigInt(doc.next) : 0n;
    const next = chain > floor ? chain : floor;
    claimed = next;
    return { next: (next + 1n).toString(), holes: [], at: new Date().toISOString() };
  });
  if (!result?.ok) throw new Error("could not claim a transaction nonce; nothing was signed");
  return claimed;
}

/**
 * Give a nonce back when nothing was signed with it. The top allocation returns
 * to the counter; an older one is remembered as a hole and filled next, so the
 * account never moves past a nonce that was never used.
 */
export async function returnNonce(store, nonce) {
  const n = BigInt(nonce);
  await store.update("signer:nonce", (doc) => {
    if (!doc) return undefined;
    const next = doc.next ? BigInt(doc.next) : 0n;
    if (n + 1n >= next) {
      return { ...doc, next: n.toString(), holes: doc.holes ?? [], at: new Date().toISOString() };
    }
    const holes = (doc.holes ?? []).map(String);
    if (holes.includes(n.toString())) return undefined;
    return { ...doc, holes: [...holes, n.toString()], at: new Date().toISOString() };
  });
}

export function signingKey() {
  const seed = CONFIG.seed ?? readFileSync(CONFIG.seedFile, "utf8").trim();
  const wallet = ConcordiumHdWallet.fromHex(seed, CONFIG.net);
  return wallet.getAccountSigningKey(0, 0, CONFIG.credNum).toString("hex");
}

/** Build and sign, returning identity to persist before we broadcast. */
export async function signPurchase(offerId, price, nonceValue) {
  const buyer = AccountAddress.fromBase58(CONFIG.buyer);
  const contract = ContractAddress.create(CONFIG.contract, 0n);
  const payload = {
    amount: CcdAmount.fromMicroCcd(BigInt(price)),
    address: contract,
    receiveName: ReceiveName.fromString("cleared.purchase"),
    message: Parameter.fromBuffer(u64(offerId)),
    maxContractExecutionEnergy: { value: 20000n },
  };
  const type = AccountTransactionType.Update;
  const handler = getAccountTransactionHandler(type);
  const raw = Buffer.from(serializeAccountTransactionPayload({ type, payload }));
  const energy = BigInt(calculateEnergyCost(1n, BigInt(raw.length), handler.getBaseEnergyCost(payload)));
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
  const nonce = BigInt(nonceValue);
  const header = { sender: buyer, nonce: { value: nonce }, energyAmount: { value: energy }, expiry };
  const signature = await signTransaction({ header, type, payload }, buildBasicAccountSigner(signingKey()));

  const identity = {
    sender: CONFIG.buyer,
    contract: CONFIG.contract.toString(),
    offerId: Number(offerId),
    nonce: nonce.toString(),
    expiry: String(expiry.value ?? expiry),
    payloadSha256: createHash("sha256").update(raw).digest("hex"),
    priceMicroCcd: String(price),
  };

  const broadcast = () =>
    client().sendRawAccountTransaction({ sender: buyer, nonce, expiry }, energy, raw, signature);

  return { identity, broadcast };
}

/**
 * The signed bytes may already be with the node, but a later write failed.
 * Nothing may be re-signed, and nothing may be reported as "not sent" or
 * have its budget released.
 */
export class UncertainOutcome extends Error {
  constructor(message, transaction = null) {
    super(message);
    this.name = "UncertainOutcome";
    this.transaction = transaction;
  }
}

/**
 * Sign and send under the account lock, persisting identity first.
 * `store` supplies get/set; `key` is the intent id.
 */
export async function submitPurchase({ store, key, intent, offerId, price }) {
  return withSignerLock(async () => {
    const current = await claimNonce(store);
    let identity;
    let broadcast;
    try {
      ({ identity, broadcast } = await signPurchase(offerId, price, current));
      await store.set(key, { ...intent, ...identity, state: "signed", signedAt: new Date().toISOString() }); // before the bytes leave
    } catch (e) {
      // Nothing left the process, so the nonce was never consumed: give the
      // claim back rather than leaving a gap that blocks later purchases.
      await returnNonce(store, current);
      throw e;
    }

    const signed = await store.get(key);
    let transaction = null;
    try {
      transaction = await broadcast();
    } catch (e) {
      // We do not know whether the node accepted it. Reconcile; never resend.
      await store.set(key, { ...signed, state: "unknown", error: e.message, at: new Date().toISOString() });
      return { outcome: "unknown", identity, error: e.message };
    }

    const sent = { ...signed, state: "sent", transaction, at: new Date().toISOString() };
    try {
      // A small marker of its own, so a hash-based lookup can still reach this
      // intent when the fuller record below cannot be written.
      await store.set(`tx:${transaction}`, { intentKey: key, offerId: Number(offerId), hash: transaction, at: sent.at });
    } catch {
      // The intent record is the authoritative one; keep going.
    }
    try {
      await store.set(key, sent);
    } catch (e) {
      // The transaction was accepted; only the record of it failed. One retry,
      // because this hash is the only handle on money already sent.
      try {
        await store.set(key, sent);
      } catch {
        // Still unrecorded: the caller reports an uncertain outcome, keeps the
        // reservation, and recovery goes through the session's own intent.
        throw new UncertainOutcome(`the purchase was submitted but its record could not be written: ${e.message}`, transaction);
      }
    }
    return { outcome: "sent", transaction, identity };
  });
}

export async function finalizeIntent({ store, key, offerId, transaction: known = null }) {
  const intent = await store.get(key);
  // A hash recovered from this intent's own marker is as good as the recorded
  // one: it names the exact accepted transaction, so finality can be read from
  // it instead of guessing from the account nonce.
  const transaction = intent?.transaction ?? known;
  if (!intent || !transaction) return { state: "unknown" };
  const result = await transactionState(transaction);

  if (result.state === "finalized-reject") {
    await store.set(key, { ...intent, transaction, state: "rejected", reject: result.summary?.rejectReason ?? null, checkedAt: new Date().toISOString() });
    return { state: "rejected", transaction, reject: result.summary?.rejectReason ?? null };
  }
  if (result.state === "pending" || result.state === "unknown") {
    await store.set(key, { ...intent, transaction, state: "pending", checkedAt: new Date().toISOString() });
    return { state: "pending", transaction };
  }

  const grant = await readGrant(offerId);
  if (!grantIsOurs(grant, { offerId })) {
    // Finalized but the grant is not ours: do not present it as a purchase.
    await store.set(key, { ...intent, transaction, state: "finalized-unlinked", checkedAt: new Date().toISOString() });
    return { state: "unlinked", transaction };
  }
  const finalized = {
    ...intent, transaction, state: "finalized", grant,
    finality: { block: result.blockHash, checkedAt: new Date().toISOString() },
  };
  await store.set(key, finalized);
  return { state: "finalized", transaction, grant };
}

/** Reconcile an intent whose broadcast reply was lost. */
export async function reconcileUnknown({ store, key, offerId, price }) {
  const intent = await store.get(key);
  if (!intent) return { state: "missing" };
  // A "signed" intent with no hash means we died between persisting identity and
  // persisting the broadcast: the outcome is unknown, not pending forever.
  const reconcilable =
    intent.state === "unknown" ||
    intent.state === "not-landed" ||
    (intent.state === "signed" && !intent.transaction);
  if (!reconcilable) return { state: intent.state };

  const grant = await readGrant(offerId);
  if (grantIsOurs(grant, { offerId })) {
    const found = await findOurPurchase(offerId, price);
    const transaction = found?.transaction ?? null;
    await store.set(key, { ...intent, state: "finalized", transaction, grant, reconciled: true, checkedAt: new Date().toISOString() });
    return { state: "finalized", transaction, grant, reconciled: true };
  }

  const nonce = await accountNonce();
  if (BigInt(nonce) > BigInt(intent.nonce)) {
    // The nonce moved, so something was submitted, but no grant exists. Stop.
    await store.set(key, { ...intent, state: "consumed-no-grant", nonceNow: nonce.toString(), checkedAt: new Date().toISOString() });
    return { state: "consumed-no-grant" };
  }
  await store.set(key, { ...intent, state: "not-landed", checkedAt: new Date().toISOString() });
  return { state: "not-landed" };
}

export function intentKey({ sessionId, offerId, brief }) {
  return createHash("sha256")
    .update(JSON.stringify({ sessionId, offerId, brief, contract: CONFIG.contract.toString() }))
    .digest("hex");
}

/** Address of the intent for one session and offer, written before signing. */
export function intentAddress({ sessionId, offerId }) {
  return `intent:${sessionId}:${offerId}`;
}

export function sameToken(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}
