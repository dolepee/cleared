import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaceServer } from '../../scripts/serve-agency-workspace.mjs';

const pinned = {
  releaseUrl: 'https://brand.example/campaigns/active/',
  policySha256: 'a'.repeat(64),
  assetHash: 'b'.repeat(64),
  scope: { territory: 'US' },
};
const input = {
  brief: 'Give this cut one more week in the US.',
  releaseUrl: pinned.releaseUrl, policySha256: pinned.policySha256, assetHash: pinned.assetHash,
};

async function openWorkspace(t, options) {
  const folder = await mkdtemp(join(tmpdir(), 'cleared-local-brief-'));
  const root = join(folder, 'site');
  await mkdir(join(root, 'workspace'), { recursive: true });
  await writeFile(join(root, '_headers'), "/*\n  Content-Security-Policy: default-src 'self'\n");
  await writeFile(join(root, 'workspace', 'index.html'), '<title>Local agency workspace</title>');
  await writeFile(join(folder, 'outside.json'), '{"private":true}');
  await symlink(join(folder, 'outside.json'), join(root, 'outside.json'));
  const server = await createWorkspaceServer({
    root, trusted: { request: pinned, campaign: { name: 'Test campaign' } }, apiKey: 'test-key', ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (body, headers = {}) => fetch(`${base}/api/local-brief`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body,
  });
  return { base, send };
}

test('the local workspace binds a brief to its exact campaign before calling Bankr', async (t) => {
  const checked = [];
  const quoted = [];
  const tx = 'c'.repeat(64);
  const { base, send } = await openWorkspace(t, {
    async checkPublisher(request, scope) {
      checked.push({ request, scope });
      return { phase: 'extension', tx };
    },
    async quote(args) {
      quoted.push(args);
      return { quote: { status: 'verified_settlement', transaction: tx, newLicenceSpendMicroCcd: '0' } };
    },
  });
  assert.deepEqual(await (await fetch(`${base}/api/local-brief`)).json(), { available: true });
  const page = await fetch(`${base}/workspace/`);
  assert.match(await page.text(), /Local agency workspace/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(`${base}/outside.json`)).status, 404);

  for (const value of [
    { ...input, releaseUrl: 'https://other.example/campaigns/active/' },
    { ...input, policySha256: 'd'.repeat(64) },
    { ...input, assetHash: 'd'.repeat(64) },
  ]) assert.equal((await send(JSON.stringify(value))).status, 409);
  assert.equal((await send(JSON.stringify(input), { Origin: 'https://unrelated.example' })).status, 403);
  assert.equal((await send(JSON.stringify(input), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await send('{')).status, 400);
  assert.equal((await send(JSON.stringify({ ...input, brief: 'a'.repeat(25_000) }))).status, 413);
  assert.deepEqual(checked, []);
  assert.deepEqual(quoted, []);

  const match = await send(JSON.stringify(input));
  assert.equal(match.status, 200);
  assert.deepEqual((await match.json()).quote, {
    status: 'verified_settlement', transaction: tx, newLicenceSpendMicroCcd: '0',
  });
  assert.deepEqual(checked, [{ request: pinned, scope: { scope: pinned.scope, assetHash: pinned.assetHash, allowExpired: true } }]);
  assert.deepEqual(quoted, [{ brief: input.brief, apiKey: 'test-key', campaign: { name: 'Test campaign', tx } }]);
});

test('expired ungranted campaigns and concurrent requests consume no inference', async (t) => {
  const publisher = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { send } = await openWorkspace(t, {
    async checkPublisher() {
      started.resolve();
      return publisher.promise;
    },
    async quote() { assert.fail('The workspace should not call inference for these requests.'); },
  });
  const first = send(JSON.stringify(input));
  await started.promise;
  assert.equal((await (await send(JSON.stringify(input))).json()).code, 'BRIEF_BUSY');
  publisher.resolve({ phase: 'expired', tx: null });
  assert.equal((await (await first).json()).code, 'BRAND_RELEASE_EXPIRED');
});
