// Builds the portable bundle from the live selection run (mandate 4, offer 6).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createConcordiumClient } from '@concordium/node-sdk';
import { credentials } from '@grpc/grpc-js';
import { ContractAddress } from '@concordium/web-sdk';
import { decodeGrant, canonicalTerms } from './cleared-v2-codec.mjs';

const CONTRACT = 13096n;
const OFFER = BigInt(process.env.OFFER ?? '6');
const MANDATE = BigInt(process.env.MANDATE ?? '4');
const PURCHASE_TX = process.env.PURCHASE_TX ?? '304be34d6211fc69d6e2107f4574c7d6cef8f5acdb2a3203948acae15c8468eb';
const CLIP_PATH = process.env.CLIP ?? 'demo/assets/clip.mp4';
const STAGE = process.env.STAGE ?? 'evidence/v2/selection-stage.json';

const stage = JSON.parse(readFileSync(STAGE, 'utf8'));
const escrow = JSON.parse(readFileSync('evidence/v2/escrow.json', 'utf8'));
const flow = JSON.parse(readFileSync('evidence/v2/flow.json', 'utf8'));
const redeemRun = JSON.parse(readFileSync('evidence/v2/redeem.json', 'utf8'));

const client = createConcordiumClient('grpc.testnet.concordium.com', 20000, credentials.createSsl());
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const cs = await client.getConsensusStatus();
const r = await client.invokeContract(
  { contract: ContractAddress.create(CONTRACT, 0), method: 'cleared.getGrant', parameter: u64(OFFER) },
  cs.bestBlock.hash ?? cs.bestBlock,
);
const grant = decodeGrant(r.returnValue);

const clip = readFileSync(CLIP_PATH);
const clipHash = createHash('sha256').update(clip).digest('hex');
if (clipHash !== grant.assetHash) throw new Error('grant asset hash is not the shipped clip');

const stringify = (x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
const bundle = {
  format: 'cleared.bundle/1',
  contract: { index: String(CONTRACT), subindex: '0' },
  module: 'a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1',
  termsFormat: 'cleared.terms/1',
  termsDocumentHex: canonicalTerms(grant).toString('hex'),
  termsDigest: grant.termsDigest,
  grant: JSON.parse(stringify(grant)),
  media: {
    name: CLIP_PATH,
    sha256: clipHash,
    bytes: clip.length,
    note: 'Original synthetic creative owned by the build team: eight seconds, generated, not filmed and not third-party footage.',
  },
  licenseeName: 'Shadow Demo Agency Ltd',
  purchaseTx: PURCHASE_TX,
  explorer: `https://ccdexplorer.io/testnet/transaction/${PURCHASE_TX}`,
  stagingTxs: [
    { label: 'offer-us-cheaper-clip', hash: stage.us },
    { label: 'offer-eu-over-cap-clip', hash: stage.overCap },
    { label: 'offer-eu-valid-clip', hash: stage.valid },
    { label: 'mandate-selection', hash: stage.mandate },
  ],
  refusals: {
    wrongTerritory: { tx: escrow.steps.find((s) => s.label === 'redeem-wrong-territory-2').hash, code: 10, nodeReject: -11, reason: 'TermsMismatch', fixture: true },
    overCap: { tx: escrow.steps.find((s) => s.label === 'redeem-over-cap-2').hash, code: 11, nodeReject: -12, reason: 'PriceAboveCap', fixture: true },
    replay: { tx: redeemRun.steps.find((s) => s.label === 'redeem-replay-mandate').hash, code: 4, nodeReject: -5, reason: 'AlreadyRedeemed' },
    refundThenRedeem: { tx: flow.steps.find((s) => s.label === 'redeem-after-refund').hash, code: 5, nodeReject: -6, reason: 'MandateRefunded' },
  },
  refundTx: flow.steps.find((s) => s.label === 'refund-1').hash,
  escrow: { afterFunding: escrow.amountAfterEscrow, afterRefusals: escrow.amountAfterRefusals },
  label: 'Self-supplied bundle. Verifier checks internal consistency and your file; provenance needs an independent chain read.',
  labels: [
    'All accounts are build-team credentials derived from one seed: address separation, not operator separation.',
    'The buyer side is a named delegate account. There is no buyer agent token or wallet pin in this build.',
    'Seller rotation is fixture evidence only; registry token 1294 was not touched.',
    'This bundle is self-supplied. The verifier checks its internal consistency and the file you provide; it cannot prove the bundle came from chain. Use the explorer link or a node read for that.',
  ],
};

// Self-check before writing: the document must rebuild the committed digest.
const rebuilt = createHash('sha256').update(Buffer.from(bundle.termsDocumentHex, 'hex')).digest('hex');
bundle.selfCheck = { rebuiltDigest: rebuilt, matches: rebuilt === grant.termsDigest };

writeFileSync('evidence/v2/bundle.json', JSON.stringify(bundle, null, 2));
writeFileSync('verify/bundle.json', JSON.stringify(bundle, null, 2));
console.log(JSON.stringify({
  offer: String(OFFER), mandate: String(MANDATE), digest: grant.termsDigest,
  rebuilt, matches: bundle.selfCheck.matches, paid: String(grant.paid), clip: clipHash,
}));
process.exit(0);
