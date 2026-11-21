import { canonicalOfferIds, parseCcd, validateBrief } from './buyer.mjs';
import { verifyCompositionRelease } from './composition-release.mjs';
import { ensure, plainObject } from './rights-scope.mjs';

const roles = ['video', 'audio'];
const scopeFields = ['creator', 'assetHash', 'licensee', 'channel', 'territory', 'runStart', 'runEnd'];
const hexHash = /^[a-f0-9]{64}$/;
const empty = Object.freeze([]);

function freezeRecords(value) {
  if (!(plainObject(value) || Array.isArray(value)) || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach(freezeRecords);
  return value;
}

function snapshot({ file, video, audio, packet, placement, expected }) {
  return Object.freeze({ file, video, audio, ...freezeRecords(structuredClone({ packet, placement, expected })) });
}

function uint64(value, label) {
  ensure((typeof value === 'string' || typeof value === 'bigint' || Number.isSafeInteger(value)) &&
    /^(0|[1-9]\d{0,19})$/.test(String(value)), 'INVALID_QUOTE', `Missing or invalid ${label}.`);
  const number = BigInt(value);
  ensure(number < 2n ** 64n, 'INVALID_QUOTE', `The ${label} exceeds the supported range.`);
  return number;
}

function sameScope(a, b) {
  return scopeFields.every((field) => String(a?.[field]) === String(b[field]));
}

function alreadyPaid(evidence) {
  ensure(Array.isArray(evidence) && evidence.length <= roles.length, 'INVALID_QUOTE', 'Check the finalized source purchases again.');
  const byTx = new Map();
  const seenRoles = new Set();
  const paidPurchases = evidence.map(({ role, tx, offerId, principal, termsDigest, paidMicroCcd }) => {
    ensure(roles.includes(role) && !seenRoles.has(role) && hexHash.test(tx) && hexHash.test(termsDigest),
      'INVALID_QUOTE', 'A finalized source purchase has an invalid receipt.');
    seenRoles.add(role);
    const paid = uint64(paidMicroCcd, 'paid source amount');
    const prior = byTx.get(tx);
    ensure(!prior || (prior.offerId === offerId && prior.principal === principal && prior.termsDigest === termsDigest && prior.paid === paid),
      'INVALID_QUOTE', 'Two source permissions disagree about the same settlement.');
    byTx.set(tx, { offerId, principal, termsDigest, paid });
    return Object.freeze({ role, tx, offerId, principal, termsDigest, paidMicroCcd: paid.toString() });
  });
  const amount = [...byTx.values()].reduce((sum, { paid }) => sum + paid, 0n);
  return { paidPurchases: Object.freeze(paidPurchases), amount };
}

async function optionsFor(pending, request, result) {
  ensure(Array.isArray(pending) && pending.length > 0 && pending.length <= roles.length &&
    pending.every(({ role, termsDigest }) => roles.includes(role) && hexHash.test(termsDigest)) &&
    new Set(pending.map(({ role }) => role)).size === pending.length,
  'INVALID_QUOTE', 'Check the signed source options again.');
  const byRole = new Map(pending.map((option) => [option.role, option]));
  const groups = [];
  for (const role of roles) {
    const option = byRole.get(role);
    if (!option) continue;
    const assetHash = role === 'video' ? result.recipe.videoSha256 : result.recipe.audioSha256;
    const brief = {
      ...await validateBrief({ ...result.placement, creator: request.expected[role].creator, assetHash }),
      termsDigest: option.termsDigest,
    };
    const existing = groups.find((group) => sameScope(group.brief, brief));
    if (existing) {
      ensure(existing.brief.termsDigest === brief.termsDigest, 'CONFLICTING_SOURCE_OPTIONS',
        'These sources require different signed offers for the same exact mandate. Ask the creators to agree on one option.');
      existing.roles.push(role);
    } else groups.push({ role, roles: [role], brief });
  }
  return groups;
}

async function quoteOption({ role, roles, brief }, request, planOffers, offerIds) {
  const { creator, assetHash, termsDigest } = brief;
  const plan = await planOffers(Object.freeze(brief), { offerIds });
  const selected = plan?.selected;
  ensure(selected?.active === true && selected.purchasedBy === null && selected.authorityValid === true &&
    selected.reason === 'eligible' && selected.terms?.termsDigest === termsDigest && sameScope(selected.terms, brief),
  'OFFER_UNAVAILABLE', `The ${role === 'video' ? 'picture' : 'soundtrack'} has no available offer for its exact signed terms.`);
  const offerId = uint64(selected.id, 'offer ID').toString();
  ensure(!offerIds || offerIds.some((id) => String(id) === offerId),
    'OFFER_UNAVAILABLE', 'The selected option is outside the supplied creator offer IDs.');
  const price = uint64(selected.price, 'source offer price');
  ensure(price > 0n, 'INVALID_QUOTE', 'The source offer must have a positive price.');
  return Object.freeze({
    role, roles: Object.freeze(roles), offerId, termsDigest, creator, assetHash, file: request[role],
    brief: Object.freeze({ ...brief, capMicroCcd: price }), capMicroCcd: price.toString(),
  });
}

export async function recoverSourcePurchases({ request, account }, { findMandate, verify = verifyCompositionRelease }) {
  const context = snapshot(request);
  const initial = await verify(context);
  const missing = initial.pendingPurchases ?? initial.recoverablePurchases;
  ensure(initial.status === 'incomplete' && missing?.length, 'NO_SOURCE_PURCHASE_TO_RECOVER',
    'Verify a cut with missing source purchases before checking the agency’s mandates.');
  const options = await optionsFor(missing, context, initial);
  const records = await Promise.all(options.map(async ({ roles, brief }) => ({
    roles, termsDigest: brief.termsDigest, mandate: await findMandate({ account, brief, expectedTermsDigest: brief.termsDigest }),
  })));
  const recovered = {};
  for (const { roles, termsDigest, mandate } of records) {
    if (mandate?.terms?.termsDigest !== termsDigest || !hexHash.test(mandate?.txHash ?? '')) continue;
    for (const role of roles) recovered[role] = mandate.txHash;
  }
  if (Object.keys(recovered).length) {
    const packet = { ...context.packet, purchases: { ...context.packet.purchases, ...recovered } };
    const result = await verify({ ...context, packet });
    ensure((result.status === 'verified' || result.code === 'MISSING_PURCHASE' || result.code === 'PURCHASE_RECOVERY_REQUIRED') &&
      Object.entries(recovered).every(([role, hash]) => result.paidPurchases.some(({ role: source, tx }) => source === role && tx === hash)),
    'INVALID_RECOVERED_PURCHASE', 'The recovered transactions did not verify against every matching source permission.');
  }
  return { recovered, mandates: records.flatMap(({ roles, mandate }) => mandate ? [{ roles, id: mandate.id }] : []) };
}

export async function quoteSourcePurchases({ request, maxSpend, offerIds }, { planOffers, verify = verifyCompositionRelease }) {
  const context = snapshot(request);
  const maximum = parseCcd(maxSpend);
  const candidates = offerIds === undefined ? undefined : Object.freeze(canonicalOfferIds(offerIds));
  const result = await verify(context);
  const base = { request: context, maxSpendMicroCcd: maximum.toString(), selections: empty };
  if (result.status !== 'verified' && !(result.status === 'incomplete' && result.code === 'MISSING_PURCHASE')) {
    return Object.freeze({ ...base, status: 'blocked', code: result.code, message: result.message,
      paidPurchases: empty, paidMicroCcd: null, remainingMicroCcd: null, totalMicroCcd: null });
  }

  const { amount, paidPurchases } = alreadyPaid(result.paidPurchases);
  const known = { ...base, paidPurchases, paidMicroCcd: amount.toString() };
  const blocked = (code, message, remaining = null, total = null) => Object.freeze({
    ...known, status: 'blocked', code, message, remainingMicroCcd: remaining?.toString() ?? null,
    totalMicroCcd: total?.toString() ?? null,
  });
  if (amount > maximum) return blocked('PRICE_ABOVE_CEILING', 'Finalized source payments already exceed this licence ceiling.',
    result.status === 'verified' ? 0n : null, result.status === 'verified' ? amount : null);
  if (result.status === 'verified') {
    return Object.freeze({ ...known, status: 'covered', code: 'COMPOSITION_VERIFIED', message: result.message,
      remainingMicroCcd: '0', totalMicroCcd: amount.toString() });
  }

  try {
    const groups = await optionsFor(result.pendingPurchases, context, result);
    if (groups.some(({ brief }) => paidPurchases.some(({ termsDigest }) => termsDigest === brief.termsDigest))) {
      return blocked('PURCHASE_ALREADY_RECORDED', 'A required source option already has a finalized purchase. Attach it to the other applicable permission and verify again.');
    }
    const selections = await Promise.all(groups.map((group) => quoteOption(group, context, planOffers, candidates)));
    ensure(new Set(selections.map(({ offerId }) => offerId)).size === selections.length, 'INVALID_QUOTE',
      'Different licence terms returned the same offer ID. Check the source offers again.');
    const remaining = selections.reduce((sum, { capMicroCcd }) => sum + BigInt(capMicroCcd), 0n);
    const total = amount + remaining;
    if (total > maximum) return blocked('PRICE_ABOVE_CEILING',
      'The finalized payments and exact remaining source offers exceed the licence ceiling.', remaining, total);
    return Object.freeze({ ...known, status: 'ready', code: 'SOURCE_OPTIONS_QUOTED', selections: Object.freeze(selections),
      message: 'Every missing source has an exact offer within the combined licence ceiling. Network fees are separate.',
      remainingMicroCcd: remaining.toString(), totalMicroCcd: total.toString() });
  } catch (error) {
    return blocked(error.code ?? 'QUOTE_UNAVAILABLE', error.code ? error.message : 'Could not confirm all source offers. Check again before funding.');
  }
}
