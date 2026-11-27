import { createReadStream, openAsBlob } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { sha256Hex } from '../site/buyer.mjs';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { checkRenewalPublisher, readRenewalRequest } from '../site/renewal-request.mjs';
import { ensure, plainObject, VerificationError } from '../site/rights-scope.mjs';
import { BriefError, quoteProducerBrief } from './cleared-bankr-brief.mjs';
import { createClearedMcpServer } from './cleared-mcp.mjs';

const host = '127.0.0.1';
const endpoint = '/api/local-brief';
const maxBriefBytes = 4096;
const maxRequestBytes = 24_576;
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.woff2': 'font/woff2',
};

const sendJson = (response, status, body) =>
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));

export async function loadWorkspaceCampaign(requestPath, filePath) {
  const [packet, file] = await Promise.all([
    openAsBlob(requestPath), openAsBlob(filePath, { type: 'video/mp4' }),
  ]);
  const request = await readRenewalRequest(packet);
  ensure(file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES &&
    await sha256Hex(await file.arrayBuffer()) === request.assetHash, 'FILE_MISMATCH',
  'Choose the exact finished ad selected by the brand.');
  return {
    request,
    campaign: { name: request.scope.licensee, config: request.policy, expected: request.policy.expected,
      scope: request.scope, authorization: new Blob([JSON.stringify(request.authorization)]), card: request.card, file },
  };
}

async function readInput(request) {
  let size = 0;
  const chunks = [];
  // Keep the socket open long enough to return a useful 4xx on an oversized request.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBytes) {
      request.resume();
      throw new BriefError('BRIEF_TOO_LARGE', 'Use a producer brief of at most 4 KiB.');
    }
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new BriefError('INVALID_BRIEF', 'Send a JSON producer brief for this campaign.'); }
  if (!plainObject(body) || Object.keys(body).length !== 4 ||
    typeof body.brief !== 'string' || !body.brief.trim() || Buffer.byteLength(body.brief) > maxBriefBytes) {
    throw new BriefError('INVALID_BRIEF', 'Use a producer brief of at most 4 KiB.');
  }
  return body;
}

async function quoteLocally({ campaign, apiKey, brief }) {
  const client = new Client({ name: 'cleared-agency-workspace', version: '1.0.0' });
  const server = createClearedMcpServer(campaign);
  const [toServer, toClient] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(toClient);
    await client.connect(toServer);
    return await quoteProducerBrief({ client, apiKey, brief });
  } finally { await client.close(); }
}

async function serveAsset(request, response, root, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return response.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  if (!/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_.-]*$/.test(pathname)) {
    return response.writeHead(404).end();
  }
  const name = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
  const type = contentTypes[extname(name)];
  if (!type) return response.writeHead(404).end();
  const file = await realpath(resolve(root, `.${name}`)).catch(() => null);
  if (!file?.startsWith(root + sep)) return response.writeHead(404).end();
  const info = await stat(file);
  if (!info.isFile()) return response.writeHead(404).end();
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size });
  if (request.method === 'HEAD') return response.end();
  await pipeline(createReadStream(file), response);
}

export async function createWorkspaceServer({ root, trusted, apiKey, quote = quoteLocally, checkPublisher = checkRenewalPublisher }) {
  const site = await realpath(root);
  const headersFile = await readFile(resolve(site, '_headers'), 'utf8');
  const csp = headersFile.match(/^\s+Content-Security-Policy: (.+)$/m)?.[1];
  if (!csp) throw new Error('Build the Cleared site before starting the workspace.');
  let busy = false;
  return createServer({ requestTimeout: 70_000, headersTimeout: 10_000 }, async (request, response) => {
    const authority = `${host}:${request.socket.localPort}`;
    response.setHeader('Content-Security-Policy', csp);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (request.headers.host !== authority) return response.writeHead(403).end();
    const pathname = request.url?.split('?')[0];
    try {
      if (pathname !== endpoint) return await serveAsset(request, response, site, pathname ?? '');
      if (request.method === 'GET') return sendJson(response, 200, { available: true });
      if (request.method !== 'POST') return response.writeHead(405, { Allow: 'GET, POST' }).end();
      if (request.headers.origin !== `http://${authority}`) return response.writeHead(403).end();
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        return sendJson(response, 415, { code: 'BRIEF_CONTENT_TYPE', message: 'Send a JSON producer brief.' });
      }
      if (busy) return sendJson(response, 409, { code: 'BRIEF_BUSY', message: 'A producer brief is already being checked.' });
      busy = true;
      try {
        const { brief, releaseUrl, policySha256, assetHash } = await readInput(request);
        const pinned = trusted.request;
        if (releaseUrl !== pinned.releaseUrl || policySha256 !== pinned.policySha256 || assetHash !== pinned.assetHash) {
          return sendJson(response, 409, { code: 'BRIEF_CAMPAIGN_MISMATCH',
            message: 'Choose the brand request and exact cut configured for this local workspace.' });
        }
        const publisher = await checkPublisher(pinned, { scope: pinned.scope, assetHash, allowExpired: true });
        if (publisher.phase === 'expired' && !publisher.tx) {
          return sendJson(response, 409, { code: 'BRAND_RELEASE_EXPIRED', message: 'This brand publishing window has expired.' });
        }
        const result = await quote({ brief, apiKey, campaign: { ...trusted.campaign, tx: publisher.tx ?? undefined } });
        return sendJson(response, 200, result);
      } finally { busy = false; }
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error instanceof BriefError && ['BRIEF_TOO_LARGE', 'INVALID_BRIEF'].includes(error.code)) {
        return sendJson(response, error.code === 'BRIEF_TOO_LARGE' ? 413 : 400, { code: error.code, message: error.message });
      }
      if (error instanceof BriefError || error instanceof VerificationError) {
        return sendJson(response, 502, { code: error.code, message: error.message });
      }
      return sendJson(response, 503, { code: 'BRIEF_UNAVAILABLE', message: 'Could not check the producer brief. Retry before approving.' });
    }
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    request: { type: 'string' }, file: { type: 'string' }, port: { type: 'string', default: '4181' }, help: { type: 'boolean' },
  } });
  const usage = 'Usage: node scripts/serve-agency-workspace.mjs --request <brand renewal JSON> --file <exact MP4> [--port 4181]';
  if (values.help) return console.log(usage);
  const port = Number(values.port);
  if (!values.request || !values.file || !/^\d{1,5}$/.test(values.port) || port > 65535) throw new Error(usage);
  const apiKey = process.env.BANKR_LLM_KEY;
  if (!apiKey?.trim()) throw new Error('Load BANKR_LLM_KEY into the local environment before starting the workspace.');
  const trusted = await loadWorkspaceCampaign(values.request, values.file);
  const root = fileURLToPath(new URL('../build/site/', import.meta.url));
  const server = await createWorkspaceServer({ root, trusted, apiKey });
  server.on('error', () => {
    console.error('Could not listen on the requested local port.');
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Open Cleared at http://${host}:${server.address().port}/workspace/`));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof VerificationError || !error.code ? error.message : 'Could not start the local workspace. Check the site build and input files.');
    process.exitCode = 1;
  });
}
