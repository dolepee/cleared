import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { verifyEvidence } from '../site/release-evidence.mjs';

async function check() {
  const { values } = parseArgs({ options: {
    file: { type: 'string' }, brief: { type: 'string' }, evidence: { type: 'string' }, tx: { type: 'string' },
  } });
  if (!values.file || !values.brief || Boolean(values.evidence) === Boolean(values.tx)) {
    throw new Error('Use --file and --brief with exactly one of --evidence or --tx.');
  }
  const [file, brief, evidence] = await Promise.all([
    openAsBlob(values.file), readFile(values.brief, 'utf8').then(JSON.parse),
    values.evidence ? readFile(values.evidence, 'utf8').then(JSON.parse) : null,
  ]);
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) throw new Error('Provide your own intended campaign as a JSON object.');
  const result = await verifyEvidence({ ...brief, file, tx: values.tx, evidence });
  if (!result) throw new Error('The supplied reference has no rights evidence.');
  console.log(JSON.stringify({ status: 'verified', evidence: result.evidence, proof: result.proof }));
}

check().catch((error) => {
  console.error(`Release refused: ${error.message}`);
  process.exitCode = 1;
});
