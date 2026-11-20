// Builds the portable evidence bundle: everything a verifier needs, with no
// Cleared API in the loop.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { AccountAddress } from '@concordium/web-sdk';

const asset = JSON.parse(readFileSync('evidence/v2/asset.json', 'utf8'));
const escrow = JSON.parse(readFileSync('evidence/v2/escrow.json', 'utf8'));
const redeem = JSON.parse(readFileSync('evidence/v2/redeem.json', 'utf8'));
const flow = JSON.parse(readFileSync('evidence/v2/flow.json', 'utf8'));

// Contract return values arrive as ASCII hex of the payload.
// invokeContract returns the raw bytes, which we stored as hex of an ASCII hex
// string. Peel both layers.
const toBuf = (s) => {
  const inner = Buffer.from(s, 'hex').toString('utf8');
  return /^[0-9a-f]+$/i.test(inner) ? Buffer.from(inner, 'hex') : Buffer.from(s, 'hex');
};
const grantBytes = toBuf(asset.grantHex);

let o = 0;
const u64 = () => { const v = grantBytes.readBigUInt64LE(o); o += 8; return v; };
const u32 = () => { const v = grantBytes.readUInt32LE(o); o += 4; return v; };
const bytes = (n) => { const v = grantBytes.subarray(o, o + n); o += n; return Buffer.from(v); };
const str = () => { const n = u32(); return bytes(n).toString('utf8'); };
const b58 = () => AccountAddress.fromBuffer(bytes(32)).address;

const grant = {
  offerId: String(u64()),
  mandateId: String(u64()),
  principal: b58(),
  agent: b58(),
  creator: b58(),
  agentTokenId: String(u64()),
  expectedWalletNonce: String(u64()),
  licensee: bytes(32).toString('hex'),
  assetHash: bytes(32).toString('hex'),
  termsDigest: bytes(32).toString('hex'),
  channel: str(),
  territory: str(),
  runStart: String(u64()),
  runEnd: String(u64()),
  paid: String(u64()),
  grantedAt: String(u64()),
};
if (o !== grantBytes.length) throw new Error(`grant decode left ${grantBytes.length - o} bytes`);

const byLabel = (arr, l) => arr.find((x) => x.label === l);
const bundle = {
  format: 'cleared.bundle/1',
  contract: { index: '13096', subindex: '0' },
  module: 'a975493e9f2141ec98379363d628540e8eb8880c71c6b147ef326164409b2fa1',
  termsFormat: 'cleared.terms/1',
  termsDocumentHex: asset.termsDoc,
  termsDigest: asset.termsDigest,
  grant,
  media: { name: 'demo/assets/clip.mp4', sha256: asset.assetHash, bytes: readFileSync('demo/assets/clip.mp4').length },
  licenseeName: 'Shadow Demo Agency Ltd',
  purchaseTx: byLabel(asset.steps, 'redeem-clip').hash,
  stagingTxs: asset.steps.map((s) => ({ label: s.label, hash: s.hash, outcome: s.summary?.transactionType })),
  refusals: {
    wrongTerritory: { tx: byLabel(escrow.steps, 'redeem-wrong-territory-2').hash, code: 10, reason: 'TermsMismatch' },
    overCap: { tx: byLabel(escrow.steps, 'redeem-over-cap-2').hash, code: 11, reason: 'PriceAboveCap' },
    replay: { tx: byLabel(redeem.steps, 'redeem-replay-mandate').hash, code: 4, reason: 'AlreadyRedeemed' },
    refundThenRedeem: { tx: byLabel(flow.steps, 'redeem-after-refund').hash, code: 5, reason: 'MandateRefunded' },
  },
  refundTx: byLabel(flow.steps, 'refund-1').hash,
  escrow: { afterFunding: escrow.amountAfterEscrow, afterRefusals: escrow.amountAfterRefusals },
  paid: { creatorDeltaMicro: redeem.delta.creator, agencyDeltaMicro: redeem.delta.agency },
  label: 'All accounts are build-team credentials derived from one seed. Address separation only; not independent operators.'
    + ' The bound media is a three-second title card kept as fixture evidence; the original creator-approved MP4 will be staged against the v2 contract separately.',
};

// Self-check: rebuild the canonical bytes from the decoded grant and compare.
const canon = (g) => {
  const p = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const s = (v) => { const b = Buffer.from(v, 'utf8'); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };
  return Buffer.concat([
    Buffer.from('CLEAREDTERMS1\n'), Buffer.from([1]),
    Buffer.from(AccountAddress.fromBase58(g.creator).decodedAddress),
    p(g.agentTokenId), p(g.expectedWalletNonce),
    Buffer.from(g.assetHash, 'hex'), Buffer.from(g.licensee, 'hex'),
    s(g.channel), s(g.territory), p(g.runStart), p(g.runEnd),
  ]);
};
const rebuilt = createHash('sha256').update(canon(grant)).digest('hex');
bundle.selfCheck = { rebuiltDigest: rebuilt, matches: rebuilt === grant.termsDigest };

writeFileSync('evidence/v2/bundle.json', JSON.stringify(bundle, null, 2));
console.log(JSON.stringify({ digest: grant.termsDigest, rebuilt, matches: bundle.selfCheck.matches, assetMatches: grant.assetHash === bundle.media.sha256 }));
process.exit(0);
