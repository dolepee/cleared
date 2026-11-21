import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { verifyCompositionRelease } from '../site/composition-release.mjs';
import { parseEvidenceAttachment, verifyEvidence } from '../site/release-evidence.mjs';
import { openCompositionPackage } from '../site/release-package.mjs';
import { plainObject } from '../site/rights-scope.mjs';

const MAX_BRIEF_BYTES = 16 * 1024;

async function readPackageBrief(path) {
  const blob = await openAsBlob(path);
  if (blob.size === 0 || blob.size > MAX_BRIEF_BYTES) {
    throw new Error('Provide a nonempty brand brief JSON file of at most 16 KiB.');
  }
  const text = await blob.text();
  let brief;
  try { brief = JSON.parse(text); }
  catch { throw new Error('Provide a valid brand brief JSON file.'); }
  if (!plainObject(brief)) throw new Error('Provide your own intended campaign as a JSON object.');
  return brief;
}

async function checkPackage(path, briefPath) {
  const { placement, expected } = await readPackageBrief(briefPath);
  if (!plainObject(placement) || !plainObject(expected) || !plainObject(expected.video) || !plainObject(expected.audio)) {
    throw new Error('Provide the brand’s placement and its expected picture and soundtrack agreements in --brief.');
  }
  const { packet, file, video, audio } = await openCompositionPackage(await openAsBlob(path));
  const result = await verifyCompositionRelease({ packet, file, video, audio, placement, expected });
  if (result.status !== 'verified') throw new Error(`${result.code} ${result.message}`);
  console.log(JSON.stringify({
    status: 'verified',
    evidence: 'verified composition',
    outputSha256: result.recipe.outputSha256,
    placement: result.placement,
    purchases: result.paidPurchases,
  }));
}

async function check() {
  const { values } = parseArgs({ options: {
    package: { type: 'string' }, file: { type: 'string' }, brief: { type: 'string' },
    evidence: { type: 'string' }, tx: { type: 'string' }, historical: { type: 'boolean' },
  } });
  if (values.package !== undefined) {
    if (!values.package || !values.brief || values.file !== undefined || values.evidence !== undefined ||
        values.tx !== undefined || values.historical) {
      throw new Error('Use --package and --brief by themselves for a current composition release.');
    }
    await checkPackage(values.package, values.brief);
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
  console.log(JSON.stringify({ status: values.historical ? 'historical' : 'verified', evidence: result.evidence, proof: result.proof }));
}

check().catch((error) => {
  console.error(`Release refused: ${error.message}`);
  process.exitCode = 1;
});
