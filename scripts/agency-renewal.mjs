import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { parseCcd } from '../site/buyer.mjs';
import { PURCHASE_DEPLOYMENT } from '../site/deployments.mjs';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { checkRenewalPublisher, readRenewalRequest } from '../site/renewal-request.mjs';
import { ensure } from '../site/rights-scope.mjs';
import { MAX_FINISHED_JOB_BYTES, runFinishedMandate } from './exercise-finished-mandate.mjs';
import { createJournal } from './exercise-mandate.mjs';
import { RENEWAL_CUTOFF_LEAD_MS, renewalTimestamp, scheduleFinishedRenewal, verifyRenewalInputs } from './schedule-finished-renewal.mjs';

const reviewLifetime = 120_000;
const startGrace = 5 * 60_000;
const minimumPreflight = 120_000;
const suggestedApprovalTime = 60_000;
const minimumSuggestedApprovalTime = 30_000;
const maxSavedBytes = Math.ceil(MAX_RELEASE_FILE_BYTES / 3) * 4 + MAX_FINISHED_JOB_BYTES * 4;
const isTransaction = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const active = (status) => ['scheduled', 'running', 'signing', 'awaiting-settlement'].includes(status);
const unavailableProof = new Set(['CHAIN_UNAVAILABLE', 'RECOVERY_UNAVAILABLE', 'FINISHED_RELEASE_VERIFICATION_FAILED']);

async function leaseResource(key, firstPort, code, message) {
  const port = firstPort + createHash('sha256').update(key).digest().readUInt32BE() % 12_000;
  const socket = createServer((connection) => connection.destroy());
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen({ port, host: '127.0.0.1', exclusive: true }, resolve);
  }).catch(() => {
    throw Object.assign(new Error(message), { code });
  });
  return socket;
}

export function leaseDelegate(delegate) {
  // The OS releases the socket on crash. This reservation spans all checkouts and HTTP ports.
  return leaseResource(delegate, 17_000, 'DELEGATE_IN_USE',
    'The local delegate is already in use or its reserved port is occupied.');
}

export async function leaseStateDirectory(directory) {
  await ensurePrivateDirectory(directory);
  const { dev, ino } = await stat(directory, { bigint: true });
  return leaseResource(`${dev}:${ino}`, 29_000, 'RENEWAL_STATE_IN_USE',
    'The private operator directory is already in use or its reserved port is occupied.');
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const properties = await stat(directory);
  ensure(properties.isDirectory() && (properties.mode & 0o077) === 0 && properties.uid === process.getuid(),
    'RENEWAL_STATE_DIRECTORY', 'Choose a private operator state directory owned by this account.');
}

async function readPrivate(path, limit) {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const properties = await file.stat();
    ensure(properties.isFile() && properties.size <= limit && (properties.mode & 0o077) === 0 && properties.uid === process.getuid(),
      'RENEWAL_STATE_FILE', 'The saved operator state must be a bounded private file owned by this account.');
    const buffer = Buffer.alloc(properties.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    ensure(bytesRead === buffer.length && (await file.stat()).size === buffer.length,
      'RENEWAL_STATE_FILE', 'The saved operator state changed while it was being read.');
    return buffer.toString('utf8');
  } finally { await file.close(); }
}

export async function localOperatorToken(directory) {
  await ensurePrivateDirectory(directory);
  const path = join(directory, 'operator-token');
  const existing = await readPrivate(path, 43);
  if (existing !== undefined) {
    ensure(/^[A-Za-z0-9_-]{43}$/.test(existing), 'OPERATOR_TOKEN', 'The saved operator pairing token is invalid.');
    return existing;
  }
  const token = randomBytes(32).toString('base64url');
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(token); await handle.sync(); }
  finally { await handle.close(); }
  return token;
}

export function renewalStorage(directory) {
  const path = join(directory, 'renewal.json');
  return {
    async read() {
      await ensurePrivateDirectory(directory);
      const saved = await readPrivate(path, maxSavedBytes);
      return saved === undefined ? undefined : JSON.parse(saved);
    },
    async write(record) {
      await ensurePrivateDirectory(directory);
      const temporary = join(directory, `.renewal-${randomBytes(16).toString('hex')}.tmp`);
      try {
        const file = await open(temporary, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(record)); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, path);
        const folder = await open(directory, 'r');
        try { await folder.sync(); } finally { await folder.close(); }
      } finally { await unlink(temporary).catch(() => {}); }
    },
  };
}

function failure(error, message) {
  const code = /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : 'RENEWAL_OPERATOR_FAILED';
  return { status: 'blocked', code, message: error?.name === 'VerificationError' ? error.message : message };
}

function outcome(result) {
  const verified = result.releaseVerified === true && isTransaction(result.txHash);
  const detail = Object.fromEntries(['offerId', 'txHash', 'feeMicroCcd', 'paidMicroCcd', 'releaseVerified']
    .filter((key) => result[key] !== undefined).map((key) => [key, result[key]]));
  const code = result.releaseRefusal ?? result.reason;
  if (verified) return { ...detail, status: 'finalized', brandStatus: 'pending' };
  if (result.status === 'uncertain' && isTransaction(result.txHash)) {
    return { ...detail, status: 'awaiting-settlement', code, message: 'Cleared will check this transaction for finality.' };
  }
  if (isTransaction(result.txHash) && ['finalized', 'already_redeemed'].includes(result.status) && unavailableProof.has(code)) {
    return { ...detail, status: 'awaiting-settlement', code,
      message: 'The purchase finalized. Cleared will retry verification of the same grant.' };
  }
  return { ...detail, status: 'blocked', code: code ?? 'RENEWAL_NOT_COMPLETED',
    message: detail.txHash ? 'Review the known transaction and release evidence before taking further action.' : 'The delegate stopped before verifying a purchase.' };
}

export function createAgencyRenewal({ agency, delegate, signerPath, feeCeiling, store }, {
  now = Date.now, inspect = runFinishedMandate, schedule = scheduleFinishedRenewal,
  publisher = checkRenewalPublisher, validateSigner,
} = {}) {
  let record;
  let review;
  let state = { status: 'empty' };
  let pendingRead;
  let unavailable = false;
  let saving = false;
  let currentRun;
  const journal = createJournal(undefined, PURCHASE_DEPLOYMENT);
  const getInput = (saved) => ({ ...saved.input, brandRequest: new Blob([saved.input.brandRequest]),
    file: new Blob([Buffer.from(saved.input.fileBase64, 'base64')], { type: 'video/mp4' }) });

  async function saveResult(saved, result) {
    const { code, message, ...view } = saved.view;
    const updated = { ...saved, view: { ...view, ...result } };
    saving = true;
    try { await store.write(updated); state = updated.view; }
    catch {
      unavailable = true;
      state = { ...updated.view, code: 'RENEWAL_STATE_UNAVAILABLE',
        message: 'The outcome could not be saved. Keep the transaction reference and restore access to the private operator state.' };
    } finally { record = updated; saving = false; }
  }

  function launch(saved) {
    const input = getInput(saved);
    const run = { phase: 'cancellable', abort: new AbortController() };
    currentRun = run;
    void (async () => {
      let result;
      try {
        result = outcome(await schedule({ ...input, signerPath }, { now, publisher, run: inspect,
          signal: run.abort.signal,
          onDue() {
            if (currentRun === run && run.phase === 'cancellable') state = { ...saved.view, status: 'running' };
          },
          async commitSigning() {
            ensure(currentRun === run && run.phase === 'cancellable', 'RENEWAL_DISARMED',
              'This renewal was stopped before signing.');
            // Claim synchronously before writing. A restart only reconciles a claimed job.
            run.phase = 'signing';
            state = { ...saved.view, status: 'signing' };
            await store.write({ ...saved, view: state });
          },
          onJournaled({ txHash }) {
            if (currentRun === run && run.phase === 'signing') state = { ...state, txHash };
          },
        }));
      } catch (error) {
        result = failure(error, 'The scheduled renewal stopped. Review the mandate and publisher before authorizing another purchase.');
      }
      if (currentRun !== run || run.phase === 'disarming') return;
      if (!result.txHash && isTransaction(state.txHash)) {
        result = { ...result, status: 'awaiting-settlement', txHash: state.txHash,
          message: 'Cleared will check this transaction for finality.' };
      }
      await saveResult(saved, result);
      currentRun = undefined;
    })();
  }

  let startup;
  async function restore() {
    if (!store) return;
    try {
      let saved = await store.read();
      if (!saved) return;
      ensure(saved.agency === agency && saved.delegate === delegate && saved.input && saved.view &&
        ['scheduled', 'signing', 'awaiting-settlement', 'finalized', 'blocked', 'disarmed'].includes(saved.view.status),
      'RENEWAL_STATE_MISMATCH', 'The saved renewal is not paired with this agency and delegate.');
      ensure(parseCcd(saved.input.maxFee) <= feeCeiling,
        'FEE_CEILING_EXCEEDED', 'The saved renewal exceeds this operator’s configured fee ceiling.');
      if (saved.view.status === 'scheduled' && !saved.view.id) {
        // A job saved before the signing marker was introduced may already have a journal entry.
        const prior = await journal.read(saved.view.mandateId);
        const id = createHash('sha256').update(JSON.stringify(saved.view)).digest('hex').slice(0, 32);
        saved = { ...saved, view: { ...saved.view, id,
          ...(prior && { status: 'signing', txHash: prior.txHash }) } };
        await store.write(saved);
      }
      if (saved.view.status === 'signing') {
        const prior = await journal.read(saved.view.mandateId);
        if (prior) saved = { ...saved, view: { ...saved.view, txHash: prior.txHash } };
      }
      record = saved;
      state = record.view;
      if (state.status === 'scheduled') launch(record);
    } catch (error) {
      unavailable = true;
      state = failure(error, 'Restore access to the private renewal state before authorizing a purchase.');
    }
  }
  const initialize = () => startup ??= restore();

  function writable() {
    ensure(store && delegate && !unavailable, 'RENEWAL_OPERATOR_UNAVAILABLE', 'Start the paired agency operator to use scheduled renewals.');
    ensure(!saving && !active(state.status), 'RENEWAL_ACTIVE', 'This delegate already has a renewal in progress.');
    ensure(state.status !== 'finalized' || ['applied', 'expired', 'conflict'].includes(state.brandStatus),
      'BRAND_RECONCILIATION_PENDING', 'Wait for the brand to resolve the existing finalized grant.');
  }

  async function reviewRenewal(input) {
    writable();
    review = undefined;
    const { request, order, contractualCutoff, assetHash } = await verifyRenewalInputs(input);
    ensure(order.policy.expected.agent.principal === agency, 'AGENCY_MISMATCH', 'This order belongs to a different agency.');
    const cap = parseCcd(input.maxFee);
    ensure(cap > 0n && cap <= feeCeiling && cap <= order.maxRedemptionFeeMicroCcd,
      'FEE_CAP_OUTSIDE_QUOTE', 'Enter a fee limit within the order reserve and operator ceiling.');
    const requestedTime = input.scheduleAt === undefined ? undefined : renewalTimestamp(input.scheduleAt);
    const quote = await inspect({ ...input, deployment: PURCHASE_DEPLOYMENT.id }, { now });
    ensure(quote.status === 'ready', 'MANDATE_NOT_READY', 'Choose a funded mandate with one eligible, unsold offer.');
    ensure(quote.delegate === delegate, 'DELEGATE_MISMATCH', 'The funded mandate names a different delegate.');
    await validateSigner(signerPath, delegate);
    const release = await publisher(request, { scope: request.scope, assetHash });
    ensure(release.tx === null, 'BRAND_GRANT_ALREADY_APPLIED', 'The brand already reports an applied grant.');
    const cutoff = Math.min(renewalTimestamp(release.wallClockCutover), contractualCutoff);
    const signingLimit = Math.min(cutoff - RENEWAL_CUTOFF_LEAD_MS, renewalTimestamp(quote.expiresAt) - 15_000);
    const reviewedAt = now();
    const latestRun = Math.floor((signingLimit - minimumPreflight) / 1000) * 1000;
    const suggestedTime = Math.min(Math.ceil((reviewedAt + suggestedApprovalTime) / 1000) * 1000, latestRun);
    const scheduledAt = requestedTime ?? suggestedTime;
    ensure(requestedTime === undefined || requestedTime > reviewedAt, 'RENEWAL_TIME_PASSED',
      'Choose a future UTC run time or clear the time for a suggestion.');
    const canSuggest = suggestedTime - reviewedAt >= minimumSuggestedApprovalTime;
    ensure(scheduledAt <= latestRun && (requestedTime !== undefined || canSuggest), 'RENEWAL_PREFLIGHT_WINDOW_TOO_SHORT',
      canSuggest
        ? `Start by ${new Date(latestRun).toISOString()} to leave two minutes for preflight. Clear the time for a suggestion.`
        : 'Too little time remains to review and run this renewal safely. Check the mandate deadline and brand cutoff.');
    const latest = Math.min(scheduledAt + startGrace, signingLimit);
    const expiresAt = Math.min(reviewedAt + reviewLifetime, scheduledAt);
    const { creator, agreementRef, ...placement } = request.scope;
    const view = { mandateId: input.mandate, offerId: quote.offerId, placement,
      scheduleAt: new Date(scheduledAt).toISOString(), suggestedTime: requestedTime === undefined,
      preflightWindowMs: latest - scheduledAt, settlementWindowMs: cutoff - latest,
      latestStart: new Date(latest).toISOString(), releaseStatusUrl: new URL('status', request.releaseUrl).href,
      capMicroCcd: quote.capMicroCcd, quotedFeeMicroCcd: quote.maximumFeeAtQuoteMicroCcd, maxFeeMicroCcd: cap.toString() };
    review = { input: { ...input, scheduleAt: view.scheduleAt, latestStart: view.latestStart }, view,
      id: randomBytes(24).toString('base64url'), expiresAt };
    return { ...view, status: 'ready', reviewId: review.id, reviewExpiresAt: new Date(expiresAt).toISOString() };
  }

  async function arm(id) {
    writable();
    ensure(review && id === review.id && now() < review.expiresAt,
      'REVIEW_REQUIRED', 'Review the renewal again before arming it.');
    const { input: { file, brandRequest, ...input }, view } = review;
    review = undefined;
    const saved = { agency, delegate, view: { ...view, id, status: 'scheduled' }, input: { ...input,
      fileBase64: Buffer.from(await file.arrayBuffer()).toString('base64'), brandRequest: await brandRequest.text() } };
    ensure(now() < renewalTimestamp(input.scheduleAt), 'RENEWAL_TIME_PASSED', 'Choose a future UTC run time and review again.');
    saving = true;
    try {
      await store.write(saved);
      record = saved;
      state = saved.view;
    } finally { saving = false; }
    launch(saved);
    return state;
  }

  async function disarm(id) {
    ensure(!unavailable && record, 'RENEWAL_OPERATOR_UNAVAILABLE', 'Check the private operator state before disarming.');
    ensure(id === record.view.id, 'RENEWAL_JOB_MISMATCH', 'This renewal has changed. Refresh and check the currently armed job.');
    if (state.status === 'disarmed') return state;
    ensure(!saving, 'RENEWAL_OUTCOME_SAVING', 'The operator is saving this renewal’s outcome. Check its status again.');
    ensure(currentRun?.phase === 'cancellable' && ['scheduled', 'running'].includes(state.status),
      'RENEWAL_SIGNING_STARTED', 'This renewal can no longer be disarmed. Check its status for any transaction and outcome.');
    const run = currentRun;
    run.phase = 'disarming';
    run.abort.abort();
    saving = true;
    const stopped = { ...record, view: { ...record.view, status: 'disarmed' } };
    try {
      await store.write(stopped);
      record = stopped;
      state = stopped.view;
      return state;
    } catch {
      unavailable = true;
      state = { ...record.view, status: 'blocked', code: 'RENEWAL_DISARM_NOT_SAVED',
        message: 'Signing stopped on this operator. The disarm could not be saved. Restore the private state before restarting.' };
      ensure(false, state.code, state.message);
    } finally {
      currentRun = undefined;
      saving = false;
    }
  }

  async function refresh() {
    if (state.status === 'awaiting-settlement' || (state.status === 'signing' && !currentRun)) {
      const saved = record;
      try {
        const result = outcome(await inspect({ ...getInput(saved), deployment: PURCHASE_DEPLOYMENT.id }, { now }));
        if (!result.txHash) {
          if (state.txHash) return;
          result.message = 'The operator restarted while preparing payment. It will not sign again from this job. Review the mandate before arming another purchase.';
        }
        if (result.status === 'awaiting-settlement' && result.code === state.code && result.txHash === state.txHash &&
            result.releaseVerified === state.releaseVerified) return;
        await saveResult(saved, result);
      } catch { /* Keep the known hash until a read confirms an outcome. */ }
    }
    if (state.status !== 'finalized') return;
    const saved = record;
    try {
      const request = await readRenewalRequest(new Blob([saved.input.brandRequest]));
      const result = await publisher(request, { scope: request.scope, assetHash: request.assetHash, allowExpired: true });
      if (record !== saved) return;
      const brandStatus = result.tx === state.txHash ? 'applied' : result.tx ? 'conflict' :
        result.phase === 'expired' ? 'expired' : 'pending';
      state = { ...state, brandStatus, brandPhase: result.phase };
    } catch (error) {
      if (record !== saved) return;
      state = { ...state, brandStatus: error?.code === 'BRAND_RELEASE_MISMATCH' ? 'conflict' : 'unavailable' };
    }
  }

  async function status() {
    if (['awaiting-settlement', 'finalized'].includes(state.status) || (state.status === 'signing' && !currentRun)) {
      pendingRead ??= refresh().finally(() => { pendingRead = undefined; });
      await pendingRead;
    }
    return state;
  }

  return { initialize, review: reviewRenewal, arm, disarm, status, blocksSigning: () => unavailable || saving || active(state.status) };
}
