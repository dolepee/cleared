import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brandReleaseStatus, readBrandRelease } from './brand-release-store.mjs';
import { createBrandOperator } from './brand-operator.mjs';

const loopbackHost = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;

function requestedRange(header, size) {
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const [, first, last] = match;
  if (!first) {
    const length = Number(last);
    return length > 0 ? [Math.max(0, size - length), size - 1] : null;
  }
  const start = Number(first);
  const end = last ? Math.min(size - 1, Number(last)) : size - 1;
  return start <= end ? [start, end] : null;
}

function sendStatus(response, code, result) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(`${JSON.stringify(result)}\n`);
}

export function createBrandReleaseServer({ destination, readRelease = readBrandRelease, now = Date.now, operatorToken }) {
  const operator = operatorToken ? createBrandOperator(destination, operatorToken, now) : null;
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store, max-age=0');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    if (!loopbackHost.test(request.headers.host ?? '')) {
      response.writeHead(403).end();
      return;
    }
    const path = request.url?.split('?')[0];
    if (operator && path?.startsWith('/operator/')) {
      await operator(request, response, path);
      return;
    }
    if (path !== '/status' && path !== '/campaign.mp4') {
      response.writeHead(404).end();
      return;
    }
    const media = path === '/campaign.mp4';
    if (request.method !== 'GET' && !(media && request.method === 'HEAD')) {
      response.writeHead(405, { Allow: media ? 'GET, HEAD' : 'GET' }).end();
      return;
    }

    try {
      const release = await readRelease(destination, { now: now() });
      // A file read can cross midnight. Apply the calendar again before serving.
      const status = release ? brandReleaseStatus(release.record, now()) : 'empty';
      if (!media) {
        const detail = release && { outputSha256: release.record.outputSha256,
          start: release.record.placement.start, endExclusive: release.record.placement.endExclusive };
        sendStatus(response, 200, { status, ...detail });
        return;
      }
      if (status !== 'active') {
        response.writeHead(404).end();
        return;
      }
      const { bytes } = release;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('Missing active release bytes');
      const etag = `"${release.record.outputSha256}"`;
      const ifRange = request.headers['if-range'];
      const range = request.method === 'GET' && (!ifRange || ifRange === etag) ? request.headers.range : undefined;
      const bounds = range === undefined ? [0, bytes.length - 1] : requestedRange(range, bytes.length);
      if (!bounds) {
        response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
        return;
      }
      const [start, end] = bounds;
      response.writeHead(range === undefined ? 200 : 206, {
        'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Content-Length': end - start + 1, ETag: etag,
        ...(range !== undefined && { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` }),
      });
      response.end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    } catch {
      if (response.headersSent) response.destroy();
      else if (media) response.writeHead(503).end();
      else sendStatus(response, 503, { status: 'unavailable' });
    }
  });
}

function main() {
  const { values } = parseArgs({ options: {
    destination: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' }, operator: { type: 'boolean' },
  } });
  const usage = 'Usage: node scripts/serve-brand-release.mjs --destination <local directory> [--port 8788] [--operator]';
  if (values.help) {
    console.log(usage);
    return;
  }
  const port = Number(values.port ?? '8788');
  if (!values.destination || !/^\d{1,5}$/.test(values.port ?? '8788') || port > 65535) throw new Error(usage);
  const operatorToken = values.operator ? randomBytes(32).toString('base64url') : undefined;
  const server = createBrandReleaseServer({ destination: resolve(values.destination), operatorToken });
  server.on('error', (error) => {
    console.error(`Brand release server could not listen: ${error.code ?? 'SERVER_ERROR'}`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    console.log(operatorToken ? `Open the brand operator on this computer at ${origin}/operator/#${operatorToken}` :
      `Brand release serving at ${origin}`);
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
