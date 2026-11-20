import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parseEvidenceAttachment, verifyEvidence } from '../site/release-evidence.mjs';

async function check() {
  const { values } = parseArgs({ options: {
    file: { type: 'string' }, brief: { type: 'string' }, evidence: { type: 'string' }, tx: { type: 'string' }, historical: { type: 'boolean' },
  } });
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
