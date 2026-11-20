import { zipSync, strToU8 } from 'fflate';
import { createBuyerActions, connectWallet, sha256Hex, validateBrief } from './buyer.mjs';
import { readMandate } from './chain.mjs';
import { ACTIVE_DEPLOYMENT } from './deployments.mjs';
import { prepareExistingRights, signExistingRights } from './existing-rights.mjs';
import { verifyEvidence } from './release-evidence.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';

const buyer = createBuyerActions();
const byId = (id) => document.getElementById(id);
const hours = 3_600_000;
const query = new URLSearchParams(location.search);
const states = { campaign: null, covered: null, campaignRevision: 0, mandate: null, release: null, releaseRevision: 0, videoUrl: null, cut: null, cutRevision: 0 };
const volatilePending = new Map();
const explorer = (tx) => `https://ccdexplorer.io/testnet/transaction/${tx}`;
const hashIsValid = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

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
byId('buyer-token-field').hidden = !ACTIVE_DEPLOYMENT.buyerAuthority;
byId('fund-form').elements.buyerTokenId.required = ACTIVE_DEPLOYMENT.buyerAuthority;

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
  return Object.fromEntries(Array.from(new FormData(form), ([key, value]) =>
    [key, typeof value === 'string' ? value.trim().normalize('NFC') : value]));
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

async function packageFiles(file, record, recordName) {
  const media = new Uint8Array(await file.arrayBuffer());
  const zip = zipSync({ 'campaign.mp4': media, [recordName]: strToU8(JSON.stringify(record, null, 2)) }, { level: 0 });
  return new Blob([zip], { type: 'application/zip' });
}

function releaseRecord(result, input) {
  return { ...result, file: input.file, scope: {
    creator: input.creator, licensee: input.licensee, channel: input.channel,
    territory: input.territory, start: input.start, endExclusive: input.endExclusive,
  } };
}

function packageRelease(release) {
  const receipt = {
    format: 'cleared.release/1', network: 'concordium-testnet', evidence: release.evidence,
    assetHash: release.proof.assetHash, scope: release.scope,
    ...(release.authorization ? { authorization: release.authorization } : { purchaseTx: release.proof.tx }),
  };
  return packageFiles(release.file, receipt, 'cleared-rights.json');
}

function updateTransactionLink(id, hash) {
  const link = document.createElement('a');
  link.href = explorer(hash);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `View ${hash.slice(0, 12)}… on CCDExplorer`;
  byId(id).replaceChildren(link);
}

function pendingKey(group) { return `cleared.${ACTIVE_DEPLOYMENT.id}.pending.${group}`; }
function getPending(group) {
  if (volatilePending.has(group)) return volatilePending.get(group);
  try {
    const saved = JSON.parse(localStorage.getItem(pendingKey(group)));
    const allowed = group === 'creator' ? ['offer', 'revokeOffer'] : ['mandate', 'redeem', 'refund', 'cancel'];
    return hashIsValid(saved?.txHash) && allowed.includes(saved?.kind) ? saved : null;
  } catch {
    return null;
  }
}

function showPending(group, record) {
  byId(`${group}-recovery`).hidden = !record;
  if (record) {
    updateTransactionLink(`${group}-transaction`, record.txHash);
    byId(`resume-${group}`).hidden = false;
  }
}

function ensureStorage(group) {
  const key = `${pendingKey(group)}.available`;
  try {
    localStorage.setItem(key, 'true');
    localStorage.removeItem(key);
  } catch {
    throw new Error('Allow site storage before signing so Cleared can recover the transaction after a reload.');
  }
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

async function track(group, kind, signed) {
  const record = { kind, txHash: signed.txHash };
  try { localStorage.setItem(pendingKey(group), JSON.stringify(record)); }
  catch { volatilePending.set(group, record); }
  showPending(group, record);
  await resume(group);
}

async function withWalletAction(group, execute) {
  const run = async () => {
    const pending = getPending(group);
    if (pending) {
      showPending(group, pending);
      throw new Error('Check the submitted transaction before signing another one.');
    }
    ensureStorage(group);
    return execute();
  };
  return navigator.locks ? navigator.locks.request(pendingKey(group), run) : run();
}

async function evidenceFrom(input) {
  if (!(input instanceof File) || !input.size) return null;
  if (input.size > 262_144) throw new Error('Choose a signed approval JSON file up to 256 KB.');
  try { return JSON.parse(await input.text()); }
  catch { throw new Error('The signed approval file is not valid JSON.'); }
}

async function existingEvidence(input, tx) {
  validateMedia(input.file);
  const evidence = await evidenceFrom(input.authorization);
  return verifyEvidence({ ...input, tx, evidence });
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
  const plan = await buyer.plan(brief);
  if (revision !== states.campaignRevision) return;
  listOffers(plan);
  if (!plan.selected) {
    byId('decision-summary').textContent = 'No active offer matches the exact brief and cap.';
    setNotice('campaign-status', 'Ask the creator for a matching offer before authorizing payment.', true);
    return;
  }
  states.campaign = { brief, plan };
  const quote = `Offer ${plan.selected.id} matches at ${formatCcd(plan.selected.price)}. The wallet will show the separate network fee.`;
  byId('decision-summary').textContent = scopeChanged ? `The previous evidence does not cover the changed brief. ${quote}` : quote;
  byId('fund-controls').hidden = false;
  setNotice('campaign-status');
});

const coveredButton = byId('download-covered');
coveredButton.addEventListener('click', action(coveredButton, 'campaign-status', async () => {
  const release = states.covered;
  if (!release) throw new Error('Verify the existing rights first.');
  const zip = await packageRelease(release);
  if (states.covered !== release) throw new Error('The brief changed. Check it again before downloading.');
  download(zip, 'cleared-release.zip');
  setNotice('campaign-status', 'Release package created · 0 CCD in new licence payments.');
}));

handleForm('fund-form', 'campaign-status', (form) => withWalletAction('campaign', async () => {
  const current = states.campaign;
  if (!current) throw new Error('Check the current campaign and offers first.');
  const { brief, plan } = current;
  const useWallet = await getWallet();
  if (states.campaign !== current) throw new Error('The brief changed while the wallet was opening. Check it again.');
  const expiry = Math.min(Date.now() + hours, Number(plan.selected.expiry), Number(brief.runEnd));
  await track('campaign', 'mandate', await buyer.fundMandate({
    ...useWallet, ...values(form), brief, plan, redeemBy: expiry,
  }));
  setNotice('campaign-status', 'Wallet submitted the mandate. Its state appears under Rights decision.');
}));

async function showMandate(id) {
  const mandate = await readMandate(id);
  states.mandate = mandate;
  byId('mandate-controls').hidden = !mandate;
  byId('mandate-details').hidden = !mandate;
  if (!mandate) throw new Error('No mandate with this ID is finalized.');
  const isOpen = mandate.redeemedOffer === null && !mandate.refunded;
  const expired = Date.now() > Number(mandate.redeemBy);
  details('mandate-details', [
    ['Mandate', mandate.id], ['Agency', mandate.principal], ['Delegate', mandate.agent],
    ...(mandate.buyerTokenId == null ? [] : [['Registered buyer agent', mandate.buyerTokenId], ['Buyer wallet nonce', mandate.buyerWalletNonce]]),
    ['Escrow cap', formatCcd(mandate.maxPrice)],
    ['State', mandate.refunded ? 'Refunded' : mandate.redeemedOffer !== null ? `Redeemed · offer ${mandate.redeemedOffer}` : expired ? 'Expired' : 'Open'],
  ]);
  byId('redeem-button').hidden = !isOpen || expired;
  byId('cancel-button').hidden = !isOpen || !ACTIVE_DEPLOYMENT.buyerAuthority;
  byId('refund-button').hidden = !isOpen || !expired || ACTIVE_DEPLOYMENT.buyerAuthority;
  byId('mandate-form').elements.mandateId.value = mandate.id;
  setNotice('mandate-status');
}

handleForm('mandate-form', 'mandate-status', (form) => showMandate(values(form).mandateId));

for (const kind of ['redeem', 'refund', 'cancel']) {
  const button = byId(`${kind}-button`);
  button.addEventListener('click', action(button, 'mandate-status', () => withWalletAction('campaign', async () => {
    const mandate = states.mandate;
    if (!mandate) throw new Error('Look up the mandate first.');
    const useWallet = await getWallet(kind === 'redeem' ? mandate.agent : mandate.principal);
    await track('campaign', kind, await buyer[kind]({ ...useWallet, mandateId: mandate.id }));
  })));
}

handleForm('creator-form', 'creator-status', (form) => withWalletAction('creator', async () => {
  const input = values(form);
  validateMedia(input.file);
  const useWallet = await getWallet();
  const brief = await validateBrief({ ...input, creator: useWallet.account, assetHash: await sha256Hex(await input.file.arrayBuffer()) });
  await track('creator', 'offer', await buyer.publishOffer({
    ...useWallet, ...input, brief, expiry: Date.now() + Number(input.expiryHours) * hours,
  }));
}));

handleForm('withdraw-offer-form', 'creator-status', (form) => withWalletAction('creator', async () => {
  const { offerId } = values(form);
  const useWallet = await getWallet();
  await track('creator', 'revokeOffer', await buyer.revokeOffer({ ...useWallet, offerId }));
}));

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

async function resume(group) {
  const record = getPending(group);
  const notice = group === 'creator' ? 'creator-status' : 'mandate-status';
  if (!record) throw new Error('There is no submitted transaction to check.');
  const { txHash, kind } = record;
  const outcome = kind === 'offer' || kind === 'mandate'
    ? await buyer.recoverCreation({ txHash, kind })
    : await buyer.checkTransaction({ txHash, entrypoint: kind });
  if (outcome.status === 'pending') {
    setNotice(notice, 'Waiting for Concordium finality. Check again before signing anything else.');
    return;
  }
  if (getPending(group)?.txHash === txHash) {
    volatilePending.delete(group);
    try { localStorage.removeItem(pendingKey(group)); }
    catch { /* The submitted hash remains visible for manual recovery. */ }
  }
  if (outcome.status === 'rejected') {
    setNotice(notice, `Concordium rejected the transaction (${outcome.reason}). Review the transaction details before retrying.`, true);
    return;
  }
  if (kind === 'offer') {
    byId('creator-offer').hidden = false;
    details('creator-details', [['Offer ID', outcome.id], ['Status', 'Finalized']]);
  } else if (kind === 'mandate') {
    byId('fund-controls').hidden = true;
    await showMandate(outcome.id);
  } else if (kind === 'redeem') {
    byId('mandate-controls').hidden = true;
    const release = document.createElement('a');
    release.className = 'text-link';
    release.href = `/workspace/?view=release&tx=${txHash}`;
    release.textContent = 'Open the brand release check';
    byId(`${group}-transaction`).append(' · ', release);
  } else if (states.mandate) {
    await showMandate(states.mandate.id);
  }
  byId(`resume-${group}`).hidden = true;
  setNotice(notice, 'Finalized on Concordium testnet.');
}

for (const group of ['campaign', 'creator']) {
  const button = byId(`resume-${group}`);
  const notice = group === 'campaign' ? 'mandate-status' : 'creator-status';
  button.addEventListener('click', action(button, notice, () => resume(group)));
  showPending(group, getPending(group));
}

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

handleForm('release-form', 'release-status', async (form) => {
  clearRelease();
  const revision = states.releaseRevision;
  const input = values(form);
  const result = await existingEvidence(input, input.tx);
  if (revision !== states.releaseRevision) return;
  if (!result) throw new Error('Enter a purchase transaction or attach a signed approval file.');
  const { proof } = result;
  states.release = releaseRecord(result, input);
  details('release-details', [
    ['Evidence', result.evidence], ['Creator', input.creator], ['Licensee', input.licensee],
    ['Scope', `${input.channel} · ${input.territory}`], ['Run window', `${input.start} to ${input.endExclusive} (exclusive)`],
    ['Licence paid', proof.paidMicroCcd == null ? '0 test CCD · existing rights' : formatCcd(proof.paidMicroCcd)],
    ...(proof.buyerTokenId == null ? [] : [['Buyer agent', `CIS-8004 #${proof.buyerTokenId}`]]),
    ['MP4 fingerprint', proof.assetHash],
  ]);
  states.videoUrl = URL.createObjectURL(input.file);
  byId('release-video').src = states.videoUrl;
  const link = byId('release-explorer');
  link.hidden = !proof.tx;
  if (proof.tx) link.href = explorer(proof.tx);
  byId('release-result').hidden = false;
  byId('release-summary').textContent = 'Verified for the campaign you entered.';
  setNotice('release-status', 'The supplied MP4 and campaign match the verified rights.');
});

const packageButton = byId('download-release');
packageButton.addEventListener('click', action(packageButton, 'release-status', async () => {
  const release = states.release;
  if (!release) throw new Error('Verify the release first.');
  const zipped = await packageRelease(release);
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
  const zip = await packageFiles(cut.file, cut.recipe, 'cleared-assembly.json');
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
  await verifyCutRecipe({ ...input, recipe: await evidenceFrom(recipe) });
  if (revision !== assemblyRevision) return;
  setNotice('assembly-status', 'Rerunning the assembly reproduced the supplied revised MP4.');
});
