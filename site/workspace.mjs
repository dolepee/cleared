import { canonicalOfferIds, createBuyerActions, connectWallet, parseCcd, PurchaseError, sha256Hex, validateBrief } from './buyer.mjs';
import { CREATOR_PERMIT_DEPLOYMENT, DEFAULT_DEPLOYMENT as LIVE_DEFAULT, PURCHASE_DEPLOYMENT as LIVE_PURCHASE, TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { createFinalizedGrantReader } from './chain.mjs';
import { lookupOfferReference } from './offer-reference.mjs';
import { checkOfferDecision } from './offer-decision.mjs';
import { prepareComponentRights, prepareExistingRights, signComponentRights, signExistingRights, signFinishedExtension } from './existing-rights.mjs';
import { PAID_EVIDENCE, parseEvidenceAttachment, verifyEvidence } from './release-evidence.mjs';
import { openCompositionPackage, packageAssembly, packageCompositionHandoff, packageCompositionRelease, packageRelease } from './release-package.mjs';
import { createCompositionPacket, verifyCompositionRelease } from './composition-release.mjs';
import { quoteSourcePurchases, recoverSourcePurchases } from './source-purchase-plan.mjs';
import { createCampaignProject, hashCampaignFile, planCampaignRevision, readCampaignProject, reviseCampaignProject } from './campaign-revisions.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { approvalKey, createApprovalJournal, followApprovalFinality, purchaseScope } from './approval-journal.mjs';
import { createRevisionWorkOrder, revisionAgencyAccount } from './revision-work-order.mjs';
import { createRegistryActions } from './registry-actions.mjs';
import { mountRegistrySetup } from './registry-setup-ui.mjs';
import { checkFinishedRelease } from './check-finished-release.mjs';
import { checkBadge, gateReleaseBadge } from './badge-gate.mjs';
import { checkFinishedPurchase } from './finished-purchase.mjs';
import { verifyAgentCardAuthority } from './finished-release-authority.mjs';
import { checkRenewalPublisher, fundedRenewalOrder, readRenewalRequest } from './renewal-request.mjs';
import { normalizeRightsScope } from './rights-scope.mjs';
import { BRIEF_HANDOFF_KEY, checkBriefHandoff } from './brief-handoff.mjs';
import { checkReplayPurchaseControls, currentTestnetBadgeUrl, matchesCutoffRecord, matchesFundingApproval, matchesScheduledRun, packageReplayEvidence } from './hosted-replay.mjs';
import cutoffRecord from '../examples/testnet-workspace-renewal/cutoff-record.json' with { type: 'json' };

const byId = (id) => document.getElementById(id);
const hours = 3_600_000;
const query = new URLSearchParams(location.search);
const permitWorkspace = query.get('permit') === '1';
const DEFAULT_DEPLOYMENT = permitWorkspace ? CREATOR_PERMIT_DEPLOYMENT : LIVE_DEFAULT;
const PURCHASE_DEPLOYMENT = permitWorkspace ? CREATOR_PERMIT_DEPLOYMENT : LIVE_PURCHASE;
const buyer = createBuyerActions(undefined, DEFAULT_DEPLOYMENT);
if (permitWorkspace) {
  byId('workspace-network').textContent = 'Concordium Testnet · permit contract 13226/0';
  for (const tab of document.querySelectorAll('[data-tab]')) {
    if (!['creator', 'campaign', 'release'].includes(tab.dataset.tab)) continue;
    const url = new URL(tab.href);
    url.searchParams.set('permit', '1');
    tab.href = url;
  }
}

const states = { campaign: null, covered: null, campaignRevision: 0, mandate: null, mandateRevision: 0, release: null, releaseRevision: 0, videoUrl: null, cut: null, cutRevision: 0 };
const purchasesAvailable = PURCHASE_DEPLOYMENT?.purchaseIndex === true;
const explorer = (tx) => `https://ccdexplorer.io/testnet/transaction/${tx}`;
const hashIsValid = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const journal = () => createApprovalJournal(localStorage);
const fundForm = byId('fund-form');
const approveFunding = byId('approve-funding');
const campaignForm = byId('campaign-form');
const renewalRequestField = byId('renewal-request-file');
const renewalRequestRelease = byId('renewal-request-release');
const localBriefPath = '/api/local-brief';
const localBriefText = byId('local-brief-text');
const checkLocalBrief = byId('check-local-brief');
let fundingReview;
let fundingRevision = 0;
let followedFundingId;
let finishedOrder;
let importedRenewalRequest;
let localBriefAvailable = false;

const views = ['extension', 'campaign', 'creator', 'release', 'cut', 'composition'];
function selectView(view) {
  for (const choice of views) {
    document.querySelector(`[data-view="${choice}"]`).hidden = view !== choice;
    const tab = document.querySelector(`[data-tab="${choice}"]`);
    if (view === choice) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

const view = query.get('view');
selectView(views.includes(view) ? view : 'extension');
const linkedTx = query.get('tx')?.toLowerCase();
if (hashIsValid(linkedTx)) byId('release-form').elements.tx.value = linkedTx;
const decisionForm = byId('offer-decision-form');
const linkedOffers = query.get('offers');
const linkedBlock = query.get('comparisonBlock')?.toLowerCase();
if (hashIsValid(linkedTx)) decisionForm.elements.tx.value = linkedTx;
if (linkedOffers && /^[0-9, ]{1,192}$/.test(linkedOffers)) {
  decisionForm.elements.offerIds.value = linkedOffers;
  if (hashIsValid(linkedTx) && view === 'release') byId('offer-decision').open = true;
}
if (hashIsValid(linkedBlock)) decisionForm.elements.comparisonBlock.value = linkedBlock;
byId('buyer-token-field').hidden = !DEFAULT_DEPLOYMENT.buyerAuthority;
byId('fund-form').elements.buyerTokenId.required = DEFAULT_DEPLOYMENT.buyerAuthority;
byId('publish-offer').disabled = !purchasesAvailable;
byId('offer-availability').hidden = purchasesAvailable;
byId('creator-permit-tools').hidden = !permitWorkspace;
byId('permit-workspace-link').hidden = permitWorkspace;
if (permitWorkspace && view === 'campaign' && /^(0|[1-9]\d{0,19})$/.test(linkedOffers ?? '')) {
  campaignForm.elements.offerIds.value = linkedOffers;
}


function contractLabel({ contract }) { return `${contract.index}/${contract.subindex}`; }

function selectDeployment(id) {
  const deployment = TRUSTED_DEPLOYMENTS.find((pin) => pin.id === id);
  if (!deployment) throw new Error('Choose a trusted Cleared testnet contract.');
  return deployment;
}

function buyerFor(deployment) {
  return deployment === DEFAULT_DEPLOYMENT ? buyer : createBuyerActions(undefined, deployment);
}

for (const form of ['mandate-form', 'withdraw-offer-form', 'offer-reference-form']) {
  const select = byId(form).elements.deployment;
  for (const pin of TRUSTED_DEPLOYMENTS) select.add(new Option(contractLabel(pin), pin.id));
  select.value = DEFAULT_DEPLOYMENT.id;
}

function setNotice(id, message = '', isError = false) {
  const line = byId(id);
  line.textContent = message;
  line.dataset.tone = isError ? 'error' : 'info';
}

function details(id, entries) {
  const list = byId(id);
  list.replaceChildren(...entries.map(([label, value]) => {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const text = document.createElement('dd');
    term.textContent = label;
    text.textContent = value;
    row.append(term, text);
    return row;
  }));
  list.hidden = false;
}

function values(form) {
  const input = Object.fromEntries(Array.from(new FormData(form), ([key, value]) =>
    [key, typeof value === 'string' ? value.trim().normalize('NFC') : value]));
  for (const field of form.querySelectorAll('input[type="file"][name]')) input[field.name] = field.files?.[0];
  return input;
}

function validateMedia(file) {
  if (!(file instanceof File) || !file.size) throw new Error('Choose the MP4 for this campaign.');
  if (!/\.mp4$/i.test(file.name)) throw new Error('Choose a file ending in .mp4.');
  if (file.size > MAX_RELEASE_FILE_BYTES) throw new Error('Choose an MP4 up to 128 MiB for browser verification.');
}

function validateLicenceFile(file) {
  if (!(file instanceof File) || !file.size || !/\.(mp4|m4a)$/i.test(file.name)) {
    throw new Error('Choose an MP4 or M4A file to license.');
  }
  if (file.size > MAX_RELEASE_FILE_BYTES) throw new Error('Choose a file up to 128 MiB.');
}

function decimalCcd(amount) {
  const amountMicro = BigInt(amount);
  const remainder = (amountMicro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${amountMicro / 1_000_000n}${remainder ? `.${remainder}` : ''}`;
}

function formatCcd(amount) { return `${decimalCcd(amount)} test CCD`; }

let briefHandoff;
if (view === 'campaign' && query.get('brief') === '1') {
  try {
    const saved = JSON.parse(sessionStorage.getItem(BRIEF_HANDOFF_KEY));
    if (saved?.deployment !== DEFAULT_DEPLOYMENT.id) {
      throw new Error('Open purchase review from your revised brief on this Testnet contract.');
    }
    for (const [key, value] of Object.entries(saved.fields)) campaignForm.elements[key].value = value;
    campaignForm.elements.cap.value = decimalCcd(saved.priceMicroCcd);
    briefHandoff = saved;
    setNotice('campaign-status', 'Attach the exact ad and signed release evidence, then check the offer on Testnet.');
  } catch (error) {
    setNotice('campaign-status', error.message, true);
  }
}

function badgeStatus(badge) {
  if (!badge) return 'Not checked';
  if (badge.valid) return `Valid · ${badge.owner}`;
  return `${badge.advisory ? 'Advisory' : 'Refused'} · ${badge.code ?? 'BADGE_INVALID'}`;
}

function download(blob, filename) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function releaseRecord(result, input) {
  return { ...result, file: input.file, scope: {
    creator: input.creator, licensee: input.licensee, channel: input.channel,
    territory: input.territory, start: input.start, endExclusive: input.endExclusive,
    ...(input.agreementRef ? { agreementRef: input.agreementRef } : {}),
  } };
}

function transactionLink(hash) {
  const link = document.createElement('a');
  link.href = explorer(hash);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `View ${hash.slice(0, 12)}… on CCDExplorer`;
  return link;
}

function pendingApprovals(group) {
  try {
    const records = journal().list(group);
    for (const deployment of TRUSTED_DEPLOYMENTS) {
      const key = `cleared.${deployment.id}.pending.${group}`;
      try {
        const previous = JSON.parse(localStorage.getItem(key));
        const allowed = group === 'creator' ? ['offer', 'revokeOffer'] : ['mandate', 'redeem', 'refund', 'cancel'];
        if (hashIsValid(previous?.txHash) && allowed.includes(previous.kind)) {
          records.push({ ...previous, previousKey: key, deployment: deployment.id, description: 'Previous transaction' });
        }
      } catch { /* An unreadable legacy record does not block current mandates. */ }
    }
    return records;
  } catch { return []; }
}

function action(control, status, callback) {
  return async (event) => {
    event?.preventDefault();
    if (control.disabled) return;
    control.disabled = true;
    setNotice(status, 'Working…');
    try { await callback(); }
    catch (error) { setNotice(status, error.message || 'The request could not be completed.', true); }
    finally { control.disabled = false; }
  };
}

function handleForm(id, status, fn) {
  const form = byId(id);
  form.addEventListener('submit', action(form.querySelector('button[type="submit"]'), status, () => fn(form)));
}

async function getWallet(expected) {
  const { provider, accounts } = await connectWallet();
  const selected = await provider.getMostRecentlySelectedAccount?.();
  if ((expected && !accounts.includes(expected)) || (expected && selected && selected !== expected)) {
    throw new Error('Select the account required for this action in Concordium Wallet for Web.');
  }
  return { wallet: provider, account: expected || (accounts.includes(selected) ? selected : accounts[0]) };
}

async function withWalletAction(group, { description, subject, stillCurrent, relatedPurchaseKeys, fundingMandateRevision }, execute) {
  let record;
  let stoppedBeforeSend = false;
  const checkCurrent = () => {
    if (stillCurrent && !stillCurrent()) {
      stoppedBeforeSend = true;
      throw new Error('The brief changed before the wallet opened. Check the current offers before approving.');
    }
  };
  const beforeApproval = async (intent) => {
    const key = await approvalKey(intent, subject ?? intent.targetId ?? intent.parameter);
    const reserve = () => {
      checkCurrent();
      try { record = journal().reserve({ key, group, intent, description, relatedPurchaseKeys }); }
      catch (error) {
        if (error.name === 'SecurityError' || error.name === 'QuotaExceededError') {
          throw new Error('Allow site storage to recover this approval after a wallet disconnect.');
        }
        throw error;
      }
    };
    if (navigator.locks) await navigator.locks.request(key, reserve);
    else reserve();
    showRecoveries(group);
  };

  let signed;
  try { signed = await execute(beforeApproval, checkCurrent); }
  catch (error) {
    if (!record) throw error;
    if ((stoppedBeforeSend || (error instanceof PurchaseError && error.code === 'WALLET_NOT_REQUESTED')) && !record.repeated) {
      journal().clear(record);
      showRecoveries(group);
      throw error;
    }
    const dismissed = error.code === 'WALLET_DISMISSED' && await allowTerminalRetry(record);
    showRecoveries(group);
    if (dismissed) {
      throw new Error('Wallet request dismissed. You can check and retry the same action. Its saved record remains available, and a second transaction may still incur a testnet network fee.');
    }
    throw new Error('The wallet did not return a transaction reference. Use the recorded approval to check what happened.');
  }
  if (!record) throw new Error('This operation needs an approval record before the wallet opens.');
  try { record = journal().attach(record, signed.txHash) ?? record; }
  catch {
    throw new Error(`The approval was recorded. Keep transaction ${signed.txHash} for recovery.`);
  }
  if (fundingMandateRevision === undefined) {
    showRecoveries(group);
    return resume(group, record);
  }
  const stillTracked = () => stillCurrent() && journal().read(record.key)?.id === record.id;
  followedFundingId = record.id;
  showRecoveries(group);
  try {
    return await resume(group, record, { stillTracked, mandateRevision: fundingMandateRevision });
  } catch (error) {
    if (stillTracked()) throw error;
  } finally {
    followedFundingId = undefined;
    showRecoveries(group);
  }
}

async function allowTerminalRetry(record, rejectedTxHash) {
  const update = () => journal().allowTerminalRetry(record, rejectedTxHash);
  return navigator.locks ? navigator.locks.request(record.key, update) : update();
}

async function existingEvidence(input, tx, mode = 'release') {
  validateMedia(input.file);
  if (input.authorization && tx) throw new Error('Choose either a purchase transaction or a rights evidence file.');
  const evidence = await parseEvidenceAttachment(input.authorization);
  const result = await verifyEvidence({ ...input, tx, evidence }, { mode });
  if (result?.evidence !== PAID_EVIDENCE) return result;
  // The release form verifies a finalized purchase directly, so it applies the
  // same fail-closed badge gate as the brand extension form.
  const badge = await gateReleaseBadge(result.proof, { policy: mode === 'historical' ? 'advisory' : 'require' });
  return { ...result, badge };
}

function listOffers(plan) {
  const list = byId('offer-list');
  const choices = plan.choices.slice().sort((a, b) => Number(a.id) - Number(b.id));
  list.replaceChildren(...choices.map((item) => {
    const row = document.createElement('li');
    const label = document.createElement('strong');
    const result = document.createElement('small');
    label.textContent = `Offer ${item.id} · ${formatCcd(item.price)}`;
    result.textContent = item.id === plan.selected?.id ? 'Selected' : item.reason;
    row.append(label, result);
    return row;
  }));
  list.hidden = !choices.length;
}

function clearCampaign() {
  clearFundingReview();
  supplyFinishedOrder(null);
  states.campaign = null;
  states.covered = null;
  byId('offer-list').hidden = true;
  byId('fund-controls').hidden = true;
  byId('covered-actions').hidden = true;
  byId('decision-summary').textContent = 'Check the brief to see which offer matches the file, location, dates and budget.';
}

function showRenewalRequest() {
  byId('renewal-request-controls').hidden = Boolean(activeSourceReview);
  byId('local-brief-panel').hidden = !localBriefAvailable || Boolean(activeSourceReview);
  byId('renewal-request-actions').hidden = !renewalRequestField.files[0];
  byId('finished-purchase-evidence').hidden = Boolean(importedRenewalRequest || activeSourceReview);
  renewalRequestRelease.hidden = !importedRenewalRequest;
  if (importedRenewalRequest) renewalRequestRelease.href = importedRenewalRequest.request.releaseUrl;
  else renewalRequestRelease.removeAttribute('href');
}

const requestLoaded = 'Brand placement loaded. Add the exact MP4 and the agency’s licence cap.';
campaignForm.addEventListener('input', () => {
  states.campaignRevision += 1;
  clearCampaign();
  setNotice('campaign-status');
  setNotice('local-brief-status');
  if (importedRenewalRequest?.file !== renewalRequestField.files[0]) importedRenewalRequest = undefined;
  showRenewalRequest();
  if (!renewalRequestField.files[0] || importedRenewalRequest) {
    renewalRequestField.removeAttribute('aria-invalid');
    const message = importedRenewalRequest ? requestLoaded : '';
    if (byId('renewal-request-status').textContent !== message) setNotice('renewal-request-status', message);
  }
});

renewalRequestField.addEventListener('change', async () => {
  const file = renewalRequestField.files[0];
  campaignForm.dispatchEvent(new Event('input', { bubbles: true }));
  if (!file || activeSourceReview) return;
  renewalRequestField.removeAttribute('aria-invalid');
  setNotice('renewal-request-status', 'Reading the brand renewal request…');
  try {
    const request = await readRenewalRequest(file);
    if (renewalRequestField.files[0] !== file || activeSourceReview) return;
    for (const key of ['creator', 'licensee', 'channel', 'territory', 'start', 'endExclusive']) {
      campaignForm.elements[key].value = request.scope[key];
    }
    for (const key of ['existingTx', 'authorization', 'agreementRef', 'renewalPolicy', 'renewalAuthorization', 'renewalCard', 'offerIds']) {
      campaignForm.elements[key].value = '';
    }
    importedRenewalRequest = { file, request };
    campaignForm.dispatchEvent(new Event('input', { bubbles: true }));
  } catch (error) {
    if (renewalRequestField.files[0] !== file || activeSourceReview) return;
    renewalRequestField.setAttribute('aria-invalid', 'true');
    setNotice('renewal-request-status', error.message, true);
  }
});

byId('clear-renewal-request').addEventListener('click', () => {
  renewalRequestField.value = '';
  campaignForm.dispatchEvent(new Event('input', { bubbles: true }));
  renewalRequestField.focus();
});

const renewalPolicyField = campaignForm.elements.renewalPolicy;
renewalPolicyField.addEventListener('change', async () => {
  const file = renewalPolicyField.files[0];
  if (!file || activeSourceReview) return;
  const revision = states.campaignRevision;
  try {
    const policy = await parseEvidenceAttachment(file);
    if (revision !== states.campaignRevision || renewalPolicyField.files[0] !== file) return;
    if (policy?.mode !== 'finished-file' || policy.evidence !== 'paid' || !policy.placement || !policy.expected?.creator) {
      throw new Error('Choose the brand’s paid finished-ad placement policy.');
    }
    const { form } = renewalPolicyField;
    for (const key of ['licensee', 'channel', 'territory', 'start', 'endExclusive']) form.elements[key].value = policy.placement[key] ?? '';
    form.elements.creator.value = policy.expected.creator;
    setNotice('campaign-status', 'Brand placement loaded. Confirm the scope and enter the agency’s licence cap.');
  } catch (error) {
    if (revision === states.campaignRevision) setNotice('campaign-status', error.message, true);
  }
});

async function detectLocalBrief() {
  if (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') return;
  try {
    const response = await fetch(localBriefPath, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    localBriefAvailable = response.ok && (await response.json()).available === true;
    showRenewalRequest();
  } catch { /* The manual workspace is available without the local brief server. */ }
}

checkLocalBrief.addEventListener('click', async () => {
  if (checkLocalBrief.disabled || !localBriefAvailable || activeSourceReview) return;
  const revision = ++states.campaignRevision;
  const current = () => revision === states.campaignRevision;
  clearCampaign();
  setNotice('campaign-status');
  checkLocalBrief.disabled = true;
  setNotice('local-brief-status', 'Checking the brief and Testnet offers…');
  try {
    const request = importedRenewalRequest?.request;
    const file = campaignForm.elements.file.files[0];
    const brief = localBriefText.value.trim();
    if (!request) throw new Error('Import the brand’s renewal request first.');
    if (!brief) throw new Error('Paste the producer’s changed brief first.');
    validateMedia(file);
    const assetHash = await sha256Hex(await file.arrayBuffer());
    if (!current()) return;
    if (assetHash !== request.assetHash) throw new Error('Choose the exact finished ad selected by the brand.');
    const response = await fetch(localBriefPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(110_000),
      body: JSON.stringify({ brief, releaseUrl: request.releaseUrl, policySha256: request.policySha256, assetHash }),
    });
    const result = await response.json();
    if (!current()) return;
    if (!response.ok) throw new Error(result.message || 'The local brief check failed.');
    await useLocalBriefResult(result, { request, file, assetHash, current });
  } catch (error) {
    if (current()) setNotice('local-brief-status', error.message || 'The local brief check failed.', true);
  } finally {
    checkLocalBrief.disabled = false;
  }
});

async function useLocalBriefResult({ quote, requested, status, message }, { request, file, assetHash, current }) {
  if (status === 'clarification_required') {
    setNotice('local-brief-status', message, true);
    return;
  }
  if (quote?.status === 'blocked') {
    setNotice('local-brief-status', `${quote.code} · ${quote.message}`, true);
    return;
  }
  if (!quote || requested?.media !== 'unchanged') {
    throw new Error('Confirm the brief uses the exact finished ad selected by the brand.');
  }
  const { creator, agreementRef } = request.scope;
  const scope = normalizeRightsScope({ ...requested, creator, agreementRef }, { requireAgreement: true });
  if (Object.entries(request.scope).some(([field, value]) => scope[field] !== value)) {
    throw new Error('The interpreted brief differs from the brand’s approved placement.');
  }
  if (quote.status === 'agency_review_required') {
    setNotice('local-brief-status', `Mandate ${quote.mandateId} already funds this scope. Look it up under Rights decision.`);
    return;
  }
  if (quote.status === 'verified_settlement') {
    if (!hashIsValid(quote.transaction) || quote.outputSha256 !== assetHash || quote.newLicenceSpendMicroCcd !== '0') {
      throw new Error('The recovered grant does not match the selected ad.');
    }
    const publisher = await checkRenewalPublisher(request, { scope: request.scope, assetHash, allowExpired: true });
    if (publisher.tx && publisher.tx !== quote.transaction) throw new Error('The brand publisher recorded a different grant.');
    const authorization = new Blob([JSON.stringify(request.authorization)], { type: 'application/json' });
    await checkFinishedRelease({ file, authorization, card: request.card, config: request.policy,
      requested: request.scope, tx: quote.transaction }, { mode: 'historical' });
    if (!current()) return;
    setNotice('local-brief-status', 'Verified grant recovered · 0 CCD in new licence payments.');
    byId('local-brief-status').append(' ', transactionLink(quote.transaction));
    byId('decision-summary').textContent = publisher.tx
      ? 'The brand publisher recorded the grant for the exact ad and placement.'
      : 'The finalized grant is verified. The brand publisher is still waiting to apply it.';
    return;
  }
  if (quote.status !== 'agency_approval_required' || typeof quote.offerId !== 'string' ||
    typeof quote.priceMicroCcd !== 'string' || !/^[1-9][0-9]{0,19}$/.test(quote.priceMicroCcd)) {
    throw new Error('Cleared did not return an exact live offer for approval.');
  }
  const state = await checkCampaign(campaignForm, { quote, cap: requested.licenceCapCcd, assetHash, file });
  if (!current()) return;
  if (state === 'settled') {
    setNotice('local-brief-status', 'The grant finalized while the brief was being checked. Review it under Rights decision.');
  } else if (state === 'quoted') {
    setNotice('local-brief-status', `Offer ${quote.offerId} checked against Concordium at ${formatCcd(quote.priceMicroCcd)}. Review funding fees to continue.`);
  }
}

handleForm('campaign-form', 'campaign-status', (form) => {
  states.campaignRevision += 1;
  setNotice('local-brief-status');
  return checkCampaign(form);
});

async function checkCampaign(form, assisted) {
  clearCampaign();
  const revision = states.campaignRevision;
  const input = values(form);
  if (assisted) {
    if (input.file !== assisted.file) throw new Error('The ad changed while checking the brief. Run the producer brief again.');
    input.cap = assisted.cap;
  }
  const source = activeSourceReview;
  const request = importedRenewalRequest?.request;
  if (input.renewalRequest && importedRenewalRequest?.file !== input.renewalRequest) {
    throw new Error('Import a readable brand renewal request or clear the selected file.');
  }
  validateLicenceFile(input.file);
  if (source && (await hashCampaignFile(input.file) !== source.assetHash || input.creator !== source.creator ||
      Object.entries(source.request.placement).some(([field, value]) => input[field] !== value) ||
      input.cap !== source.fixedCap || input.existingTx || input.authorization ||
      input.renewalPolicy || input.renewalAuthorization || input.renewalCard || request)) {
    throw new Error('The source or placement changed. Return to the campaign revision and verify it again.');
  }
  const policy = request?.policy ?? await parseEvidenceAttachment(input.renewalPolicy);
  if (policy && (policy.mode !== 'finished-file' || policy.evidence !== 'paid' || !hashIsValid(policy.expected?.termsDigest))) {
    throw new Error('Choose the brand’s paid finished-ad placement policy.');
  }
  const card = request?.card ?? input.renewalCard;
  const authorization = request ? new Blob([JSON.stringify(request.authorization)], { type: 'application/json' }) : input.renewalAuthorization;
  let assetHash;
  let publisher;
  if (request) {
    validateMedia(input.file);
    if (input.existingTx || input.authorization) throw new Error('Clear other evidence to use the brand’s renewal request.');
    setNotice('renewal-request-status', 'Checking the approved ad and placement against the brand publisher…');
    try {
      assetHash = assisted?.assetHash ?? await sha256Hex(await input.file.arrayBuffer());
      publisher = await checkRenewalPublisher(request, { scope: input, assetHash });
    } catch (error) {
      if (revision !== states.campaignRevision) return;
      setNotice('renewal-request-status');
      throw error;
    }
    if (revision !== states.campaignRevision) return;
    setNotice('renewal-request-status', publisher.tx ? 'The brand publisher reports a grant. Verifying it on Concordium…' :
      'Brand publisher checked. It is waiting for a matching finalized grant.');
  }
  const existingTx = publisher?.tx ?? input.existingTx;
  if (existingTx && (policy || authorization || card)) {
    validateMedia(input.file);
    if (!policy || !authorization || !card) {
      throw new Error('To reuse this renewal, provide the brand policy, creator’s signed extension and agency Agent Card.');
    }
    await checkFinishedRelease({ file: input.file, tx: existingTx, authorization, card, config: policy, requested: input }, {});
    if (revision !== states.campaignRevision) return;
    if (request) setNotice('renewal-request-status', 'The brand publisher applied the verified grant.');
    byId('decision-summary').textContent = 'The finalized grant and creator’s signed extension cover the brand’s approved placement.';
    setNotice('campaign-status', 'Finished-ad renewal verified · 0 CCD in new licence payments.');
    byId('campaign-status').append(' ', transactionLink(existingTx.toLowerCase()));
    return 'settled';
  }
  let covered;
  let scopeChanged = false;
  try {
    if (input.existingTx || input.authorization) covered = await existingEvidence(input, input.existingTx);
  } catch (error) {
    // A changed file or scope can need a new offer. Keep network errors and
    // corrupt evidence as stops so Cleared cannot spend while coverage is unknown.
    if (!['FILE_MISMATCH', 'SCOPE_MISMATCH'].includes(error.code)) throw error;
    scopeChanged = true;
  }
  if (revision !== states.campaignRevision) return;
  if (covered) {
    states.covered = releaseRecord(covered, input);
    byId('covered-actions').hidden = false;
    byId('decision-summary').textContent = 'Your evidence covers this file and campaign. There is no purchase to make.';
    setNotice('campaign-status', 'Covered · 0 CCD in new licence payments.');
    return;
  }
  if (!input.cap) throw new Error(scopeChanged
    ? 'The supplied evidence does not cover this file and scope. Set a cap to compare new offers.'
    : 'Set a cap to look for a new licence, or supply evidence of existing rights.');
  const brief = await validateBrief({ ...input, assetHash: assetHash ?? await sha256Hex(await input.file.arrayBuffer()) });
  if (source) brief.termsDigest = source.termsDigest;
  if (policy) brief.termsDigest = policy.expected.termsDigest;
  const offerIds = source ? [source.offerId] : assisted ? undefined : parseOfferIds(input.offerIds);
  if (query.get('brief') === '1' && !briefHandoff) {
    throw new Error('Open purchase review from your revised brief on this Testnet contract.');
  }
  if (briefHandoff) checkBriefHandoff(briefHandoff, brief, offerIds);
  const plan = await buyer.plan(brief, { offerIds });
  if (revision !== states.campaignRevision || source !== activeSourceReview) return;
  if (briefHandoff) checkBriefHandoff(briefHandoff, brief, offerIds, plan.selected);
  if (assisted && (plan.selected?.id !== assisted.quote.offerId || plan.selected.price !== assisted.quote.priceMicroCcd)) {
    throw new Error('The live offer changed while checking the brief. Run the producer brief again before approving.');
  }
  listOffers(plan);
  if (!plan.selected) {
    byId('decision-summary').textContent = 'No active offer matches the exact brief and cap.';
    setNotice('campaign-status', 'Ask the creator for a matching offer before authorizing payment.', true);
    return;
  }
  let renewal;
  if (!source) {
    validateMedia(input.file);
    if (!policy || !authorization || !card) {
      throw new Error('Before funding, provide the brand policy, creator’s signed extension and agency Agent Card.');
    }
    const { placement, expected } = policy;
    if (!expected?.agent || !placement) throw new Error('The brand policy must pin the placement and licensed agency agent.');
    const signed = request?.authorization ?? await parseEvidenceAttachment(authorization);
    const redeemBy = Math.min(Date.now() + hours, Number(plan.selected.expiry), Number(brief.runStart));
    renewal = { policy, authorization: signed, file: input.file, card, terms: plan.selected.terms, request };
    await validateFinishedOrder(renewal, redeemBy);
    if (revision !== states.campaignRevision || source !== activeSourceReview) return;
  }
  if (assisted) {
    const { id, price } = plan.selected;
    brief.capMicroCcd = BigInt(price);
    states.campaign = { brief, plan: { ...plan, choices: [plan.selected] }, offerIds: [id], source, renewal };
  } else states.campaign = { brief, plan, offerIds, source, renewal };
  byId('finished-fee-limits').hidden = !renewal;
  if (renewal) fundForm.elements.buyerTokenId.value = renewal.policy.expected.agent.buyerTokenId;
  const quote = `Offer ${plan.selected.id} currently matches at ${formatCcd(plan.selected.price)}. The mandate authorizes one exact-scope offer up to ${formatCcd(brief.capMicroCcd)}. Network fees are separate.`;
  byId('decision-summary').textContent = renewal ? `Creator authorization and brand policy match. ${quote}` :
    scopeChanged ? `The previous evidence does not cover the changed brief. ${quote}` : quote;
  byId('fund-controls').hidden = !purchasesAvailable;
  setNotice('campaign-status', purchasesAvailable ? '' : 'Offer comparison is available. Funding opens on the updated testnet deployment.');
  return 'quoted';
}

async function validateFinishedOrder({ policy, authorization, file, card, terms, request }, redeemBy, funding) {
  const { placement, expected } = policy;
  if (request && funding) {
    const publisher = await checkRenewalPublisher(request, { scope: { ...placement, creator: expected.creator }, assetHash: terms.assetHash });
    if (publisher.tx) throw new Error('The brand has already applied a grant. Check rights again before funding.');
  }
  const proof = await checkFinishedPurchase({ file, authorization, placement, expected, terms, redeemBy });
  if (funding) await verifyAgentCardAuthority({
    blockHash: proof.blockHash, principal: expected.agent.principal, delegate: funding.delegate,
    buyerTokenId: funding.buyerTokenId, card, expected: expected.agent,
  });
}

function supplyFinishedOrder(order) {
  finishedOrder = order;
  byId('finished-order-actions').hidden = !order;
  updateFundedRenewalDownload();
}

function currentFundedRenewal() {
  if (byId('delegate-handoff').hidden) return null;
  return fundedRenewalOrder(finishedOrder, states.campaign?.renewal?.request, states.mandate);
}

function updateFundedRenewalDownload() {
  byId('download-funded-renewal').hidden = !currentFundedRenewal();
}

async function buildRenewalOrder({ policy, authorization, card }, reserve) {
  const cardBase64 = btoa(Array.from(new Uint8Array(await card.arrayBuffer()), (byte) => String.fromCharCode(byte)).join(''));
  return { format: 'cleared.finished-purchase/1', policy, authorization, cardBase64,
    maxRedemptionFeeMicroCcd: reserve.toString() };
}

const downloadFinishedOrder = byId('download-finished-order');
downloadFinishedOrder.addEventListener('click', action(downloadFinishedOrder, 'campaign-status', () => {
  if (!finishedOrder) throw new Error('Review the funding and redemption fees before downloading the renewal order.');
  download(new Blob([JSON.stringify(finishedOrder, null, 2)], { type: 'application/json' }), 'cleared-renewal-order.json');
  setNotice('campaign-status', 'Renewal order downloaded. Keep it with the exact MP4 for the named delegate.');
}));

const downloadFundedRenewal = byId('download-funded-renewal');
downloadFundedRenewal.addEventListener('click', action(downloadFundedRenewal, 'mandate-status', () => {
  const handoff = currentFundedRenewal();
  if (!handoff) throw new Error('Check the brand request, fees and matching open mandate first.');
  download(new Blob([JSON.stringify(handoff, null, 2)], { type: 'application/json' }), 'cleared-funded-renewal.json');
  setNotice('mandate-status', 'Give the delegate the funded renewal and the exact MP4.');
}));

const coveredButton = byId('download-covered');
coveredButton.addEventListener('click', action(coveredButton, 'campaign-status', async () => {
  const release = states.covered;
  if (!release) throw new Error('Verify the existing rights first.');
  let zip;
  try { zip = await packageRelease(release); }
  catch (error) {
    if (states.covered === release) clearCampaign();
    throw error;
  }
  if (states.covered !== release) throw new Error('The brief changed. Check it again before downloading.');
  download(zip, 'cleared-release.zip');
  setNotice('campaign-status', 'Release package created · 0 CCD in new licence payments.');
}));

function clearFundingReview() {
  fundingRevision += 1;
  fundingReview = undefined;
  byId('funding-cost').hidden = true;
  approveFunding.hidden = true;
}

fundForm.addEventListener('input', () => {
  clearFundingReview();
  supplyFinishedOrder(null);
  setNotice('campaign-status');
});

handleForm('fund-form', 'campaign-status', async (form) => {
  clearFundingReview();
  supplyFinishedOrder(null);
  if (!purchasesAvailable) throw new Error('Funding requires the updated testnet deployment.');
  const current = states.campaign;
  if (!current) throw new Error('Check the current campaign and offers first.');
  const { brief, plan, source, renewal } = current;
  const fundingFields = values(form);
  const revision = fundingRevision;
  const stillCurrent = () => states.campaign === current && fundingRevision === revision;
  const redeemBy = Math.min(Date.now() + hours, Number(plan.selected.expiry), Number(brief.runStart));
  let reserve;
  let feeLimit;
  if (renewal) {
    reserve = parseCcd(fundingFields.maxRedemptionFee || '0');
    feeLimit = parseCcd(fundingFields.maxNetworkFees || '0');
    if (reserve <= 0n || reserve > feeLimit) throw new Error('Set a positive redemption fee reserve within the total network fee limit.');
    await validateFinishedOrder(renewal, redeemBy, fundingFields);
    if (!stillCurrent()) return;
  }
  const account = renewal ? renewal.policy.expected.agent.principal : (await getWallet(source?.agency)).account;
  if (!stillCurrent()) return;
  let quote;
  try {
    quote = await buyer.quoteMandateFunding({ account, ...fundingFields, brief, plan, redeemBy });
  } catch (error) {
    if (error.code !== 'PURCHASE_EXISTS' || !renewal?.request) throw error;
    const existing = await buyer.findPurchaseMandate({ account, brief, expectedTermsDigest: renewal.policy.expected.termsDigest });
    if (!stillCurrent()) return;
    if (!existing?.termsMatch || existing.redeemedOffer !== null || existing.agent !== fundingFields.delegate) throw error;
    const order = await buildRenewalOrder(renewal, reserve);
    if (!stillCurrent()) return;
    supplyFinishedOrder(order);
    await showMandate(existing.id, DEFAULT_DEPLOYMENT);
    if (!stillCurrent()) return;
    if (!currentFundedRenewal()) throw new Error('The existing mandate cannot be used. Check its status under Rights decision.');
    setNotice('campaign-status', `Mandate ${existing.id} already covers this renewal. Download the funded renewal under Rights decision.`);
    return;
  }
  if (!stillCurrent()) return;
  const networkFees = renewal ? BigInt(quote.feeMicroCcd) + reserve : null;
  details('funding-cost', [
    ['Agency account', account],
    ['Agency escrow', formatCcd(quote.capMicroCcd)],
    ['Estimated funding fee', `Up to ${formatCcd(quote.feeMicroCcd)} at current testnet rates`],
    ['Agency funds needed', formatCcd(quote.requiredMicroCcd)],
    ['Available agency funds', formatCcd(quote.availableMicroCcd)],
    ...(renewal ? [
      ['Delegate’s redemption fee ceiling', formatCcd(reserve)],
      ['Total network fees allowed for this order', formatCcd(networkFees)],
      ['Maximum agency and delegate outlay', formatCcd(BigInt(quote.capMicroCcd) + networkFees)],
      ['Redeem by (UTC)', new Date(redeemBy).toISOString()],
    ] : []),
  ]);
  if (!quote.canAfford) {
    setNotice('campaign-status', 'This agency has insufficient test CCD for both escrow and funding fees.', true);
    return;
  }
  if (renewal && networkFees > feeLimit) {
    setNotice('campaign-status', 'Funding and the redemption reserve exceed the approved network fee limit.', true);
    return;
  }
  if (renewal) {
    const order = await buildRenewalOrder(renewal, reserve);
    if (!stillCurrent()) return;
    supplyFinishedOrder(order);
  }
  fundingReview = { account, current, fundingFields, stillCurrent, redeemBy, maxFundingFeeMicroCcd: quote.feeMicroCcd };
  approveFunding.hidden = false;
  setNotice('campaign-status', 'Compare the fee shown in your wallet before signing. The delegate pays a separate fee when redeeming.');
  approveFunding.focus();
});

approveFunding.addEventListener('click', action(approveFunding, 'campaign-status', async () => {
  const review = fundingReview;
  if (!review?.stillCurrent()) throw new Error('Check the funding cost for this mandate again.');
  const stillCurrent = () => fundingReview === review && review.stillCurrent();
  let useWallet;
  try { useWallet = await getWallet(review.account); }
  catch (error) {
    if (fundingReview === review) clearFundingReview();
    throw error;
  }
  if (!stillCurrent()) throw new Error('The brief or funding details changed while the wallet was opening. Check them again.');
  const approve = async () => {
    try { return await approveCampaignMandate({ ...review, stillCurrent, useWallet }); }
    finally { if (fundingReview === review) clearFundingReview(); }
  };
  const { current } = review;
  if (!navigator.locks) {
    if (current.source) throw new Error('Use a browser with Web Locks to prevent overlapping source approvals.');
    return approve();
  }
  const lockKey = await approvalKey({ deployment: DEFAULT_DEPLOYMENT.id, kind: 'mandate', sender: useWallet.account }, 'agency funding');
  return navigator.locks.request(lockKey, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error('This agency has another approval in progress. Check its outcome before funding again.');
    return approve();
  });
}));

async function approveCampaignMandate({ current, fundingFields, stillCurrent, useWallet, redeemBy, maxFundingFeeMicroCcd }) {
  const { brief, plan, offerIds } = current;
  let sourceQuote;
  let relatedPurchaseKeys;
  if (current.source) {
    const { source } = current;
    sourceQuote = await priceSourceOptions(source.request, source.maxSpend, source.offerIds);
    if (activeSourceReview !== source || sourceQuote.status !== 'ready' || sourceQuoteKey(sourceQuote) !== source.quoteKey) {
      throw new Error('At least one required option changed. Return to the revision and price the full plan again before funding.');
    }
  }
  if (!stillCurrent()) throw new Error('The brief or funding details changed. Check the current offer before approving.');
  if (sourceQuote) {
    sourceRecoveryForm.elements.account.value = useWallet.account;
    const selected = sourceQuote.selections.find(({ offerId }) => offerId === current.source.offerId);
    if (!selected) throw new Error('The selected source offer changed. Price the full plan again before funding.');
    const mandate = await buyer.findPurchaseMandate({ account: useWallet.account,
      offerId: selected.offerId, expectedTermsDigest: selected.termsDigest });
    if (!stillCurrent()) throw new Error('The brief or funding details changed before the approval. Check them again.');
    if (mandate) {
      await showMandate(mandate.id, DEFAULT_DEPLOYMENT);
      setNotice('campaign-status', `Mandate ${mandate.id} already covers this source. Recover its grant or return its escrow.`);
      return;
    }
    const approval = { deployment: DEFAULT_DEPLOYMENT.id, kind: 'mandate', sender: useWallet.account };
    relatedPurchaseKeys = await Promise.all(sourceQuote.selections.map(({ brief: selected }) => approvalKey(approval, purchaseScope(selected))));
  }
  const outcome = await withWalletAction('campaign', {
    description: 'Fund mandate', subject: purchaseScope(brief), stillCurrent, relatedPurchaseKeys,
    ...(current.renewal?.request && { fundingMandateRevision: states.mandateRevision }),
  }, (beforeApproval, beforeSend) => buyer.fundMandate({
    ...useWallet, ...fundingFields, brief, plan, redeemBy,
    beforeApproval: async (intent) => {
      if (current.renewal) await validateFinishedOrder(current.renewal, redeemBy, fundingFields);
      return beforeApproval(intent);
    },
    beforeSend, maxFundingFeeMicroCcd,
  }));
  if (!stillCurrent()) return;
  if (outcome?.status === 'finalized') {
    if (states.mandate?.id === outcome.id && states.mandate.deployment === DEFAULT_DEPLOYMENT.id &&
        states.campaign === current && offerIds) {
      mandateOfferField.value = offerIds.join(', ');
    }
    setNotice('campaign-status', currentFundedRenewal()
      ? `Mandate ${outcome.id} confirmed. Download the funded renewal under Rights decision.`
      : `Mandate ${outcome.id} confirmed under Rights decision.`);
  } else setNotice('campaign-status', 'Review the approval status under Rights decision.');
}

function parseOfferIds(value = '') {
  return value.trim() ? canonicalOfferIds(value.split(',').map((id) => id.trim())) : undefined;
}

const mandateOfferField = byId('mandate-offer-ids');
function redemptionOfferIds() {
  try {
    return parseOfferIds(mandateOfferField.value);
  } catch (error) {
    mandateOfferField.setAttribute('aria-invalid', 'true');
    mandateOfferField.setAttribute('aria-describedby', 'mandate-offer-help mandate-status');
    mandateOfferField.focus();
    throw error;
  }
}

function clearOfferError() {
  mandateOfferField.removeAttribute('aria-invalid');
  mandateOfferField.setAttribute('aria-describedby', 'mandate-offer-help');
}

mandateOfferField.addEventListener('input', clearOfferError);

function clearMandate() {
  states.mandateRevision += 1;
  states.mandate = null;
  mandateOfferField.value = '';
  clearOfferError();
  byId('mandate-controls').hidden = true;
  byId('mandate-details').hidden = true;
  byId('delegate-handoff').hidden = true;
  setNotice('mandate-authority-status');
  updateFundedRenewalDownload();
}

function selectMandate(id, deployment) {
  clearMandate();
  const fields = byId('mandate-form').elements;
  fields.deployment.value = deployment.id;
  fields.mandateId.value = id;
}

async function showMandate(id, deployment) {
  selectMandate(id, deployment);
  const revision = states.mandateRevision;
  const inspected = await buyerFor(deployment).inspectMandate(id);
  if (revision !== states.mandateRevision) return;
  if (!inspected) throw new Error('This contract has no finalized mandate with that ID.');
  renderMandate(inspected, deployment);
}

function renderMandate(inspected, deployment) {
  const { mandate, isOpen, expired, authority } = inspected;
  states.mandate = mandate;
  const canRedeem = authority === 'current' && purchasesAvailable && deployment === PURCHASE_DEPLOYMENT;
  details('mandate-details', [
    ['Mandate', mandate.id], ['Testnet contract', contractLabel(deployment)], ['Agency', mandate.principal], ['Delegate', mandate.agent],
    ...(mandate.buyerTokenId == null ? [] : [['Registered buyer agent', mandate.buyerTokenId], ['Buyer wallet nonce', mandate.buyerWalletNonce]]),
    ['Escrow cap', formatCcd(mandate.maxPrice)],
    ['State', mandate.refunded ? 'Refunded' : mandate.redeemedOffer !== null ? `Redeemed · offer ${mandate.redeemedOffer}` : expired ? 'Expired' : 'Open'],
  ]);
  if (authority === 'changed') {
    setNotice('mandate-authority-status', 'The buyer agent’s authority changed. Cancel the unused mandate to return escrow, then fund a replacement with the current delegate.', true);
  } else if (authority === 'unavailable') {
    setNotice('mandate-authority-status', 'The registry could not confirm buyer authority. Look up the mandate again to check redemption. The funding agency can still cancel unused escrow.', true);
  } else if (authority === 'current') {
    setNotice('mandate-authority-status', 'Buyer authority matches at the finalized block.');
  }
  const sourceMandate = activeSourceReview?.termsDigest === mandate.terms.termsDigest;
  byId('redeem-button').hidden = !canRedeem || !sourceMandate;
  byId('mandate-offer-field').hidden = !canRedeem || !sourceMandate;
  byId('cancel-button').hidden = !isOpen || !deployment.buyerAuthority;
  byId('refund-button').hidden = !isOpen || !expired || deployment.buyerAuthority;
  byId('delegate-handoff').hidden = !canRedeem;
  byId('delegate-handoff-help').textContent = sourceMandate
    ? 'The delegate can inspect the source mandate and settle one matching offer with its own signer and fee budget.'
    : 'For a finished-ad extension, use the verified renewal order and exact MP4. For a source purchase, reopen its campaign revision.';
  byId('mandate-controls').hidden = false;
  updateFundedRenewalDownload();
  setNotice('mandate-status');
}

byId('mandate-form').addEventListener('input', clearMandate);
handleForm('mandate-form', 'mandate-status', (form) => {
  const { mandateId, deployment } = values(form);
  return showMandate(mandateId, selectDeployment(deployment));
});

const copyDelegate = byId('copy-delegate-command');
copyDelegate.addEventListener('click', action(copyDelegate, 'mandate-status', async () => {
  const mandate = states.mandate;
  if (!mandate || byId('delegate-handoff').hidden) throw new Error('Look up an open mandate first.');
  const reference = `--deployment ${mandate.deployment} --mandate ${mandate.id}`;
  const sourceMandate = activeSourceReview?.termsDigest === mandate.terms.termsDigest;
  const offerArguments = sourceMandate ? (redemptionOfferIds() ?? []).map((id) => ` --offer-id ${id}`).join('') : '';
  const command = sourceMandate
    ? `node scripts/exercise-mandate.mjs ${reference}${offerArguments}`
    : `node scripts/exercise-finished-mandate.mjs ${reference} --job cleared-renewal-order.json --file finished.mp4`;
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(command);
  else { setNotice('mandate-status', command); return; }
  setNotice('mandate-status', 'Inspection command copied. It reads this mandate without signing.');
}));

for (const kind of ['redeem', 'refund', 'cancel']) {
  const button = byId(`${kind}-button`);
  button.addEventListener('click', action(button, 'mandate-status', async () => {
    const mandate = states.mandate;
    if (!mandate) throw new Error('Look up the mandate first.');
    const deployment = selectDeployment(mandate.deployment);
    const source = activeSourceReview;
    if (kind === 'redeem' && (!purchasesAvailable || deployment !== PURCHASE_DEPLOYMENT)) {
      throw new Error('Redemption requires a mandate on the updated testnet deployment.');
    }
    if (kind === 'redeem' && source?.termsDigest !== mandate.terms.termsDigest) {
      throw new Error('Use the verified renewal order with the delegate command for this mandate.');
    }
    const offerText = mandateOfferField.value;
    const offerIds = kind === 'redeem' ? redemptionOfferIds() : undefined;
    const checkSelection = () => {
      if (states.mandate !== mandate || (kind === 'redeem' && (activeSourceReview !== source || mandateOfferField.value !== offerText))) {
        throw new Error('The selected mandate or offers changed. Check them before approving.');
      }
    };
    const useWallet = await getWallet(kind === 'redeem' ? mandate.agent : mandate.principal);
    checkSelection();
    await withWalletAction('campaign', { description: `${kind} mandate ${mandate.id} on ${contractLabel(deployment)}`, subject: mandate.id },
      (beforeApproval) => buyerFor(deployment)[kind]({ ...useWallet, mandateId: mandate.id, offerIds, beforeApproval: (intent) => {
        checkSelection();
        return beforeApproval(intent);
      } }));
  }));
}

handleForm('creator-form', 'creator-status', async (form) => {
  if (!purchasesAvailable) throw new Error('Publishing an offer requires the updated testnet deployment.');
  const input = values(form);
  validateLicenceFile(input.file);
  const useWallet = await getWallet();
  const brief = await validateBrief({ ...input, creator: useWallet.account, assetHash: await sha256Hex(await input.file.arrayBuffer()) });
  await withWalletAction('creator', { description: 'Publish creator offer', subject: [...purchaseScope(brief), input.price] },
    (beforeApproval) => buyer.publishOffer({
      ...useWallet, ...input, brief, expiry: Date.now() + Number(input.expiryHours) * hours, beforeApproval,
    }));
});

handleForm('withdraw-offer-form', 'creator-status', async (form) => {
  const { offerId, deployment: deploymentId } = values(form);
  const deployment = selectDeployment(deploymentId);
  const useWallet = await getWallet();
  await withWalletAction('creator', { description: `Withdraw offer ${offerId} on ${contractLabel(deployment)}`, subject: offerId },
    (beforeApproval) => buyerFor(deployment).revokeOffer({ ...useWallet, offerId, beforeApproval: (intent) => {
      const current = values(form);
      if (current.offerId !== offerId || current.deployment !== deploymentId) {
        throw new Error('The selected offer changed. Check it before approving.');
      }
      return beforeApproval(intent);
    } }));
});

let currentOfferReference;
let offerReferenceRevision = 0;
const copyOfferFingerprint = byId('copy-offer-fingerprint');
function showOfferReference(reference) {
  currentOfferReference = reference;
  details('creator-details', [
    ['Offer ID', reference.offerId], ['Status', reference.state],
    ['Placement', `${reference.terms.channel} · ${reference.terms.territory}`],
    ['Licence price', formatCcd(reference.price)], ['Source fingerprint', reference.terms.assetHash],
    ['Terms fingerprint', reference.termsDigest],
  ]);
  byId('creator-offer').hidden = false;
  copyOfferFingerprint.hidden = false;
}

byId('offer-reference-form').addEventListener('input', () => {
  offerReferenceRevision += 1;
  currentOfferReference = undefined;
  byId('creator-offer').hidden = true;
  setNotice('offer-reference-status');
});

handleForm('offer-reference-form', 'offer-reference-status', async (form) => {
  const revision = offerReferenceRevision;
  const reference = await lookupOfferReference(values(form));
  if (revision !== offerReferenceRevision) return;
  showOfferReference(reference);
  setNotice('offer-reference-status', 'Offer read from the selected contract at a finalized block.');
});

copyOfferFingerprint.addEventListener('click', action(copyOfferFingerprint, 'offer-reference-status', async () => {
  const digest = currentOfferReference?.termsDigest;
  if (!digest) throw new Error('Look up a finalized offer first.');
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(digest);
    setNotice('offer-reference-status', 'Terms fingerprint copied for the source permission.');
  } else setNotice('offer-reference-status', digest);
}));

const creatorForm = byId('creator-form');
if (permitWorkspace) {
  const signPermit = byId('sign-creator-permit');
  const quoteForm = byId('permit-quote-form');
  const publish = byId('publish-permit');
  const recovery = byId('permit-recovery-form');
  let reviewed;
  let permitRevision = 0;
  const clearPermitQuote = () => {
    permitRevision += 1;
    reviewed = undefined;
    publish.hidden = true;
    byId('permit-details').hidden = true;
  };

  signPermit.addEventListener('click', action(signPermit, 'permit-sign-status', async () => {
    if (!creatorForm.reportValidity()) throw new Error('Complete the creator offer details above.');
    const input = values(creatorForm);
    validateLicenceFile(input.file);
    const delegate = byId('permit-delegate').value.trim();
    const permitHours = Number(byId('permit-hours').value);
    const now = Date.now();
    const wallet = await getWallet();
    const signed = await buyer.signCreatorPermit({
      ...input, ...wallet, delegate, assetHash: await sha256Hex(await input.file.arrayBuffer()),
      offerExpiry: now + Number(input.expiryHours) * hours,
      permitExpiry: now + permitHours * hours,
    });
    download(new Blob([JSON.stringify(signed, null, 2)], { type: 'application/json' }), 'cleared-creator-permit.json');
    setNotice('permit-sign-status', 'Permit signed. Send the JSON to the named delegate.');
  }));

  quoteForm.addEventListener('input', () => {
    clearPermitQuote();
    setNotice('permit-publish-status');
  });
  handleForm('permit-quote-form', 'permit-publish-status', async (form) => {
    clearPermitQuote();
    const revision = permitRevision;
    const { permit } = values(form);
    if (!permit || permit.size > 32 * 1024) throw new Error('Choose a creator permit JSON file no larger than 32 KiB.');
    const input = JSON.parse(await permit.text());
    const quote = await buyer.quoteCreatorPermit(input);
    if (revision !== permitRevision) return;
    const record = quote.record;
    details('permit-details', [
      ['Creator and payee', record.creator], ['Publishing delegate', record.delegate],
      ['Brand and file', `${record.licensee} · ${record.assetHash}`],
      ['Campaign', `${record.channel} · ${record.territory} · ${record.start} to ${record.endExclusive} (exclusive)`],
      ['Offer price', formatCcd(parseCcd(record.price))], ['Permit expires (UTC)', record.permitExpiry],
      ['Offer expires (UTC)', record.offerExpiry], ['Publication fee ceiling at current rates', formatCcd(quote.fee)],
    ]);
    byId('permit-details').hidden = false;
    if (!quote.canAfford) throw new Error('The named delegate does not have enough Testnet CCD for the publication fee.');
    reviewed = { input, delegate: record.delegate, maxFee: quote.fee };
    publish.hidden = false;
    setNotice('permit-publish-status', 'The permit passed Testnet simulation. Review these terms before publishing.');
  });

  async function checkPermitPublication(txHash) {
    byId('permit-recovery-links').hidden = true;
    const result = await buyer.recoverCreatorPermit(txHash);
    if (recovery.elements.tx.value.trim().toLowerCase() !== txHash) return;
    if (result.status === 'pending') {
      setNotice('permit-recovery-status', 'Awaiting finality. Keep the transaction hash and check again.');
      return;
    }
    if (result.status === 'rejected') throw new Error('Testnet finalized the publication as rejected.');
    byId('permit-explorer').href = explorer(result.txHash);
    byId('permit-buy-link').href = `/workspace/?view=campaign&permit=1&offers=${result.id}`;
    byId('permit-recovery-links').hidden = false;
    setNotice('permit-recovery-status', `Offer #${result.id} finalized on the permit contract.`);
  }

  recovery.addEventListener('input', () => {
    byId('permit-recovery-links').hidden = true;
    setNotice('permit-recovery-status');
  });
  handleForm('permit-recovery-form', 'permit-recovery-status', (form) => checkPermitPublication(form.elements.tx.value.trim().toLowerCase()));
  publish.addEventListener('click', action(publish, 'permit-publish-status', async () => {
    const approval = reviewed;
    if (!approval) throw new Error('Check the permit and fee first.');
    const wallet = await getWallet(approval.delegate);
    if (reviewed !== approval) throw new Error('The permit changed. Review it again before publishing.');
    clearPermitQuote();
    const revision = permitRevision;
    const { txHash } = await buyer.publishCreatorPermit({
      ...wallet, permit: approval.input, maxFee: approval.maxFee,
      beforeSend: () => {
        if (permitRevision !== revision) throw new Error('The permit changed. Check it again.');
      },
    });
    recovery.elements.tx.value = txHash;
    setNotice('permit-publish-status', `Publication submitted. Transaction ${txHash}`);
    try { await checkPermitPublication(txHash); }
    catch (error) { setNotice('permit-recovery-status', error.message, true); }
  }));
}
const creatorAgreement = byId('creator-agreement');
const signExisting = byId('sign-existing');
signExisting.addEventListener('click', action(signExisting, 'creator-status', async () => {
  const input = values(creatorForm);
  validateMedia(input.file);
  const { wallet, account } = await getWallet();
  const terms = await prepareExistingRights({ ...input, creator: account, agreementRef: creatorAgreement.value });
  const evidence = await signExistingRights({ wallet, terms });
  download(new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }), 'cleared-existing-rights.json');
  setNotice('creator-status', 'Approval signed. Send the JSON and original MP4 to the brand.');
}));

const signExtension = byId('sign-finished-extension');
signExtension.addEventListener('click', action(signExtension, 'creator-status', async () => {
  const offer = currentOfferReference;
  if (!offer || offer.deployment !== PURCHASE_DEPLOYMENT?.id || offer.state !== 'active') {
    throw new Error('Look up an active offer on the current Cleared testnet contract first.');
  }
  const input = values(creatorForm);
  const agreementRef = creatorAgreement.value;
  validateMedia(input.file);
  const checkSelection = () => {
    const current = values(creatorForm);
    const scopeFields = ['file', 'licensee', 'channel', 'territory', 'start', 'endExclusive'];
    if (currentOfferReference !== offer || creatorAgreement.value !== agreementRef ||
        scopeFields.some((field) => current[field] !== input[field])) {
      throw new Error('The selected offer, file, scope or agreement changed. Check them before signing again.');
    }
  };
  const { wallet, account } = await getWallet(offer.terms.creator);
  checkSelection();
  const terms = await prepareExistingRights({ ...input, creator: account, agreementRef });
  const brief = await validateBrief(terms);
  checkSelection();
  const offerFields = ['creator', 'assetHash', 'licensee', 'channel', 'territory'];
  if (offerFields.some((field) => offer.terms[field] !== brief[field]) ||
      offer.start !== brief.start || offer.endExclusive !== brief.endExclusive) {
    throw new Error('The offer must match the creator, exact MP4, licensee, channel, territory and run dates.');
  }
  const checkFinalizedOffer = async () => {
    const current = await lookupOfferReference(offer);
    checkSelection();
    if (current.state !== 'active' || current.termsDigest !== offer.termsDigest ||
        current.price !== offer.price || current.expiry !== offer.expiry) {
      throw new Error('The finalized offer changed or is no longer active. Look it up again before signing.');
    }
  };
  await checkFinalizedOffer();
  const proof = await signFinishedExtension({ wallet, terms: { ...terms, purchaseTermsDigest: offer.termsDigest } });
  await checkFinalizedOffer();
  download(new Blob([JSON.stringify(proof, null, 2)], { type: 'application/json' }), 'cleared-finished-extension.json');
  setNotice('creator-status', 'Signed cleared-finished-extension.json. The brand needs a matching finalized purchase to verify the extension.');
}));

function recoveryNotice(group) { return group === 'creator' ? 'creator-status' : 'mandate-status'; }

function showRecoveries(group) {
  const records = pendingApprovals(group);
  byId(`${group}-recovery`).hidden = records.length === 0;
  byId(`${group}-recovery-list`).replaceChildren(...records.map((record) => {
    const row = document.createElement('li');
    const label = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = record.description;
    label.append(title, document.createElement('br'), record.txHash
      ? transactionLink(record.txHash) : record.terminalRetryAllowed
        ? 'Same action can be retried. Earlier outcome still unconfirmed.' : 'Waiting for a transaction reference');
    const button = document.createElement('button');
    button.className = 'button button-outline';
    button.type = 'button';
    button.disabled = Boolean(followedFundingId && followedFundingId === record.id);
    button.textContent = button.disabled ? 'Checking automatically' : 'Check outcome';
    button.addEventListener('click', action(button, recoveryNotice(group), () => resume(group, record)));
    row.append(label, button);
    return row;
  }));
}

function showTransactionResult(notice, message, txHash, brandLink = false) {
  setNotice(notice, message);
  if (!hashIsValid(txHash)) return;
  byId(notice).append(' ', transactionLink(txHash));
  if (brandLink) {
    const release = document.createElement('a');
    release.className = 'text-link';
    release.href = `/workspace/?view=release&tx=${txHash}`;
    release.textContent = 'Open the brand release check';
    byId(notice).append(' · ', release);
  }
}

async function resume(group, record, follow) {
  const notice = recoveryNotice(group);
  const deploymentId = record.intent?.deployment ?? record.deployment;
  const deployment = selectDeployment(deploymentId);
  const readBuyer = buyerFor(deployment);
  const kind = record.intent?.kind ?? record.kind;
  const readOutcome = () => record.intent
    ? readBuyer.recoverApproval({ intent: record.intent, txHash: record.txHash, repeated: record.repeated })
    : kind === 'offer' || kind === 'mandate'
      ? readBuyer.recoverCreation({ txHash: record.txHash, kind })
      : readBuyer.checkTransaction({ txHash: record.txHash, entrypoint: kind });
  let outcome;
  if (follow) {
    const stillCurrent = () => follow.stillTracked() && follow.mandateRevision === states.mandateRevision;
    if (!stillCurrent()) return;
    showTransactionResult('campaign-status', 'Wallet approval recorded. Waiting for Concordium finality…', record.txHash);
    let inspected;
    outcome = await followApprovalFinality(async () => {
      // Check the exact wallet hash while pending. Reconcile only when its status changes.
      const transaction = await readBuyer.checkTransaction({
        txHash: record.txHash, entrypoint: record.intent.entrypoint, intent: record.intent,
      });
      if (transaction.status === 'pending' || !stillCurrent()) return transaction;
      const resolved = await readOutcome();
      if (resolved.status !== 'finalized' || !stillCurrent()) return resolved;
      inspected = await readBuyer.inspectMandate(resolved.id);
      return inspected && inspected.authority !== 'unavailable' ? resolved : { status: 'pending' };
    }, stillCurrent);
    if (!outcome || !stillCurrent()) return;
    if (outcome.status === 'finalized') {
      selectMandate(outcome.id, deployment);
      renderMandate(inspected, deployment);
    }
  } else {
    outcome = await readOutcome();
    if (followedFundingId && followedFundingId === record.id) return;
  }

  const txHash = outcome.txHash ?? record.txHash;
  if (outcome.status === 'pending') {
    const message = outcome.existingMandateId == null
      ? 'Concordium has not confirmed this approval yet. Keep the record and check again.'
      : `Mandate ${outcome.existingMandateId} already covers this scope. Concordium has not confirmed this approval’s transaction reference.`;
    showTransactionResult(notice, message, txHash);
    return outcome;
  }
  if (!['expired', 'rejected', 'finalized'].includes(outcome.status)) {
    throw new Error('Concordium did not confirm an outcome for this approval. Keep the recovery record.');
  }

  if (record.previousKey) {
    const previous = JSON.parse(localStorage.getItem(record.previousKey));
    if (previous?.txHash === record.txHash) localStorage.removeItem(record.previousKey);
  } else if (record.repeated && outcome.status === 'rejected') {
    await allowTerminalRetry(record, txHash);
  } else journal().clear(record);
  showRecoveries(group);

  if (outcome.status === 'expired') {
    const message = outcome.existingMandateId == null
      ? 'The approval expired and no matching transaction finalized. You can check the brief and approve again.'
      : `This approval expired. Mandate ${outcome.existingMandateId} already covers this scope. Look it up before proceeding.`;
    setNotice(notice, message);
    return outcome;
  }
  if (outcome.status === 'rejected') {
    setNotice(notice, `Concordium rejected this approval (${outcome.reason ?? 'contract rejected'}). Check the reference before retrying.`, true);
    if (hashIsValid(txHash)) byId(notice).append(' ', transactionLink(txHash));
    return outcome;
  }
  if (kind === 'offer' && deployment === DEFAULT_DEPLOYMENT) {
    byId('creator-offer').hidden = false;
    const reference = await lookupOfferReference({ deployment: deployment.id, offerId: outcome.id }).catch(() => null);
    if (reference) showOfferReference(reference);
    else details('creator-details', [['Offer ID', outcome.id], ['Status', 'Finalized']]);
  } else if (kind === 'mandate') {
    if (deployment === DEFAULT_DEPLOYMENT) byId('fund-controls').hidden = true;
    if (!follow) await showMandate(outcome.id, deployment);
  } else if (states.mandate?.deployment === deploymentId && states.mandate.id === record.intent?.targetId) {
    await showMandate(record.intent.targetId, deployment);
  }
  const message = deployment === DEFAULT_DEPLOYMENT ? 'Finalized on Concordium testnet.' : 'Finalized on an earlier Cleared deployment.';
  const source = kind === 'redeem' ? activeSourceReview : undefined;
  if (source && hashIsValid(txHash) && states.mandate?.deployment === deployment.id &&
      states.mandate.id === record.intent?.targetId && states.mandate.terms.termsDigest === source.termsDigest) {
    const fields = source.roles.map((role) => compositionForm.elements[`${role}PurchaseTx`]);
    if (fields.every(({ value }) => !value || value === txHash)) {
      for (const field of fields) field.value = txHash;
      compositionForm.dispatchEvent(new Event('input', { bubbles: true }));
    }
    showTransactionResult(notice, 'Source purchase finalized. Return to the campaign revision and verify the receipt.', txHash);
    return outcome;
  }
  showTransactionResult(notice, message, txHash, kind === 'redeem');
  return outcome;
}

function refreshRecoveries() { for (const group of ['campaign', 'creator']) showRecoveries(group); }
refreshRecoveries();
window.addEventListener('storage', refreshRecoveries);

const extensionForm = byId('extension-form');
const extensionSampleTx = 'd47c0b3bf5836abc7f34e9cd3d066abd9136975a1f35207fee1696374faed2cb';
const extensionSampleFiles = {
  file: '/examples/testnet-extension/campaign.mp4',
  policy: '/examples/testnet-extension/extension-policy.json',
  authorization: '/examples/testnet-extension/extension-approval.json',
  card: '/examples/testnet-extension/agent-card.json',
};
const agentReplayExample = {
  tx: cutoffRecord.tx,
  comparisonBlock: cutoffRecord.comparisonBlock,
  files: {
    file: '/examples/testnet-workspace-renewal/campaign.mp4',
    policy: '/examples/testnet-workspace-renewal/extension-policy.json',
    authorization: '/examples/testnet-workspace-renewal/extension-approval.json',
    card: '/agents/licence-agent-1389.json',
  },
};
let extensionRevision = 0;
let extensionVideoUrl;

function clearExtension() {
  byId('extension-result').hidden = true;
  if (!extensionVideoUrl) return;
  const player = byId('extension-video');
  player.removeAttribute('src');
  player.load();
  URL.revokeObjectURL(extensionVideoUrl);
  extensionVideoUrl = undefined;
}

extensionForm.addEventListener('input', () => {
  extensionRevision += 1;
  clearExtension();
  setNotice('extension-status');
});

const extensionSampleButton = byId('load-extension-sample');
async function loadExtensionFiles(paths, { alterSignature = false } = {}) {
  return Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([field, path]) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error('The testnet example could not be loaded. Try again shortly.');
    const media = await response.blob();
    if (field === 'authorization' && alterSignature) {
      const example = await parseEvidenceAttachment(media);
      const signature = example.signature['0']['0'];
      example.signature['0']['0'] = (signature.startsWith('0') ? '1' : '0') + signature.slice(1);
      return [field, new File([JSON.stringify(example)], 'altered-extension-approval.json', { type: 'application/json' })];
    }
    return [field, new File([media], path.split('/').at(-1), { type: media.type })];
  })));
}

async function checkExtensionExample({ territory = '', alterSignature = false, followingWeek = false } = {}) {
  const revision = ++extensionRevision;
  clearExtension();
  setNotice('extension-status', 'Loading the testnet example…');
  let files;
  let approvedEnd;
  let requestedWindow;
  try {
    files = await loadExtensionFiles(extensionSampleFiles, { alterSignature });
    const policy = await parseEvidenceAttachment(files.policy);
    approvedEnd = Date.parse(`${policy.placement.endExclusive}T00:00:00Z`);
    if (followingWeek) {
      const approvedStart = Date.parse(`${policy.placement.start}T00:00:00Z`);
      const start = policy.placement.endExclusive;
      const endExclusive = new Date(approvedEnd + (approvedEnd - approvedStart)).toISOString().slice(0, 10);
      policy.placement = { ...policy.placement, start, endExclusive };
      files.policy = new File([JSON.stringify(policy)], 'following-week-policy.json', { type: 'application/json' });
      requestedWindow = policy.placement;
    }
  } catch (error) {
    if (revision !== extensionRevision) return;
    throw error;
  }
  if (revision !== extensionRevision) return;
  for (const [field, file] of Object.entries(files)) {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    extensionForm.elements[field].files = transfer.files;
  }
  extensionForm.elements.tx.value = extensionSampleTx;
  extensionForm.elements.territory.value = territory;
  extensionForm.elements.verificationMode.value = Date.now() >= approvedEnd ? 'historical' : 'release';
  extensionForm.dispatchEvent(new Event('input', { bubbles: true }));
  byId('extension-sample-schedule').hidden = false;
  setNotice('extension-status', 'Verifying the synthetic handoff…');
  await verifyExtension(extensionForm, requestedWindow);
}
extensionSampleButton.addEventListener('click', action(extensionSampleButton, 'extension-status', () => checkExtensionExample()));

async function verifyExtension(form, requestedWindow) {
  clearExtension();
  const revision = ++extensionRevision;
  const input = values(form);
  const mode = input.verificationMode === 'historical' ? 'historical' : 'release';
  let result;
  try {
    if (!input.policy || input.policy.size > 16 * 1024) throw new Error('Provide a brand placement policy of at most 16 KiB.');
    const policy = await parseEvidenceAttachment(input.policy);
    if (policy.mode !== 'finished-file' || policy.evidence !== 'paid') throw new Error('Use the brand’s paid finished-file policy.');
    const config = input.territory ? { ...policy, placement: { ...policy.placement, territory: input.territory } } : policy;
    result = await checkFinishedRelease({ ...input, config }, { mode });
  } catch (error) {
    if (revision !== extensionRevision) return;
    const message = error.code ? `${error.code} · ${error.message}` : error.message || 'The extension could not be verified.';
    const dates = requestedWindow ? ` Requested ${requestedWindow.start} to ${requestedWindow.endExclusive} (UTC, end exclusive).` : '';
    setNotice('extension-status', message + dates, true);
    return;
  }
  if (revision !== extensionRevision) return;
  const { placement, verification, outputSha256, issuerBlock } = result;
  const [purchase] = result.purchases;
  const badge = result.badge ??
    await gateReleaseBadge(verification.agent, { policy: mode === 'historical' ? 'advisory' : 'require' });
  details('extension-details', [
    ['Licensee', placement.licensee],
    ['Scope', `${placement.channel} · ${placement.territory}`],
    ['Extra window (UTC)', `${placement.start} to ${placement.endExclusive} (exclusive)`],
    ['Creator agreement', verification.agreementRef],
    ['Licence paid', formatCcd(purchase.paidMicroCcd)],
    ['Agency delegate', `CIS-8004 #${verification.agent.buyerTokenId}`],
    ['Verified by Concordium badge', badgeStatus(badge)],
    ['Agent Card SHA-256', verification.agent.cardSha256],
    ['MP4 SHA-256', outputSha256],
    ['Settlement block', verification.blockHash],
    ['Issuer credential block', issuerBlock],
  ]);
  extensionVideoUrl = URL.createObjectURL(result.file);
  byId('extension-video').src = extensionVideoUrl;
  byId('extension-explorer').href = explorer(purchase.tx);
  byId('refuse-extension-sample').hidden = purchase.tx !== extensionSampleTx;
  byId('extension-result').hidden = false;
  setNotice('extension-status', mode === 'historical'
    ? 'Historical extension verified. Preview the matching MP4.'
    : 'Extension verified for the approved window. Preview the matching MP4.');
}

handleForm('extension-form', 'extension-status', verifyExtension);
extensionSampleButton.disabled = false;
extensionForm.querySelector('button[type="submit"]').disabled = false;
const refuseExtensionSample = byId('refuse-extension-sample');
refuseExtensionSample.addEventListener('click', action(refuseExtensionSample, 'extension-status',
  () => checkExtensionExample({ territory: 'EU' })));
const refuseExtensionWindow = byId('refuse-extension-window');
refuseExtensionWindow.addEventListener('click', action(refuseExtensionWindow, 'extension-status',
  () => checkExtensionExample({ followingWeek: true })));
const refuseExampleSignature = byId('refuse-extension-signature');
refuseExampleSignature.addEventListener('click', action(refuseExampleSignature, 'extension-status',
  () => checkExtensionExample({ alterSignature: true })));

const agentReplayButton = byId('replay-testnet-decision');
const replayEvidenceActions = byId('agent-replay-evidence');
const replayEvidenceButton = byId('download-replay-evidence');
const replayAgentCard = byId('agent-replay-agent-card');
const replayBadge = byId('agent-replay-badge');
const replayControlsPanel = byId('agent-replay-controls');
const replayControlsButton = byId('check-replay-controls');
let agentReplayVideoUrl;
let agentReplayCardUrl;
let verifiedAgentReplay;
agentReplayButton.addEventListener('click', action(agentReplayButton, 'agent-replay-status', async () => {
  const resultPanel = byId('agent-replay-result');
  const resultLink = byId('agent-replay-results-link');
  const replayMedia = byId('agent-replay-media');
  const territoryCheck = byId('agent-replay-territory');
  const replayVideo = byId('agent-replay-video');
  const fundingLink = byId('agent-replay-funding');
  const cutoffPanel = byId('agent-replay-cutoff');
  for (const link of [replayAgentCard, replayBadge]) {
    link.hidden = true;
    link.removeAttribute('href');
  }
  if (agentReplayCardUrl) URL.revokeObjectURL(agentReplayCardUrl);
  agentReplayCardUrl = undefined;
  verifiedAgentReplay = undefined;
  resultPanel.hidden = true;
  resultLink.hidden = true;
  replayMedia.hidden = true;
  fundingLink.hidden = true;
  territoryCheck.hidden = true;
  replayControlsPanel.hidden = true;
  replayEvidenceActions.hidden = true;
  byId('agent-replay-brand-details').hidden = true;
  cutoffPanel.hidden = true;
  setNotice('agent-replay-eu-status', '');
  setNotice('agent-replay-controls-status');
  byId('agent-replay-controls-results').hidden = true;
  setNotice('agent-replay-download-status', '');
  setNotice('agent-replay-status', 'Checking the funded mandate, offers and finalized grant on Concordium Testnet…');
  if (agentReplayVideoUrl) {
    replayVideo.removeAttribute('src');
    replayVideo.load();
    URL.revokeObjectURL(agentReplayVideoUrl);
    agentReplayVideoUrl = undefined;
  }
  const { tx, comparisonBlock, files } = agentReplayExample;
  const { scheduledRun } = cutoffRecord;
  const offerIds = [scheduledRun.rejectedOfferId, scheduledRun.offerId];
  const readGrant = createFinalizedGrantReader(tx);
  const [decision, brand, funding] = await Promise.allSettled([
    checkOfferDecision({ tx, comparisonBlock, offerIds }, { readGrant }),
    loadExtensionFiles(files).then(async ({ policy, ...handoff }) => {
      const config = await parseEvidenceAttachment(policy);
      const verified = await checkFinishedRelease({ ...handoff, tx, config }, { mode: 'historical', readGrant });
      return { ...verified, handoff, policy, config };
    }),
    readGrant(tx).then(({ deployment }) => buyerFor(selectDeployment(deployment))
      .recoverCreation({ txHash: scheduledRun.fundingTx, kind: 'mandate' })),
  ]);
  if (decision.status === 'rejected') throw decision.reason;
  const { grant, comparisonTimeMs, capMicroCcd, choices, placementOfferIds, selectedOfferId, matches } = decision.value;
  const placementOffers = choices.filter(({ id }) => placementOfferIds.includes(id));
  const fundingVerified = funding.status === 'fulfilled' &&
    matchesFundingApproval(scheduledRun, { grant, capMicroCcd, funding: funding.value });
  details('agent-replay-offers', [
    [fundingVerified ? 'Finalized agency mandate' : 'Mandate in settlement', `#${grant.mandateId} · ${formatCcd(capMicroCcd)} escrow`],
    ...placementOffers.map(({ id, price, channel, reason }) =>
      [`Offer ${id}`, `${formatCcd(price)} · ${channel} · ${id === selectedOfferId ? 'selected' : reason}`]),
    ['Finalized payment', `Offer ${grant.offerId} · ${formatCcd(grant.paidMicroCcd)}`],
  ]);
  details('agent-replay-details', [
    ...(brand.status === 'fulfilled' ? [['Licensee', brand.value.placement.licensee]] : []),
    ['Agency agent', `CIS-8004 #${grant.buyerTokenId}`],
    ['Agency account', grant.principal],
    ['Delegate account', grant.agent],
    ['Requested placement', `${grant.channel} · ${grant.territory}`],
    ['Requested window (UTC)', `${grant.runStart} to ${grant.runEnd} (exclusive)`],
    ['Recorded offers checked on chain', String(choices.length)],
    ['Offers shown', `${placementOffers.length} for this file, licensee, territory and dates`],
    ['Reconstructed snapshot time (UTC)', new Date(comparisonTimeMs).toISOString()],
    ['Finalized comparison block', decision.value.comparisonBlock],
  ]);
  byId('agent-replay-payment').href = explorer(grant.tx);
  if (fundingVerified) {
    fundingLink.href = explorer(funding.value.txHash);
    fundingLink.hidden = false;
  }
  if (brand.status === 'fulfilled') {
    const { outputSha256, handoff, config, policy, verification } = brand.value;
    const { buyerTokenId, cardSha256 } = verification.agent;
    setNotice('agent-replay-brand-status', 'The MP4, creator signature and pinned Agent Card match the finalized grant.');
    details('agent-replay-brand-details', [['MP4 SHA-256', outputSha256], ['Settlement Agent Card SHA-256', cardSha256]]);
    agentReplayCardUrl = URL.createObjectURL(new Blob([handoff.card], { type: 'application/json' }));
    replayAgentCard.href = agentReplayCardUrl;
    replayAgentCard.hidden = false;
    const badgeUrl = currentTestnetBadgeUrl(buyerTokenId);
    if (badgeUrl && buyerTokenId === grant.buyerTokenId) {
      replayBadge.href = badgeUrl;
      replayBadge.textContent = `Check current badge for agent #${buyerTokenId}`;
      replayBadge.hidden = false;
      const gate = byId('agent-replay-badge-gate');
      const gateStatus = byId('agent-replay-badge-status');
      gate.hidden = false;
      gateStatus.textContent = 'Checking the badge with Concordium’s registry service…';
      try {
        const badge = await checkBadge({ buyerTokenId, principal: verification.agent.principal });
        gateStatus.textContent = `Badge gate passed. Agent #${buyerTokenId} carries a valid Verified by Concordium badge.`;
        details('agent-replay-badge-details', [['Owner account', badge.owner], ['Badge service', badge.url]]);
        byId('agent-replay-badge-details').hidden = false;
      } catch (error) {
        const code = error?.code ?? 'BADGE_UNAVAILABLE';
        gateStatus.textContent = code === 'BADGE_UNAVAILABLE'
          ? 'Badge service unavailable. A current release would wait for verification.'
          : `Badge gate refused a current release: ${code} ${error.message ?? ''}`.trim();
      }
    }
    agentReplayVideoUrl = URL.createObjectURL(brand.value.file);
    replayVideo.src = agentReplayVideoUrl;
    replayMedia.hidden = false;
    territoryCheck.hidden = false;
    verifiedAgentReplay = { handoff, config, tx, readGrant };
    if (matches && fundingVerified &&
        matchesCutoffRecord(cutoffRecord, { grant, comparisonBlock: decision.value.comparisonBlock, outputSha256 }) &&
        matchesScheduledRun(cutoffRecord, decision.value)) {
      const time = (value) => `${value.slice(11, 23)} UTC`;
      byId('agent-replay-brief').textContent = scheduledRun.producerBrief;
      details('agent-replay-cutoff-details', [
        ['Allowance in the brief', formatCcd(scheduledRun.producerLicenceCapMicroCcd)],
        ['Agency approval confirmed', `${time(scheduledRun.mandateConfirmedAt)} · One wallet request`],
        ['Operator browser closed', time(scheduledRun.operatorBrowserClosedAt)],
        ['Delegate scheduled to run', time(scheduledRun.scheduledAt)],
        ['Creator payment finalized', time(scheduledRun.grantAt)],
        ['Brand grant applied', `Observed at ${time(cutoffRecord.firstAppliedObservationAt)}`],
        ['US at the original cutoff', `Same MP4 at the same URL · ${scheduledRun.continuity.usObservations.length} recorded byte-range responses · Extended to ${cutoffRecord.us.endExclusive} UTC`],
        ['EU at the original cutoff', `Scope refused before a wallet request · Release expired · HTTP ${cutoffRecord.eu.httpAfter}`],
        ['Repeat of the US brief', 'Existing grant recovered · 0 test CCD in new licence payments'],
      ]);
      byId('agent-replay-us-status').href = cutoffRecord.us.statusUrl;
      byId('agent-replay-control-status').href = cutoffRecord.eu.statusUrl;
      cutoffPanel.hidden = false;
      verifiedAgentReplay.evidence = { ...handoff, policy, cutoff: cutoffRecord };
      verifiedAgentReplay.decision = decision.value;
      replayControlsPanel.hidden = false;
      replayEvidenceActions.hidden = false;
    } else if (matches) {
      setNotice('agent-replay-brand-status', 'The MP4 and grant verified. The funding or recorded timeline needs another check.', true);
    }
  } else {
    const error = brand.reason;
    setNotice('agent-replay-brand-status', error.code ? `${error.code} · ${error.message}` : error.message, true);
  }
  resultPanel.hidden = false;
  resultLink.hidden = false;
  if (!matches) {
    setNotice('agent-replay-status', 'The reconstructed decision differs from the finalized purchase.', true);
  } else if (!fundingVerified) {
    setNotice('agent-replay-status', 'The creator payment verified. Retry to verify its agency funding on Testnet.', true);
  } else if (cutoffPanel.hidden) {
    setNotice('agent-replay-status', 'The funding and payment match. See verification results for the incomplete release check.', true);
  } else {
    setNotice('agent-replay-status', 'The funded mandate and creator payment match the reconstructed Testnet decision.');
  }
  if (!cutoffPanel.hidden && (document.activeElement === agentReplayButton || document.activeElement === document.body)) {
    resultPanel.focus();
  }
}));
agentReplayButton.disabled = false;

replayControlsButton.addEventListener('click', action(replayControlsButton, 'agent-replay-controls-status', async () => {
  const verified = verifiedAgentReplay;
  if (!verified?.decision) return;
  const { decision } = verified;
  const { rejectedOfferId } = cutoffRecord.scheduledRun;
  byId('agent-replay-controls-results').hidden = true;
  setNotice('agent-replay-controls-status', 'Simulating the three purchases on Concordium Testnet…');
  try {
    await checkReplayPurchaseControls(decision, rejectedOfferId);
  } catch {
    if (verified === verifiedAgentReplay) setNotice('agent-replay-controls-status',
      'Could not verify the three purchase decisions on Testnet. Try again shortly.', true);
    return;
  }
  if (verified !== verifiedAgentReplay) return;
  details('agent-replay-controls-results', [
    [`Registered delegate · Offer ${decision.grant.offerId}`, 'Accepted in simulation'],
    ['Agency account instead of registered delegate', 'Contract refused · NOT_AGENT'],
    [`Registered delegate · Organic offer ${rejectedOfferId}`, 'Contract refused · TERMS_MISMATCH'],
  ]);
  setNotice('agent-replay-controls-status', 'The contract accepted only the approved purchase in simulation. No transaction was sent.');
}));

replayEvidenceButton.addEventListener('click', action(replayEvidenceButton, 'agent-replay-download-status', async () => {
  const verified = verifiedAgentReplay;
  if (!verified?.evidence) return;
  const zip = await packageReplayEvidence(verified.evidence);
  if (verified !== verifiedAgentReplay) return;
  download(zip, 'cleared-testnet-renewal-evidence.zip');
  setNotice('agent-replay-download-status', 'Testnet evidence ZIP ready. Use the included files to recheck the recorded renewal.');
}));

const replayEu = byId('agent-replay-refuse-eu');
replayEu.addEventListener('click', action(replayEu, 'agent-replay-eu-status', async () => {
  const verified = verifiedAgentReplay;
  if (!verified) return;
  const { handoff, config, tx, readGrant } = verified;
  try {
    await checkFinishedRelease({ ...handoff, tx,
      config: { ...config, placement: { ...config.placement, territory: 'EU' } } }, { mode: 'historical', readGrant });
  } catch (error) {
    if (verified !== verifiedAgentReplay) return;
    if (error.code !== 'SCOPE_MISMATCH') throw error;
    setNotice('agent-replay-eu-status', 'SCOPE_MISMATCH · The finalized US grant cannot authorize the EU placement.', true);
    return;
  }
  if (verified === verifiedAgentReplay) throw new Error('The EU placement did not produce the expected scope refusal.');
}));

if ((view === null || view === 'extension') && query.get('replay') === '1') agentReplayButton.click();

function clearRelease() {
  states.release = null;
  const player = byId('release-video');
  player.removeAttribute('src');
  if (states.videoUrl) {
    player.load();
    URL.revokeObjectURL(states.videoUrl);
    states.videoUrl = null;
  }
  byId('release-result').hidden = true;
}

byId('release-form').addEventListener('input', () => {
  states.releaseRevision += 1;
  setNotice('release-status');
  byId('release-summary').textContent = 'A valid grant must cover the intended creator, file, licensee, placement, market and full run window.';
  clearRelease();
});

const releaseSample = Object.freeze({
  tx: '98aba3d4cedfb1dc9e31bc8fc409b652fe62704bd3ee0e54827f665466483c2b',
  creator: '4qCWBe1dVy33XKjsb1EQHSNiQy7A19R5iQa47LaJFjfvtkbozn',
  licensee: 'Shadow Demo Agency Ltd',
  channel: 'paid-social',
  territory: 'EU',
  start: '2026-12-01',
  endExclusive: '2026-12-31',
});

const sampleButton = byId('load-release-sample');
sampleButton.addEventListener('click', action(sampleButton, 'release-status', async () => {
  const revision = states.releaseRevision;
  const response = await fetch('/assets/release-sample.mp4');
  if (!response.ok) throw new Error('The testnet sample could not be loaded. Try again shortly.');
  const file = new File([await response.blob()], 'cleared-testnet-sample.mp4', { type: 'video/mp4' });
  validateMedia(file);
  if (revision !== states.releaseRevision) return;

  const form = byId('release-form');
  const files = new DataTransfer();
  files.items.add(file);
  form.elements.file.files = files.files;
  for (const [field, value] of Object.entries(releaseSample)) form.elements[field].value = value;
  form.elements.authorization.value = '';
  form.elements.agreementRef.value = '';
  const ended = Date.now() >= Date.parse(`${releaseSample.endExclusive}T00:00:00Z`);
  form.elements.verificationMode.value = ended ? 'historical' : 'release';
  form.dispatchEvent(new Event('input', { bubbles: true }));
  setNotice('release-status', ended
    ? 'Sample loaded for historical review. Choose Verify grant to check the settlement.'
    : 'Sample loaded. Check or edit the campaign details, then choose Verify grant.');
}));

handleForm('release-form', 'release-status', async (form) => {
  clearRelease();
  const revision = states.releaseRevision;
  const input = values(form);
  const mode = input.verificationMode === 'historical' ? 'historical' : 'release';
  const result = await existingEvidence(input, input.tx, mode);
  if (revision !== states.releaseRevision) return;
  if (!result) throw new Error('Enter a purchase transaction or attach a signed approval file.');
  const { proof } = result;
  states.release = { ...releaseRecord(result, input), mode };
  details('release-details', [
    ['Evidence', result.evidence], ['Creator', input.creator], ['Licensee', input.licensee],
    ['Scope', `${input.channel} · ${input.territory}`], ['Run window', `${input.start} to ${input.endExclusive} (exclusive)`],
    ['Licence paid', proof.paidMicroCcd == null ? '0 test CCD · existing rights' : formatCcd(proof.paidMicroCcd)],
    ...(proof.buyerTokenId == null ? [] : [['Buyer at settlement', `CIS-8004 #${proof.buyerTokenId}`]]),
    ...(result.badge ? [['Verified by Concordium badge', badgeStatus(result.badge)]] : []),
    ...(proof.contract ? [['Settlement contract', `Concordium testnet ${proof.contract.replace(',', '/')}`]] : []),
    ['Verification block', proof.blockHash],
    ['MP4 fingerprint', proof.assetHash],
  ]);
  states.videoUrl = URL.createObjectURL(input.file);
  byId('release-video').src = states.videoUrl;
  const link = byId('release-explorer');
  link.hidden = !proof.tx;
  if (proof.tx) link.href = explorer(proof.tx);
  byId('release-result').hidden = false;
  byId('download-release').hidden = mode === 'historical';
  byId('release-summary').textContent = mode === 'historical'
    ? 'Historical grant verified for the specified window.' : 'Verified for the campaign you entered.';
  setNotice('release-status', mode === 'historical'
    ? 'The file matches the historical grant. Choose a current campaign to check release coverage.'
    : 'The supplied MP4 and campaign match the verified rights.');
});

let decisionRevision = 0;
function clearOfferDecision() {
  const result = byId('offer-decision-details');
  result.hidden = true;
  result.replaceChildren();
}
decisionForm.addEventListener('input', () => {
  decisionRevision += 1;
  clearOfferDecision();
  setNotice('offer-decision-status');
});
handleForm('offer-decision-form', 'offer-decision-status', async (form) => {
  clearOfferDecision();
  const revision = decisionRevision;
  const input = values(form);
  let decision;
  try {
    decision = await checkOfferDecision({
      tx: input.tx,
      offerIds: input.offerIds.split(',').map((id) => id.trim()),
      comparisonBlock: input.comparisonBlock || undefined,
    });
  } catch (error) {
    if (revision === decisionRevision) throw error;
    return;
  }
  if (revision !== decisionRevision) return;
  const { grant, comparisonBlock, capMicroCcd, selectedOfferId, choices, matches } = decision;
  details('offer-decision-details', [
    ['Comparison block', comparisonBlock],
    ['Mandate cap', formatCcd(capMicroCcd)],
    ['Eligible choice', selectedOfferId ? `Offer ${selectedOfferId}` : 'No eligible offer'],
    ['Finalized purchase', `Offer ${grant.offerId} · ${formatCcd(grant.paidMicroCcd)}`],
    ...choices.map(({ id, price, channel, territory, reason }) =>
      [`Offer ${id}`, `${formatCcd(price)} · ${channel} · ${territory} · ${reason}`]),
  ]);
  setNotice('offer-decision-status', matches
    ? 'The supplied shortlist at this block matches the finalized purchase.'
    : 'The supplied shortlist at this block does not match the finalized purchase.', !matches);
});

const packageButton = byId('download-release');
packageButton.addEventListener('click', action(packageButton, 'release-status', async () => {
  const release = states.release;
  if (!release || release.mode === 'historical') throw new Error('Verify a current release first.');
  let zipped;
  try { zipped = await packageRelease(release); }
  catch (error) {
    if (states.release === release) {
      clearRelease();
      byId('release-summary').textContent = 'Check this release again before exporting.';
    }
    throw error;
  }
  if (states.release !== release) throw new Error('The release changed. Verify it again before downloading.');
  download(zipped, 'cleared-release.zip');
  setNotice('release-status', 'Release package created.');
}));

let cutUrl;
function clearCut() {
  states.cut = null;
  byId('cut-result').hidden = true;
  if (!cutUrl) return;
  const player = byId('cut-video');
  player.removeAttribute('src');
  player.load();
  URL.revokeObjectURL(cutUrl);
  cutUrl = null;
}

byId('cut-form').addEventListener('input', () => {
  states.cutRevision += 1;
  clearCut();
  setNotice('cut-status');
});

handleForm('cut-form', 'cut-status', async (form) => {
  clearCut();
  const revision = states.cutRevision;
  const { renderCut } = await import('./render-cut.mjs');
  const result = await renderCut(values(form));
  if (revision !== states.cutRevision) return;
  states.cut = result;
  cutUrl = URL.createObjectURL(result.file);
  byId('cut-video').src = cutUrl;
  byId('cut-result').hidden = false;
  setNotice('cut-status', 'Revised MP4 created. It is ready to send for approval.');
});

const cutDownload = byId('download-cut');
cutDownload.addEventListener('click', action(cutDownload, 'cut-status', async () => {
  const cut = states.cut;
  if (!cut) throw new Error('Create the revised cut first.');
  const zip = await packageAssembly(cut.file, cut.recipe);
  if (states.cut !== cut) throw new Error('The cut changed. Rebuild it before downloading.');
  download(zip, 'cleared-revised-cut.zip');
  setNotice('cut-status', 'Revised file and assembly record packaged.');
}));

let assemblyRevision = 0;
byId('assembly-form').addEventListener('input', () => {
  assemblyRevision += 1;
  setNotice('assembly-status');
});

handleForm('assembly-form', 'assembly-status', async (form) => {
  const revision = assemblyRevision;
  const { verifyCutRecipe } = await import('./render-cut.mjs');
  const { recipe, ...input } = values(form);
  await verifyCutRecipe({ ...input, recipe: await parseEvidenceAttachment(recipe) });
  if (revision !== assemblyRevision) return;
  setNotice('assembly-status', 'Rerunning the assembly reproduced the supplied revised MP4.');
});

const compositionForm = byId('composition-form');
let compositionRevision = 0;
let verifiedComposition;
let compositionUrl;
let sourceRequestToPrice;
let activeSourceReview;
const sourcePlanForm = byId('source-plan-form');
const sourcePlanList = byId('source-plan-list');
const sourceRecoveryForm = byId('source-recovery-form');
const workOrderPanel = byId('revision-work-order');
const workOrderButton = byId('download-work-order');
const workOrderAgency = byId('work-order-agency');
let exportWorkOrder;

function clearWorkOrder() {
  exportWorkOrder = undefined;
  workOrderAgency.value = '';
  workOrderPanel.hidden = true;
  setNotice('work-order-status');
}

workOrderButton.addEventListener('click', action(workOrderButton, 'work-order-status', async () => {
  if (!exportWorkOrder) throw new Error('Price the current revision before preparing a work order.');
  await exportWorkOrder();
}));

function placementFrom({ licensee, channel, territory, start, endExclusive }) {
  return { licensee, channel, territory, start, endExclusive };
}

function componentExpectations(input) {
  return {
    video: { creator: input.videoCreator, agreementRef: input.videoAgreement,
      requireExactPair: input.videoPairing === 'required' },
    audio: { creator: input.audioCreator, agreementRef: input.audioAgreement,
      requireExactPair: input.audioPairing === 'required' },
  };
}

function clearComposition() {
  verifiedComposition = undefined;
  sourceRequestToPrice = undefined;
  sourcePlanForm.hidden = true;
  sourceRecoveryForm.hidden = true;
  sourcePlanList.replaceChildren();
  sourcePlanList.hidden = true;
  clearWorkOrder();
  setNotice('source-plan-status');
  setNotice('source-recovery-status');
  byId('composition-result').hidden = true;
  if (compositionUrl) {
    const player = byId('composition-player');
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(compositionUrl);
    compositionUrl = undefined;
  }
}

async function compositionPacket(input) {
  let packet;
  if (input.packet) {
    if (input.recipe || input.videoApproval || input.audioApproval) {
      throw new Error('Choose a composition receipt or the assembly record and individual permissions.');
    }
    packet = await parseEvidenceAttachment(input.packet);
  } else {
    if (!input.recipe) throw new Error('Choose a composition receipt or an assembly record.');
    const [recipe, video, audio] = await Promise.all([
      parseEvidenceAttachment(input.recipe), parseEvidenceAttachment(input.videoApproval), parseEvidenceAttachment(input.audioApproval),
    ]);
    const approvals = {};
    if (video) approvals.video = video;
    if (audio) approvals.audio = audio;
    packet = createCompositionPacket({ recipe, approvals });
  }
  return attachCompositionPurchases(packet, input);
}

function attachCompositionPurchases(packet, input) {
  const purchases = { ...packet.purchases };
  for (const [role, tx] of [['video', input.videoPurchaseTx], ['audio', input.audioPurchaseTx]]) {
    if (!tx) continue;
    const hash = tx.toLowerCase();
    if (purchases[role] && purchases[role] !== hash) throw new Error('The purchase hash differs from the one in this receipt.');
    purchases[role] = hash;
  }
  return Object.keys(purchases).length ? { ...packet, purchases } : packet;
}

async function compositionInputs(input) {
  if (input.mediaMode === 'files') {
    return { packet: await compositionPacket(input), file: input.file, video: input.video, audio: input.audio };
  }
  const archive = await openCompositionPackage(input.archive);
  const hasSources = Boolean(archive.video && archive.audio);
  if (!hasSources && input.mediaMode === 'archive') {
    throw new Error('This ZIP contains the cut and receipt. Choose Cut and receipt ZIP and attach both source tracks.');
  }
  if (hasSources && input.mediaMode === 'handoff') {
    throw new Error('This ZIP already contains both source tracks. Choose Release ZIP with sources.');
  }
  const { file, packet } = archive;
  const { video, audio } = hasSources ? archive : input;
  return { file, packet: attachCompositionPurchases(packet, input), video, audio };
}

function priceSourceOptions(request, maxSpend, offerIds) {
  return quoteSourcePurchases({ request, maxSpend, offerIds }, { planOffers: buyer.plan });
}

function sourceQuoteKey({ selections, paidPurchases, maxSpendMicroCcd }) {
  return JSON.stringify([maxSpendMicroCcd, paidPurchases,
    selections.map(({ roles, offerId, termsDigest, capMicroCcd }) => [roles, offerId, termsDigest, capMicroCcd])]);
}

function showCompositionDecision(result) {
  const label = { verified: 'Verified for this placement', incomplete: 'Verification incomplete', denied: 'Release blocked' }[result.status];
  byId('composition-summary').textContent = label;
  setNotice('composition-status', result.message, result.status !== 'verified');
}

function syncCompositionInput() {
  const mode = compositionForm.elements.mediaMode.value;
  byId('composition-archive-input').hidden = mode === 'files';
  byId('composition-cut-input').hidden = mode !== 'files';
  byId('composition-handoff-help').hidden = mode !== 'handoff';
  byId('composition-source-inputs').hidden = mode === 'archive';
  byId('composition-file-inputs').hidden = mode !== 'files';
}

syncCompositionInput();
compositionForm.addEventListener('input', () => {
  syncCompositionInput();
  compositionRevision += 1;
  if (activeSourceReview) resetSourceReview();
  clearComposition();
  byId('composition-summary').textContent = 'The placement or files changed. Verify again before release.';
  setNotice('composition-status');
});

handleForm('composition-form', 'composition-status', async (form) => {
  clearComposition();
  const revision = compositionRevision;
  const input = values(form);
  const media = await compositionInputs(input);
  const request = { ...media,
    placement: placementFrom(input), expected: componentExpectations(input) };
  const result = await verifyCompositionRelease(request);
  if (revision !== compositionRevision) return;
  showCompositionDecision(result);
  if (purchasesAvailable && (result.pendingPurchases?.length || result.recoverablePurchases?.length)) {
    sourceRequestToPrice = request;
    sourcePlanForm.hidden = !result.pendingPurchases?.length;
    sourceRecoveryForm.hidden = false;
  }
  if (result.status !== 'verified') return;
  verifiedComposition = request;
  details('composition-details', [
    ['Delivered MP4', result.recipe.outputSha256],
    ['Placement', `${result.placement.channel} · ${result.placement.territory}`],
    ['Picture agreement', result.components.video.agreementRef],
    ['Soundtrack agreement', result.components.audio.agreementRef],
    ...(result.components.video.counterpartSha256 ? [['Soundtrack pinned by picture licensor', result.components.video.counterpartSha256]] : []),
    ...(result.components.audio.counterpartSha256 ? [['Picture pinned by soundtrack licensor', result.components.audio.counterpartSha256]] : []),
  ]);
  compositionUrl = URL.createObjectURL(media.file);
  byId('composition-player').src = compositionUrl;
  byId('composition-result').hidden = false;
});

for (const [id, createPackage, filename, message] of [
  ['composition-download', packageCompositionRelease, 'cleared-verified-release.zip', 'Downloaded the cut, its receipt and both source tracks.'],
  ['composition-handoff', packageCompositionHandoff, 'cleared-cut-and-receipt.zip', 'Downloaded the finished cut and its receipt.'],
]) {
  const control = byId(id);
  control.addEventListener('click', action(control, 'composition-status', async () => {
    const request = verifiedComposition;
    if (!request) throw new Error('Verify the current cut before downloading its receipt.');
    let archive;
    try { archive = await createPackage(request); }
    catch (error) {
      if (verifiedComposition === request) {
        clearComposition();
        byId('composition-summary').textContent = 'Verify the current cut again before creating a package.';
      }
      throw error;
    }
    if (verifiedComposition !== request) return;
    download(archive, filename);
    setNotice('composition-status', message);
  }));
}

handleForm('component-rights-form', 'component-rights-status', async (form) => {
  const { file, role, agreementRef, purchaseTermsDigest, counterpartFile } = values(form);
  const placement = placementFrom(values(compositionForm));
  if (!placement.licensee || !placement.start || !placement.endExclusive) {
    throw new Error('Enter the licensee and full run window in the placement plan before signing.');
  }
  const { wallet, account } = await getWallet();
  const terms = await prepareComponentRights({ file, role, counterpartFile, purchaseTermsDigest: purchaseTermsDigest || undefined,
    scope: { ...placement, creator: account, agreementRef } });
  const approval = await signComponentRights({ wallet, terms });
  download(new Blob([JSON.stringify(approval, null, 2)], { type: 'application/json' }), `cleared-${role}-permission.json`);
  setNotice('component-rights-status', 'Permission signed. Send the signed JSON and original file to the producer.');
});

function openSourceReview(source) {
  validateLicenceFile(source.file);
  const form = byId('campaign-form');
  form.reset();
  const files = new DataTransfer();
  files.items.add(source.file);
  form.elements.file.files = files.files;
  for (const [field, value] of Object.entries({ ...source.request.placement, creator: source.creator, cap: source.fixedCap })) {
    form.elements[field].value = value;
  }
  form.elements.cap.readOnly = true;
  form.elements.offerIds.value = source.offerId;
  form.elements.offerIds.readOnly = true;
  activeSourceReview = source;
  byId('finished-purchase-evidence').hidden = true;
  form.dispatchEvent(new Event('input', { bubbles: true }));
  byId('return-to-revision').hidden = false;
  selectView('campaign');
  setNotice('campaign-status', 'Check the exact source offer. Cleared prices the full plan again before requesting wallet approval.');
  form.querySelector('button[type="submit"]').focus();
}

sourcePlanForm.addEventListener('input', () => {
  sourcePlanList.replaceChildren();
  sourcePlanList.hidden = true;
  clearWorkOrder();
  setNotice('source-plan-status');
});

sourceRecoveryForm.addEventListener('input', () => setNotice('source-recovery-status'));
handleForm('source-recovery-form', 'source-recovery-status', async (form) => {
  const request = sourceRequestToPrice;
  const { account } = values(form);
  if (!request) throw new Error('Verify the revised cut before checking the agency purchase.');
  const { recovered, mandates } = await recoverSourcePurchases({ request, account }, { findMandate: buyer.findPurchaseMandate });
  if (request !== sourceRequestToPrice || values(form).account !== account) return;
  const entries = Object.entries(recovered);
  if (!entries.length) {
    setNotice('source-recovery-status', mandates.length
      ? `Mandate ${mandates.map(({ id }) => id).join(', ')} covers this scope. Its completed grant is unavailable for the current permission.`
      : 'No matching agency mandate has finalized.');
    return;
  }
  for (const [role, hash] of entries) compositionForm.elements[`${role}PurchaseTx`].value = hash;
  compositionForm.dispatchEvent(new Event('input', { bubbles: true }));
  setNotice('source-recovery-status', 'Recovered a finalized source purchase. Verify the revised cut with the attached grant.');
  compositionForm.querySelector('button[type="submit"]').focus();
});

handleForm('source-plan-form', 'source-plan-status', async (form) => {
  const request = sourceRequestToPrice;
  const { maxSpend, offerIds: enteredOfferIds } = values(form);
  clearWorkOrder();
  if (!request) throw new Error('Verify the current revised cut before pricing the missing permissions.');
  const offerIds = parseOfferIds(enteredOfferIds);
  const stillCurrent = () => request === sourceRequestToPrice && values(form).maxSpend === maxSpend &&
    values(form).offerIds === enteredOfferIds;
  const quote = await priceSourceOptions(request, maxSpend, offerIds);
  if (!stillCurrent()) return;
  sourcePlanList.replaceChildren();
  sourcePlanList.hidden = quote.status !== 'ready';
  setNotice('source-plan-status', quote.status === 'ready'
    ? `${formatCcd(quote.remainingMicroCcd)} remaining. ${formatCcd(quote.totalMicroCcd)} total including settled permissions.`
    : quote.message, quote.status === 'blocked');
  if (quote.status !== 'ready') return;
  const quoteKey = sourceQuoteKey(quote);
  workOrderPanel.hidden = false;
  let exportedAgency;
  exportWorkOrder = async () => {
    const agency = workOrderAgency.value.trim();
    if (!agency) {
      workOrderAgency.focus();
      throw new Error('Enter the agency account that will fund the mandates.');
    }
    const latest = await priceSourceOptions(request, maxSpend, offerIds);
    if (!stillCurrent() || latest.status !== 'ready' || sourceQuoteKey(latest) !== quoteKey) {
      clearWorkOrder();
      throw new Error('An offer or the revision changed. Price the missing permissions again.');
    }
    if (workOrderAgency.value.trim() !== agency) throw new Error('Review the current agency account and try again.');
    const order = createRevisionWorkOrder({ quote: latest, agency, maxSpend });
    exportedAgency = order.agency;
    download(new Blob([JSON.stringify(order, null, 2)], { type: 'application/json' }), 'cleared-work-order.json');
    setNotice('work-order-status', 'Work order downloaded. Send it to the registered delegate through the agency’s approved channel.');
  };
  for (const selection of quote.selections) {
    const label = selection.roles.map((role) => projectLabels[role].toLowerCase()).join(' and ');
    const row = document.createElement('li');
    const price = document.createElement('strong');
    price.textContent = `${formatCcd(selection.capMicroCcd)} · offer ${selection.offerId}`;
    const button = document.createElement('button');
    button.className = 'button button-outline';
    button.type = 'button';
    button.textContent = `Review ${label} purchase`;
    button.addEventListener('click', action(button, 'source-plan-status', async () => {
      if (!stillCurrent()) return;
      const enteredAgency = workOrderAgency.value.trim();
      const agency = enteredAgency ? revisionAgencyAccount(enteredAgency) : exportedAgency;
      if (exportedAgency && agency !== exportedAgency) throw new Error('Download a new work order for this agency before funding.');
      openSourceReview({ ...selection, request, maxSpend, offerIds, quoteKey, agency, fixedCap: decimalCcd(selection.capMicroCcd) });
    }));
    row.append(price, button);
    sourcePlanList.append(row);
  }
});

function resetSourceReview() {
  activeSourceReview = undefined;
  byId('finished-purchase-evidence').hidden = false;
  const form = byId('campaign-form');
  form.reset();
  form.elements.cap.readOnly = false;
  form.elements.offerIds.readOnly = false;
  form.dispatchEvent(new Event('input', { bubbles: true }));
  byId('return-to-revision').hidden = true;
}

byId('return-to-revision').addEventListener('click', () => {
  resetSourceReview();
  selectView('composition');
  setNotice('composition-status', 'Verify the revised cut to recover or attach the source purchases.');
  compositionForm.querySelector('button[type="submit"]').focus();
});

const projectName = byId('revision-project-name');
const projectKey = (id) => `cleared.campaign-project/1:${id}`;
const enteredProjectId = () => projectName.value.trim().normalize('NFC');
const projectLabels = { video: 'Picture', audio: 'Soundtrack' };
const attachmentLabels = {
  'needs-approval': 'Needs a signed permission',
  'check-approval': 'Permission attached. Verify against the placement.',
  'retained-approval': 'Permission reference retained. Verify before release.',
};
const revisionFields = {
  assetHash: 'source file', creator: 'creator', agreementRef: 'agreement', approvalRef: 'permission', purchaseTx: 'purchase',
  requireExactPair: 'pairing policy',
};
let activeCampaign;
let campaignEpoch = 0;

function showCampaign(project, raw) {
  activeCampaign = { project, raw };
  projectName.value = project.projectId;
  const plan = planCampaignRevision(project);
  details('revision-details', [
    ['Revision', String(project.revisions.length)],
    ['Delivered MP4', plan.outputChanged ? 'Changed in this revision' : 'Same file fingerprint'],
    ['Affected sources', plan.affected.map((role) => projectLabels[role]).join(', ') || 'No changes to sources or placement'],
    ...Object.entries(plan.components).map(([role, record]) => [projectLabels[role],
      `${attachmentLabels[record.status]}${record.source.purchaseTx ? ' Purchase reference recorded.' : ''}${record.sourceChanges.length ? ` Changes include ${record.sourceChanges.map((field) => revisionFields[field]).join(', ')}.` : ''}`]),
  ]);
  byId('export-campaign').hidden = false;
}

function loadSavedPlacement(project) {
  const { placement, components } = planCampaignRevision(project).revision;
  for (const [field, value] of Object.entries({ ...placement,
    videoCreator: components.video.creator, videoAgreement: components.video.agreementRef,
    audioCreator: components.audio.creator, audioAgreement: components.audio.agreementRef,
    videoPairing: components.video.requireExactPair ? 'required' : '',
    audioPairing: components.audio.requireExactPair ? 'required' : '',
    videoPurchaseTx: components.video.purchaseTx ?? '', audioPurchaseTx: components.audio.purchaseTx ?? '' })) {
    compositionForm.elements[field].value = value;
  }
  for (const file of compositionForm.querySelectorAll('input[type="file"]')) file.value = '';
  compositionForm.dispatchEvent(new Event('input', { bubbles: true }));
}

async function storeCampaign(project, expected, isCurrent) {
  const key = projectKey(project.projectId);
  const raw = JSON.stringify(project);
  const save = () => {
    if (!isCurrent()) throw new Error('The campaign or files changed. Check the current revision and try again.');
    if (localStorage.getItem(key) !== expected) throw new Error('This campaign has another saved revision. Open it before saving.');
    localStorage.setItem(key, raw);
    return raw;
  };
  return navigator.locks ? navigator.locks.request(key, save) : save();
}

projectName.addEventListener('input', () => {
  campaignEpoch += 1;
  activeCampaign = undefined;
  byId('revision-details').hidden = true;
  byId('export-campaign').hidden = true;
  setNotice('revision-status');
});

const openCampaign = byId('open-campaign');
openCampaign.addEventListener('click', action(openCampaign, 'revision-status', async () => {
  const epoch = ++campaignEpoch;
  const id = enteredProjectId();
  const raw = localStorage.getItem(projectKey(id));
  if (!raw) throw new Error('Enter the name of a campaign saved in this browser or import its file.');
  const project = await readCampaignProject(raw);
  if (campaignEpoch !== epoch) return;
  if (project.projectId !== id) throw new Error('The saved campaign name does not match this record.');
  loadSavedPlacement(project);
  showCampaign(project, raw);
  setNotice('revision-status', 'Campaign opened. Attach the original files and permissions before verifying release.');
}));

const saveRevision = byId('save-revision');
saveRevision.addEventListener('click', action(saveRevision, 'revision-status', async () => {
  const epoch = ++campaignEpoch;
  const revision = compositionRevision;
  const input = values(compositionForm);
  const id = enteredProjectId();
  const previous = activeCampaign;
  const expected = componentExpectations(input);
  const fromArchive = input.mediaMode === 'files' ? null : await compositionInputs(input);
  const packet = fromArchive?.packet ?? await parseEvidenceAttachment(input.packet);
  if (!fromArchive && packet && (input.recipe || input.videoApproval || input.audioApproval)) {
    throw new Error('Choose one set of permission records before saving.');
  }
  const [outputHash, videoHash, audioHash, videoApproval, audioApproval] = await Promise.all([
    hashCampaignFile(fromArchive?.file ?? input.file), hashCampaignFile(fromArchive?.video ?? input.video), hashCampaignFile(fromArchive?.audio ?? input.audio),
    packet ? packet.approvals?.video : parseEvidenceAttachment(input.videoApproval),
    packet ? packet.approvals?.audio : parseEvidenceAttachment(input.audioApproval),
  ]);
  const components = { video: { ...expected.video, assetHash: videoHash }, audio: { ...expected.audio, assetHash: audioHash } };
  for (const [role, approval] of [['video', videoApproval], ['audio', audioApproval]]) {
    if (approval) components[role].approvalRef = await sha256Hex(new TextEncoder().encode(JSON.stringify(approval)));
    const entered = input[`${role}PurchaseTx`]?.toLowerCase();
    const included = packet?.purchases?.[role];
    if (entered && included && entered !== included) throw new Error('The purchase hash differs from the one in this receipt.');
    components[role].purchaseTx = entered || included || null;
  }
  const change = { placement: placementFrom(input), components, outputHash };
  const project = previous
    ? await reviseCampaignProject(previous.project, { ...change, expectedHead: previous.project.headId })
    : await createCampaignProject({ ...change, projectId: id });
  const raw = await storeCampaign(project, previous?.raw ?? null,
    () => campaignEpoch === epoch && compositionRevision === revision);
  showCampaign(project, raw);
  setNotice('revision-status', 'Revision saved in this browser. Permissions still need release verification.');
}));

const importCampaign = byId('import-campaign');
importCampaign.addEventListener('click', action(importCampaign, 'revision-status', async () => {
  const epoch = ++campaignEpoch;
  const imported = await readCampaignProject(byId('campaign-import').files?.[0]);
  const existing = localStorage.getItem(projectKey(imported.projectId));
  if (existing) {
    const current = await readCampaignProject(existing);
    if (!imported.revisions.some(({ id }) => id === current.headId)) {
      throw new Error('This file would replace a newer or different revision. Open the saved campaign instead.');
    }
  }
  const raw = await storeCampaign(imported, existing, () => campaignEpoch === epoch);
  loadSavedPlacement(imported);
  showCampaign(imported, raw);
  setNotice('revision-status', 'Campaign history imported. Attach the original files and permissions before verifying release.');
}));

byId('export-campaign').addEventListener('click', () => {
  if (activeCampaign) download(new Blob([activeCampaign.raw], { type: 'application/json' }), 'cleared-campaign.json');
});

mountRegistrySetup({
  actions: createRegistryActions(),
  getWallet,
  download,
  onUse(role, record) {
    if (role === 'creator') {
      const form = byId('creator-form');
      form.elements.agentTokenId.value = record.tokenId;
      return;
    }
    if (!record.wallet) return;
    fundForm.elements.buyerTokenId.value = record.tokenId;
    fundForm.elements.delegate.value = record.wallet;
    fundForm.dispatchEvent(new Event('input', { bubbles: true }));
  },
});

void detectLocalBrief();
