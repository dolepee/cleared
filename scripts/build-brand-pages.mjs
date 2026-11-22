import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { ensure } from '../site/rights-scope.mjs';
import { createBrandDelivery } from './brand-pages-delivery.mjs';
import { readBrandRelease } from './brand-release-store.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const scripts = fileURLToPath(new URL('./', import.meta.url));
const workerLimit = 64 * 1024 * 1024;
const usage = 'Usage: node scripts/build-brand-pages.mjs --destination <approved private slot> --out <new folder> [--test-cutover <ISO UTC timestamp>]';

function releaseSnapshot(record, commit) {
  const extension = record.extension;
  ensure(record.verification?.kind === 'signed' && record.purchases.length === (extension ? 1 : 0),
    'INVALID_PAGES_RELEASE', 'Use a finished-file release with a signed baseline and, optionally, one verified paid extension.');
  const { start, endExclusive, territory, channel } = record.placement;
  return {
    commit, sha256: record.outputSha256, tx: extension ? record.purchases[0].tx : null,
    start, originalEnd: extension?.placement.start ?? endExclusive, endExclusive, channel, territory,
  };
}

export async function buildBrandPages({ destination, output, testCutover = null, commit }) {
  const stored = await readBrandRelease(destination);
  ensure(stored, 'MISSING_APPROVAL', 'Approve the finished MP4 in the brand-owned slot before creating a hosted bundle.');
  const asset = stored.bytes;
  const release = releaseSnapshot(stored.record, commit);
  createBrandDelivery({ release, asset, cutover: testCutover });
  ensure(Math.ceil(asset.length / 3) * 4 < workerLimit, 'PAGES_SIZE_LIMIT',
    'The verified cut is too large to embed in a Cloudflare Pages Function.');

  // Inline the file so Pages has no static MP4 it can serve when the Function is unavailable.
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createBrandDelivery } from './brand-pages-delivery.mjs';
        const base64 = ${JSON.stringify(asset.toString('base64'))};
        function decode(input) {
          if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(input);
          const raw = atob(input);
          const bytes = new Uint8Array(raw.length);
          for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
          return bytes;
        }
        const fetch = createBrandDelivery({
          release: ${JSON.stringify(release)}, asset: decode(base64), cutover: ${JSON.stringify(testCutover)}
        });
        export default { fetch };`,
      resolveDir: scripts,
      sourcefile: 'brand-pages-entry.mjs',
    },
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  const bundle = outputFiles[0].contents;
  ensure(bundle.length <= workerLimit, 'PAGES_SIZE_LIMIT', 'The compiled Function exceeds the Cloudflare Worker upload limit.');
  const dir = resolve(output);
  const stage = await mkdtemp(join(dirname(dir), '.cleared-pages-'));
  try {
    await writeFile(join(stage, '_routes.json'), '{"version":1,"include":["/*"],"exclude":[]}\n');
    await writeFile(join(stage, '404.html'), '<!doctype html><html lang="en"><meta charset="utf-8"><title>Release unavailable</title><h1>Release unavailable</h1></html>\n');
    await writeFile(join(stage, '_worker.js'), bundle);
    await mkdir(dir, { mode: 0o700 });
    try { await rename(stage, dir); }
    catch (error) {
      await rmdir(dir).catch(() => {});
      throw error;
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
  return { release, bundleBytes: bundle.length, clockMode: testCutover ? 'synthetic-utc-offset' : 'real-utc' };
}

async function main() {
  const { values } = parseArgs({
    options: { destination: { type: 'string' }, out: { type: 'string' }, 'test-cutover': { type: 'string' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  ensure(values.destination && values.out, 'INVALID_INPUT', usage);
  if (values['test-cutover']) {
    ensure(Date.parse(values['test-cutover']) > Date.now(), 'INVALID_TEST_CUTOFF',
      'Set a future wall-clock cutoff when starting a synthetic release trial.');
  }
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
  ensure(!git('status', '--porcelain', '--untracked-files=no'), 'DIRTY_BUILD',
    'Use a clean reviewed checkout to build a hosted release with a source commit.');
  const result = await buildBrandPages({
    destination: values.destination, output: values.out, testCutover: values['test-cutover'] ?? null, commit: git('rev-parse', 'HEAD'),
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Pages packaging refused: ${error.code ?? 'BUILD_FAILED'} ${error.message}`);
    process.exitCode = 1;
  });
}
