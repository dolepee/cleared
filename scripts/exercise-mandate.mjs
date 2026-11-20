import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AccountAddress, AccountTransactionType, BlockHash, ContractAddress, Energy, Parameter, ReceiveName,
  TransactionExpiry, buildBasicAccountSigner, convertEnergyToMicroCcd,
  getAccountTransactionHash, getEnergyCost, signTransaction,
} from '@concordium/web-sdk';
import { createBuyerActions, encodePurchaseCall, parseCcd } from '../site/buyer.mjs';
import { createReadClient, readMandate, readSnapshot, recoverMandateGrant, TESTNET_GENESIS } from '../site/chain.mjs';
import { DEFAULT_DEPLOYMENT, PURCHASE_DEPLOYMENT } from '../site/deployments.mjs';

const MAX_U64 = (1n << 64n) - 1n;
const HASH = /^[a-f0-9]{64}$/;
const keyDerPrefix = Buffer.from('302e020100300506032b657004220420', 'hex');
const repo = fileURLToPath(new URL('../', import.meta.url));
const defaultStateDir = fileURLToPath(new URL('../var/delegate/', import.meta.url));
const sleep = () => new Promise((resolve) => setTimeout(resolve, 2000));

export class RunnerError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function requireThat(condition, code) {
  if (!condition) throw new RunnerError(code);
}

function canonicalId(input) {
  requireThat(typeof input === 'string' && /^(0|[1-9]\d{0,19})$/.test(input) && BigInt(input) <= MAX_U64,
    'INVALID_MANDATE_ID');
  return input;
}

function publicError(error) {
  return typeof error?.code === 'string' && /^[A-Z_]{3,65}$/.test(error.code) ? error.code : 'AGENT_OPERATION_FAILED';
}

export function createJournal(directory = defaultStateDir) {
  const path = (id, after) => resolve(directory, `${DEFAULT_DEPLOYMENT.moduleRef}-${canonicalId(id)}${after ? `-after-${after}` : ''}.json`);
  async function readAttempt(id, after) {
    let raw;
    try { raw = await readFile(path(id, after), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw new RunnerError('JOURNAL_UNAVAILABLE'); }
    let record;
    try { record = JSON.parse(raw); }
    catch { throw new RunnerError('INVALID_JOURNAL'); }
    requireThat(record?.network === 'testnet' && record.moduleRef === DEFAULT_DEPLOYMENT.moduleRef &&
      record.mandateId === id && HASH.test(record.txHash) && canonicalId(record.offerId) === record.offerId &&
      record.previousTxHash === after && record.txHash !== after && typeof record.expiresAt === 'string' &&
      Number.isFinite(Date.parse(record.expiresAt)), 'INVALID_JOURNAL');
    return record;
  }

  async function read(id) {
    let latest = null;
    const hashes = new Set();
    for (let record = await readAttempt(id); record; record = await readAttempt(id, latest.txHash)) {
      requireThat(!hashes.has(record.txHash), 'INVALID_JOURNAL');
      hashes.add(record.txHash);
      latest = record;
    }
    return latest;
  }

  async function begin(record) {
    await mkdir(directory, { mode: 0o700, recursive: true });
    const temporary = resolve(directory, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(`${JSON.stringify(record)}\n`);
        await handle.sync();
      } finally { await handle.close(); }
      try { await link(temporary, path(record.mandateId, record.previousTxHash)); }
      catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
      const stateDirectory = await open(directory, 'r');
      try { await stateDirectory.sync(); }
      finally { await stateDirectory.close(); }
      return true;
    } finally { await unlink(temporary).catch(() => {}); }
  }
  return { read, begin };
}

async function signerFromFile(path, signerAddress) {
  requireThat(typeof path === 'string' && path.length > 0, 'SIGNER_REQUIRED');
  let file;
  let data;
  try {
    const actual = await realpath(path);
    const inside = relative(repo, actual);
    requireThat(inside === '..' || inside.startsWith('../') || isAbsolute(inside), 'SIGNER_MUST_BE_OUTSIDE_REPO');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    requireThat(stat.isFile() && (stat.mode & 0o077) === 0 && stat.size <= 2048 &&
      (!process.getuid || stat.uid === process.getuid()), 'SIGNER_FILE_MUST_BE_PRIVATE');
    data = JSON.parse(await file.readFile('utf8'));
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError('SIGNER_FILE_UNAVAILABLE');
  } finally { if (file) await file.close(); }
  requireThat(data?.network === 'testnet' && data.address === signerAddress && typeof data.signingKey === 'string' &&
    /^[a-f0-9]{64}$/i.test(data.signingKey), 'SIGNER_MISMATCH');
  const privateKey = createPrivateKey({ key: Buffer.concat([keyDerPrefix, Buffer.from(data.signingKey, 'hex')]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  return { signer: buildBasicAccountSigner(data.signingKey), publicKey };
}

function chainOperations(client) {
  const buyer = createBuyerActions(client, DEFAULT_DEPLOYMENT);
  return {
    ...buyer,
    async read(id) {
      const snapshot = await readSnapshot({ client, deployment: DEFAULT_DEPLOYMENT.id });
      const record = await readMandate(id, { client, block: snapshot.block, deployment: DEFAULT_DEPLOYMENT.id });
      return { record, snapshot };
    },
    recoverGrant: (record, snapshot) => recoverMandateGrant(record, { client, snapshot }),
    async selectedChain() {
      return BlockHash.toHexString((await client.getConsensusStatus()).genesisBlock);
    },
  };
}

class Planned extends Error {
  constructor(offerId) { super('Planned without a signer'); this.offerId = offerId; }
}

function walletRequest(mandateId, agent, address, type, payload, params) {
  requireThat(address === agent && type === AccountTransactionType.Update &&
    ContractAddress.equals(payload.address, DEFAULT_DEPLOYMENT.contract) &&
    ReceiveName.toString(payload.receiveName) === 'cleared.redeem' && payload.amount.microCcdAmount === 0n &&
    Array.isArray(params) && params.length === 2 && String(params[0]) === mandateId, 'UNEXPECTED_WRITE_REQUEST');
  return canonicalId(String(params[1]));
}

async function transaction({ client, account, mandate, payload, params, signerPath, maxFeeMicroCcd, now }) {
  const sender = AccountAddress.fromBase58(account);
  const { block } = await readSnapshot({ client, deployment: DEFAULT_DEPLOYMENT.id });
  const message = Parameter.fromHexString(encodePurchaseCall('redeem', params));
  const [simulation, rates] = await Promise.all([
    client.invokeContract({
      invoker: sender,
      contract: payload.address,
      method: payload.receiveName,
      parameter: message,
      amount: payload.amount,
    }, block),
    client.getBlockChainParameters(block),
  ]).catch(() => { throw new RunnerError('FEE_PREFLIGHT_UNAVAILABLE'); });
  requireThat(simulation?.tag !== 'failure', 'REDEEM_SIMULATION_REJECTED');
  const usedEnergy = simulation?.usedEnergy?.value;
  const blockLimit = rates?.blockEnergyLimit?.value;
  requireThat(simulation?.tag === 'success' && typeof usedEnergy === 'bigint' && usedEnergy > 0n &&
    typeof blockLimit === 'bigint' && blockLimit <= MAX_U64 && usedEnergy <= blockLimit, 'INVALID_FEE_PREFLIGHT');
  // Leave twenty percent headroom for state changes between the finalized
  // snapshot and execution. The SDK adds payload and one-signature overhead.
  const executionLimit = usedEnergy + (usedEnergy + 4n) / 5n;
  requireThat(executionLimit <= blockLimit, 'BLOCK_ENERGY_LIMIT_EXCEEDED');
  const redemption = { ...payload, message, maxContractExecutionEnergy: Energy.create(executionLimit) };
  const energy = getEnergyCost(AccountTransactionType.Update, redemption);
  requireThat(energy.value <= blockLimit, 'BLOCK_ENERGY_LIMIT_EXCEEDED');
  const feeQuote = convertEnergyToMicroCcd(energy, rates).microCcdAmount;
  requireThat(feeQuote <= maxFeeMicroCcd, 'NETWORK_FEE_BUDGET_EXCEEDED');

  const [key, accountInfo, nonce] = await Promise.all([
    signerFromFile(signerPath, account),
    client.getAccountInfo(sender, block),
    client.getNextAccountNonce(sender),
  ]);
  const credential = accountInfo.accountCredentials?.[0]?.value?.contents?.credentialPublicKeys;
  requireThat(AccountAddress.equals(sender, accountInfo.accountAddress) && accountInfo.accountThreshold === 1 &&
    credential?.threshold === 1 && credential.keys?.[0]?.verifyKey?.toLowerCase() === key.publicKey, 'SIGNER_KEY_MISMATCH');
  requireThat(nonce.allFinal, 'DELEGATE_NONCE_NOT_FINAL');
  const expiresAt = new Date(Math.floor(Math.min(now() + 120_000, Number(mandate.redeemBy)) / 1000) * 1000);
  requireThat(+expiresAt > now() + 5000, 'MANDATE_DEADLINE_TOO_CLOSE');
  const tx = {
    header: { sender, nonce: nonce.nonce, expiry: TransactionExpiry.fromDate(expiresAt) },
    type: AccountTransactionType.Update,
    payload: redemption,
  };
  const signature = await signTransaction(tx, key.signer);
  return {
    tx, signature, hash: getAccountTransactionHash(tx, signature), expiresAt: expiresAt.toISOString(),
    maximumFeeAtQuoteMicroCcd: String(feeQuote),
  };
}

async function reconcile(record, ops, wait, attempts) {
  const { txHash, offerId, mandateId, expiresAt } = record;
  const outcome = { mandateId, offerId, txHash, expiresAt, maximumFeeAtQuoteMicroCcd: record.maximumFeeAtQuoteMicroCcd };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const result = await ops.checkTransaction({ txHash, entrypoint: 'redeem' });
      if (result.status === 'rejected') return { ...outcome, status: 'rejected', reason: result.reason };
      if (result.status === 'finalized') {
        requireThat(result.parameter === encodePurchaseCall('redeem', [BigInt(mandateId), BigInt(offerId)]), 'REDEMPTION_TRACE_MISMATCH');
        return { ...outcome, status: 'finalized', blockHash: result.blockHash,
          releasePath: `/workspace/?view=release&tx=${txHash}` };
      }
    } catch (error) {
      return { ...outcome, status: 'uncertain', reason: publicError(error) };
    }
    if (attempt + 1 < attempts) await wait();
  }
  return { ...outcome, status: 'uncertain', reason: 'FINALITY_NOT_CONFIRMED' };
}

export async function runMandate({ mandate: id, execute = false, retry = false, signerPath, maxFee, offerIds }, {
  client = createReadClient(), ops = chainOperations(client), journal = createJournal(), prepare = transaction,
  now = Date.now, wait = sleep, finalityChecks = 15, executionEnabled = PURCHASE_DEPLOYMENT?.purchaseIndex === true,
} = {}) {
  const mandateId = canonicalId(id);
  requireThat(DEFAULT_DEPLOYMENT.buyerAuthority, 'BUYER_AUTHORITY_DEPLOYMENT_REQUIRED');
  requireThat(!retry || execute, 'RETRY_REQUIRES_EXECUTION');
  const prior = await journal.read(mandateId);
  if (!prior) requireThat(!retry, 'NO_PRIOR_ATTEMPT');
  const outcome = prior && await reconcile(prior, ops, wait, 1);
  const pastExpiry = outcome?.reason === 'FINALITY_NOT_CONFIRMED' && now() > Date.parse(prior.expiresAt);
  if (outcome && outcome.status !== 'rejected' && !pastExpiry) return outcome;

  requireThat(await ops.selectedChain() === TESTNET_GENESIS, 'WRONG_NETWORK');
  const { record, snapshot } = await ops.read(mandateId);
  requireThat(record, 'MANDATE_NOT_FOUND');
  if (record.redeemedOffer !== null) {
    const grant = await ops.recoverGrant(record, snapshot);
    return { status: 'already_redeemed', mandateId, offerId: grant.offerId, txHash: grant.tx, blockHash: grant.blockHash,
      releasePath: `/workspace/?view=release&tx=${grant.tx}` };
  }
  if (record.refunded) return { status: 'returned', mandateId };
  if (outcome) {
    if (pastExpiry && snapshot.blockTimeMs <= Date.parse(prior.expiresAt)) return outcome;
    const retryAvailable = Number(record.redeemBy) > Math.max(now(), snapshot.blockTimeMs);
    if (!retry || !retryAvailable) return { ...outcome, status: pastExpiry ? 'expired' : 'rejected',
      reason: pastExpiry ? 'SIGNED_ATTEMPT_EXPIRED' : outcome.reason, retryAvailable };
  }

  const wallet = {
    getSelectedChain: () => ops.selectedChain(),
    requestAccounts: async () => [record.agent],
    async sendTransaction(address, type, payload, params) {
      const offerId = walletRequest(mandateId, record.agent, address, type, payload, params);
      if (!execute) throw new Planned(offerId);
      requireThat(executionEnabled, 'CAMPAIGN_PURCHASE_GUARD_REQUIRED');
      requireThat(maxFee !== undefined, 'NETWORK_FEE_BUDGET_REQUIRED');
      const maxFeeMicroCcd = parseCcd(maxFee);
      requireThat(maxFeeMicroCcd > 0n, 'NETWORK_FEE_BUDGET_REQUIRED');
      const signed = await prepare({ client, account: address, mandate: record, payload, params, signerPath, maxFeeMicroCcd, now });
      requireThat(HASH.test(signed.hash) && signed.hash !== prior?.txHash, 'INVALID_SIGNED_TRANSACTION');
      const submission = {
        network: 'testnet', moduleRef: DEFAULT_DEPLOYMENT.moduleRef, mandateId, offerId,
        txHash: signed.hash, expiresAt: signed.expiresAt,
        ...(prior && { previousTxHash: prior.txHash }),
        maximumFeeAtQuoteMicroCcd: signed.maximumFeeAtQuoteMicroCcd,
      };
      // Claim before broadcasting so a second process or timeout can only
      // check the known hash. Never store the key, signature or signed payload.
      if (!await journal.begin(submission)) return (await journal.read(mandateId)).txHash;
      try { await client.sendAccountTransaction(signed.tx, signed.signature); }
      catch { /* Signed hash stays in the journal. Do not re-submit. */ }
      return submission.txHash;
    },
  };
  try {
    await ops.redeem({ wallet, account: record.agent, mandateId, offerIds });
  } catch (error) {
    if (error instanceof Planned) return {
      status: 'ready', mandateId, offerId: error.offerId, delegate: record.agent, capMicroCcd: record.maxPrice,
      expiresAt: new Date(Number(record.redeemBy)).toISOString(),
    };
    throw error;
  }
  const submission = await journal.read(mandateId);
  requireThat(submission, 'SUBMISSION_JOURNAL_MISSING');
  return reconcile(submission, ops, wait, finalityChecks);
}

const help = 'Usage: node scripts/exercise-mandate.mjs --mandate <ID> [--offer-id <ID> ...] [--execute --signer <private JSON path> --max-fee-ccd <test CCD> [--retry]]';

async function main() {
  const { values } = parseArgs({ options: {
    mandate: { type: 'string' }, execute: { type: 'boolean' }, signer: { type: 'string' },
    'offer-id': { type: 'string', multiple: true }, retry: { type: 'boolean' },
    'max-fee-ccd': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log(help); return; }
  requireThat(!values.signer || values.execute, 'SIGNER_ONLY_FOR_EXECUTION');
  if (values.execute) requireThat(values.signer, 'SIGNER_REQUIRED');
  const outcome = await runMandate({ mandate: values.mandate, execute: values.execute, signerPath: values.signer,
    maxFee: values['max-fee-ccd'], retry: values.retry, offerIds: values['offer-id'] });
  console.log(JSON.stringify(outcome));
  if (outcome.status === 'uncertain') process.exitCode = 2;
  if (outcome.status === 'rejected' || outcome.status === 'expired') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(JSON.stringify({ status: 'blocked', reason: publicError(error) }));
    process.exitCode = 1;
  });
}
