import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseCcd } from '../site/buyer.mjs';
import { BINDING_REQUEST_BYTES } from '../site/registry-binding.mjs';
import { packageCompositionHandoff } from '../site/release-package.mjs';
import {
  checkRevisionWorkOrder, jobFromRevisionWorkOrder, MAX_WORK_ORDER_BYTES, readRevisionWorkOrder, revisionAgencyAccount,
} from '../site/revision-work-order.mjs';
import { ensure, VerificationError } from '../site/rights-scope.mjs';
import { checkDelegateSigner, readDelegateSignerAddress, signRegistryBindingRequest } from './exercise-mandate.mjs';
import { planRevision } from './revision-agent-plan.mjs';
import { preflightRevisionSettlement, revisionApproval, revisionFeeQuotes, settleRevision } from './revision-agent-execute.mjs';

const sourceLimit = 64 * 1024 * 1024;
const uploadLimit = sourceLimit + MAX_WORK_ORDER_BYTES + 64 * 1024;
const reviewLifetime = 120_000;
const hash = /^[a-f0-9]{64}$/;
const assets = new Map([
  ['/agent/', ['./agency-operator/index.html', 'text/html']],
  ['/agent/app.js', ['./agency-operator/app.js', 'text/javascript']],
  ['/agent/style.css', ['./brand-operator/style.css', 'text/css']],
]);

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readBindingUpload(request) {
  const contentType = request.headers['content-type'] ?? '';
  const size = Number(request.headers['content-length']);
  const message = 'Choose a Cleared registry binding request JSON no larger than 4 KiB.';
  ensure(Number.isSafeInteger(size) && size > 0 && size <= BINDING_REQUEST_BYTES && /^application\/json(?:\s*;|$)/i.test(contentType),
    'INVALID_BINDING_UPLOAD', message);
  const chunks = [];
  let received = 0;
  for await (const chunk of request) {
    received += chunk.length;
    ensure(received <= size, 'INVALID_BINDING_UPLOAD', message);
    chunks.push(chunk);
  }
  ensure(received === size, 'INVALID_BINDING_UPLOAD', message);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new VerificationError('INVALID_BINDING_UPLOAD', message); }
}

async function readWork(request) {
  const contentType = request.headers['content-type'] ?? '';
  const size = Number(request.headers['content-length']);
  ensure(Number.isSafeInteger(size) && size > 0 && size <= uploadLimit && /^multipart\/form-data\s*;/i.test(contentType),
    'INVALID_UPLOAD', 'Choose the work order and originals totaling at most 64 MiB.');
  const chunks = [];
  let received = 0;
  for await (const chunk of request) {
    received += chunk.length;
    ensure(received <= size, 'INVALID_UPLOAD', 'The upload exceeded its declared size.');
    chunks.push(chunk);
  }
  ensure(received === size, 'INVALID_UPLOAD', 'The upload did not finish. Choose the files again.');
  let fields;
  try { fields = await new Response(new Blob(chunks), { headers: { 'Content-Type': contentType } }).formData(); }
  catch { throw new VerificationError('INVALID_UPLOAD', 'The submitted files could not be read.'); }
  const files = new Map();
  for (const [field, file] of fields) {
    ensure(['order', 'video', 'audio'].includes(field) && !files.has(field) && file instanceof Blob && file.size > 0,
      'INVALID_UPLOAD', 'Choose one work order, one original picture and one original soundtrack.');
    files.set(field, file);
  }
  ensure(files.size === 3 && files.get('order').size <= MAX_WORK_ORDER_BYTES &&
    files.get('video').size + files.get('audio').size <= sourceLimit,
  'INVALID_UPLOAD', 'Choose the work order and both originals within the file size limits.');
  let workOrder;
  try { workOrder = JSON.parse(await files.get('order').text()); }
  catch { throw new VerificationError('INVALID_WORK_ORDER', 'Choose the JSON work order exported by the producer.'); }
  return jobFromRevisionWorkOrder(readRevisionWorkOrder(workOrder), files.get('video'), files.get('audio'));
}

function reviewDetails(choice, agency) {
  const { request, quote } = choice;
  return { agency, placement: request.placement, outputSha256: request.packet.recipe.outputSha256,
    remainingMicroCcd: quote.remainingMicroCcd, totalMicroCcd: quote.totalMicroCcd, purchases: quote.paidPurchases };
}

function knownSettlementReceipts(detail, choice, result) {
  const purchases = new Map(detail.purchases.map((receipt) => [receipt.role, receipt]));
  for (const { roles, offerId, capMicroCcd } of choice.quote.selections) {
    for (const role of roles) {
      const tx = result.purchases?.[role];
      if (hash.test(tx ?? '')) purchases.set(role, { role, tx, offerId, paidMicroCcd: capMicroCcd });
    }
  }
  return [...purchases.values()];
}

function blockedResult(error, detail) {
  const code = /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : 'AGENT_OPERATION_FAILED';
  const status = code === 'FUNDING_REQUIRED' ? 'funding-required' : 'blocked';
  const message = error instanceof VerificationError ? error.message :
    ['SIGNER_FILE_UNAVAILABLE', 'SIGNER_FILE_MUST_BE_PRIVATE', 'SIGNER_MISMATCH'].includes(code)
      ? 'Check that the local signer file belongs to this mandate’s delegate, then review again.'
      : 'Could not verify or settle the reviewed source purchases. Check the mandate and try a read-only review.';
  return { ...detail, status, code, message };
}

export function createAgencyOperatorServer({ agency, delegate, signerPath, maxFeeMicroCcd, token }, {
  plan = planRevision, preflight = preflightRevisionSettlement, validateSigner = checkDelegateSigner,
  settle = settleRevision, seal = packageCompositionHandoff, signBinding = signRegistryBindingRequest, now = Date.now,
} = {}) {
  const expectedAgency = revisionAgencyAccount(agency);
  const expectedDelegate = delegate === undefined ? undefined : revisionAgencyAccount(delegate);
  const secret = Buffer.from(token);
  const feeCeiling = BigInt(maxFeeMicroCcd);
  ensure(feeCeiling > 0n && secret.length >= 32 && typeof signerPath === 'string' && signerPath,
    'OPERATOR_CONFIG', 'Configure a delegate signer, agency account and positive local fee ceiling.');
  let state = { status: 'empty' };
  let approved;
  let handoff;
  let busy = false;

  async function covered(request, detail) {
    const archive = await seal(request);
    handoff = Buffer.from(await archive.arrayBuffer());
    return { ...detail, status: 'covered', remainingMicroCcd: '0', handoff: true,
      message: 'Both exact source permissions verified. The cut and receipt are ready for the brand.' };
  }

  async function review(request) {
    approved = undefined;
    handoff = undefined;
    state = { status: 'reviewing' };
    let detail;
    try {
      const job = await readWork(request);
      ensure(job.agency === expectedAgency, 'AGENCY_MISMATCH', 'This work order belongs to a different agency account.');
      const { status, choice, options } = await plan(job);
      if (!choice) {
        const failure = options[0];
        return { status: 'blocked', code: failure?.code, message: failure?.message ??
          'The exact source files and permissions could not be matched to this work order.' };
      }
      checkRevisionWorkOrder(job.order, choice);
      detail = reviewDetails(choice, job.agency);
      if (status === 'covered') return await covered(choice.request, detail);
      const inspected = await preflight({ choice, agency: job.agency });
      const pending = inspected.preflight.find(({ status, txHash }) => status === 'uncertain' && hash.test(txHash ?? ''));
      if (pending) return { ...detail, status: 'awaiting-settlement', pendingTx: pending.txHash,
        message: 'The delegate already signed a purchase. Review again later to recover its finalized grant.' };
      const quotedFees = revisionFeeQuotes(inspected);
      const quotedFee = quotedFees.reduce((sum, fee) => sum + fee, 0n);
      ensure(quotedFee <= feeCeiling, 'FEE_CEILING_EXCEEDED', 'The current redemption fee exceeds this operator’s fee ceiling.');
      await validateSigner(signerPath, inspected.mandates[0].agent);
      const reviewId = randomBytes(24).toString('base64url');
      const expectedMandates = inspected.mandates.map(({ id, agent, redeemBy }) => ({ id, agent, redeemBy: String(redeemBy) }));
      approved = { reviewId, choice, job, expectedMandates, approval: await revisionApproval(choice, job.agency), quotedFee,
        expiresAt: now() + reviewLifetime, agency: job.agency };
      return { ...detail, status: 'ready', reviewId, delegate: expectedMandates[0].agent, quotedFeeMicroCcd: quotedFee.toString(),
        maxFeeMicroCcd: feeCeiling.toString(), mandates: expectedMandates.map(({ id, redeemBy }, i) => {
          const { offerId, roles, capMicroCcd } = inspected.selections[i];
          return { id, offerId, roles, capMicroCcd, redeemBy: new Date(Number(redeemBy)).toISOString(),
            quotedFeeMicroCcd: quotedFees[i].toString() };
        }) };
    } catch (error) {
      return blockedResult(error, detail);
    }
  }

  async function execute(request) {
    const reviewId = request.headers['x-cleared-review'];
    const maxFee = request.headers['x-cleared-max-fee'];
    const attempt = approved;
    ensure(state.status === 'ready' && reviewId && attempt?.reviewId === reviewId && now() < attempt.expiresAt,
      'REVIEW_REQUIRED', 'Review the work order again before authorizing payment.');
    ensure(typeof maxFee === 'string' && maxFee.length <= 27, 'FEE_CAP_REQUIRED', 'Enter the maximum testnet fee for this approval.');
    const cap = parseCcd(maxFee);
    ensure(cap >= attempt.quotedFee && cap <= feeCeiling, 'FEE_CAP_OUTSIDE_QUOTE',
      'Enter a fee cap at least as high as the quote and within the operator’s ceiling.');
    approved = undefined;
    let detail = reviewDetails(attempt.choice, attempt.agency);
    state = { ...detail, status: 'running' };
    try {
      const { status, choice } = await plan(attempt.job);
      ensure(choice, 'PLAN_CHANGED', 'The source permissions changed after review. Review the current files before authorizing payment.');
      checkRevisionWorkOrder(attempt.job.order, choice);
      detail = reviewDetails(choice, attempt.agency);
      if (status === 'covered') return await covered(choice.request, detail);
      ensure(attempt.approval === await revisionApproval(choice, attempt.agency),
        'PLAN_CHANGED', 'The settlement plan changed. Review the remaining purchases before authorizing payment.');
      const result = await settle({ choice, approval: attempt.approval, agency: attempt.agency,
        expectedMandates: attempt.expectedMandates, signerPath, maxFee });
      if (result.status === 'covered') return await covered(result.request,
        { ...detail, totalMicroCcd: result.totalMicroCcd, purchases: result.purchases });
      detail = { ...detail, purchases: knownSettlementReceipts(detail, choice, result) };
      if (result.status === 'awaiting-settlement') return { ...detail, status: result.status, pendingTx: result.stoppedTx,
        message: 'The delegate has a signed purchase awaiting finality. Review the same files to recover it.' };
      return { ...detail, status: 'blocked', code: result.outcome, pendingTx: result.stoppedTx,
        message: 'Execution stopped. Review the same work order to recover any finalized purchases and check remaining permissions.' };
    } catch (error) {
      return blockedResult(error, detail);
    }
  }

  return createServer(async (request, response) => {
    const headers = request.headers;
    const host = `127.0.0.1:${request.socket.localPort}`;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (headers.host !== host) return response.writeHead(403).end();
    const path = request.url;
    const asset = assets.get(path);
    const binding = path === '/agent/binding-proof';
    const post = path === '/agent/review' || path === '/agent/execute' || binding;
    if (!asset && !post && path !== '/agent/status' && path !== '/agent/handoff') return response.writeHead(404).end();
    const method = post ? 'POST' : 'GET';
    if (request.method !== method) return response.writeHead(405, { Allow: method }).end();
    const candidate = Buffer.from(headers['x-cleared-operator-token'] ?? '');
    if (!asset && ((post && headers.origin !== `http://${host}`) ||
      candidate.length !== secret.length || !timingSafeEqual(candidate, secret))) {
      return send(response, 403, { code: 'OPERATOR_ACCESS', message: 'Open the private agency operator link from your terminal.' });
    }
    try {
      if (asset) {
        const [file, type] = asset;
        const bytes = await readFile(new URL(file, import.meta.url));
        return response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(bytes);
      }
      if (path === '/agent/status') return send(response, 200, state);
      if (path === '/agent/handoff') {
        if (!handoff || state.status !== 'covered') return send(response, 404,
          { code: 'HANDOFF_UNAVAILABLE', message: 'Verify the complete cut before downloading a handoff.' });
        return response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': handoff.length,
          'Content-Disposition': 'attachment; filename="cleared-cut-and-receipt.zip"' }).end(handoff);
      }
      if (busy) return send(response, 409, { code: 'OPERATOR_BUSY', message: 'The agency operator is already checking an approval.' });
      busy = true;
      try {
        if (binding) {
          ensure(expectedDelegate, 'BINDING_OPERATOR_UNAVAILABLE', 'Start the local operator with the private delegate signer to sign a binding request.');
          const value = await readBindingUpload(request);
          const proof = await signBinding(value, { agency: expectedAgency, delegate: expectedDelegate, signerPath }, { now });
          response.setHeader('Content-Disposition', 'attachment; filename="cleared-binding-proof.json"');
          return send(response, 200, proof);
        }
        state = path === '/agent/review' ? await review(request) : await execute(request);
        return send(response, 200, state);
      } finally { busy = false; }
    } catch (error) {
      const { code, message } = blockedResult(error);
      if (response.headersSent) response.destroy();
      else send(response, error instanceof VerificationError ? 422 : 503, { code, message });
    }
  });
}

async function main() {
  const usage = 'Usage: node scripts/agency-operator.mjs --agency <testnet account> --signer <private JSON> --max-fee-ccd <test CCD> [--port 8790]';
  const { values } = parseArgs({ options: { agency: { type: 'string' }, signer: { type: 'string' },
    'max-fee-ccd': { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  const port = Number(values.port ?? '8790');
  if (!values.agency || !values.signer || !values['max-fee-ccd'] || !/^\d{1,5}$/.test(values.port ?? '8790') ||
    port > 65535) throw new Error(usage);
  const token = randomBytes(32).toString('base64url');
  const signerPath = resolve(values.signer);
  const delegate = await readDelegateSignerAddress(signerPath);
  const server = createAgencyOperatorServer({ agency: values.agency, delegate, signerPath,
    maxFeeMicroCcd: parseCcd(values['max-fee-ccd']), token });
  server.on('error', (error) => {
    console.error(`Agency operator could not listen: ${error.code ?? 'SERVER_ERROR'}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Open the agency operator on this computer at http://127.0.0.1:${server.address().port}/agent/#${token}`);
    console.log(`Delegate wallet: ${delegate}`);
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
