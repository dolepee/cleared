// Builds, signs and submits the credential deployment for the identity in keys/.
import {
  ConcordiumHdWallet, createCredentialPayload, signCredentialTransaction,
  serializeCredentialDeploymentPayload, getAccountAddress, TransactionExpiry,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';

const redact = (s) => String(s).replace(/[0-9a-f]{32,}/gi, '<redacted>');
const seed = readFileSync('keys/seed.hex', 'utf8').trim();
const token = JSON.parse(readFileSync('keys/identity-token.json', 'utf8'));
const idObjectVersioned = token.token.identityObject;
const idObject = idObjectVersioned.value ?? idObjectVersioned;

const ips = await (await fetch('https://wallet-proxy.testnet.concordium.com/v2/ip_info')).json();
const entry = ips.find((p) => p.ipInfo.ipIdentity === 0);
const globalContext = (await (await fetch('https://wallet-proxy.testnet.concordium.com/v0/global')).json()).value;

const wallet = ConcordiumHdWallet.fromHex(seed, 'Testnet');
const credId = wallet.getCredentialId(0, 0, 0, { onChainCommitmentKey: globalContext.onChainCommitmentKey }).toString('hex');
const address = getAccountAddress(credId);
console.log('account address:', address.address);

const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));

let payload;
try {
  payload = createCredentialPayload({
    ipInfo: entry.ipInfo,
    globalContext,
    arsInfos: entry.arsInfos,
    idObject,
    revealedAttributes: [],
    credNumber: 0,
    seedAsHex: seed,
    net: 'Testnet',
    identityIndex: 0,
  }, expiry);
  console.log('credential payload built');
} catch (e) {
  console.error('payload failed:', redact(e.message));
  process.exit(1);
}

const signingKey = wallet.getAccountSigningKey(0, 0, 0).toString('hex');
const signature = await signCredentialTransaction(payload, signingKey);
const bytes = serializeCredentialDeploymentPayload([signature], payload);
console.log('signed, payload bytes:', bytes.length);

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
try {
  const hash = await client.sendCredentialDeploymentTransaction(payload, [signature]);
  console.log('submitted, transaction hash:', hash);
  const status = await client.waitForTransactionFinalization(hash, 1000, 120000);
  console.log('finalized:', status?.type ?? status);
} catch (e) {
  console.error('submit failed:', redact(e.message).slice(0, 300));
  process.exit(1);
}
