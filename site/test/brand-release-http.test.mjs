import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrandReleaseServer } from '../../scripts/serve-brand-release.mjs';

const bytes = Buffer.from('sample media');
const record = {
  outputSha256: 'a'.repeat(64), purchases: ['private purchase'], verifiedAt: 'private verification',
  placement: { start: '2030-06-01', endExclusive: '2030-06-02', licensee: 'private licensee' },
};
const release = { bytes, record };
const start = Date.parse('2030-06-01T00:00:00Z');
const end = Date.parse('2030-06-02T00:00:00Z');

async function request(server, url, { method = 'GET', headers = {} } = {}) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(statusCode, fields = {}) {
      this.statusCode = statusCode;
      this.headersSent = true;
      for (const [name, value] of Object.entries(fields)) this.setHeader(name, value);
      return this;
    },
    end(body) { this.body = body; },
  };
  await server.listeners('request')[0]({ url, method, headers: { host: '127.0.0.1:8788', ...headers } }, response);
  return response;
}

test('the delivery window opens at UTC start and closes even if a read crosses exclusive end', async () => {
  let clock = start - 1;
  let crossMidnight = false;
  const server = createBrandReleaseServer({ destination: '/brand', now: () => clock, readRelease: async () => {
    if (crossMidnight) clock = end;
    return release;
  } });
  const early = await request(server, '/campaign.mp4', { headers: { range: 'bytes=0-2' } });
  assert.equal(early.statusCode, 404);
  assert.equal(early.body, undefined);
  assert.equal(JSON.parse((await request(server, '/status')).body).status, 'scheduled');
  clock = start;
  assert.equal((await request(server, '/campaign.mp4')).statusCode, 200);
  clock = end - 1;
  assert.equal((await request(server, '/campaign.mp4')).statusCode, 200);
  crossMidnight = true;
  const expired = await request(server, '/campaign.mp4', { headers: { range: 'bytes=0-2' } });
  assert.equal(expired.statusCode, 404);
  assert.equal(expired.body, undefined);
  assert.equal(JSON.parse((await request(server, '/status')).body).status, 'expired');
});

test('the active cut supports GET, HEAD and a single byte range without caching', async () => {
  const server = createBrandReleaseServer({ destination: '/brand', now: () => start, readRelease: async () => release });
  const full = await request(server, '/campaign.mp4');
  assert.equal(full.statusCode, 200);
  assert.deepEqual(full.body, bytes);
  assert.equal(full.headers['cache-control'], 'no-store, max-age=0');
  assert.equal(full.headers['content-type'], 'video/mp4');
  const head = await request(server, '/campaign.mp4', { method: 'HEAD' });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-length'], bytes.length);
  assert.equal(head.body, undefined);
  const partial = await request(server, '/campaign.mp4', { headers: { range: 'bytes=2-7' } });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.headers['content-range'], `bytes 2-7/${bytes.length}`);
  assert.deepEqual(partial.body, bytes.subarray(2, 8));
  assert.equal((await request(server, '/campaign.mp4', { headers: { range: 'bytes=98-' } })).statusCode, 416);
  const stale = await request(server, '/campaign.mp4', { headers: { range: 'bytes=2-7', 'if-range': '"stale"' } });
  assert.equal(stale.statusCode, 200);
  assert.deepEqual(stale.body, bytes);
});

test('unsupported methods, paths and hosts never read the release, and status omits private metadata', async () => {
  let reads = 0;
  const server = createBrandReleaseServer({ destination: '/brand', now: () => start, readRelease: async () => {
    reads += 1;
    if (reads > 1) throw new Error('private store error');
    return release;
  } });
  for (const [method, path, expected] of [['PUT', '/campaign.mp4', 405], ['HEAD', '/status', 405],
    ['GET', '/receipt.json', 404], ['GET', '/soundtrack.m4a', 404]]) {
    assert.equal((await request(server, path, { method })).statusCode, expected);
  }
  assert.equal((await request(server, '/campaign.mp4', { headers: { host: 'external.example' } })).statusCode, 403);
  assert.equal(reads, 0);
  const summary = await request(server, '/status');
  assert.equal(summary.statusCode, 200);
  assert.deepEqual(JSON.parse(summary.body), { status: 'active', outputSha256: record.outputSha256,
    start: '2030-06-01', endExclusive: '2030-06-02' });
  const failure = await request(server, '/status');
  assert.equal(failure.statusCode, 503);
  assert.deepEqual(JSON.parse(failure.body), { status: 'unavailable' });
});
