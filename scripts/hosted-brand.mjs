import { sha256Hex } from '../site/buyer.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { reconcileFinishedRenewal } from '../site/brand-reconcile.mjs';
import { ensure, normalizeRightsScope, utcDay } from '../site/rights-scope.mjs';
import { createBrandDelivery } from './brand-pages-delivery.mjs';

const stateKey = 'release';
const hash = /^[0-9a-f]{64}$/;
const commitHash = /^[0-9a-f]{40}$/;
export const MAX_HOSTED_ASSET_BYTES = 16 * 1024 * 1024;
const scopeFields = ['licensee', 'territory', 'channel', 'start', 'endExclusive'];
const samePlacement = (left, right) => scopeFields.every((field) => left?.[field] === right[field]);
const proofBlob = (record) => new Blob([JSON.stringify(record)], { type: 'application/json' });

export function createHostedBrand({ fixture, storage, readFile, readCard, checkBaseline = checkFinishedRelease,
  checkRenewal = reconcileFinishedRenewal, now = Date.now, cutover = null, clockRate = 1, publicPath = '' }) {
  const { commit, baselinePolicy, baselineApproval, renewalPolicy, renewalAuthorization } = fixture;
  const expected = baselinePolicy.expected;
  const baseline = normalizeRightsScope({ ...baselinePolicy.placement, ...expected }, { requireAgreement: true });
  const next = normalizeRightsScope({ ...renewalPolicy.placement, ...renewalPolicy.expected }, { requireAgreement: true });
  const assetHash = baselineApproval.terms.assetHash;
  ensure(commitHash.test(commit) && hash.test(assetHash) && baselinePolicy.mode === 'finished-file' &&
    baselinePolicy.evidence === 'signed' && renewalPolicy.mode === 'finished-file' && renewalPolicy.evidence === 'paid' &&
    hash.test(renewalPolicy.expected.termsDigest) && next.start === baseline.endExclusive &&
    ['licensee', 'territory', 'channel', 'creator', 'agreementRef'].every((field) => baseline[field] === next[field]),
  'INVALID_BRAND_SLOT', 'Pin the signed baseline and its next adjacent renewal for the same placement.');
  const policyId = sha256Hex(new TextEncoder().encode(JSON.stringify({
    baselinePolicy, baselineApproval, renewalPolicy, renewalAuthorization, cutover, clockRate,
  })));

  function requireOpen(chainTimeMs = 0) {
    const checkedAt = Math.max(now(), chainTimeMs);
    ensure(Number.isSafeInteger(checkedAt) && checkedAt >= 0 && BigInt(checkedAt) < utcDay(next.start) &&
      (cutover === null || checkedAt < Date.parse(cutover)), 'RENEWAL_CUTOFF_PASSED',
    'Apply this renewal before the original release window ends.');
  }

  async function verifiedAsset() {
    const file = await readFile();
    ensure(file instanceof Blob && file.size > 0 && file.size <= MAX_HOSTED_ASSET_BYTES, 'MISSING_RELEASE_FILE',
      'The brand must store its exact approved finished ad.');
    const bytes = new Uint8Array(await file.arrayBuffer());
    ensure(await sha256Hex(bytes) === assetHash, 'FILE_MISMATCH', 'The stored file differs from the signed baseline.');
    return { file, bytes };
  }

  async function readRecord(source = storage) {
    const record = await source.get(stateKey);
    ensure(!record || (record.policyId === await policyId && (record.tx === null || hash.test(record.tx))),
      'BRAND_POLICY_CHANGED', 'The stored release belongs to a different policy.');
    return record;
  }

  function outcome(record, committed) {
    return { state: record.tx ? 'renewal' : 'baseline', committed, tx: record.tx };
  }

  async function initialize({ persist } = {}) {
    const previous = await readRecord();
    if (previous) return outcome(previous, false);
    requireOpen();
    const { file, bytes } = await verifiedAsset();
    const proof = await checkBaseline({ file, evidence: proofBlob(baselineApproval), config: baselinePolicy }, { now: now() });
    ensure(proof.outputSha256 === assetHash && samePlacement(proof.placement, baseline) && proof.purchases.length === 0,
      'INVALID_BASELINE_PROOF', 'The verified baseline does not match this slot.');
    const record = { policyId: await policyId, tx: null };
    return storage.transaction(async (transaction) => {
      const existing = await readRecord(transaction);
      if (existing) return outcome(existing, false);
      requireOpen(proof.chainTimeMs);
      if (persist) {
        await persist(transaction, bytes);
        requireOpen(proof.chainTimeMs);
      }
      await transaction.put(stateKey, record);
      return outcome(record, true);
    });
  }

  async function reconcile() {
    const original = await readRecord();
    ensure(original, 'BASELINE_NOT_INITIALIZED', 'Verify the signed baseline before applying a renewal.');
    if (original.tx) return outcome(original, false);
    requireOpen();
    const [{ file }, card] = await Promise.all([verifiedAsset(), readCard()]);
    const proof = await checkRenewal({ file, authorization: proofBlob(renewalAuthorization), card, config: renewalPolicy }, { now: now() });
    ensure(hash.test(proof.tx) && proof.outputSha256 === assetHash && samePlacement(proof.placement, next) &&
      proof.purchases.length === 1 && proof.purchases[0].tx === proof.tx &&
      proof.purchases[0].termsDigest === renewalPolicy.expected.termsDigest,
    'INVALID_RENEWAL_PROOF', 'The finalized purchase does not match this slot.');
    return storage.transaction(async (transaction) => {
      const current = await readRecord(transaction);
      ensure(current, 'BASELINE_NOT_INITIALIZED', 'The verified baseline is unavailable.');
      if (current.tx) {
        ensure(current.tx === proof.tx, 'RENEWAL_CONFLICT', 'Another renewal already occupies this slot.');
        return outcome(current, false);
      }
      requireOpen(proof.chainTimeMs);
      const record = { ...current, tx: proof.tx };
      await transaction.put(stateKey, record);
      return outcome(record, true);
    });
  }

  async function fetch(request) {
    const url = new URL(request.url);
    if (url.href.includes('?') || !['/', '/status', '/campaign.mp4'].includes(url.pathname)) {
      return new Response(null, { status: 404 });
    }
    const record = await readRecord();
    if (!record) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    const renewalPolicySha256 = publicPath && url.pathname === '/status'
      ? await sha256Hex(new TextEncoder().encode(JSON.stringify(renewalPolicy))) : undefined;
    const release = { commit, sha256: assetHash, tx: record.tx, start: baseline.start, originalEnd: baseline.endExclusive,
      endExclusive: record.tx ? next.endExclusive : baseline.endExclusive, channel: baseline.channel,
      territory: baseline.territory, renewalPolicySha256 };
    return createBrandDelivery({ release, cutover, clockRate, now, publicPath,
      readAsset: async () => (await verifiedAsset()).bytes })(request);
  }

  return { initialize, reconcile, fetch };
}
