import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createBrandDelivery } from '../../scripts/brand-pages-delivery.mjs';

const asset = new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50]);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const release = {
  commit: 'a'.repeat(40), sha256: hash(asset), tx: 'b'.repeat(64), start: '2026-12-01', originalEnd: '2026-12-08',
  endExclusive: '2026-12-15', territory: 'US', channel: 'paid-social',
};
const fetchAt = (handle, path = '/campaign.mp4', options) => handle(new Request(`https://brand.test${path}`, options));
const asBytes = async (response) => new Uint8Array(await response.arrayBuffer());

test('opens at the first midnight and serves the identical file on both sides of the old cutoff', async () => {
  let clock = Date.parse('2026-11-30T23:59:59.999Z');
  const handle = createBrandDelivery({ release, asset, now: () => clock });
  assert.equal(fetchAt(handle).status, 404);
  assert.equal((await fetchAt(handle, '/status').json()).status, 'scheduled');

  for (const [at, phase] of [['2026-12-01T00:00:00.000Z', 'baseline'], ['2026-12-07T23:59:59.999Z', 'baseline'],
    ['2026-12-08T00:00:00.000Z', 'extension'], ['2026-12-08T00:00:00.001Z', 'extension'],
    ['2026-12-14T23:59:59.999Z', 'extension']]) {
    clock = Date.parse(at);
    const video = fetchAt(handle);
    assert.equal(video.status, 200);
    assert.equal(video.headers.get('ETag'), `"${release.sha256}"`);
    assert.equal(video.headers.get('X-Cleared-Release-Phase'), phase);
    assert.equal(hash(await asBytes(video)), release.sha256);
  }

  clock = Date.parse('2026-12-15T00:00:00.000Z');
  for (const options of [{}, { headers: { Range: 'bytes=0-1', 'If-Range': `"${release.sha256}"` } },
    { headers: { 'If-None-Match': `"${release.sha256}"` } }, { method: 'HEAD' }]) {
    const denied = fetchAt(handle, '/campaign.mp4', options);
    assert.equal(denied.status, 404);
    assert.equal(denied.headers.get('Cache-Control'), 'no-store, max-age=0');
    assert.equal((await asBytes(denied)).length, 0);
  }
  assert.equal((await fetchAt(handle, '/status').json()).status, 'expired');
});

test('projects the old cutoff onto the configured time and reports the exact release snapshot', async () => {
  const cutover = '2026-11-22T15:30:00.000Z';
  let clock = Date.parse(cutover) - 1;
  const handle = createBrandDelivery({ release, asset, cutover, now: () => clock });
  const forgedClock = { headers: { 'X-Cleared-Request-Simulated-At': '2000-01-01T00:00:00.000Z' } };
  const before = await fetchAt(handle, '/status', forgedClock).json();
  assert.equal(before.phase, 'baseline');
  assert.equal(before.simulatedAt, '2026-12-07T23:59:59.999Z');
  assert.equal(before.clockMode, 'synthetic-utc-offset');
  assert.equal(before.wallClockCutover, cutover);
  assert.equal(before.wallClockExpiry, '2026-11-29T15:30:00.000Z');
  for (const [key, value] of Object.entries(release)) assert.equal(before[key], value);
  clock += 1;
  const after = fetchAt(handle);
  assert.equal(after.status, 200);
  assert.equal(after.headers.get('X-Cleared-Release-Phase'), 'extension');
  assert.equal(after.headers.get('X-Cleared-Request-Simulated-At'), '2026-12-08T00:00:00.000Z');
  assert.equal(after.headers.get('X-Cleared-Territory'), 'US');
  clock = Date.parse(before.wallClockExpiry);
  assert.equal(fetchAt(handle).status, 404);
});

test('a signed baseline alone stops serving at the old cutoff', async () => {
  let clock = Date.parse('2026-12-07T23:59:59.999Z');
  const baseline = { ...release, endExclusive: release.originalEnd, tx: null };
  const handle = createBrandDelivery({ release: baseline, asset, now: () => clock });
  assert.equal(fetchAt(handle).status, 200);
  const status = await fetchAt(handle, '/status').json();
  assert.equal(status.phase, 'baseline');
  assert.equal(status.tx, null);
  assert.doesNotMatch(await fetchAt(handle, '/').text(), /Check the Concordium grant/);
  clock += 1;
  assert.equal(fetchAt(handle).status, 404);
  assert.equal((await fetchAt(handle, '/status').json()).status, 'expired');
});

test('offers browser HEAD and byte-range playback with PR #29 range semantics', async () => {
  const handle = createBrandDelivery({ release, asset, now: () => Date.parse('2026-12-08T00:00:00.000Z') });
  const head = fetchAt(handle, '/campaign.mp4', { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(asset.length));
  assert.equal(head.headers.get('Content-Type'), 'video/mp4');
  assert.equal(head.headers.get('Accept-Ranges'), 'bytes');
  assert.equal((await asBytes(head)).length, 0);

  for (const [range, first, last] of [['bytes=0-1', 0, 1], ['bytes=-3', 9, 11], ['bytes=7-', 7, 11]]) {
    const partial = fetchAt(handle, '/campaign.mp4', { headers: { Range: range } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), `bytes ${first}-${last}/${asset.length}`);
    assert.deepEqual(await asBytes(partial), asset.subarray(first, last + 1));
  }
  const invalid = fetchAt(handle, '/campaign.mp4', { headers: { Range: 'bytes=12-13' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('Content-Range'), `bytes */${asset.length}`);
  const stale = fetchAt(handle, '/campaign.mp4', { headers: { Range: 'bytes=0-1', 'If-Range': '"stale"' } });
  assert.equal(stale.status, 200);
  assert.deepEqual(await asBytes(stale), asset);
});

test('denies writes, query clock inputs and direct access to bundled files', async () => {
  const handle = createBrandDelivery({ release, asset, now: () => Date.parse('2026-12-08T00:00:00.000Z') });
  for (const path of ['/campaign.mp4?at=2026-12-01', '/campaign.mp4?', '/campaign%2Emp4', '/status?territory=EU',
    '/operator/publish', '/_worker.js', '/delivery.mjs', '/candidate.mp4', '/_private/campaign.mp4']) {
    assert.equal(fetchAt(handle, path).status, 404, path);
  }
  for (const path of ['/', '/status', '/campaign.mp4']) {
    assert.equal(fetchAt(handle, path, { method: 'POST' }).status, 405, path);
  }
  const page = fetchAt(handle, '/');
  assert.match(await page.text(), /<video controls[^>]+src="\/campaign\.mp4"/);
  assert.match(page.headers.get('Content-Security-Policy'), /default-src 'none'/);
});

test('fails closed for malformed release data or an unavailable clock', () => {
  for (const patch of [{ start: '2026-11-31' }, { originalEnd: release.endExclusive }, { tx: '' }, { tx: null },
    { channel: undefined }]) {
    assert.throws(() => createBrandDelivery({ release: { ...release, ...patch }, asset }), TypeError);
  }
  assert.throws(() => createBrandDelivery({ release, asset, cutover: '2026-11-31T00:00:00Z' }), TypeError);
  assert.equal(fetchAt(createBrandDelivery({ release, asset, now: () => NaN })).status, 503);
});
