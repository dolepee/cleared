// Shared sender for account transactions, signed locally.
import {
  AccountTransactionType, getAccountTransactionHandler, serializeAccountTransactionPayload,
  signTransaction, buildBasicAccountSigner, AccountAddress, TransactionExpiry, calculateEnergyCost,
} from '@concordium/web-sdk';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';

const seed = readFileSync('keys/seed.hex', 'utf8').trim();
export const ACCOUNT = AccountAddress.fromBase58('2yABXbKLU6g1MukCqSCorvkXPwBqS8Q569ze9fSVDiApLf1E5q');

export async function send(type, payload, nonce, account = ACCOUNT, credNum = 0) {
  const { ConcordiumHdWallet } = await import('@concordium/web-sdk');
  const wallet = ConcordiumHdWallet.fromHex(seed, 'Testnet');
  const signingKey = wallet.getAccountSigningKey(0, 0, credNum).toString('hex');
  const handler = getAccountTransactionHandler(type);
  const rawPayload = Buffer.from(serializeAccountTransactionPayload({ type, payload }));
  const energy = BigInt(calculateEnergyCost(1n, BigInt(rawPayload.length), handler.getBaseEnergyCost(payload)));
  const expiry = TransactionExpiry.fromDate(new Date(Date.now() + 2 * 60 * 60 * 1000));
  const header = { sender: account, nonce: { value: BigInt(nonce) }, energyAmount: { value: energy }, expiry };
  const signer = buildBasicAccountSigner(signingKey);
  const signature = await signTransaction({ header, type, payload }, signer);
  const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
  const hash = await client.sendRawAccountTransaction({ sender: account, nonce: BigInt(nonce), expiry }, energy, rawPayload, signature);
  return hash;
}
