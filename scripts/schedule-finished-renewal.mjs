import { isDeepStrictEqual, parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCcd, sha256Hex } from '../site/buyer.mjs';
import { PURCHASE_DEPLOYMENT } from '../site/deployments.mjs';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { checkRenewalPublisher, readRenewalRequest } from '../site/renewal-request.mjs';
import { ensure, utcDay } from '../site/rights-scope.mjs';
import { loadBoundedFile, MAX_FINISHED_JOB_BYTES, readFinishedPurchaseJob, runFinishedMandate } from './exercise-finished-mandate.mjs';

const maxMandate = (1n << 64n) - 1n;
// Budget time for Testnet finality and the brand's near-cutoff reconciliation.
export const RENEWAL_CUTOFF_LEAD_MS = 120_000;
const brandReconcileReserveMs = 60_000;
const readRetryMs = 5_000;
const transientReadErrors = new Set(['CHAIN_UNAVAILABLE', 'FEE_PREFLIGHT_UNAVAILABLE', 'BRAND_PUBLISHER_UNAVAILABLE']);

export function renewalTimestamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  ensure(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(\d{2}:\d{2}:\d{2})Z$/, '$1.000Z'),
    'INVALID_RENEWAL_TIME', 'Use an exact UTC date and time ending in Z.');
  return ms;
}

export async function verifyRenewalInputs({ job, brandRequest, file, mandate }) {
  ensure(typeof mandate === 'string' && /^(0|[1-9]\d{0,19})$/.test(mandate) && BigInt(mandate) <= maxMandate,
    'INVALID_MANDATE_ID', 'Arm exactly one funded mandate by its Testnet ID.');
  const order = readFinishedPurchaseJob(job);
  const request = await readRenewalRequest(brandRequest);
  const contractualCutoff = Number(utcDay(request.scope.start));
  ensure(isDeepStrictEqual(job.policy, request.policy) && isDeepStrictEqual(job.authorization, request.authorization) &&
    await sha256Hex(await order.card.arrayBuffer()) === request.policy.expected.agent.cardSha256,
  'BRAND_ORDER_MISMATCH', 'Use the purchase order made from this exact brand renewal request.');
  ensure(file instanceof Blob && file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES,
    'MISSING_RELEASE_FILE', 'Choose the brand’s exact finished MP4.');
  const assetHash = await sha256Hex(await file.arrayBuffer());
  ensure(assetHash === request.assetHash, 'FILE_MISMATCH', 'Choose the brand’s exact finished MP4.');
  return { request, assetHash, contractualCutoff, order };
}

export async function scheduleFinishedRenewal({ job, brandRequest, file, mandate, scheduleAt, latestStart, signerPath, maxFee }, {
  now = Date.now, wait = sleep, run = runFinishedMandate, publisher = checkRenewalPublisher, onArmed = () => {}, onDue = () => {},
  signal, commitSigning, onJournaled,
} = {}) {
  ensure(typeof signerPath === 'string' && signerPath.length > 0 && typeof maxFee === 'string' && parseCcd(maxFee) > 0n,
    'FINISHED_SIGNER_AND_FEE_LIMIT_REQUIRED', 'Supply the local delegate signer and the maximum redemption fee.');
  const executeAt = renewalTimestamp(scheduleAt);
  const latest = renewalTimestamp(latestStart);
  const { request, assetHash, contractualCutoff } = await verifyRenewalInputs({ job, brandRequest, file, mandate });
  ensure(executeAt < latest && latest <= contractualCutoff,
    'INVALID_RENEWAL_TIME', 'The execution window must end by the original campaign cutoff.');

  onArmed({ status: 'scheduled', mandateId: mandate, scheduleAt, latestStart, releaseUrl: request.releaseUrl });
  signal?.throwIfAborted();
  let remaining = executeAt - now();
  while (remaining > 0) {
    await wait(Math.min(remaining, 30_000), undefined, { signal });
    signal?.throwIfAborted();
    remaining = executeAt - now();
  }
  onDue();

  const input = { job, file, mandate, deployment: PURCHASE_DEPLOYMENT.id, maxFee };
  let signingLimit = latest;
  function checkSigningTime() {
    signal?.throwIfAborted();
    ensure(now() < signingLimit, 'RENEWAL_START_WINDOW_CLOSED', 'The armed purchase window has ended. Review an earlier time.');
  }

  async function authorize(quote) {
    checkSigningTime();
    const release = await publisher(request, { scope: request.scope, assetHash });
    signal?.throwIfAborted();
    ensure(release.tx === null, 'BRAND_GRANT_ALREADY_APPLIED', 'The brand already reports a grant. No purchase was attempted.');
    const cutoff = Math.min(renewalTimestamp(release.wallClockCutover), contractualCutoff);
    const mandateExpiry = renewalTimestamp(quote.expiresAt);
    const checkedAt = now();
    ensure(checkedAt >= executeAt && checkedAt < latest && checkedAt < mandateExpiry && checkedAt + RENEWAL_CUTOFF_LEAD_MS <= cutoff,
      'RENEWAL_DEADLINE_TOO_CLOSE', 'The mandate or brand cutoff leaves too little time to start a renewal.');
    signingLimit = Math.min(latest, cutoff - RENEWAL_CUTOFF_LEAD_MS, mandateExpiry);
    return cutoff - brandReconcileReserveMs;
  }

  let quote;
  for (;;) {
    try {
      // Recovery remains available after a closed or unavailable brand slot.
      quote = await run(input, { now });
      if (quote.status !== 'ready') return quote;
      await authorize(quote);
      break;
    } catch (error) {
      if (!transientReadErrors.has(error?.code) || now() + readRetryMs >= latest) throw error;
      await wait(readRetryMs, undefined, { signal });
    }
  }

  signal?.throwIfAborted();
  return run({ ...input, execute: true, signerPath }, {
    now, beforeSign: () => authorize(quote), onJournaled,
    async commitSigning() {
      checkSigningTime();
      await commitSigning?.();
      checkSigningTime();
    },
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    arm: { type: 'boolean' }, job: { type: 'string' }, 'brand-request': { type: 'string' }, file: { type: 'string' },
    mandate: { type: 'string' }, 'schedule-at': { type: 'string' }, 'latest-start': { type: 'string' }, signer: { type: 'string' },
    'max-fee-ccd': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/schedule-finished-renewal.mjs --arm --job <order.json> --brand-request <request.json> --file <MP4> --mandate <funded ID> --schedule-at <UTC time> --latest-start <UTC time> --signer <private Testnet JSON> --max-fee-ccd <test CCD>');
    return;
  }
  ensure(values.arm, 'RENEWAL_NOT_ARMED', 'Use --arm to schedule this funded Testnet purchase.');
  const [job, brandRequest, file] = await Promise.all([
    loadBoundedFile(values.job, MAX_FINISHED_JOB_BYTES),
    loadBoundedFile(values['brand-request'], MAX_FINISHED_JOB_BYTES),
    loadBoundedFile(values.file, MAX_RELEASE_FILE_BYTES),
  ]);
  const outcome = await scheduleFinishedRenewal({ job: JSON.parse(job), brandRequest: new Blob([brandRequest]),
    file: new Blob([file], { type: 'video/mp4' }), mandate: values.mandate, scheduleAt: values['schedule-at'],
    latestStart: values['latest-start'], signerPath: values.signer, maxFee: values['max-fee-ccd'],
  }, { onArmed: (state) => console.log(JSON.stringify(state)) });
  console.log(JSON.stringify(outcome));
  if (outcome.status === 'uncertain') process.exitCode = 2;
  else if (!outcome.releaseVerified) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(JSON.stringify({ status: 'blocked', reason: error?.code ?? 'INVALID_FINISHED_RENEWAL' }));
    process.exitCode = 1;
  });
}
