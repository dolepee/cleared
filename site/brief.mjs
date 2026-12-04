import { CREATOR_PERMIT_DEPLOYMENT, DEFAULT_DEPLOYMENT } from './deployments.mjs';
// Revise-the-brief preview: reads what the operator typed, derives coverage,
// and names the one offer that would close the gap. Read-only by construction:
// nothing here imports a wallet or a signer.

import { deriveCoverage } from './coverage.mjs';
import { planPurchase } from './brief-request.mjs';
import { sha256Hex } from './hash.mjs';
import { BRIEF_HANDOFF_KEY, prepareBriefHandoff } from './brief-handoff.mjs';

const byId = (id) => document.getElementById(id);
const encoder = new TextEncoder();
const LICENSEE_HASH = /^[0-9a-f]{64}$/i;
const continuePurchase = byId('continue-purchase');
const permitWorkspace = new URLSearchParams(location.search).get('permit') === '1';
const deployment = permitWorkspace ? CREATOR_PERMIT_DEPLOYMENT : DEFAULT_DEPLOYMENT;
byId('brief-permit-network').hidden = !permitWorkspace;
let handoff;
let briefRevision = 0;

continuePurchase.addEventListener('click', () => {
  if (!handoff) return;
  try {
    sessionStorage.setItem(BRIEF_HANDOFF_KEY, JSON.stringify({ ...handoff, deployment: deployment.id }));
    location.assign(`/workspace/?view=campaign&brief=1${permitWorkspace ? '&permit=1' : ''}`);
  } catch (error) {
    byId('result-request').textContent = error.message;
  }
});

byId('brief-form').addEventListener('input', () => {
  briefRevision += 1;
  handoff = null;
  continuePurchase.hidden = true;
});

// The brief names its brand; the chain stores the SHA-256 of that name, and a
// pasted grant or offer carries the hash. Hash here, once, with the same helper
// the purchase flow uses, so the preview and the buyer can only agree. A value
// that is already a hash is kept as one.
async function licenseeKey(value, label) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${label} must name its licensee (brand).`);
  return LICENSEE_HASH.test(text) ? text.toLowerCase() : sha256Hex(encoder.encode(text));
}

// A pasted record may carry the brand name (readable form) or the hash the
// chain stores. Both leave here as the hash, where it lives in a catalogue
// record's `terms` and nowhere else.
async function withLicenseeKey(record) {
  const terms = record?.terms && typeof record.terms === 'object' ? record.terms : null;
  const raw = terms ? terms.licensee : (record?.licensee ?? record?.licenseeHash);
  // A record with no brand at all is left as it is: it is refused with the rest
  // of its reasons instead of aborting the whole list.
  if (String(raw ?? '').trim() === '') return record;
  const key = await licenseeKey(raw, 'A held right or offer');
  return terms ? { ...record, terms: { ...terms, licensee: key } } : { ...record, licensee: key };
}

function parseList(raw, label) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
  if (!Array.isArray(value)) throw new Error(`${label} must be a JSON list.`);
  return value;
}

function text(tag, content) {
  const node = document.createElement(tag);
  node.textContent = content;
  return node;
}

export function render({ coverage, plan, brand }) {
  handoff = prepareBriefHandoff(plan, brand);
  continuePurchase.hidden = !handoff;
  const result = byId('result');
  const list = byId('result-assets');
  list.replaceChildren();

  byId('result-title').textContent = coverage.covered
    ? 'Already covered. Cost: zero.'
    : `Short by ${coverage.missingDays} ${coverage.missingDays === 1 ? 'day' : 'days'}.`;
  byId('result-summary').textContent = coverage.covered
    ? 'Every requested placement is inside rights you already hold, so there is nothing to buy.'
    : 'Only the spans below would need a purchase; the rest is already yours.';

  for (const asset of coverage.assets) {
    const item = document.createElement('li');
    item.append(text('strong', `${brand} · ${asset.channel} · ${asset.territory} · ${asset.requested.start} to ${asset.requested.endExclusive}`));
    const detail = document.createDocumentFragment();
    detail.append(text('p', asset.coveredDays === 0
      ? 'Nothing held for this span.'
      : `Covered: ${asset.covered.map((span) => `${span.start} to ${span.endExclusive}`).join(', ')}`));
    if (asset.missingDays > 0) {
      detail.append(text('p', `Needs purchase: ${asset.missing.map((span) => `${span.start} to ${span.endExclusive}`).join(', ')} (${asset.missingDays} days)`));
    }
    item.append(detail);
    list.append(item);
  }

  const request = byId('result-request');
  const rejections = {
    EXPIRED: 'expired', NOT_ACTIVE: 'closed', NO_EXPIRY: 'has no expiry',
    INVALID_ID: 'has no usable offer id', CONFLICTING_ID: 'is listed twice with different terms',
    INVALID_PRICE: 'has no readable price', SCOPE: 'is for a different scope',
    WINDOW: 'does not overlap the missing days', ABOVE_CAP: 'is above the cap',
  };
  // One offer can be refused for more than one reason (and for more than one
  // placement), so name each offer once and keep its reasons distinct.
  const refused = new Map();
  for (const entry of plan.rejected ?? []) {
    const label = entry.id === null || entry.id === undefined ? 'an offer' : `#${entry.id}`;
    const reason = rejections[entry.reason] ?? entry.reason.toLowerCase().replaceAll('_', ' ');
    const key = `${label}\u0000${reason}`;
    refused.set(key, `${label} (${reason})`);
  }
  const rejected = [...new Set(refused.values())].join(', ');
  const reasons = {
    NO_MATCHING_OFFER: 'No open offer matches this channel, territory and window.',
    ABOVE_CAP: 'The matching offers are above the price cap you set.',
  };
  if (!plan.needed) {
    request.textContent = '';
  } else if (plan.requests.length > 0) {
    const asks = plan.requests
      .map((entry) => {
        const spans = (entry.spans?.length ? entry.spans : [entry.covers])
          .map((span) => `${span.start} to ${span.endExclusive}`).join(' and ');
        const buy = entry.purchaseWindow;
        const exact = entry.spans?.length === 1 && entry.spans[0].start === buy.start &&
          entry.spans[0].endExclusive === buy.endExclusive;
        // The buyer needs the brief's dates to equal the offer's, so say the
        // window the licence is actually bought for when it is wider.
        const asBought = exact ? '' : ` (the licence is bought for ${buy.start} to ${buy.endExclusive})`;
        return `Offer #${entry.offerId} covers ${brand} ${entry.territory} ${spans} at ${entry.priceMicroCcd} microCCD${asBought}`;
      })
      .join('; ');
    const rest = plan.unmet.length > 0
      ? ` Still uncovered: ${plan.unmet.map((entry) => `${brand} ${entry.territory} ${entry.covers.start} to ${entry.covers.endExclusive}`).join(', ')}.`
      : '';
    const money = plan.requests.length > 1 ? ` Together: ${plan.totalMicroCcd} microCCD.` : '';
    const over = plan.withinCap ? '' : ` That total is above the cap you set.`;
    const unusable = rejected ? ` Not usable: ${rejected}.` : '';
    const next = handoff ? ' Review the exact offer in the purchase workspace.' : ' This plan is for review.';
    request.textContent = `${asks}.${money}${rest}${over}${unusable}${next}`;
  } else {
    const base = reasons[plan.reason] ?? 'There is no offer to buy for this gap.';
    request.textContent = rejected ? `${base} Not usable: ${rejected}.` : base;
  }
  result.hidden = false;
}

byId('brief-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const revision = ++briefRevision;
  handoff = null;
  continuePurchase.hidden = true;
  try {
    const brand = byId('licensee').value.trim();
    const licensee = await licenseeKey(brand, 'The brief');
    const brief = {
      assetHash: byId('asset').value.trim(),
      placements: [{
        creator: byId('creator').value.trim(),
        licensee,
        channel: byId('channel').value,
        territory: byId('territory').value,
        start: byId('start').value,
        endExclusive: byId('end').value,
      }],
    };
    const coverage = deriveCoverage({
      brief,
      holdings: await Promise.all(parseList(byId('holdings').value, 'Held rights').map(withLicenseeKey)),
    });
    const cap = byId('cap').value.trim();
    const plan = planPurchase({
      coverage,
      offers: await Promise.all(parseList(byId('offers').value, 'Creator offers').map(withLicenseeKey)),
      ...(cap ? { priceCapMicroCcd: cap } : {}),
    });
    if (revision === briefRevision) render({ coverage, plan, brand });
  } catch (error) {
    if (revision !== briefRevision) return;
    const result = byId('result');
    byId('result-title').textContent = 'That brief cannot be checked.';
    byId('result-summary').textContent = error.message;
    byId('result-assets').replaceChildren();
    byId('result-request').textContent = '';
    result.hidden = false;
  }
});
