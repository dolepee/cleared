import { releaseWindowStatus, requestedByteRange } from './brand-delivery.mjs';

const paths = new Set(['/', '/status', '/campaign.mp4']);
const asIso = (time) => new Date(time).toISOString();
const hex = (text, length) => typeof text === 'string' && text.length === length && /^[a-f0-9]+$/.test(text);
const scopeField = (value) => typeof value === 'string' && value.length > 0 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const escapeText = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function midnight(date) {
  const time = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || time < 0 || asIso(time).slice(0, 10) !== date) {
    throw new TypeError('Expected a UTC release date.');
  }
  return time;
}

export function projectedCutoffAt(cutover, clockRate) {
  const projected = cutover === null ? null : Date.parse(cutover);
  if (cutover !== null && (typeof cutover !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(cutover) ||
      !Number.isFinite(projected) || asIso(projected) !== cutover.replace(/(\d{2}:\d{2}:\d{2})Z$/, '$1.000Z'))) {
    throw new TypeError('Invalid projected UTC cutoff.');
  }
  if (!Number.isSafeInteger(clockRate) || clockRate < 1 || clockRate > 86_400 || (cutover === null && clockRate !== 1)) {
    throw new TypeError('Invalid synthetic delivery clock rate.');
  }
  return projected;
}

function playbackPage({ status, phase, territory, channel, simulatedAt, clockMode, tx, publicPath }) {
  const labels = { scheduled: 'Scheduled', baseline: 'Original window active',
    extension: 'Extension active', expired: 'Release expired' };
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Cleared brand release test</title>
  <style>
    :root { color-scheme: light dark; font: 100%/1.5 system-ui,sans-serif; }
    main { max-width: 45rem; margin: 2rem auto; padding-inline: 1rem; }
    video { display: block; width: 100%; }
  </style>
</head>
<body>
  <main>
    <h1>Cleared brand release test</h1>
    <p>${labels[phase]} · ${escapeText(territory)} ${escapeText(channel)}</p>
    <p>${clockMode === 'real-utc' ? 'Release time' : 'Simulated release time'} <time datetime="${simulatedAt}">${simulatedAt}</time></p>
    ${status === 'active' ? `<video controls playsinline preload="metadata" aria-label="Approved test ad" src="${publicPath}/campaign.mp4"></video>` : ''}
    <p><a href="${publicPath}/status">Read the release status</a>${tx ? ` · <a href="https://ccdexplorer.io/testnet/transaction/${tx}">Check the Concordium grant</a>` : ''}</p>
  </main>
</body>
</html>`;
}

export function createBrandDelivery({ release, asset, readAsset, cutover = null, clockRate = 1, now = Date.now, publicPath = '' }) {
  // The build checks the bytes against the brand verifier's stored fingerprint.
  const { commit, sha256, tx, start, originalEnd, endExclusive, territory, channel, renewalPolicySha256 } = release;
  const startAt = midnight(start);
  const originalEndAt = midnight(originalEnd);
  const endAt = midnight(endExclusive);
  const validGrant = originalEndAt === endAt ? tx === null : hex(tx, 64);
  if (startAt >= originalEndAt || originalEndAt > endAt ||
      (!(asset instanceof Uint8Array && asset.length > 0) && typeof readAsset !== 'function') ||
      !hex(commit, 40) || !hex(sha256, 64) || !validGrant || !scopeField(territory) || !scopeField(channel) ||
      (renewalPolicySha256 !== undefined && !hex(renewalPolicySha256, 64))) {
    throw new TypeError('Invalid verified release snapshot.');
  }

  const wallClockCutover = projectedCutoffAt(cutover, clockRate) ?? originalEndAt;
  if (publicPath !== '' && !/^\/campaigns\/[a-z0-9-]{3,48}$/.test(publicPath)) {
    throw new TypeError('Invalid campaign route.');
  }
  const clockMode = cutover === null ? 'real-utc' : clockRate === 1 ? 'synthetic-utc-offset' : 'synthetic-utc-accelerated';
  const etag = `"${sha256}"`;
  const statusDetails = { clockMode, commit, sha256, tx, start, originalEnd, endExclusive, territory, channel,
    wallClockCutover: asIso(wallClockCutover), wallClockExpiry: asIso(wallClockCutover + Math.ceil((endAt - originalEndAt) / clockRate)),
    ...(renewalPolicySha256 !== undefined && { renewalPolicySha256 }),
    ...(clockRate !== 1 && { clockRate }) };

  return (request) => {
    const url = new URL(request.url);
    const headers = new Headers({ 'Cache-Control': 'no-store, max-age=0', 'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' });
    if (url.href.includes('?') || !paths.has(url.pathname)) return new Response(null, { status: 404, headers });
    const media = url.pathname === '/campaign.mp4';
    if (request.method !== 'GET' && !(media && request.method === 'HEAD')) {
      headers.set('Allow', media ? 'GET, HEAD' : 'GET');
      return new Response(null, { status: 405, headers });
    }

    const currentTime = now();
    const time = originalEndAt + (currentTime - wallClockCutover) * clockRate;
    if (!Number.isSafeInteger(currentTime) || currentTime < 0 || time < 0 || !Number.isFinite(new Date(time).valueOf())) {
      return new Response(null, { status: 503, headers });
    }
    const simulatedAt = asIso(time);
    const status = releaseWindowStatus(startAt, endAt, time);
    const phase = status === 'active' ? (time < originalEndAt ? 'baseline' : 'extension') : status;
    headers.set('X-Cleared-Clock-Mode', clockMode);
    headers.set('X-Cleared-Request-Simulated-At', simulatedAt);
    headers.set('X-Cleared-Release-Phase', phase);
    headers.set('X-Cleared-Territory', encodeURIComponent(territory));
    headers.set('X-Cleared-Channel', encodeURIComponent(channel));

    if (url.pathname === '/status') {
      if (publicPath) headers.set('Access-Control-Allow-Origin', '*');
      return Response.json({ status, phase, simulatedAt, ...statusDetails }, { headers });
    }
    if (!media) {
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      return new Response(playbackPage({ status, phase, territory, channel, tx, simulatedAt, clockMode, publicPath }), { headers });
    }
    if (status !== 'active') return new Response(null, { status: 404, headers });

    const serve = (bytes) => {
      const ifRange = request.headers.get('If-Range');
      const range = request.method === 'GET' && (!ifRange || ifRange === etag) ? request.headers.get('Range') : null;
      const bounds = range === null ? [0, bytes.length - 1] : requestedByteRange(range, bytes.length);
      if (!bounds) {
        headers.set('Content-Range', `bytes */${bytes.length}`);
        return new Response(null, { status: 416, headers });
      }
      const [first, last] = bounds;
      headers.set('Content-Type', 'video/mp4');
      headers.set('Content-Length', String(last - first + 1));
      headers.set('Accept-Ranges', 'bytes');
      headers.set('ETag', etag);
      if (range !== null) headers.set('Content-Range', `bytes ${first}-${last}/${bytes.length}`);
      return new Response(request.method === 'HEAD' ? null : bytes.subarray(first, last + 1),
        { status: range === null ? 200 : 206, headers });
    };
    // A remotely read asset can cross the cutoff while it is being loaded.
    if (readAsset) return readAsset().then((bytes) => {
      const receivedAt = originalEndAt + (now() - wallClockCutover) * clockRate;
      if (releaseWindowStatus(startAt, endAt, receivedAt) !== 'active') return new Response(null, { status: 404, headers });
      return serve(bytes);
    });
    return serve(asset);
  };
}
