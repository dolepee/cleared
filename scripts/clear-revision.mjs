import { openAsBlob } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseEvidenceAttachment } from '../site/release-evidence.mjs';
import { packageCompositionHandoff } from '../site/release-package.mjs';
import { ensure, plainObject } from '../site/rights-scope.mjs';
import { planRevision } from './revision-agent-plan.mjs';
import { revisionApproval, settleRevision } from './revision-agent-execute.mjs';

const MAX_JOB_BYTES = 16 * 1024;

async function readTrack(track, base) {
  ensure(plainObject(track) && typeof track.file === 'string' && track.file &&
    typeof track.permission === 'string' && track.permission && plainObject(track.expected),
  'INVALID_JOB', 'Each source needs a local file, a signed permission file and the brand’s expected agreement.');
  const [file, approval] = await Promise.all([
    openAsBlob(resolve(base, track.file)),
    openAsBlob(resolve(base, track.permission)).then(parseEvidenceAttachment),
  ]);
  return { id: track.id, file, approval, expected: track.expected, purchaseTx: track.purchaseTx };
}

async function readJob(path) {
  const input = await openAsBlob(path);
  ensure(input.size > 0 && input.size <= MAX_JOB_BYTES, 'INVALID_JOB', 'Use a revision job JSON file up to 16 KiB.');
  const job = JSON.parse(await input.text());
  ensure(plainObject(job) && plainObject(job.placement) && Array.isArray(job.soundtracks) &&
    job.soundtracks.length >= 1 && job.soundtracks.length <= 3,
  'INVALID_JOB', 'Supply one intended placement, one picture and one to three acceptable soundtracks.');
  const base = dirname(resolve(path));
  const [picture, ...soundtracks] = await Promise.all([job.picture, ...job.soundtracks].map((track) => readTrack(track, base)));
  return { placement: job.placement, maxSpend: job.maxSpend, agency: job.agency, picture, soundtracks };
}

async function main() {
  const { values } = parseArgs({ options: { job: { type: 'string' }, release: { type: 'string' },
    execute: { type: 'boolean' }, 'approve-plan': { type: 'string' }, signer: { type: 'string' },
    'max-fee-ccd': { type: 'string' },
  } });
  ensure(values.job, 'INVALID_JOB', 'Use --job revision.json and optionally --release new-handoff.zip.');
  ensure(values.execute || !(values['approve-plan'] || values.signer || values['max-fee-ccd']),
    'INVALID_EXECUTION', 'Approval, signer and fee options require --execute.');
  const job = await readJob(values.job);
  const { status, choice, options } = await planRevision(job);
  const report = { status, options };
  let releaseRequest = status === 'covered' ? choice.request : undefined;
  if (choice) {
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
    if (result.mandate) report.stoppedAtMandate = { id: result.mandate, status: result.outcome };
    if (result.status === 'covered') {
      report.choice.remainingMicroCcd = '0';
      report.choice.totalMicroCcd = result.totalMicroCcd;
      report.choice.paidPurchases = result.purchases;
      report.choice.purchasesToApprove = [];
    }
  }
  if (releaseRequest && values.release) {
    const zip = await packageCompositionHandoff(releaseRequest);
    await writeFile(values.release, new Uint8Array(await zip.arrayBuffer()), { flag: 'wx', mode: 0o600 });
    report.release = values.release;
  }
  console.log(JSON.stringify(report));
  if (report.status !== 'covered') {
    process.exitCode = ['needs-approval', 'awaiting-settlement'].includes(report.status) ? 2 : 1;
  }
}

main().catch((error) => {
  console.error(`Revision could not be completed: ${error.message}`);
  process.exitCode = 1;
});
