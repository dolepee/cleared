import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { BlockHash } from '@concordium/web-sdk';
import { parseCcd } from '../site/buyer.mjs';
import { createReadClient, readMandate } from '../site/chain.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { verifyFinishedExtension } from '../site/existing-rights.mjs';
import { checkFinishedPurchase } from '../site/finished-purchase.mjs';
import { verifyAgentCardAuthority, verifyFinishedReleaseAuthority } from '../site/finished-release-authority.mjs';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { verifyEvidence } from '../site/release-evidence.mjs';
import { ensure, plainObject } from '../site/rights-scope.mjs';
import { runMandate } from './exercise-mandate.mjs';

export const MAX_FINISHED_JOB_BYTES = 384 * 1024;
const maxCardBytes = 64 * 1024;
const maxCcd = (1n << 64n) - 1n;
const uint64 = /^(0|[1-9]\d{0,19})$/;
const sha256 = /^[0-9a-f]{64}$/;

export async function loadBoundedFile(path, limit) {
  ensure(typeof path === 'string' && path.length > 0, 'INVALID_INPUT', 'Provide the required local file path.');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    ensure(stat.isFile() && stat.size > 0 && stat.size <= limit, 'INVALID_INPUT', 'Provide a regular file within the size limit.');
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes, { length: bytes.length, position: 0 });
    ensure(bytesRead === bytes.length && (await file.stat()).size === stat.size, 'FILE_CHANGED', 'The supplied file changed while reading.');
    return bytes;
  } finally { await file.close(); }
}

export function readFinishedPurchaseJob(value) {
  const { format, policy, authorization, cardBase64, maxRedemptionFeeMicroCcd } = value ?? {};
  ensure(plainObject(value) && format === 'cleared.finished-purchase/1' && policy?.mode === 'finished-file' &&
    policy.evidence === 'paid' && plainObject(policy.placement) && plainObject(policy.expected) &&
    typeof policy.expected.termsDigest === 'string' && sha256.test(policy.expected.termsDigest) && plainObject(policy.expected.agent) &&
    plainObject(authorization) && typeof cardBase64 === 'string' && cardBase64.length <= Math.ceil(maxCardBytes / 3) * 4,
  'INVALID_FINISHED_JOB', 'Use a finished-ad purchase job with the brand’s paid policy, signed extension and pinned Agent Card.');
  ensure(typeof maxRedemptionFeeMicroCcd === 'string' && uint64.test(maxRedemptionFeeMicroCcd) &&
    BigInt(maxRedemptionFeeMicroCcd) > 0n && BigInt(maxRedemptionFeeMicroCcd) <= maxCcd,
  'INVALID_FINISHED_JOB', 'The finished-ad job must include a positive redemption fee budget.');
  const card = Buffer.from(cardBase64, 'base64');
  ensure(card.length > 0 && card.length <= maxCardBytes && card.toString('base64') === cardBase64,
    'INVALID_FINISHED_JOB', 'Use the original Agent Card bytes from the reviewed purchase.');
  return { policy, authorization: new Blob([JSON.stringify(authorization)], { type: 'application/json' }),
    card: new Blob([card], { type: 'application/json' }), maxRedemptionFeeMicroCcd: BigInt(maxRedemptionFeeMicroCcd) };
}

function toCcd(amount) {
  return `${amount / 1_000_000n}.${String(amount % 1_000_000n).padStart(6, '0')}`;
}

export async function runFinishedMandate({ job, file, mandate, deployment, execute = false, signerPath, maxFee, retry }, {
  client = createReadClient(), now = Date.now, beforeSign, checkRelease = checkFinishedRelease, ...runner
} = {}) {
  const { policy, authorization, card, maxRedemptionFeeMicroCcd } = readFinishedPurchaseJob(job);
  const { placement, expected } = policy;
  ensure(!execute || typeof signerPath === 'string' && maxFee !== undefined, 'FINISHED_SIGNER_AND_FEE_LIMIT_REQUIRED',
    'Supply your local signer and maximum redemption fee to execute this finished-ad purchase.');
  const configuredBudget = maxFee === undefined ? maxRedemptionFeeMicroCcd : parseCcd(maxFee);
  const feeBudget = configuredBudget < maxRedemptionFeeMicroCcd ? configuredBudget : maxRedemptionFeeMicroCcd;
  ensure(feeBudget > 0n, 'NETWORK_FEE_BUDGET_REQUIRED', 'Approve a positive network fee limit.');
  const outcome = await runMandate({ mandate, deployment, execute, quoteFee: !execute, signerPath, maxFee: toCcd(feeBudget), retry }, {
    ...runner, client, now,
    async checkRedemption({ block, deployment: selected, feeQuote }) {
      ensure(feeQuote <= feeBudget, 'NETWORK_FEE_BUDGET_EXCEEDED', 'The redemption fee exceeds the approved reserve.');
      const record = await readMandate(mandate, { client, block, deployment: selected.id });
      ensure(record && record.redeemedOffer === null && !record.refunded && typeof record.buyerWalletNonce === 'string',
        'MANDATE_CLOSED', 'Use an open agency mandate with registered delegate authority.');
      const blockHash = BlockHash.toHexString(block);
      await checkFinishedPurchase({ file, authorization, placement, expected, terms: record.terms, redeemBy: record.redeemBy },
        { client, now, block: blockHash });
      await verifyAgentCardAuthority({ blockHash, principal: record.principal, delegate: record.agent,
        buyerTokenId: record.buyerTokenId, buyerWalletNonce: record.buyerWalletNonce, card, expected: expected.agent }, { client });
      if (execute) return beforeSign?.();
    },
  });
  if (!['finalized', 'already_redeemed'].includes(outcome.status)) return outcome;
  try {
    const result = await checkRelease({ file, tx: outcome.txHash, authorization, card, config: policy }, {
      mode: 'historical', verify: (input, options) => verifyEvidence(input, { ...options, client }),
      verifyAuthorization: (input, options) => verifyFinishedExtension(input, { ...options, client }),
      verifyAuthority: (input) => verifyFinishedReleaseAuthority(input, { client }),
    });
    return { ...outcome, releaseVerified: true, outputSha256: result.outputSha256, placement: result.placement,
      paidMicroCcd: result.purchases[0].paidMicroCcd };
  } catch (error) {
    return { ...outcome, releaseVerified: false, releaseRefusal: error?.code ?? 'FINISHED_RELEASE_VERIFICATION_FAILED' };
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    job: { type: 'string' }, file: { type: 'string' }, mandate: { type: 'string' }, deployment: { type: 'string' },
    execute: { type: 'boolean' }, retry: { type: 'boolean' }, signer: { type: 'string' }, 'max-fee-ccd': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/exercise-finished-mandate.mjs --job <reviewed JSON> --file <MP4> --mandate <ID> --deployment <trusted ID> [--execute --signer <private JSON path> --max-fee-ccd <test CCD> [--retry]]');
    return;
  }
  ensure(!values.signer || values.execute, 'SIGNER_ONLY_FOR_EXECUTION', 'Supply a signer only when executing.');
  const job = JSON.parse(await loadBoundedFile(values.job, MAX_FINISHED_JOB_BYTES));
  const file = new Blob([await loadBoundedFile(values.file, MAX_RELEASE_FILE_BYTES)], { type: 'video/mp4' });
  const outcome = await runFinishedMandate({ job, file, mandate: values.mandate, deployment: values.deployment,
    execute: values.execute, signerPath: values.signer, maxFee: values['max-fee-ccd'], retry: values.retry });
  console.log(JSON.stringify(outcome));
  if (outcome.status === 'uncertain') process.exitCode = 2;
  if (outcome.releaseVerified === false || ['returned', 'rejected', 'expired'].includes(outcome.status)) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(JSON.stringify({ status: 'blocked', reason: error?.code ?? 'INVALID_FINISHED_JOB' }));
    process.exitCode = 1;
  });
}
