import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { MAX_COMPOSITION_PACKAGE_BYTES } from '../site/release-package.mjs';
import { ensure, VerificationError } from '../site/rights-scope.mjs';
import { brandReleaseStatus, publishBrandRelease, readBrandPlacement, readBrandRelease } from './brand-release-store.mjs';

const assets = new Map([
  ['/operator/', ['index.html', 'text/html']],
  ['/operator/app.js', ['app.js', 'text/javascript']],
  ['/operator/style.css', ['style.css', 'text/css']],
]);
const maxUploadBytes = MAX_COMPOSITION_PACKAGE_BYTES + 64 * 1024;

function send(response, code, result) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(`${JSON.stringify(result)}\n`);
}

async function handoff(request) {
  const contentType = request.headers['content-type'] ?? '';
  const length = Number(request.headers['content-length']);
  ensure(Number.isSafeInteger(length) && length > 0 && length <= maxUploadBytes, 'UPLOAD_SIZE',
    'Choose a release package and sources within the supported upload size.');
  ensure(/^multipart\/form-data\s*;/i.test(contentType), 'INVALID_UPLOAD', 'Choose files in the operator form.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    ensure(size <= length, 'UPLOAD_SIZE', 'The upload exceeded its declared size.');
    chunks.push(chunk);
  }
  ensure(size === length, 'INVALID_UPLOAD', 'The upload did not finish. Select the files and retry.');
  let form;
  try { form = await new Response(new Blob(chunks), { headers: { 'Content-Type': contentType } }).formData(); }
  catch { throw new VerificationError('INVALID_UPLOAD', 'The upload could not be read. Select the files and retry.'); }
  const files = new Map();
  for (const [role, file] of form) {
    ensure(['package', 'video', 'audio'].includes(role) && file instanceof Blob && !files.has(role), 'INVALID_UPLOAD',
      'Choose one package and at most one original file for each source.');
    files.set(role, file.size > 0 ? file : undefined);
  }
  ensure(files.get('package'), 'INVALID_UPLOAD', 'Choose a nonempty cut-and-receipt or full release ZIP.');
  return Object.fromEntries(files);
}

export function createBrandOperator(destination, token, now) {
  const secret = Buffer.from(token);
  let publishing = false;

  return async (request, response, path) => {
    const authority = `127.0.0.1:${request.socket.localPort}`;
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (request.headers.host !== authority) {
      response.writeHead(403).end();
      return;
    }

    const asset = assets.get(path);
    const publish = path === '/operator/publish';
    const policy = path === '/operator/placement';
    const status = path === '/operator/status';
    const method = publish ? 'POST' : 'GET';
    if (!(asset || publish || policy || status)) return response.writeHead(404).end();
    if (request.method !== method) return response.writeHead(405, { Allow: method }).end();
    if (!asset) {
      const candidate = Buffer.from(request.headers['x-cleared-operator-token'] ?? '');
      if ((publish && request.headers.origin !== `http://${authority}`) || candidate.length !== secret.length ||
        !timingSafeEqual(candidate, secret)) {
        return send(response, 403, { code: 'OPERATOR_ACCESS', message: 'Open the private operator link printed in your terminal.' });
      }
    }

    try {
      if (asset) {
        const [name, type] = asset;
        const bytes = await readFile(new URL(`./brand-operator/${name}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(bytes);
      } else if (policy) {
        send(response, 200, await readBrandPlacement(destination));
      } else if (status) {
        const release = await readBrandRelease(destination, { now: now() });
        send(response, 200, release ? { status: brandReleaseStatus(release.record, now()), placement: release.record.placement,
          outputSha256: release.record.outputSha256 } : { status: 'empty' });
      } else {
        if (publishing) return send(response, 409, { code: 'PUBLISH_IN_PROGRESS', message: 'A release is being checked in this slot.' });
        publishing = true;
        try {
          const policyVersion = request.headers['x-cleared-policy-version'] ?? '';
          ensure(/^[a-f0-9]{64}$/.test(policyVersion), 'INVALID_BRIEF', 'Load the brand’s placement before publishing.');
          const result = await publishBrandRelease({ destination, policyVersion, ...await handoff(request) });
          send(response, 200, { status: result.status, committed: result.committed, outputSha256: result.record.outputSha256 });
        } finally { publishing = false; }
      }
    } catch (error) {
      if (response.headersSent) response.destroy();
      else if (error instanceof VerificationError) send(response, 422, { code: error.code, message: error.message });
      else send(response, 503, { code: 'OPERATOR_UNAVAILABLE', message: 'Could not read the local destination or complete verification. Check the destination setup and try again.' });
    }
  };
}
