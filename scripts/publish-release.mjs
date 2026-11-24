import { parseArgs } from 'node:util';
import { publishBrandRelease, readBrandRelease } from './brand-release-store.mjs';
import { ensure } from '../site/rights-scope.mjs';

async function main() {
  const { values } = parseArgs({ options: {
    destination: { type: 'string' }, package: { type: 'string' }, video: { type: 'string' },
    audio: { type: 'string' }, file: { type: 'string' }, tx: { type: 'string' },
    evidence: { type: 'string' }, authorization: { type: 'string' }, card: { type: 'string' }, inspect: { type: 'boolean' },
    'policy-version': { type: 'string' },
  } });
  const { destination, inspect, 'policy-version': policyVersion, ...inputs } = values;
  ensure(destination && (inspect ? !policyVersion && Object.keys(inputs).length === 0 : Boolean(inputs.package) !== Boolean(inputs.file)),
    'INVALID_INPUT', 'Use --destination DIR with --package ZIP or --file MP4, optionally --policy-version HASH, or use --inspect.');
  if (values.inspect) {
    const release = await readBrandRelease(destination);
    console.log(JSON.stringify(release ? { status: release.status, record: release.record } : { status: 'empty' }));
    return;
  }
  console.log(JSON.stringify(await publishBrandRelease({ destination, policyVersion, ...inputs })));
}

main().catch((error) => {
  console.error(`Publication refused: ${error.code ?? 'PUBLISH_FAILED'} ${error.message}`);
  process.exitCode = 1;
});
