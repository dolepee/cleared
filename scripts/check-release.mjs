import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { PAID_EVIDENCE, parseEvidenceAttachment, verifyEvidence } from '../site/release-evidence.mjs';
import { checkCompositionPackage, readReleaseConfig } from './check-composition-package.mjs';
import { checkFinishedRelease } from './check-finished-release.mjs';
import { gateReleaseBadge } from '../site/badge-gate.mjs';

async function checkPackage({ package: path, brief, video: videoPath, audio: audioPath }) {
  const config = await readReleaseConfig(brief);
  const { result } = await checkCompositionPackage({ package: path, config, video: videoPath, audio: audioPath });
  if (result.status !== 'verified') throw new Error(`${result.code} ${result.message}`);
  console.log(JSON.stringify({
    status: 'verified',
    evidence: 'verified composition',
    outputSha256: result.recipe.outputSha256,
    placement: result.placement,
    purchases: result.paidPurchases,
  }));
}

async function checkExtension({ file, brief, tx, authorization, card, historical }) {
  const config = await readReleaseConfig(brief);
  if (config.mode !== 'finished-file' || config.evidence !== 'paid') {
    throw new Error('Provide the brand’s paid finished-file placement and its pinned licensor and agent.');
  }
  const result = await checkFinishedRelease({ file, tx, authorization, card, config }, {
    mode: historical ? 'historical' : 'release',
  });
  const badge = result.badge ??
    await gateReleaseBadge(result.verification.agent, { policy: historical ? 'advisory' : 'require' });
  console.log(JSON.stringify({
    status: historical ? 'historical' : 'verified',
    evidence: 'verified finished-ad extension',
    outputSha256: result.outputSha256,
    placement: result.placement,
    purchases: result.purchases,
    verification: result.verification,
    badge,
    issuerBlock: result.issuerBlock,
  }));
}

async function check() {
  const { values } = parseArgs({ options: {
    package: { type: 'string' }, file: { type: 'string' }, brief: { type: 'string' },
    evidence: { type: 'string' }, tx: { type: 'string' }, historical: { type: 'boolean' },
    authorization: { type: 'string' }, card: { type: 'string' },
    video: { type: 'string' }, audio: { type: 'string' },
  } });
  if (values.package !== undefined) {
    if (!values.package || !values.brief || values.file !== undefined || values.evidence !== undefined ||
        values.tx !== undefined || values.authorization !== undefined || values.card !== undefined || values.historical) {
      throw new Error('Use --package and --brief for a current composition release. Add --video and --audio when the ZIP contains only the cut and receipt.');
    }
    await checkPackage(values);
    return;
  }
  if (values.video !== undefined || values.audio !== undefined) {
    throw new Error('Use --video and --audio with --package for a ZIP containing only the cut and receipt.');
  }
  if (values.authorization !== undefined || values.card !== undefined) {
    if (!values.file || !values.brief || !values.tx || !values.authorization || !values.card ||
        values.evidence !== undefined) {
      throw new Error('Use --file, --brief, --tx, --authorization and --card together for a finished-ad extension.');
    }
    await checkExtension(values);
    return;
  }
  if (!values.file || !values.brief || Boolean(values.evidence) === Boolean(values.tx)) {
    throw new Error('Use --file and --brief with exactly one of --evidence or --tx.');
  }
  const [file, brief, evidence] = await Promise.all([
    openAsBlob(values.file), readFile(values.brief, 'utf8').then(JSON.parse),
    values.evidence ? openAsBlob(values.evidence).then(parseEvidenceAttachment) : undefined,
  ]);
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) throw new Error('Provide your own intended campaign as a JSON object.');
  const result = await verifyEvidence({ ...brief, file, tx: values.tx, evidence }, { mode: values.historical ? 'historical' : 'release' });
  if (!result) throw new Error('The supplied reference has no rights evidence.');
  // The generic interface can return a finalized purchase too, so it carries
  // the same fail-closed badge requirement as the finished-ad path.
  const badge = result.evidence === PAID_EVIDENCE
    ? await gateReleaseBadge(result.proof, { policy: values.historical ? 'advisory' : 'require' })
    : undefined;
  console.log(JSON.stringify({ status: values.historical ? 'historical' : 'verified', evidence: result.evidence,
    proof: result.proof, ...(badge ? { badge } : {}) }));
}

check().catch((error) => {
  console.error(`Release refused: ${error.code ? `${error.code} ` : ''}${error.message}`);
  process.exitCode = 1;
});
