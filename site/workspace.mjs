import { canonicalOfferIds, createBuyerActions, connectWallet, sha256Hex, validateBrief } from './buyer.mjs';
import { readMandate, readSnapshot } from './chain.mjs';
import { DEFAULT_DEPLOYMENT, PURCHASE_DEPLOYMENT, TRUSTED_DEPLOYMENTS } from './deployments.mjs';
import { prepareExistingRights, signExistingRights } from './existing-rights.mjs';
import { parseEvidenceAttachment, verifyEvidence } from './release-evidence.mjs';
import { packageAssembly, packageRelease } from './release-package.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { approvalKey, createApprovalJournal, purchaseScope } from './approval-journal.mjs';

const buyer = createBuyerActions();
const byId = (id) => document.getElementById(id);
const hours = 3_600_000;
const query = new URLSearchParams(location.search);
const states = { campaign: null, covered: null, campaignRevision: 0, mandate: null, mandateRevision: 0, release: null, releaseRevision: 0, videoUrl: null, cut: null, cutRevision: 0 };
const purchasesAvailable = PURCHASE_DEPLOYMENT?.purchaseIndex === true;
const explorer = (tx) => `https://ccdexplorer.io/testnet/transaction/${tx}`;
const hashIsValid = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const journal = () => createApprovalJournal(localStorage);

function selectView(view) {
  const views = ['campaign', 'creator', 'release', 'cut'];
  for (const choice of views) {
    document.querySelector(`[data-view="${choice}"]`).hidden = view !== choice;
    const tab = document.querySelector(`[data-tab="${choice}"]`);
    if (view === choice) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

const view = query.get('view');
selectView(['release', 'creator', 'cut'].includes(view) ? view : 'campaign');
const linkedTx = query.get('tx')?.toLowerCase();
if (hashIsValid(linkedTx)) byId('release-form').elements.tx.value = linkedTx;
byId('buyer-token-field').hidden = !DEFAULT_DEPLOYMENT.buyerAuthority;
byId('fund-form').elements.buyerTokenId.required = DEFAULT_DEPLOYMENT.buyerAuthority;
byId('publish-offer').disabled = !purchasesAvailable;
byId('offer-availability').hidden = purchasesAvailable;

function contractLabel({ contract }) { return `${contract.index}/${contract.subindex}`; }

function selectDeployment(id) {
  const deployment = TRUSTED_DEPLOYMENTS.find((pin) => pin.id === id);
  if (!deployment) throw new Error('Choose a trusted Cleared testnet contract.');
  return deployment;
}

function buyerFor(deployment) {
  return deployment === DEFAULT_DEPLOYMENT ? buyer : createBuyerActions(undefined, deployment);
}

for (const form of ['mandate-form', 'withdraw-offer-form']) {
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

function formatCcd(amount) {
  const amountMicro = BigInt(amount);
  const remainder = (amountMicro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${amountMicro / 1_000_000n}${remainder ? `.${remainder}` : ''} test CCD`;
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

async function withWalletAction(group, { description, subject }, execute) {
  let record;
  const beforeApproval = async (intent) => {
    const key = await approvalKey(intent, subject ?? intent.targetId ?? intent.parameter);
    const reserve = () => {
      try { record = journal().reserve({ key, group, intent, description }); }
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
  try { signed = await execute(beforeApproval); }
  catch (error) {
    if (!record) throw error;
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
  showRecoveries(group);
  return resume(group, record);
}

async function allowTerminalRetry(record, rejectedTxHash) {
  const update = () => journal().allowTerminalRetry(record, rejectedTxHash);
  return navigator.locks ? navigator.locks.request(record.key, update) : update();
}

async function existingEvidence(input, tx, mode = 'release') {
  validateMedia(input.file);
  if (input.authorization && tx) throw new Error('Choose either a purchase transaction or a rights evidence file.');
  const evidence = await parseEvidenceAttachment(input.authorization);
  return verifyEvidence({ ...input, tx, evidence }, { mode });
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
  states.campaign = null;
  states.covered = null;
  byId('offer-list').hidden = true;
  byId('fund-controls').hidden = true;
  byId('covered-actions').hidden = true;
  byId('decision-summary').textContent = 'Check the brief to see which offer matches the file, location, dates and budget.';
}

byId('campaign-form').addEventListener('input', () => {
  states.campaignRevision += 1;
  clearCampaign();
  setNotice('campaign-status');
});

handleForm('campaign-form', 'campaign-status', async (form) => {
  clearCampaign();
  const revision = states.campaignRevision;
  const input = values(form);
  validateMedia(input.file);
  let covered;
  let scopeChanged = false;
  try {
    covered = await existingEvidence(input, input.existingTx);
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
  const brief = await validateBrief({ ...input, assetHash: await sha256Hex(await input.file.arrayBuffer()) });
  const offerIds = parseOfferIds(input.offerIds);
  const plan = await buyer.plan(brief, { offerIds });
  if (revision !== states.campaignRevision) return;
  listOffers(plan);
  if (!plan.selected) {
    byId('decision-summary').textContent = 'No active offer matches the exact brief and cap.';
    setNotice('campaign-status', 'Ask the creator for a matching offer before authorizing payment.', true);
    return;
  }
  states.campaign = { brief, plan, offerIds };
  const quote = `Offer ${plan.selected.id} currently matches at ${formatCcd(plan.selected.price)}. The mandate authorizes one exact-scope offer up to ${formatCcd(brief.capMicroCcd)}. Network fees are separate.`;
  byId('decision-summary').textContent = scopeChanged ? `The previous evidence does not cover the changed brief. ${quote}` : quote;
  byId('fund-controls').hidden = !purchasesAvailable;
  setNotice('campaign-status', purchasesAvailable ? '' : 'Offer comparison is available. Funding opens on the updated testnet deployment.');
});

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

handleForm('fund-form', 'campaign-status', async (form) => {
  if (!purchasesAvailable) throw new Error('Funding requires the updated testnet deployment.');
  const current = states.campaign;
  if (!current) throw new Error('Check the current campaign and offers first.');
  const { brief, plan, offerIds } = current;
  const useWallet = await getWallet();
  if (states.campaign !== current) throw new Error('The brief changed while the wallet was opening. Check it again.');
  const expiry = Math.min(Date.now() + hours, Number(plan.selected.expiry), Number(brief.runEnd));
  const outcome = await withWalletAction('campaign', { description: 'Fund mandate', subject: purchaseScope(brief) },
    (beforeApproval) => buyer.fundMandate({ ...useWallet, ...values(form), brief, plan, redeemBy: expiry,
      beforeApproval: (intent) => {
        if (states.campaign !== current) throw new Error('The brief changed. Check the current offers before approving.');
        return beforeApproval(intent);
      },
    }));
  if (outcome?.status === 'finalized') {
    if (states.mandate?.id === outcome.id && states.mandate.deployment === DEFAULT_DEPLOYMENT.id &&
        states.campaign === current && offerIds) {
      mandateOfferField.value = offerIds.join(', ');
    }
    setNotice('campaign-status', `Mandate ${outcome.id} confirmed under Rights decision.`);
  } else setNotice('campaign-status', 'Review the approval status under Rights decision.');
});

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
}

async function showMandate(id, deployment) {
  clearMandate();
  const fields = byId('mandate-form').elements;
  fields.deployment.value = deployment.id;
  fields.mandateId.value = id;
  const revision = states.mandateRevision;
  const { block, blockTimeMs } = await readSnapshot({ deployment: deployment.id });
  const mandate = await readMandate(id, { block, deployment: deployment.id });
  if (revision !== states.mandateRevision) return;
  if (!mandate) throw new Error('This contract has no finalized mandate with that ID.');
  states.mandate = mandate;
  const isOpen = mandate.redeemedOffer === null && !mandate.refunded;
  const expired = blockTimeMs >= Number(mandate.redeemBy);
  const canRedeem = isOpen && !expired && purchasesAvailable && deployment === PURCHASE_DEPLOYMENT;
  details('mandate-details', [
    ['Mandate', mandate.id], ['Testnet contract', contractLabel(deployment)], ['Agency', mandate.principal], ['Delegate', mandate.agent],
    ...(mandate.buyerTokenId == null ? [] : [['Registered buyer agent', mandate.buyerTokenId], ['Buyer wallet nonce', mandate.buyerWalletNonce]]),
    ['Escrow cap', formatCcd(mandate.maxPrice)],
    ['State', mandate.refunded ? 'Refunded' : mandate.redeemedOffer !== null ? `Redeemed · offer ${mandate.redeemedOffer}` : expired ? 'Expired' : 'Open'],
  ]);
  byId('redeem-button').hidden = !canRedeem;
  byId('mandate-offer-field').hidden = !canRedeem;
  byId('cancel-button').hidden = !isOpen || !deployment.buyerAuthority;
  byId('refund-button').hidden = !isOpen || !expired || deployment.buyerAuthority;
  byId('delegate-handoff').hidden = !canRedeem;
  byId('mandate-controls').hidden = false;
  setNotice('mandate-status');
}

byId('mandate-form').addEventListener('input', clearMandate);
handleForm('mandate-form', 'mandate-status', (form) => {
  const { mandateId, deployment } = values(form);
  return showMandate(mandateId, selectDeployment(deployment));
});

const copyDelegate = byId('copy-delegate-command');
copyDelegate.addEventListener('click', action(copyDelegate, 'mandate-status', async () => {
  if (!states.mandate || byId('delegate-handoff').hidden) throw new Error('Look up an open mandate first.');
  const offerArguments = (redemptionOfferIds() ?? []).map((id) => ` --offer-id ${id}`).join('');
  const command = `node scripts/exercise-mandate.mjs --mandate ${states.mandate.id}${offerArguments}`;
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
    if (kind === 'redeem' && (!purchasesAvailable || deployment !== PURCHASE_DEPLOYMENT)) {
      throw new Error('Redemption requires a mandate on the updated testnet deployment.');
    }
    const offerText = mandateOfferField.value;
    const offerIds = kind === 'redeem' ? redemptionOfferIds() : undefined;
    const checkSelection = () => {
      if (states.mandate !== mandate || (kind === 'redeem' && mandateOfferField.value !== offerText)) {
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
  validateMedia(input.file);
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

const signExisting = byId('sign-existing');
signExisting.addEventListener('click', action(signExisting, 'creator-status', async () => {
  const input = values(byId('creator-form'));
  validateMedia(input.file);
  const { wallet, account } = await getWallet();
  const terms = await prepareExistingRights({ ...input, creator: account, agreementRef: byId('creator-agreement').value });
  const evidence = await signExistingRights({ wallet, terms });
  download(new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }), 'cleared-existing-rights.json');
  setNotice('creator-status', 'Approval signed. Send the JSON and original MP4 to the brand.');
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
    button.textContent = 'Check outcome';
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

async function resume(group, record) {
  const notice = recoveryNotice(group);
  const deploymentId = record.intent?.deployment ?? record.deployment;
  const deployment = selectDeployment(deploymentId);
  const readBuyer = buyerFor(deployment);
  const kind = record.intent?.kind ?? record.kind;
  const outcome = record.intent
    ? await readBuyer.recoverApproval({ intent: record.intent, txHash: record.txHash, repeated: record.repeated })
    : kind === 'offer' || kind === 'mandate'
      ? await readBuyer.recoverCreation({ txHash: record.txHash, kind })
      : await readBuyer.checkTransaction({ txHash: record.txHash, entrypoint: kind });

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
    details('creator-details', [['Offer ID', outcome.id], ['Status', 'Finalized']]);
  } else if (kind === 'mandate') {
    if (deployment === DEFAULT_DEPLOYMENT) byId('fund-controls').hidden = true;
    await showMandate(outcome.id, deployment);
  } else if (states.mandate?.deployment === deploymentId && states.mandate.id === record.intent?.targetId) {
    await showMandate(record.intent.targetId, deployment);
  }
  const message = deployment === DEFAULT_DEPLOYMENT ? 'Finalized on Concordium testnet.' : 'Finalized on an earlier Cleared deployment.';
  showTransactionResult(notice, message, txHash, kind === 'redeem');
  return outcome;
}

function refreshRecoveries() { for (const group of ['campaign', 'creator']) showRecoveries(group); }
refreshRecoveries();
window.addEventListener('storage', refreshRecoveries);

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
