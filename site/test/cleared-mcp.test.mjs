import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = new URL('../../', import.meta.url);
const path = (name) => fileURLToPath(new URL(name, root));

test('Cleared MCP describes its campaign and refuses changes outside the pinned rights', async (t) => {
  const client = new Client({ name: 'cleared-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path('scripts/cleared-mcp.mjs'),
    '--campaign', path('examples/testnet-workspace-renewal/agent-campaign.json')] });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ['check_campaign_rights', 'get_campaign_context']);
  assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint));

  const context = await client.callTool({ name: 'get_campaign_context', arguments: {} });
  const { licensee, channel, territory, start, endExclusive } = context.structuredContent.brandPlacement;
  assert.equal(context.structuredContent.originalCutoffUtc, start);
  const options = { licensee, channel, territory, start, endExclusive, media: 'unchanged' };

  for (const [change, code] of [
    [{ licensee: 'A different brand' }, 'SCOPE_MISMATCH'],
    [{ territory: 'EU' }, 'SCOPE_MISMATCH'],
    [{ channel: 'organic' }, 'SCOPE_MISMATCH'],
    [{ endExclusive: '2026-12-22' }, 'SCOPE_MISMATCH'],
    [{ media: 'changed' }, 'NEW_CLEARANCE_REQUIRED'],
    [{ media: 'unclear' }, 'CONFIRM_CUT'],
  ]) {
    const verification = await client.callTool({ name: 'check_campaign_rights', arguments: { ...options, ...change } });
    assert.equal(verification.structuredContent?.status, 'blocked');
    assert.equal(verification.structuredContent?.code, code);
  }
});
