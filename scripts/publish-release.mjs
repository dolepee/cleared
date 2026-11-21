import { parseArgs } from 'node:util';
import { publishBrandRelease, readBrandRelease } from './brand-release-store.mjs';
import { ensure } from '../site/rights-scope.mjs';

async function main() {
  const { values } = parseArgs({ options: {
    destination: { type: 'string' }, package: { type: 'string' }, video: { type: 'string' },
    audio: { type: 'string' }, inspect: { type: 'boolean' },
  } });
  ensure(values.destination && (values.inspect ? !values.package && !values.video && !values.audio : values.package),
    'INVALID_INPUT', 'Use --destination DIR with --package ZIP, or use --destination DIR --inspect.');
  if (values.inspect) {
    const release = await readBrandRelease(values.destination);
    console.log(JSON.stringify(release ? { status: release.status, record: release.record } : { status: 'empty' }));
    return;
  }
  console.log(JSON.stringify(await publishBrandRelease(values)));
}

main().catch((error) => {
  console.error(`Publication refused: ${error.code ?? 'PUBLISH_FAILED'} ${error.message}`);
  process.exitCode = 1;
});
