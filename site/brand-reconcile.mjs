import { BlockHash } from '@concordium/web-sdk';
import { findPurchaseMandate, sha256Hex, validateBrief } from './buyer.mjs';
import { createReadClient } from './chain.mjs';
import { checkFinishedRelease } from './check-finished-release.mjs';
import { PURCHASE_DEPLOYMENT } from './deployments.mjs';
import { verifyFinishedExtension } from './existing-rights.mjs';
import { verifyFinishedReleaseAuthority } from './finished-release-authority.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { verifyEvidence } from './release-evidence.mjs';
import { ensure, normalizeRightsScope, plainObject } from './rights-scope.mjs';

async function finalizedBlockNear(time, { client, snapshot }) {
  const target = BigInt(+time);
  let upper = { blockHash: snapshot.block, blockHeight: snapshot.blockHeight,
    blockSlotTime: new Date(snapshot.blockTimeMs), finalized: true };
  const read = async (height, hash) => {
    const candidate = hash ?? (await client.getBlocksAtHeight(height))[0];
    if (!candidate) return null;
    const block = await client.getBlockInfo(candidate);
    return block?.finalized && BlockHash.equals(block.blockHash, candidate) &&
      block.blockHeight === height && Number.isSafeInteger(+block.blockSlotTime) ? block : null;
  };
  // The signed grant uses its block's exact slot time. For recent grants,
  // interpolate before bisecting to fit a hosted request's RPC budget. Each
  // probe must still be finalized and within the verified time bracket.
  if (target > BigInt(+upper.blockSlotTime)) return null;
  if (target === BigInt(+upper.blockSlotTime) && upper.blockHeight > 0n) {
    const parent = await read(upper.blockHeight - 1n, BlockHash.fromHexString(snapshot.parentHash));
    if (parent && BigInt(+parent.blockSlotTime) < target) return upper;
  }
  let lower = await read(0n);
  if (!lower || target < BigInt(+lower.blockSlotTime)) return null;
  if (target === BigInt(+lower.blockSlotTime)) return lower;

  let [first, last] = [lower, upper];
  let projections = 0;
  while (upper.blockHeight - lower.blockHeight > 1n) {
    let height;
    const interval = BigInt(+last.blockSlotTime) - BigInt(+first.blockSlotTime);
    if (projections < 6 && interval !== 0n) {
      height = first.blockHeight + (target - BigInt(+first.blockSlotTime)) * (last.blockHeight - first.blockHeight) / interval;
      projections += 1;
    }
    if (height === undefined || height <= lower.blockHeight || height >= upper.blockHeight) {
      height = lower.blockHeight + (upper.blockHeight - lower.blockHeight) / 2n;
    }
    const probe = await read(height);
    if (!probe || probe.blockSlotTime < lower.blockSlotTime || probe.blockSlotTime > upper.blockSlotTime) return null;
    const timeMs = BigInt(+probe.blockSlotTime);
    if (timeMs === target) {
      const parent = await read(height - 1n, probe.blockParent);
      if (!parent || parent.blockSlotTime < lower.blockSlotTime || parent.blockSlotTime > probe.blockSlotTime) return null;
      if (BigInt(+parent.blockSlotTime) < target) return probe;
      upper = parent;
    } else if (timeMs < target) {
      [first, last] = [lower, probe];
      lower = probe;
    } else {
      [first, last] = [probe, upper];
      upper = probe;
    }
  }
  return upper;
}

export async function reconcileFinishedRenewal({ file, authorization, card, config }, {
  client = createReadClient(), deployment = PURCHASE_DEPLOYMENT, now, verifyBadge, badgeOptions,
} = {}) {
  const { placement, expected } = config ?? {};
  ensure(config?.mode === 'finished-file' && config.evidence === 'paid' && plainObject(placement) && plainObject(expected) &&
    typeof expected.termsDigest === 'string' && /^[a-f0-9]{64}$/.test(expected.termsDigest) && plainObject(expected.agent),
  'INVALID_BRIEF', 'Use the brand’s preapproved finished-ad renewal policy and pinned agency agent.');
  ensure(file instanceof Blob && file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES,
    'MISSING_RELEASE_FILE', 'Use the approved finished MP4 already stored at the brand destination.');
  ensure(authorization instanceof Blob && authorization.size > 0, 'MISSING_RELEASE_EVIDENCE',
    'Use the creator’s signed extension stored with this renewal.');
  ensure(card instanceof Blob && card.size > 0, 'MISSING_AGENT_CARD', 'Use the agency Agent Card pinned by the brand.');

  const scope = normalizeRightsScope({ ...placement, creator: expected.creator, agreementRef: expected.agreementRef },
    { requireAgreement: true });
  const brief = await validateBrief({ ...scope, assetHash: await sha256Hex(await file.arrayBuffer()) });
  const { principal, buyerTokenId } = expected.agent;
  // Lookup by the brand’s file and scope. This also works for a sold offer
  // even when its ID never reaches the brand.
  const mandate = await findPurchaseMandate({ account: principal, brief, expectedTermsDigest: expected.termsDigest }, { client, deployment, findSettlementBlock: finalizedBlockNear });
  ensure(mandate, 'RENEWAL_NOT_SETTLED', 'No finalized purchase covers this brand renewal yet.');
  ensure(mandate.termsMatch && mandate.principal === principal && mandate.buyerTokenId === buyerTokenId,
    'RENEWAL_MANDATE_MISMATCH', 'The agency mandate does not match this brand’s preapproved terms and agent.');
  ensure(typeof mandate.txHash === 'string' && /^[a-f0-9]{64}$/.test(mandate.txHash), 'RENEWAL_NOT_SETTLED',
    'No finalized purchase covers this brand renewal yet.');

  const tx = mandate.txHash;
  const result = await checkFinishedRelease({ file, tx, authorization, card, config }, {
    now,
    verify: (input, options) => verifyEvidence(input, { ...options, client }),
    verifyAuthorization: (input, options) => verifyFinishedExtension(input, { ...options, client }),
    verifyAuthority: (input) => verifyFinishedReleaseAuthority(input, { client }),
    verifyBadge, badgeOptions,
  });
  return { tx, ...result };
}
