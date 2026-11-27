import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteProducerBrief } from '../../scripts/cleared-bankr-brief.mjs';

const key = 'fixture-llm-key';
const placement = { licensee: 'North Brisa', channel: 'paid-social', territory: 'US', start: '2026-12-09', endExclusive: '2026-12-16' };
const input = { ...placement, media: 'unchanged', licenceCapCcd: '0.65' };
const quote = { status: 'agency_approval_required', offerId: '15', priceMicroCcd: '650000' };
const blocked = { status: 'blocked', code: 'SCOPE_MISMATCH' };
const tool = { name: 'check_campaign_rights', description: 'Check exact scope.', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: Object.fromEntries(Object.keys(input).map((field) => [field, { type: 'string' }])) } };

function fixture() {
  const calls = [];
  const context = { campaign: 'North Brisa', brandPlacement: placement, originalCutoffUtc: placement.start };
  return { calls, context, options: { apiKey: key, brief: 'Keep the approved ad for another week. License cap 0.65 test CCD.',
    client: {
      async listTools() { return { tools: [tool, { name: 'get_campaign_context', annotations: { readOnlyHint: true } },
        { name: 'fund_mandate' }] }; },
      async callTool(request) {
        calls.push(request);
        if (request.name === 'get_campaign_context') return { structuredContent: context };
        assert.equal(request.name, 'check_campaign_rights');
        return { structuredContent: request.arguments.territory === 'US' ? quote : blocked };
      },
    } } };
}

const toolCall = (args = input, name = tool.name) => ({ id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } });
const completion = (calls, extra = {}) => Response.json({ model: 'deepseek-v4-flash', usage: { total_tokens: 230 },
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Assistant text is not rights evidence.', tool_calls: calls }, ...extra }] });

test('a single Bankr request advertises only the rights tool and returns the actual MCP quote', async () => {
  const { calls, context, options } = fixture();
  let inferenceRequests = 0;
  const result = await quoteProducerBrief({ ...options, async fetchImpl(url, request) {
    inferenceRequests += 1;
    assert.equal(url, 'https://llm.bankr.bot/v1/chat/completions');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, `Bearer ${key}`);
    assert.ok(!request.body.includes(key));
    const payload = JSON.parse(request.body);
    assert.equal(payload.messages.at(-1).content, options.brief);
    assert.ok(payload.messages.some(({ content }) => content.includes(JSON.stringify(context))));
    assert.equal(payload.max_tokens, 1024);
    assert.deepEqual(payload.tools, [{ type: 'function', function: { name: tool.name,
      parameters: tool.inputSchema, description: tool.description } }]);
    return completion([toolCall()]);
  } });
  assert.equal(inferenceRequests, 1);
  assert.deepEqual(calls, [{ name: 'get_campaign_context', arguments: {} }, { name: tool.name, arguments: input }]);
  assert.deepEqual(result, { inference: { gateway: 'Bankr', requestedModel: 'deepseek-v4-flash', model: 'deepseek-v4-flash', totalTokens: 230 },
    requested: input, quote });
});

test('an explicit changed territory reaches the rights checker and its refusal is returned unchanged', async () => {
  const { options } = fixture();
  const requested = { ...input, territory: 'EU' };
  const result = await quoteProducerBrief({ ...options, fetchImpl: async () => completion([toolCall(requested)]) });
  assert.deepEqual(result.requested, requested);
  assert.deepEqual(result.quote, blocked);
});

test('ambiguity, unknown tools, duplicate calls, foreign fields and incomplete responses cannot reach rights checking', async () => {
  const { calls, options } = fixture();
  const clarify = await quoteProducerBrief({ ...options, fetchImpl: async () => completion(undefined) });
  assert.equal(clarify.status, 'clarification_required');
  for (const bad of [[toolCall(input, 'fund_mandate')], [toolCall(), toolCall()], [toolCall({ ...input, file: 'elsewhere' })],
    [{ ...toolCall(), function: { name: tool.name, arguments: '{' } }]]) {
    await assert.rejects(quoteProducerBrief({ ...options, fetchImpl: async () => completion(bad) }), { code: 'BANKR_INVALID_TOOL_CALL' });
  }
  await assert.rejects(quoteProducerBrief({ ...options, fetchImpl: async () => completion([toolCall()], { finish_reason: 'length' }) }),
    { code: 'BANKR_INVALID_RESPONSE' });
  assert.ok(calls.every(({ name }) => name === 'get_campaign_context'));
});

test('missing credentials and gateway failures surface safe errors without a rights check', async () => {
  const { calls, options } = fixture();
  const forbidden = async () => { throw new Error('must not fetch'); };
  await assert.rejects(quoteProducerBrief({ ...options, apiKey: undefined, fetchImpl: forbidden }), { code: 'BANKR_KEY_REQUIRED' });
  await assert.rejects(quoteProducerBrief({ ...options, brief: 'x'.repeat(4097), fetchImpl: forbidden }), { code: 'INVALID_BRIEF' });
  assert.deepEqual(calls, []);
  for (const [status, code] of [[401, 'BANKR_AUTH'], [402, 'BANKR_CREDITS'], [429, 'BANKR_RATE_LIMIT']]) {
    await assert.rejects(quoteProducerBrief({ ...options, fetchImpl: async () => new Response(key, { status }) }), (error) => {
      assert.equal(error.code, code);
      assert.ok(!error.message.includes(key));
      return true;
    });
  }
  assert.ok(calls.every(({ name }) => name === 'get_campaign_context'));
});
