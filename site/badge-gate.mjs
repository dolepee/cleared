// Verified by Concordium badge gate.
//
// The CIS-8004 registry exposes owner, status, wallet and card digest. It does
// not expose badge validity, so the badge cannot be read by the contract. This
// module checks the badge against Concordium's own registry service and fails
// closed when the answer is missing or malformed.
//
// Boundary: the service reports the agent's current badge state. It cannot
// attest the state at a past block, so a historical grant is checked in
// advisory mode and never fails on a badge that has since changed.

import { AccountAddress } from '@concordium/web-sdk';
import { tokenAddressToBase58 } from '@concordium/web-sdk';
import { TESTNET_REGISTRY } from './deployments.mjs';
import { ensure } from './rights-scope.mjs';

const DEFAULT_ENDPOINT = 'https://agent-registry-mcp.concordium.com/v1/check-badge';
const DEFAULT_TIMEOUT_MS = 10_000;
const uint64Pattern = /^(0|[1-9]\d{0,19})$/;

export function badgeUrl(buyerTokenId, { network = 'testnet', endpoint = DEFAULT_ENDPOINT } = {}) {
  ensure(typeof buyerTokenId === 'string' && uint64Pattern.test(buyerTokenId) && BigInt(buyerTokenId) < 2n ** 64n,
    'BADGE_REQUEST', 'Provide the buyer agent token ID as a decimal string.');
  const token = BigInt(buyerTokenId);
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, token, true);
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  ensure(network === 'testnet', 'BADGE_REQUEST',
    'Only the Testnet badge registry is configured. A mainnet release needs a mainnet registry address first.');
  const address = tokenAddressToBase58({ contract: TESTNET_REGISTRY, id });
  return `${endpoint}/${address}?network=${network}`;
}

function describesBadge(document) {
  return document && typeof document === 'object' && !Array.isArray(document) &&
    document.checks && typeof document.checks === 'object';
}

export async function checkBadge({ buyerTokenId, principal, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
  network = 'testnet', endpoint = DEFAULT_ENDPOINT } = {}) {
  const url = badgeUrl(buyerTokenId, { network, endpoint });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let document;
  try {
    try {
      response = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    } catch (error) {
      ensure(false, 'BADGE_UNAVAILABLE', error?.name === 'AbortError'
        ? `The Concordium badge service timed out after ${timeoutMs} ms.`
        : `The Concordium badge service could not be reached: ${error?.message ?? 'request failed'}.`);
    }
    ensure(response && response.ok, 'BADGE_UNAVAILABLE',
      'The Concordium badge service did not return a successful answer.');
    try {
      // Headers can arrive while the body stalls. Keep the abort armed until
      // the whole document has been consumed.
      document = await response.json();
    } catch {
      ensure(false, 'BADGE_UNAVAILABLE', controller.signal.aborted
        ? `The Concordium badge service timed out after ${timeoutMs} ms while sending the badge.`
        : 'The Concordium badge service returned a response that is not JSON.');
    }
  } finally {
    clearTimeout(timer);
  }
  ensure(describesBadge(document), 'BADGE_UNAVAILABLE',
    'The Concordium badge service returned an unexpected document.');

  const checks = document.checks;
  const owner = document.on_chain?.owner_account;
  const ownerMatches = typeof owner === 'string' && (() => {
    try { return AccountAddress.isAlias(AccountAddress.fromBase58(owner), AccountAddress.fromBase58(principal)); }
    catch { return false; }
  })();

  ensure(checks.on_chain_agent_found !== false && document.on_chain && typeof owner === 'string',
    'BADGE_UNREGISTERED', 'The badge service has no registry entry for this agent.');
  ensure(ownerMatches, 'BADGE_OWNER_MISMATCH',
    'The badge service reports an owner account that is not the agency principal.');
  ensure(checks.status_active === true, 'BADGE_INVALID', 'The agent’s registry status is not active.');
  ensure(checks.badge_present === true && checks.badge_well_formed === true && checks.extension_conformant === true,
    'BADGE_INVALID', 'The Agent Card does not carry a well formed Verified by Concordium badge.');
  ensure(document.badge_valid === true, 'BADGE_INVALID', 'The badge service reports the badge as invalid.');

  return {
    checked: true,
    valid: true,
    owner,
    issues: Array.isArray(document.issues) ? document.issues : [],
    url,
  };
}

// The gate a verified paid release calls. `proof` is the finalized grant, which
// carries the agency principal and buyer agent token ID.
export function gateReleaseBadge(proof, { policy = 'require', ...options } = {}) {
  return verifyReleaseBadge({ principal: proof?.principal, buyerTokenId: proof?.buyerTokenId }, { policy, ...options });
}

// The gate the release path calls. A current release must present a valid
// badge; a historical grant records the current answer without failing.
export async function verifyReleaseBadge({ verification, ...direct } = {}, { policy = 'require', ...options } = {}) {
  ensure(policy === 'require' || policy === 'advisory', 'BADGE_REQUEST', 'Choose require or advisory badge policy.');
  const verified = verification ?? direct;
  ensure(verified && typeof verified === 'object' && !Array.isArray(verified), 'BADGE_REQUEST',
    'The verified grant must be an object.');
  const agent = verified.agent && typeof verified.agent === 'object' ? verified.agent : verified;
  const { buyerTokenId, principal } = agent;
  if (policy === 'advisory' && buyerTokenId == null && typeof principal === 'string') {
    return { checked: false, valid: false, advisory: true, code: 'BADGE_NOT_APPLICABLE',
      message: 'This historical grant predates buyer agent registration.' };
  }
  ensure(typeof principal === 'string' && typeof buyerTokenId === 'string',
    'BADGE_REQUEST', 'The verified grant must name the agency principal and buyer agent token ID.');
  const input = { buyerTokenId, principal };
  if (policy === 'require') {
    ensure(options.endpoint === undefined && options.network === undefined, 'BADGE_REQUEST',
      'A current release always asks Concordium’s fixed badge service. Overrides are only allowed in advisory mode.');
  }
  return policy === 'advisory' ? checkBadgeAdvisory(input, options) : checkBadge({ ...input, ...options });
}

// A historical grant is verified against a past block. The badge service only
// reports current state, so its answer is recorded and never treated as a gate.
export async function checkBadgeAdvisory(input, options = {}) {
  try {
    return await checkBadge({ ...input, ...options });
  } catch (error) {
    return { checked: true, valid: false, advisory: true, code: error?.code ?? 'BADGE_UNAVAILABLE',
      message: error?.message ?? 'The badge could not be checked.' };
  }
}
