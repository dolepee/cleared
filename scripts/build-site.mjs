import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const paths = (entry) => new URL(entry, root);

// Allow only intentional public assets. Never copy repository roots, account
// material, internal test fixtures, proposals, or the existing preview into this build.
const assets = {
  'site/index.html': 'index.html',
  'site/workspace/index.html': 'workspace/index.html',
  'site/brief/index.html': 'brief/index.html',
  'site/workspace/proof.css': 'workspace/proof.css',
  'site/style.css': 'style.css',
  'site/home.css': 'home.css',
  'site/_headers': '_headers',
  'site/assets/creative.webp': 'assets/creative.webp',
  'site/assets/renewal-poster.webp': 'assets/renewal-poster.webp',
  'site/assets/favicon.png': 'favicon.png',
  'site/assets/release-sample.mp4': 'assets/release-sample.mp4',
  'examples/testnet-extension/campaign.mp4': 'examples/testnet-extension/campaign.mp4',
  'examples/testnet-extension/extension-policy.json': 'examples/testnet-extension/extension-policy.json',
  'examples/testnet-extension/extension-approval.json': 'examples/testnet-extension/extension-approval.json',
  'examples/testnet-extension/agent-card.json': 'examples/testnet-extension/agent-card.json',
  'examples/testnet-agent-replay/extension-policy.json': 'examples/testnet-agent-replay/extension-policy.json',
  'examples/testnet-agent-replay/extension-approval.json': 'examples/testnet-agent-replay/extension-approval.json',
  'examples/testnet-workspace-renewal/campaign.mp4': 'examples/testnet-workspace-renewal/campaign.mp4',
  'examples/testnet-workspace-renewal/extension-policy.json': 'examples/testnet-workspace-renewal/extension-policy.json',
  'examples/testnet-workspace-renewal/extension-approval.json': 'examples/testnet-workspace-renewal/extension-approval.json',
  'examples/testnet-workspace-renewal/cutoff-record.json': 'examples/testnet-workspace-renewal/cutoff-record.json',
  'site/agents/licence-agent-1324-v1.json': 'agents/licence-agent-1324-v1.json',
  'site/agents/licence-agent-1324-v2.json': 'agents/licence-agent-1324-v2.json',
  'site/agents/licence-agent-1389.json': 'agents/licence-agent-1389.json',
  'docs/MAINNET.md': 'mainnet-plan.txt',
  'node_modules/@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2': 'assets/manrope.woff2',
  'node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2': 'assets/instrument.woff2',
  'node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2': 'assets/instrument-italic.woff2',
  'node_modules/@fontsource/instrument-serif/LICENSE': 'licenses/instrument-serif.txt',
  'node_modules/@fontsource-variable/manrope/LICENSE': 'licenses/manrope.txt',
  'node_modules/mediabunny/LICENSE': 'licenses/mediabunny.txt',
  'node_modules/fflate/LICENSE': 'licenses/fflate.txt',
};

await rm(paths('build/site/'), { recursive: true, force: true });
await mkdir(paths('build/site/workspace/'), { recursive: true });
await mkdir(paths('build/site/brief/'), { recursive: true });
await mkdir(paths('build/site/assets/'), { recursive: true });
await mkdir(paths('build/site/licenses/'), { recursive: true });
await mkdir(paths('build/site/examples/testnet-extension/'), { recursive: true });
await mkdir(paths('build/site/examples/testnet-agent-replay/'), { recursive: true });
await mkdir(paths('build/site/examples/testnet-workspace-renewal/'), { recursive: true });
await mkdir(paths('build/site/agents/'), { recursive: true });
await Promise.all(Object.entries(assets).map(([from, to]) => cp(paths(from), paths(`build/site/${to}`))));
await writeFile(paths('build/site/404.html'), '<!doctype html><html lang="en"><meta charset="utf-8"><title>Page not found — Cleared</title><p>Page not found. <a href="/">Return to Cleared</a>.</p></html>\n');
await build({
  entryPoints: {
    workspace: fileURLToPath(paths('site/workspace.mjs')),
    brief: fileURLToPath(paths('site/brief.mjs')),
    cutoff: fileURLToPath(paths('site/cutoff.mjs')),
  },
  outdir: fileURLToPath(paths('build/site/')),
  bundle: true,
  splitting: true,
  chunkNames: 'assets/[name]-[hash]',
  format: 'esm',
  platform: 'browser',
  target: ['chrome110', 'firefox115', 'safari17'],
  minify: true,
});
