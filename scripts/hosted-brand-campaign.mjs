import { AccountAddress } from '@concordium/web-sdk';
import { sha256Hex } from '../site/buyer.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { verifyFinishedExtensionTerms } from '../site/existing-rights.mjs';
import { ensure, normalizeRightsScope, plainObject, utcDay } from '../site/rights-scope.mjs';
import { projectedCutoffAt } from './brand-pages-delivery.mjs';
import { createHostedBrand, MAX_HOSTED_ASSET_BYTES } from './hosted-brand.mjs';

export const MAX_CAMPAIGN_MEDIA_BYTES = MAX_HOSTED_ASSET_BYTES;
export const MAX_CAMPAIGN_ATTACHMENT_BYTES = 64 * 1024;
export const CAMPAIGN_SLUG = /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

const maxPolicyBytes = 16 * 1024;
const chunkBytes = 64 * 1024;
const storageBatch = 64;
const firstCheckMs = 20_000;
const checkIntervalMs = 5 * 60_000;
const dependencyRetryIntervalMs = 30_000;
const finalReviewWindowMs = 2 * 60_000;
const setupKey = 'campaign-setup';
const cardKey = 'campaign-card';
const proofFields = ['baselinePolicy', 'baselineApproval', 'renewalPolicy', 'renewalAuthorization'];
const fields = [...proofFields, 'card', 'file'];
const assetKey = (index) => `campaign-asset/${index}`;
const unsigned64 = /^(0|[1-9]\d{0,19})$/;
const hex = /^[a-f0-9]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true });
const retryableProofErrors = new Set(['RENEWAL_NOT_SETTLED', 'RENEWAL_MANDATE_MISMATCH',
  'AGENT_AUTHORITY_MISMATCH', 'AGENT_CARD_MISMATCH', 'AGENT_CARD_UNANCHORED', 'SCOPE_MISMATCH', 'INVALID_SIGNATURE',
  'INVALID_RENEWAL_PROOF']);

function jsonObject(bytes) {
  let value;
  try { value = JSON.parse(decoder.decode(bytes)); }
  catch { ensure(false, 'INVALID_SETUP_JSON', 'Choose a valid UTF-8 JSON file for each policy and approval.'); }
  ensure(plainObject(value), 'INVALID_SETUP_JSON', 'Choose a JSON object for each policy and approval.');
  return value;
}

function accountAddress(value) {
  try { return typeof value === 'string' && AccountAddress.toBase58(AccountAddress.fromBase58(value)) === value; }
  catch { return false; }
}

function setupFields(form) {
  ensure(form instanceof FormData && [...form.keys()].length === fields.length, 'INVALID_CAMPAIGN_SETUP',
    'Choose the two policies, two signed creator approvals, the Agent Card, and the finished MP4.');
  return Object.fromEntries(fields.map((name) => {
    const [part, ...duplicates] = form.getAll(name);
    const limit = name === 'file' ? MAX_CAMPAIGN_MEDIA_BYTES : name === 'card' ? MAX_CAMPAIGN_ATTACHMENT_BYTES : maxPolicyBytes;
    ensure(part instanceof Blob && part.size > 0 && part.size <= limit && duplicates.length === 0, 'INVALID_CAMPAIGN_SETUP',
      'Choose one supported file for every campaign setup field.');
    return [name, part];
  }));
}

export function createHostedCampaign({ storage, commit, slug, cutover = null, clockRate = 1,
  checkBaseline = checkFinishedRelease, checkRenewal, checkAuthorization = verifyFinishedExtensionTerms, now = Date.now }) {
  ensure(typeof slug === 'string' && CAMPAIGN_SLUG.test(slug), 'INVALID_CAMPAIGN_SLUG', 'Choose a valid campaign URL.');
  const publicPath = `/campaigns/${slug}`;
  const projectedCutoff = projectedCutoffAt(cutover, clockRate);
  const deadline = (originalEnd) => Math.min(Number(utcDay(originalEnd)), projectedCutoff ?? Infinity);

  function hostedBrand(approvals, options) {
    return createHostedBrand({ fixture: { commit, ...approvals }, storage, checkBaseline, checkRenewal,
      now, cutover, clockRate, publicPath, ...options });
  }

  function storedBrand({ approvals, chunkCount, assetSize }) {
    return hostedBrand(approvals, {
      readFile: async () => {
        const keys = Array.from({ length: chunkCount }, (_, index) => assetKey(index));
        const parts = [];
        for (let start = 0; start < keys.length; start += storageBatch) {
          const batch = keys.slice(start, start + storageBatch);
          const values = await storage.get(batch);
          for (const key of batch) {
            const part = values.get(key);
            ensure(part instanceof Uint8Array, 'MISSING_BRAND_FILE', 'The approved campaign file is unavailable.');
            parts.push(part);
          }
        }
        const file = new Blob(parts, { type: 'video/mp4' });
        ensure(file.size === assetSize, 'MISSING_BRAND_FILE', 'The approved campaign file is unavailable.');
        return file;
      },
      readCard: async () => {
        const card = await storage.get(cardKey);
        ensure(card instanceof Uint8Array, 'MISSING_BRAND_FILE', 'The approved Agent Card is unavailable.');
        return new Blob([card], { type: 'application/json' });
      },
    });
  }

  async function setup(form) {
    const parts = setupFields(form);
    const approvals = Object.fromEntries(await Promise.all(proofFields.map(async (name) =>
      [name, jsonObject(await parts[name].arrayBuffer())])));
    const { baselinePolicy, baselineApproval, renewalPolicy, renewalAuthorization } = approvals;
    ensure([baselinePolicy, renewalPolicy].every(({ placement, expected }) => plainObject(placement) && plainObject(expected)) &&
      plainObject(baselineApproval.terms) && plainObject(renewalAuthorization.terms),
    'INVALID_BRAND_SLOT', 'Choose the complete approved baseline and renewal files.');
    const { expected, placement } = renewalPolicy;
    const { agent } = expected;
    ensure(plainObject(agent) && accountAddress(agent.principal) && typeof agent.buyerTokenId === 'string' &&
      unsigned64.test(agent.buyerTokenId) && BigInt(agent.buyerTokenId) < 2n ** 64n &&
      typeof agent.cardSha256 === 'string' && hex.test(agent.cardSha256),
    'INVALID_BRIEF', 'Pin an agency account, token ID and Agent Card fingerprint in the renewal policy.');

    const card = new Uint8Array(await parts.card.arrayBuffer());
    const document = jsonObject(card);
    ensure(typeof document.name === 'string' && document.name.trim(), 'INVALID_AGENT_CARD', 'Choose a named Concordium Agent Card.');
    ensure(await sha256Hex(card) === agent.cardSha256, 'AGENT_CARD_MISMATCH', 'The Agent Card differs from the brand’s pinned card.');
    const file = parts.file;
    const container = await file.slice(4, 8).text();
    ensure(file.size >= 12 && container === 'ftyp', 'INVALID_CAMPAIGN_MEDIA', 'Choose an approved MP4 with a file type header.');
    const scope = normalizeRightsScope({ ...placement, creator: expected.creator, agreementRef: expected.agreementRef },
      { requireAgreement: true });

    const app = hostedBrand(approvals, {
      readFile: async () => file,
      checkBaseline: async (input, options) => {
        const [baseline, renewal] = await Promise.all([
          checkBaseline(input, options),
          checkAuthorization({ approval: renewalAuthorization, scope, assetHash: baselineApproval.terms.assetHash,
            termsDigest: expected.termsDigest }),
        ]);
        return { ...baseline, chainTimeMs: Math.max(baseline.chainTimeMs, renewal.blockTimeMs) };
      },
    });
    return app.initialize({ persist: async (transaction, bytes) => {
      const chunkCount = Math.ceil(bytes.byteLength / chunkBytes);
      const record = { approvals, originalEnd: scope.start, chunkCount, assetSize: bytes.byteLength };
      for (let start = 0; start < chunkCount; start += storageBatch) {
        const count = Math.min(storageBatch, chunkCount - start);
        const batch = Object.fromEntries(Array.from({ length: count }, (_, offset) => {
          const index = start + offset;
          return [assetKey(index), bytes.slice(index * chunkBytes, (index + 1) * chunkBytes)];
        }));
        await transaction.put(batch);
      }
      await transaction.put({ [setupKey]: record, [cardKey]: card });
      await transaction.setAlarm(Math.min(now() + firstCheckMs, deadline(record.originalEnd)));
    } });
  }

  async function fetch(request) {
    const setup = await storage.get(setupKey);
    if (!setup) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    return storedBrand(setup).fetch(request);
  }

  async function alarm() {
    const setup = await storage.get(setupKey);
    if (!setup || now() >= deadline(setup.originalEnd)) return { state: 'closed', committed: false, tx: null };
    try {
      return await storedBrand(setup).reconcile();
    } catch (error) {
      if (error?.code === 'RENEWAL_CUTOFF_PASSED') return { state: 'closed', committed: false, tx: null };
      const dependencyUnavailable = error?.code === 'CHAIN_UNAVAILABLE' || error?.code === 'BADGE_UNAVAILABLE';
      if (!dependencyUnavailable && !retryableProofErrors.has(error?.code)) throw error;
      const checkedAt = now();
      const cutoff = deadline(setup.originalEnd);
      if (checkedAt < cutoff) {
        const finalReviewStarts = cutoff - finalReviewWindowMs;
        const nextCheck = dependencyUnavailable || checkedAt >= finalReviewStarts
          ? checkedAt + dependencyRetryIntervalMs : Math.min(checkedAt + checkIntervalMs, finalReviewStarts);
        await storage.setAlarm(Math.min(nextCheck, cutoff));
      }
      return { state: 'pending', code: error.code, committed: false, tx: null };
    }
  }

  return { setup, fetch, alarm };
}
