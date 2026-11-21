import { openAsBlob } from 'node:fs';
import { lstat, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseEvidenceAttachment } from '../site/release-evidence.mjs';
import { packageCompositionHandoff } from '../site/release-package.mjs';
import { checkRevisionWorkOrder, MAX_WORK_ORDER_BYTES, readRevisionWorkOrder, REVISION_WORK_ORDER } from '../site/revision-work-order.mjs';
import { ensure, plainObject } from '../site/rights-scope.mjs';
import { planRevision } from './revision-agent-plan.mjs';
import { revisionApproval, settleRevision } from './revision-agent-execute.mjs';

const MAX_JOB_BYTES = 16 * 1024;

async function requireFreePath(path) {
  const existing = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  ensure(!existing, 'OUTPUT_PATH_EXISTS', 'Choose an unused output path for the handoff and report.');
  ensure((await stat(dirname(resolve(path)))).isDirectory(), 'INVALID_OUTPUT_PATH', 'Choose an existing output directory.');
}

async function pathInJob(base, name) {
  ensure(!isAbsolute(name), 'INVALID_SOURCE_PATH', 'Source and permission paths must be relative to the revision job.');
  const path = await realpath(resolve(base, name)).catch(() => null);
  const inside = path && relative(base, path);
  ensure(inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) &&
    (await stat(path)).isFile(), 'INVALID_SOURCE_PATH', 'Source and permission files must be inside the revision job directory.');
  return path;
}

async function resolveTrack(track, base) {
  ensure(plainObject(track) && typeof track.file === 'string' && track.file &&
    typeof track.permission === 'string' && track.permission && plainObject(track.expected),
  'INVALID_JOB', 'Each source needs a local file, a signed permission file and the brand’s expected agreement.');
  const [filePath, permissionPath] = await Promise.all([pathInJob(base, track.file), pathInJob(base, track.permission)]);
  return { ...track, filePath, permissionPath };
}

async function readTrack({ id, filePath, permissionPath, expected, purchaseTx }) {
  const [file, approval] = await Promise.all([
    openAsBlob(filePath),
    openAsBlob(permissionPath).then(parseEvidenceAttachment),
  ]);
  return { id, file, approval, expected, purchaseTx };
}

async function orderSources(order, video, audio) {
  ensure(video && audio, 'INVALID_JOB', 'Provide the original picture and soundtrack with --video and --audio.');
  const paths = await Promise.all([realpath(video), realpath(audio)]);
  const info = await Promise.all(paths.map((path) => stat(path)));
  ensure(info.every((file) => file.isFile()), 'INVALID_SOURCE_PATH',
    'Choose regular files for the original picture and soundtrack.');
  const [picture, soundtrack] = await Promise.all(paths.map((path) => openAsBlob(path)));
  const track = (role, file) => ({ file, id: role, approval: order.packet.approvals[role],
    expected: order.expected[role], purchaseTx: order.packet.purchases?.[role] });
  return { order, placement: order.placement, maxSpend: order.maxSpend, agency: order.agency, offerIds: order.offerIds,
    picture: track('video', picture), soundtracks: [track('audio', soundtrack)] };
}

async function readJob(path, video, audio) {
  const jobPath = await realpath(path);
  const input = await openAsBlob(jobPath);
  ensure(input.size > 0 && input.size <= MAX_WORK_ORDER_BYTES, 'INVALID_JOB', 'Use a Cleared work order or a revision job JSON file.');
  const job = JSON.parse(await input.text());
  if (job?.format === REVISION_WORK_ORDER) return orderSources(readRevisionWorkOrder(job), video, audio);
  ensure(input.size <= MAX_JOB_BYTES, 'INVALID_JOB', 'Use a revision job JSON file up to 16 KiB.');
  ensure(!video && !audio, 'INVALID_JOB', 'The --video and --audio options are for exported Cleared work orders.');
  ensure(plainObject(job) && plainObject(job.placement) && Array.isArray(job.soundtracks) &&
    job.soundtracks.length >= 1 && job.soundtracks.length <= 3,
  'INVALID_JOB', 'Supply one intended placement, one picture and one to three acceptable soundtracks.');
  const base = dirname(jobPath);
  const tracks = await Promise.all([job.picture, ...job.soundtracks].map((track) => resolveTrack(track, base)));
  const paths = tracks.flatMap(({ filePath, permissionPath }) => [filePath, permissionPath]);
  ensure(new Set(paths).size === paths.length, 'INVALID_SOURCE_PATH', 'Use a separate source file and permission for each track.');
  const [picture, ...soundtracks] = await Promise.all(tracks.map(readTrack));
  return { placement: job.placement, maxSpend: job.maxSpend, agency: job.agency, selection: job.selection, picture, soundtracks };
}

async function main() {
  const { values } = parseArgs({ options: { job: { type: 'string' }, release: { type: 'string' },
    report: { type: 'string' },
    video: { type: 'string' }, audio: { type: 'string' },
    execute: { type: 'boolean' }, 'approve-plan': { type: 'string' }, signer: { type: 'string' },
    'max-fee-ccd': { type: 'string' },
  } });
  ensure(values.job, 'INVALID_JOB', 'Use --job revision.json and optionally --release new-handoff.zip.');
  ensure(values.execute || !(values['approve-plan'] || values.signer || values['max-fee-ccd']),
    'INVALID_EXECUTION', 'Approval, signer and fee options require --execute.');
  const job = await readJob(values.job, values.video, values.audio);
  const outputPaths = [values.release, values.report].filter(Boolean);
  const resolvedOutputPaths = await Promise.all(outputPaths.map(async (path) =>
    resolve(await realpath(dirname(resolve(path))), basename(path))));
  ensure(new Set(resolvedOutputPaths).size === outputPaths.length, 'INVALID_OUTPUT_PATH',
    'Choose different paths for the handoff and report.');
  await Promise.all(outputPaths.map(requireFreePath));
  const { status, choice, options } = await planRevision(job);
  const report = { status, options };
  let releaseRequest = status === 'covered' ? choice.request : undefined;
  if (choice) {
    if (job.order) checkRevisionWorkOrder(job.order, choice);
    const { quote } = choice;
    report.choice = {
      id: choice.id,
      planApproval: await revisionApproval(choice, job.agency),
      placement: choice.request.placement,
      outputSha256: choice.request.packet.recipe.outputSha256,
      remainingMicroCcd: quote.remainingMicroCcd,
      totalMicroCcd: quote.totalMicroCcd,
      paidPurchases: quote.paidPurchases,
      purchasesToApprove: quote.selections.map(({ roles, offerId, termsDigest, capMicroCcd }) =>
        ({ roles, offerId, termsDigest, capMicroCcd })),
    };
  }
  if (values.execute) {
    ensure(status === 'needs-approval', 'INVALID_EXECUTION', 'Execution requires an eligible plan with outstanding purchases.');
    const result = await settleRevision({ choice, approval: values['approve-plan'], agency: job.agency,
      signerPath: values.signer, maxFee: values['max-fee-ccd'] });
    releaseRequest = result.request;
    report.status = result.status;
    report.settlements = result.purchases;
    if (result.outcome) report.outcome = result.outcome;
    if (result.mandate) report.stoppedAtMandate = { id: result.mandate, ...(result.stoppedTx && { tx: result.stoppedTx }) };
    if (result.status === 'covered') {
      report.choice.remainingMicroCcd = '0';
      report.choice.totalMicroCcd = result.totalMicroCcd;
      report.choice.paidPurchases = result.purchases;
      report.choice.purchasesToApprove = [];
    }
  }
  if (releaseRequest && values.release) {
    try {
      const zip = await packageCompositionHandoff(releaseRequest);
      await writeFile(values.release, new Uint8Array(await zip.arrayBuffer()), { flag: 'wx', mode: 0o600 });
      report.release = values.release;
    } catch (error) {
      report.status = 'export-blocked';
      report.outcome = /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : 'RELEASE_EXPORT_FAILED';
    }
  }
  if (values.report) {
    try {
      await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      report.report = values.report;
    } catch (error) {
      report.reportError = /^[A-Z_]{3,65}$/.test(error?.code ?? '') ? error.code : 'REPORT_WRITE_FAILED';
      process.exitCode = 1;
    }
  }
  console.log(JSON.stringify(report));
  if (!process.exitCode && report.status !== 'covered') {
    process.exitCode = ['needs-approval', 'awaiting-settlement'].includes(report.status) ? 2 : 1;
  }
}

main().catch((error) => {
  console.error(`Revision could not be completed: ${error.message}`);
  process.exitCode = 1;
});
