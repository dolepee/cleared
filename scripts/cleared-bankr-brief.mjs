import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const endpoint = 'https://llm.bankr.bot/v1/chat/completions';
const model = 'deepseek-v4-flash';
const maxBriefBytes = 4096;
const maxArgumentBytes = 2048;
const contextTool = 'get_campaign_context';
const rightsTool = 'check_campaign_rights';
const instructions = [
  'Convert the producer brief into at most one check_campaign_rights call. You can only request a rights check.',
  'Use the trusted campaign context for values that the producer explicitly keeps. Preserve requested changes to licensee, channel, territory and dates for Cleared to check.',
  'If any required placement field or the requested cut is unclear, ask for clarification without a tool call. Set media to changed if the producer requests a change to the delivered MP4.',
  'Pass licenceCapCcd only when the producer explicitly supplies a test CCD cap for licensing. An ad budget is separate. Never infer approval, claim settlement, or suggest making a payment yourself.',
].join(' ');

export class BriefError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function ensure(condition, code, message) {
  if (!condition) throw new BriefError(code, message);
}

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function toolResult(result) {
  ensure(result?.isError !== true && object(result?.structuredContent),
    'CLEARED_TOOL_UNAVAILABLE', 'Cleared could not validate the request. Verify the brief before relying on it.');
  return result.structuredContent;
}

function inferenceDetails(response) {
  const reported = response.model;
  return { gateway: 'Bankr', requestedModel: model,
    ...(typeof reported === 'string' && /^[\w./:-]{1,96}$/.test(reported) && { model: reported }),
    ...(Number.isSafeInteger(response.usage?.total_tokens) && response.usage.total_tokens >= 0 &&
      { totalTokens: response.usage.total_tokens }) };
}

async function callBankr({ apiKey, context, tool, brief, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 1024, stream: false, tool_choice: 'auto',
        messages: [{ role: 'system', content: instructions },
          { role: 'system', content: `Trusted campaign context: ${JSON.stringify(context)}` },
          { role: 'user', content: brief }],
        tools: [{ type: 'function', function: { name: rightsTool, description: tool.description, parameters: tool.inputSchema } }],
      }),
    });
  } catch { throw new BriefError('BANKR_UNAVAILABLE', 'The Bankr inference request did not complete.'); }
  if (response.status === 401 || response.status === 403) {
    throw new BriefError('BANKR_AUTH', 'Bankr did not accept the configured LLM credential.');
  }
  if (response.status === 402) throw new BriefError('BANKR_CREDITS', 'Bankr did not have sufficient available inference credits.');
  if (response.status === 429) throw new BriefError('BANKR_RATE_LIMIT', 'Bankr rate-limited the inference request.');
  ensure(response.ok, 'BANKR_UNAVAILABLE', 'Bankr could not complete the inference request.');
  try { return await response.json(); }
  catch { throw new BriefError('BANKR_INVALID_RESPONSE', 'Bankr returned an unreadable inference response.'); }
}

function checkedArguments(call, tool) {
  const raw = call?.function?.arguments;
  const message = 'DeepSeek returned a rights request Cleared could not validate.';
  ensure(call?.type === 'function' && call.function?.name === rightsTool && typeof raw === 'string' &&
    Buffer.byteLength(raw) <= maxArgumentBytes, 'BANKR_INVALID_TOOL_CALL', message);
  let input;
  try { input = JSON.parse(raw); }
  catch { throw new BriefError('BANKR_INVALID_TOOL_CALL', message); }
  ensure(object(input) && Object.keys(input).every((key) => Object.hasOwn(tool.inputSchema.properties, key)),
    'BANKR_INVALID_TOOL_CALL', message);
  return input;
}

export async function quoteProducerBrief({ client, apiKey, brief, fetchImpl = fetch }) {
  ensure(typeof apiKey === 'string' && apiKey.trim() && !/[\r\n]/.test(apiKey), 'BANKR_KEY_REQUIRED',
    'Set BANKR_LLM_KEY in the local environment.');
  ensure(typeof brief === 'string' && brief.trim() && Buffer.byteLength(brief) <= maxBriefBytes,
    'INVALID_BRIEF', 'Supply a producer brief of at most 4 KiB.');
  const { tools } = await client.listTools();
  const tool = tools.find(({ name }) => name === rightsTool);
  ensure(tool?.annotations?.readOnlyHint === true && object(tool.inputSchema?.properties) &&
    tools.some(({ name, annotations }) => name === contextTool && annotations?.readOnlyHint === true),
  'CLEARED_TOOL_UNAVAILABLE', 'The local Cleared MCP server did not expose its rights verification tools.');
  const context = toolResult(await client.callTool({ name: contextTool, arguments: {} }));
  const response = await callBankr({ apiKey: apiKey.trim(), context, tool, brief: brief.trim(), fetchImpl });
  const choice = response?.choices?.[0];
  ensure(choice?.message?.role === 'assistant' && choice.finish_reason !== 'length' && choice.finish_reason !== 'content_filter',
    'BANKR_INVALID_RESPONSE', 'DeepSeek did not return a complete rights request.');
  const inference = inferenceDetails(response);
  const calls = choice.message.tool_calls ?? [];
  ensure(Array.isArray(calls) && calls.length <= 1, 'BANKR_INVALID_TOOL_CALL', 'DeepSeek must return a single Cleared rights request.');
  if (calls.length === 0) return { status: 'clarification_required', inference,
    message: 'Confirm the licensee, channel, territory, UTC dates and whether the MP4 changes before checking its rights.' };
  const requested = checkedArguments(calls[0], tool);
  const quote = toolResult(await client.callTool({ name: rightsTool, arguments: requested }));
  return { inference, requested, quote };
}

async function readBrief(input) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of input) {
      size += chunk.length;
      ensure(size <= maxBriefBytes, 'INVALID_BRIEF', 'Supply a producer brief of at most 4 KiB.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof BriefError) throw error;
    throw new BriefError('INVALID_BRIEF', 'Could not read the producer brief.');
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const usage = 'Usage: node scripts/cleared-bankr-brief.mjs --campaign <manifest.json> [--brief <text file>]. Omit --brief to read stdin.';
  const { values } = parseArgs({ options: { campaign: { type: 'string' }, brief: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) { console.log(usage); return; }
  ensure(values.campaign && (values.brief || !process.stdin.isTTY), 'INVALID_ARGUMENTS', usage);
  const apiKey = process.env.BANKR_LLM_KEY;
  ensure(apiKey?.trim(), 'BANKR_KEY_REQUIRED', 'Set BANKR_LLM_KEY in the local environment.');
  const brief = await readBrief(values.brief ? createReadStream(resolve(values.brief)) : process.stdin);
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'), import('@modelcontextprotocol/sdk/client/stdio.js'),
  ]);
  const client = new Client({ name: 'cleared-bankr-brief', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('./cleared-mcp.mjs', import.meta.url)),
    '--campaign', resolve(values.campaign)], env: {}, stderr: 'ignore' });
  try {
    await client.connect(transport);
    console.log(JSON.stringify(await quoteProducerBrief({ client, apiKey, brief }), null, 2));
  } finally { await client.close(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    const safe = error instanceof BriefError;
    console.error(JSON.stringify(safe ? { code: error.code, message: error.message } :
      { code: 'CLEARED_TOOL_UNAVAILABLE', message: 'Could not start or query the local rights checker.' }));
    process.exitCode = 1;
  });
}
