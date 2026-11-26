import { sha256Hex } from './buyer.mjs';
import { FINISHED_EXTENSION_FORMAT } from './existing-rights.mjs';
import { parseEvidenceAttachment } from './release-evidence.mjs';
import { ensure, normalizeRightsScope, plainObject } from './rights-scope.mjs';

const format = 'cleared.finished-renewal-request/1';
const publisher = 'https://cleared-brand-reconcile-test-auto.qdworld001.workers.dev';
const campaignPath = /^\/campaigns\/([a-z0-9]+(?:-[a-z0-9]+)*)\/$/;
const sha256 = /^[a-f0-9]{64}$/;
const maxCardBytes = 64 * 1024;
const scopeFields = ['creator', 'licensee', 'channel', 'territory', 'start', 'endExclusive'];
const matching = (left, right) => scopeFields.every((field) => left?.[field] === right?.[field]);
const isHash = (value) => typeof value === 'string' && sha256.test(value);

function readReleaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { /* Apply the same failure for all invalid addresses. */ }
  const length = url?.pathname.match(campaignPath)?.[1].length;
  ensure(typeof value === 'string' && url?.origin === publisher && url.href === value && !url.username && !url.password &&
    !url.search && !url.hash && length >= 3 && length <= 48,
  'UNTRUSTED_BRAND_PUBLISHER', 'Use a campaign link from the trusted Cleared Testnet brand publisher.');
  return url.href;
}

function readCard(encoded) {
  const valid = typeof encoded === 'string' && encoded.length > 0 && encoded.length <= Math.ceil(maxCardBytes / 3) * 4 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(encoded);
  ensure(valid, 'INVALID_AGENT_CARD', 'The brand request must carry the exact Agent Card bytes.');
  let bytes;
  try { bytes = atob(encoded); } catch { /* Report an invalid Card uniformly. */ }
  ensure(bytes && bytes.length <= maxCardBytes && btoa(bytes) === encoded, 'INVALID_AGENT_CARD',
    'The brand request must carry the exact Agent Card bytes.');
  return Uint8Array.from(bytes, (byte) => byte.charCodeAt(0));
}

export async function readRenewalRequest(file) {
  const input = await parseEvidenceAttachment(file);
  const { policy, authorization, cardBase64 } = input ?? {};
  const expected = policy?.expected;
  const terms = authorization?.terms;
  ensure(input?.format === format && policy?.mode === 'finished-file' && policy.evidence === 'paid' &&
    plainObject(policy.placement) && plainObject(expected) && plainObject(expected.agent) &&
    authorization?.format === FINISHED_EXTENSION_FORMAT && plainObject(terms) && plainObject(authorization.signature) &&
    isHash(expected.termsDigest) && isHash(terms.assetHash) &&
    terms.purchaseTermsDigest === expected.termsDigest && isHash(expected.agent.cardSha256),
  'INVALID_RENEWAL_REQUEST', 'Choose the agency renewal request downloaded from the brand setup page.');
  const releaseUrl = readReleaseUrl(input.releaseUrl);
  const placement = { ...policy.placement, creator: expected.creator, agreementRef: expected.agreementRef };
  const scope = normalizeRightsScope(placement, { requireAgreement: true });
  ensure(matching(placement, scope) && matching(terms, scope) && scope.agreementRef === expected.agreementRef &&
    scope.agreementRef === terms.agreementRef && ['paid-social', 'organic-social'].includes(scope.channel) &&
    ['EU', 'US', 'UK', 'NG'].includes(scope.territory), 'SCOPE_MISMATCH',
  'The brand’s placement and creator’s signed extension must cover the same supported scope.');
  const cardBytes = readCard(cardBase64);
  ensure(await sha256Hex(cardBytes) === expected.agent.cardSha256,
    'AGENT_CARD_MISMATCH', 'The Agent Card in the request differs from the brand’s pin.');
  return { policy, authorization, card: new Blob([cardBytes], { type: 'application/json' }),
    scope, releaseUrl, assetHash: terms.assetHash,
    policySha256: await sha256Hex(new TextEncoder().encode(JSON.stringify(policy))) };
}

export function fundedRenewalOrder(order, request, mandate) {
  const expected = order?.policy?.expected;
  if (!request || !expected?.agent || !mandate || mandate.refunded || mandate.redeemedOffer !== null ||
      expected.agent.principal !== mandate.principal || expected.agent.buyerTokenId !== mandate.buyerTokenId ||
      expected.termsDigest !== mandate.terms?.termsDigest) return null;
  return { ...order, handoff: { releaseUrl: request.releaseUrl, mandateId: mandate.id } };
}

export function unpackFundedRenewalOrder(order) {
  const { handoff, policy, authorization, cardBase64 } = order ?? {};
  ensure(plainObject(handoff) && typeof handoff.releaseUrl === 'string' && typeof handoff.mandateId === 'string',
    'INVALID_RENEWAL_HANDOFF', 'Choose a funded renewal order, or attach the original brand request and enter its mandate ID.');
  const request = { format, releaseUrl: handoff.releaseUrl, policy, authorization, cardBase64 };
  return { brandRequest: new Blob([JSON.stringify(request)]), mandate: handoff.mandateId };
}

export async function checkRenewalPublisher(request, { scope, assetHash, fetchStatus = fetch, allowExpired = false } = {}) {
  ensure(matching(scope, request.scope),
    'SCOPE_MISMATCH', 'The current brief differs from the brand’s approved renewal. Restore the approved placement to continue.');
  ensure(assetHash === request.assetHash, 'FILE_MISMATCH', 'Choose the exact finished ad selected by the brand.');
  const releaseUrl = readReleaseUrl(request.releaseUrl);
  let status;
  try {
    const response = await fetchStatus(new URL('status', releaseUrl), {
      method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) status = await response.json();
  } catch { /* An unavailable status cannot authorize a purchase. */ }
  ensure(plainObject(status), 'BRAND_PUBLISHER_UNAVAILABLE', 'The brand release could not be checked. Try again before funding.');
  const settled = isHash(status.tx);
  ensure((settled || status.tx === null) && ['scheduled', 'baseline', 'extension', 'expired'].includes(status.phase) &&
    (settled || status.phase !== 'extension') &&
    status.sha256 === assetHash && status.renewalPolicySha256 === request.policySha256 &&
    status.originalEnd === request.scope.start && status.territory === request.scope.territory &&
    status.channel === request.scope.channel && status.endExclusive === (settled ? request.scope.endExclusive : request.scope.start),
  'BRAND_RELEASE_MISMATCH', 'The publisher’s approved placement or media differs from the brand renewal request.');
  ensure(allowExpired || status.phase !== 'expired', 'BRAND_RELEASE_EXPIRED', 'The brand’s publishing window has expired.');
  return { tx: status.tx, phase: status.phase, wallClockCutover: status.wallClockCutover };
}
