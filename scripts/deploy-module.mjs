// Deploys the Cleared module with the account created here. Keys stay local.
import {
  AccountTransactionType, getAccountTransactionHandler, getAccountTransactionSignDigest,
  serializeAccountTransactionPayload, signTransaction, buildBasicAccountSigner, AccountAddress, TransactionExpiry, calculateEnergyCost,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';

const seed = readFileSync('keys/seed.hex', 'utf8').trim();
const redact = (s) => String(s).replace(/[0-9a-f]{32,}/gi, '<redacted>');

const mod = readFileSync('build/cleared.wasm.v1');
const version = mod.readUInt32BE(0);
const source = new Uint8Array(mod.slice(8));

const { ConcordiumHdWallet } = await import('@concordium/web-sdk');
const wallet = ConcordiumHdWallet.fromHex(seed, 'Testnet');
const signingKey = wallet.getAccountSigningKey(0, 0, 0).toString('hex');
const account = AccountAddress.fromBase58('2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q');

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());

const payload = { source, version };
const type = AccountTransactionType.DeployModule;
const handler = getAccountTransactionHandler(type);
const rawPayload = Buffer.from(serializeAccountTransactionPayload({ type, payload }));
const energy = BigInt(calculateEnergyCost(1n, BigInt(rawPayload.length), handler.getBaseEnergyCost(payload)));
console.log('energy', energy.toString());
const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
const NONCE = BigInt(process.env.NONCE ?? '1');
const header = { sender: account, nonce: { value: NONCE }, energyAmount: { value: energy }, expiry };
const sendHeader = { sender: account, nonce: NONCE, expiry };

const signer = buildBasicAccountSigner(signingKey);
const sig = await signTransaction({ header, type, payload }, signer);
const signature = sig;

try {
  const hash = await client.sendRawAccountTransaction(sendHeader, energy, rawPayload, signature);
  console.log('deploy submitted:', Buffer.from(hash).toString('hex'));
} catch (e) {
  console.error('deploy failed:', redact(e.message).slice(0,200)); console.error(redact(e.stack).split('\n').slice(0,6).join('\n'));
}
