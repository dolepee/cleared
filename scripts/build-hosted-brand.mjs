import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const fixtures = new URL('examples/hosted-brand-reconcile/', root);
const output = new URL('build/hosted-brand/', root);
const fixture = async (name) => JSON.parse(await readFile(new URL(name, fixtures), 'utf8'));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

const [cut, card, baseline, extension, policy] = await Promise.all([
  readFile(new URL('examples/testnet-extension/campaign.mp4', root)),
  readFile(new URL('site/agents/licence-agent-1324-v2.json', root)),
  fixture('baseline-approval.json'),
  fixture('extension-approval.json'),
  fixture('extension-policy.json'),
]);
assert.equal(digest(cut), baseline.terms.assetHash, 'The synthetic cut differs from the signed baseline.');
assert.equal(digest(cut), extension.terms.assetHash, 'The synthetic cut differs from the signed renewal.');
assert.equal(digest(card), policy.expected.agent.cardSha256, 'The synthetic Agent Card differs from the brand pin.');

const assets = { 'private-campaign.mp4': cut, 'private-agent-card.json': card };
await mkdir(output, { recursive: true });
assert((await readdir(output)).every((name) => Object.hasOwn(assets, name)), 'The hosted brand build contains an unexpected asset.');
await Promise.all(Object.entries(assets).map(([name, bytes]) => writeFile(new URL(name, output), bytes)));

// Match the workspace's SDK resolution so its ESM imports can be tree-shaken.
await build({
  entryPoints: [fileURLToPath(new URL('scripts/hosted-brand-worker.mjs', root))],
  outfile: fileURLToPath(new URL('build/hosted-brand-entry/worker.mjs', root)),
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  conditions: ['browser', 'import'],
  external: ['cloudflare:workers'],
  bundle: true,
  minify: true,
});
console.log('Prepared the Worker and pinned synthetic assets for the hosted brand test.');
