// Builds a testnet identity request with a locally generated HD seed.
// The seed stays in keys/seed.hex (0600) and is never printed or sent.
import { createIdentityRequest } from '@concordium/web-sdk';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';

const PROVIDER = 0;
const seedPath = 'keys/seed.hex';

let seed;
if (existsSync(seedPath)) {
  seed = readFileSync(seedPath, 'utf8').trim();
  console.log('using existing seed in keys/seed.hex');
} else {
  const { randomBytes } = await import('node:crypto');
  seed = randomBytes(64).toString('hex'); // 128 hex chars
  writeFileSync(seedPath, seed, { mode: 0o600 });
  console.log('generated keys/seed.hex (0600)');
}

const ips = await (await fetch('https://wallet-proxy.testnet.concordium.com/v2/ip_info')).json();
const entry = ips.find((p) => p.ipInfo.ipIdentity === PROVIDER);
const globalContext = (await (await fetch('https://wallet-proxy.testnet.concordium.com/v0/global')).json()).value;

let idObjectRequest;
try {
  idObjectRequest = createIdentityRequest({
    ipInfo: entry.ipInfo,
    globalContext,
    arsInfos: entry.arsInfos,
    arThreshold: Math.min(Object.keys(entry.arsInfos).length - 1, 255),
    seed,
    net: 'Testnet',
    identityIndex: 0,
  });
} catch (e) {
  console.error('request build failed:', String(e.message).replace(/[0-9a-f]{32,}/gi, '<redacted>'));
  process.exit(1);
}

writeFileSync('keys/idObjectRequest.json', JSON.stringify(idObjectRequest, null, 2));

const params = new URLSearchParams({
  scope: 'identity',
  response_type: 'code',
  redirect_uri: 'ConcordiumRedirectToken',
  state: JSON.stringify({ idObjectRequest }),
});
console.log('OK request built');
console.log('\nISSUANCE URL:\n' + entry.metadata.issuanceStart + '?' + params.toString());
