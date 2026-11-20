// Deploys an extra credential from the same identity: a distinct account with
// its own address. Same seed, so this is address separation, not operator
// separation — the writeup says so.
import {
  ConcordiumHdWallet, createCredentialPayload, signCredentialTransaction,
  getAccountAddress, TransactionExpiry,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';

const CRED = Number(process.env.CRED ?? '2');
const seed = readFileSync('keys/seed.hex', 'utf8').trim();
const token = JSON.parse(readFileSync('keys/identity-token.json', 'utf8'));
const idObject = token.token.identityObject.value ?? token.token.identityObject;

const ips = await (await fetch('https://wallet-proxy.testnet.concordium.com/v2/ip_info')).json();
const entry = ips.find((p) => p.ipInfo.ipIdentity === 0);
const globalContext = (await (await fetch('https://wallet-proxy.testnet.concordium.com/v0/global')).json()).value;

const wallet = ConcordiumHdWallet.fromHex(seed, 'Testnet');
const credId = wallet.getCredentialId(0, 0, CRED, { onChainCommitmentKey: globalContext.onChainCommitmentKey }).toString('hex');
const address = getAccountAddress(credId);
console.log('cred', CRED, 'address:', address.address);

const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
const payload = createCredentialPayload({
  ipInfo: entry.ipInfo, globalContext, arsInfos: entry.arsInfos,
  idObject, revealedAttributes: [], credNumber: CRED,
  seedAsHex: seed, net: 'Testnet', identityIndex: 0,
}, expiry);
const signingKey = wallet.getAccountSigningKey(0, 0, CRED).toString('hex');
const signature = await signCredentialTransaction(payload, signingKey);
const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const hash = await client.sendCredentialDeploymentTransaction(payload, [signature]);
console.log('credential submitted:', hash);
process.exit(0);
