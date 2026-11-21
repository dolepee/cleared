import { AccountAddress } from '@concordium/web-sdk';
import { canonicalOfferIds, parseCcd } from './buyer.mjs';
import { createCompositionPacket } from './composition-release.mjs';
import { ensure, plainObject } from './rights-scope.mjs';

export const REVISION_WORK_ORDER = 'cleared.revision-work-order/1';
export const MAX_WORK_ORDER_BYTES = 256 * 1024;
const roles = ['video', 'audio'];
const hash = /^[a-f0-9]{64}$/;
const microCcd = /^(0|[1-9]\d{0,19})$/;
const placementFields = ['licensee', 'channel', 'territory', 'start', 'endExclusive'];
const recipeHashes = ['outputSha256', 'videoSha256', 'audioSha256'];

export function revisionAgencyAccount(value) {
  try { return AccountAddress.toBase58(AccountAddress.fromBase58(value)); }
  catch { throw Object.assign(new Error('Use the agency’s Concordium testnet account.'), { code: 'INVALID_WORK_ORDER' }); }
}

export function readRevisionWorkOrder(value) {
  ensure(plainObject(value) && value.format === REVISION_WORK_ORDER && plainObject(value.placement) &&
    plainObject(value.expected) && roles.every((role) => plainObject(value.expected[role])) &&
    Array.isArray(value.offers) && value.offers.length >= 1 && value.offers.length <= roles.length &&
    Array.isArray(value.alreadyPaid) && value.alreadyPaid.length <= roles.length,
  'INVALID_WORK_ORDER', 'Use a Cleared work order exported from the agency’s revision quote.');
  const { placement, expected, maxSpend, offers, alreadyPaid } = value;
  ensure(typeof maxSpend === 'string', 'INVALID_WORK_ORDER', 'The work order needs a licence ceiling.');
  const maximum = parseCcd(maxSpend);
  const agency = revisionAgencyAccount(value.agency);
  const packet = createCompositionPacket(value.packet ?? {});
  ensure(recipeHashes.every((field) => hash.test(packet.recipe[field])) &&
    roles.every((role) => plainObject(packet.approvals[role])), 'INVALID_WORK_ORDER',
  'The work order needs the reviewed cut and both signed permissions.');
  const coveredRoles = new Set();
  let minimum = 0n;
  const countedTransactions = new Map();
  for (const item of alreadyPaid) {
    ensure(plainObject(item) && roles.includes(item.role) && !coveredRoles.has(item.role) && hash.test(item.tx) &&
      packet.purchases?.[item.role]?.toLowerCase() === item.tx && hash.test(item.termsDigest) && microCcd.test(item.paidMicroCcd),
    'INVALID_WORK_ORDER', 'The work order has an invalid existing purchase.');
    coveredRoles.add(item.role);
    const previous = countedTransactions.get(item.tx);
    ensure(!previous || (item.paidMicroCcd === previous.paidMicroCcd && item.termsDigest === previous.termsDigest),
      'INVALID_WORK_ORDER', 'The source permissions disagree about an existing purchase.');
    if (!previous) minimum += BigInt(item.paidMicroCcd);
    countedTransactions.set(item.tx, item);
  }
  const ids = [];
  for (const offer of offers) {
    ensure(plainObject(offer) && Array.isArray(offer.roles) && offer.roles.length > 0 && offer.roles.length <= roles.length &&
      hash.test(offer.termsDigest) && microCcd.test(offer.capMicroCcd) && BigInt(offer.capMicroCcd) > 0n,
    'INVALID_WORK_ORDER', 'The work order has an invalid selected offer.');
    for (const role of offer.roles) {
      ensure(roles.includes(role) && !coveredRoles.has(role), 'INVALID_WORK_ORDER', 'Each source can appear only once in a work order.');
      coveredRoles.add(role);
    }
    ids.push(offer.offerId);
    minimum += BigInt(offer.capMicroCcd);
  }
  const offerIds = canonicalOfferIds(ids);
  ensure(offerIds.length === offers.length && minimum <= maximum, 'INVALID_WORK_ORDER',
    'The work order repeats an offer or exceeds its licence ceiling.');
  return { placement, expected, maxSpend, agency, packet, offers, alreadyPaid, offerIds };
}

export function createRevisionWorkOrder({ quote, agency, maxSpend }) {
  ensure(quote?.status === 'ready' && parseCcd(maxSpend).toString() === quote.maxSpendMicroCcd, 'INVALID_WORK_ORDER',
    'Price the missing permissions again before preparing the work order.');
  const { placement, expected, packet } = quote.request;
  const offers = quote.selections.map(({ roles, offerId, termsDigest, capMicroCcd }) => ({ roles, offerId, termsDigest, capMicroCcd }));
  const value = structuredClone({ format: REVISION_WORK_ORDER, agency: revisionAgencyAccount(agency), maxSpend, placement, expected, packet,
    offers, alreadyPaid: quote.paidPurchases });
  readRevisionWorkOrder(value);
  ensure(new TextEncoder().encode(JSON.stringify(value, null, 2)).length <= MAX_WORK_ORDER_BYTES, 'INVALID_WORK_ORDER',
    'The work order exceeds 256 KiB.');
  return value;
}

export function jobFromRevisionWorkOrder(order, video, audio) {
  ensure(video instanceof Blob && audio instanceof Blob, 'INVALID_JOB',
    'Provide the original picture and soundtrack.');
  const track = (role, file) => ({ file, id: role, approval: order.packet.approvals[role],
    expected: order.expected[role], purchaseTx: order.packet.purchases?.[role] });
  return { order, placement: order.placement, maxSpend: order.maxSpend, agency: order.agency, offerIds: order.offerIds,
    picture: track('video', video), soundtracks: [track('audio', audio)] };
}

export function checkRevisionWorkOrder(order, choice) {
  const { request, quote } = choice;
  const unchanged = recipeHashes.every((field) => request.packet.recipe[field] === order.packet.recipe[field]) &&
    placementFields.every((field) => request.placement[field] === order.placement[field]);
  ensure(unchanged, 'WORK_ORDER_CHANGED', 'The attached sources do not reproduce the cut and placement in this work order.');

  const approvedOffers = new Map(order.offers.flatMap((offer) => offer.roles.map((role) => [role, offer])));
  const expectedPayments = new Map(order.alreadyPaid.map((item) => [item.role, item]));
  const confirmed = new Set();
  for (const payment of quote.paidPurchases) {
    const previous = expectedPayments.get(payment.role);
    const offer = approvedOffers.get(payment.role);
    const matches = previous ? payment.tx === previous.tx && payment.termsDigest === previous.termsDigest &&
      payment.paidMicroCcd === previous.paidMicroCcd : offer && payment.offerId === offer.offerId &&
      payment.principal === order.agency && payment.termsDigest === offer.termsDigest && payment.paidMicroCcd === offer.capMicroCcd;
    ensure(matches, 'WORK_ORDER_CHANGED', 'A recovered purchase differs from the work order. Review the updated rights before continuing.');
    confirmed.add(payment.role);
  }
  for (const selection of quote.selections) {
    for (const role of selection.roles) {
      const offer = approvedOffers.get(role);
      ensure(offer?.offerId === selection.offerId && offer.termsDigest === selection.termsDigest &&
        offer.capMicroCcd === selection.capMicroCcd, 'WORK_ORDER_CHANGED',
      'A selected offer or price changed. Ask the agency for a new work order.');
      confirmed.add(role);
    }
  }
  ensure(confirmed.size === approvedOffers.size + expectedPayments.size, 'WORK_ORDER_CHANGED',
    'A purchase in the agency’s work order could not be confirmed.');
}
