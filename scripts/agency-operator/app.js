const tokenStorageKey = 'cleared-agency-operator-token';
const fragment = location.hash.slice(1);
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
let token = fragment;
try {
  if (fragment) sessionStorage.setItem(tokenStorageKey, fragment);
  else token = sessionStorage.getItem(tokenStorageKey) ?? '';
} catch {
  // The initial private link still works when session storage is unavailable.
}

const named = (id) => document.getElementById(id);
const bindingRequest = named('binding-request');
const bindingStatus = named('binding-status');
const reviewForm = named('review-form');
const executeForm = named('execute-form');
const feeCap = named('fee-cap');
const stateStatus = named('state-status');
const stateDetail = named('state-detail');
const requestError = named('request-error');
const download = named('download');
const fileInputs = ['order', 'video', 'audio'].map(named);
const renewalForm = named('renewal-form');
const renewalArm = named('renewal-arm');
const renewalDisarm = named('renewal-disarm');
const renewalStatus = named('renewal-status');
const renewalError = named('renewal-error');
const statuses = {
  empty: 'Choose a work order and both source files.',
  reviewing: 'Reviewing the work order and checking testnet.',
  ready: 'Ready for approval.',
  running: 'Settlement in progress.',
  covered: 'The revised cut has verified rights for this placement.',
  'funding-required': 'Agency funding is required.',
  'awaiting-settlement': 'Waiting for testnet settlement. Refresh status or review the same files before taking another action.',
  blocked: 'This work order is blocked.',
};
const renewalStatuses = {
  empty: 'Choose the funded renewal order and the exact MP4.',
  reviewing: 'Checking the files, brand release and Testnet mandate.',
  ready: 'Review the exact placement, schedule and fee before arming.',
  scheduled: 'The renewal is armed. Keep the local operator running.',
  running: 'The delegate is processing the scheduled renewal.',
  signing: 'The delegate is signing the renewal. Cleared will track the transaction.',
  disarmed: 'Renewal disarmed. The mandate remains funded.',
  'awaiting-settlement': 'Checking the submitted payment on Concordium Testnet.',
  finalized: 'The Testnet renewal payment is finalized.',
  blocked: 'The scheduled renewal is blocked.',
};
const brandStatuses = {
  pending: 'Waiting for the publisher to apply the grant',
  applied: 'Grant applied to this release',
  expired: 'Original release expired before the grant was applied',
  unavailable: 'Publisher status temporarily unavailable',
  conflict: 'The publisher reports conflicting evidence',
};
const brandPhases = { scheduled: 'Scheduled', baseline: 'Original window active', extension: 'Extension active', expired: 'Expired' };
let state = { status: 'empty' };
let busy = false;
let filesChanged = false;
let reviewedId;
let bindingFile;
let renewal;
let renewalReviewId;
let renewalEdited = false;
let renewalBusy = false;
let renewalReader;
let renewalPoll;
let renewalReviewUntil = 0;
let renewalReviewTimer;
let renewalRowsKey;

function units(value) {
  if (value == null || !/^\d+$/.test(String(value))) return '';
  const amount = BigInt(value);
  const whole = amount / 1_000_000n;
  const decimals = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return String(whole) + (decimals ? '.' + decimals : '') + ' test CCD';
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  let seconds = Math.floor(ms / 1000);
  const parts = [];
  for (const [size, unit] of [[86400, 'd'], [3600, 'hr'], [60, 'min'], [1, 'sec']]) {
    const count = Math.floor(seconds / size);
    if (count) parts.push(`${count} ${unit}`);
    seconds %= size;
  }
  return parts.join(' ') || '0 sec';
}

function renderRows(id, rows) {
  const list = named(id);
  list.replaceChildren();
  for (const [label, detail] of rows) {
    if (detail == null || detail === '') continue;
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const value = document.createElement('dd');
    term.textContent = label;
    if (typeof detail === 'object') value.append(detail);
    else value.textContent = String(detail);
    row.append(term, value);
    list.append(row);
  }
  list.hidden = !list.childElementCount;
}

function externalLink(href, text) {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = text;
  return link;
}

function explorerLink(tx, text) {
  if (typeof tx !== 'string' || !/^[a-f\d]{64}$/i.test(tx)) return undefined;
  return externalLink('https://ccdexplorer.io/testnet/transaction/' + tx, text);
}

function purchaseDetail({ offerId, tx, paidMicroCcd }) {
  const detail = document.createDocumentFragment();
  detail.append(['Offer #' + String(offerId), units(paidMicroCcd)].filter(Boolean).join(' · '));
  const explorer = explorerLink(tx, 'View offer #' + String(offerId) + ' transaction on CCDExplorer');
  if (explorer) detail.append(document.createElement('br'), explorer);
  return detail;
}

function roleLabel(role) {
  if (role === 'video') return 'Picture';
  if (role === 'audio') return 'Soundtrack';
  return String(role);
}

function updateControls() {
  const requestInProgress = busy || renewalBusy || state.status === 'running' || state.status === 'reviewing';
  bindingRequest.disabled = !token || requestInProgress;
  named('binding-sign').disabled = !token || requestInProgress || !bindingFile;
  named('refresh').disabled = !token || busy || renewalBusy;
  named('review').disabled = !token || requestInProgress;
  fileInputs.forEach((input) => { input.disabled = !token || requestInProgress; });
  const ready = token && state.status === 'ready' && reviewedId && reviewedId === state.reviewId && !filesChanged;
  executeForm.hidden = !ready;
  feeCap.disabled = !ready || busy || renewalBusy;
  named('execute').disabled = !ready || busy || renewalBusy;
  download.hidden = state.handoff !== true || filesChanged;
  download.disabled = !token || busy || renewalBusy || download.hidden;
  updateRenewalControls();
}

function showError(error) {
  const message = error ? [error.message, error.code].filter(Boolean).join(' · ') : '';
  requestError.textContent = message;
  requestError.hidden = !message;
}

function showFeeError(message) {
  named('fee-error').textContent = message;
  if (message) feeCap.setAttribute('aria-invalid', 'true');
  else feeCap.removeAttribute('aria-invalid');
}

function render(next) {
  if (state.reviewId !== next.reviewId) {
    feeCap.value = '';
    showFeeError('');
  }
  state = next;
  if (filesChanged) stateStatus.textContent = 'Review the selected files to refresh the settlement plan.';
  else if (state.status === 'ready' && (!reviewedId || reviewedId !== state.reviewId)) {
    stateStatus.textContent = 'Select the same work order and source files, then review them in this tab before settlement.';
  } else {
    stateStatus.textContent = Object.hasOwn(statuses, state.status) ? statuses[state.status] : 'Check the operator status.';
  }
  stateDetail.textContent = [state.message, state.code].filter(Boolean).join(' · ');
  const placement = state.placement ?? {};
  renderRows('context', [
    ['Agency account', state.agency],
    ['Delegated signer', state.delegate],
    ['Licensee', placement.licensee],
    ['Channel', placement.channel],
    ['Territory', placement.territory],
    ['Start (UTC)', placement.start],
    ['End, exclusive (UTC)', placement.endExclusive],
  ]);
  named('digest').textContent = state.outputSha256 ?? '';
  named('digest-row').hidden = !state.outputSha256;
  renderRows('costs', [
    ['Creator rights total', units(state.totalMicroCcd)],
    ['Creator rights still to pay', units(state.remainingMicroCcd)],
    ['Estimated network fees', units(state.quotedFeeMicroCcd)],
    ['Operator fee ceiling', units(state.maxFeeMicroCcd)],
  ]);
  renderRows('mandates', (state.mandates ?? []).map(({ id, offerId, roles, capMicroCcd, quotedFeeMicroCcd, redeemBy }) => [
    'Mandate #' + String(id),
    [
      (roles ?? []).map(roleLabel).join(', '),
      'Offer #' + String(offerId),
      units(capMicroCcd) && units(capMicroCcd) + ' escrow cap',
      units(quotedFeeMicroCcd) && units(quotedFeeMicroCcd) + ' estimated fee',
      redeemBy && 'Redeem by ' + redeemBy,
    ].filter(Boolean).join(' · '),
  ]));
  renderRows('purchases', (state.purchases ?? []).map((purchase) => [
    roleLabel(purchase.role) + ' purchase',
    purchaseDetail(purchase),
  ]));
  named('pending').textContent = state.pendingTx ?? '';
  named('pending-row').hidden = !state.pendingTx;
  updateControls();
}

async function request(path, options = {}) {
  const response = await fetch('/agent/' + path, {
    ...options,
    headers: { ...options.headers, 'x-cleared-operator-token': token },
    cache: 'no-store',
  });
  if (response.ok) return response;
  const reason = await response.json().catch(() => ({}));
  throw Object.assign(new Error(reason.message ?? 'The local operator could not complete this request.'), { code: reason.code });
}

function releaseStatusLink(value) {
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (url.origin !== 'https://cleared-brand-reconcile-test-auto.qdworld001.workers.dev' || url.href !== value ||
      url.username || url.password || url.search || url.hash || !/^\/campaigns\/[a-z0-9-]{3,48}\/status$/.test(url.pathname)) return undefined;
  return externalLink(url.href, 'Check brand release status');
}

function renewalIsActive() {
  return ['reviewing', 'scheduled', 'running', 'signing', 'awaiting-settlement'].includes(renewal?.status) ||
    (renewal?.status === 'finalized' && Boolean(renewal.releaseStatusUrl) &&
      !['applied', 'expired', 'conflict'].includes(renewal.brandStatus));
}

function canArmRenewal() {
  return Boolean(token && !busy && !renewalBusy && !renewalReader && !renewalEdited && renewal?.status === 'ready' &&
    renewalReviewId && renewalReviewId === renewal.reviewId && Date.now() < renewalReviewUntil);
}

function updateRenewalControls() {
  const editable = Boolean(token && renewal && !busy && !renewalBusy && !renewalReader && !renewalIsActive());
  for (const field of renewalForm.elements) field.disabled = !editable;
  named('renewal-refresh').disabled = !token || renewalBusy || Boolean(renewalReader);
  named('renewal-approval').hidden = renewal?.status !== 'ready' || !renewalReviewId || renewalEdited;
  renewalArm.disabled = !canArmRenewal();
  const mayDisarm = ['scheduled', 'running'].includes(renewal?.status) &&
    typeof renewal.id === 'string' && Boolean(renewal.id) && !renewal.txHash;
  named('renewal-disarm-controls').hidden = !mayDisarm;
  renewalDisarm.disabled = !token || renewalBusy || !mayDisarm;
}

function showRenewalError(error) {
  const message = error ? [error.message, error.code].filter(Boolean).join(' · ') : '';
  if (renewalError.textContent !== message) renewalError.textContent = message;
  renewalError.hidden = !message;
}

function clearRenewalReview() {
  clearTimeout(renewalReviewTimer);
  renewalReviewId = undefined;
  renewalReviewUntil = 0;
}

function renderRenewal(next) {
  renewal = next;
  if (next.status !== 'ready' || next.reviewId !== renewalReviewId) clearRenewalReview();
  const ready = next.status === 'ready';
  const missedCutoff = next.status === 'finalized' && next.brandStatus === 'expired';
  const message = missedCutoff ? 'Payment finalized. The brand release missed cutoff.'
    : ready && !renewalReviewId ? 'Review the files in this tab before arming the renewal.'
    : Object.hasOwn(renewalStatuses, next.status) ? renewalStatuses[next.status] : 'Check the renewal status.';
  if (renewalStatus.textContent !== message) renewalStatus.textContent = message;
  named('renewal-detail').textContent = missedCutoff
    ? 'Use the existing payment reference to review the release with the brand before authorizing more spend.'
    : [next.message, next.code].filter(Boolean).join(' · ');
  const hideRows = ready && renewalEdited;
  const rowsKey = JSON.stringify([next, hideRows]);
  if (renewalRowsKey !== rowsKey) {
    renewalRowsKey = rowsKey;
    renderRenewalRows(next, hideRows);
  }
  updateRenewalControls();
}

function renderRenewalRows(next, hideRows) {
  const placement = next.placement ?? {};
  const offer = next.offerId == null ? undefined : 'Offer #' + String(next.offerId);
  const tx = explorerLink(next.txHash, 'View renewal payment on CCDExplorer');
  renderRows('renewal-details', hideRows ? [] : [
    ['Mandate', next.mandateId],
    [next.status === 'finalized' ? 'Purchased offer' : 'Currently eligible offer', offer],
    ['Licensee', placement.licensee],
    ['Channel', placement.channel],
    ['Territory', placement.territory],
    ['Start (UTC)', placement.start],
    ['End, exclusive (UTC)', placement.endExclusive],
    [next.status === 'ready' && next.suggestedTime ? 'Suggested start (UTC)' : 'Scheduled start (UTC)', next.scheduleAt],
    ['Signing deadline (UTC)', next.latestStart],
    ['Time for preflight checks', duration(next.preflightWindowMs)],
    ['Time reserved for settlement and brand application', duration(next.settlementWindowMs)],
    ['Mandate licence cap', units(next.capMicroCcd)],
    ['Actual licence payment', units(next.paidMicroCcd)],
    ['Estimated network fee', units(next.quotedFeeMicroCcd)],
    ['Approved fee limit', units(next.maxFeeMicroCcd)],
    ['Actual network fee', units(next.feeMicroCcd)],
    ['Payment transaction', tx],
    ['Transaction hash', tx ? next.txHash : undefined],
    ['Grant check', next.releaseVerified === true ? 'Verified' : next.releaseVerified === false ? 'Verification incomplete' : undefined],
    ['Brand publisher', Object.hasOwn(brandStatuses, next.brandStatus) ? brandStatuses[next.brandStatus] : undefined],
    ['Release window', Object.hasOwn(brandPhases, next.brandPhase) ? brandPhases[next.brandPhase] : undefined],
    ['Release status link', releaseStatusLink(next.releaseStatusUrl)],
  ]);
}

function scheduleRenewalPoll() {
  clearTimeout(renewalPoll);
  if (token && !renewalBusy && renewalIsActive()) renewalPoll = setTimeout(() => { void refreshRenewal(false); }, 5000);
}

async function refreshRenewal(reportError = true) {
  if (!token || renewalBusy || renewalReader) return;
  clearTimeout(renewalPoll);
  const reader = new AbortController();
  renewalReader = reader;
  updateRenewalControls();
  try {
    const response = await request('renewal/status', { redirect: 'error', signal: reader.signal });
    const next = await response.json();
    if (reader.signal.aborted) return;
    if (reportError) showRenewalError();
    renderRenewal(next);
  } catch (error) {
    if (!reader.signal.aborted) {
      if (!renewal) renewalStatus.textContent = 'Renewal status is unavailable.';
      if (reportError) showRenewalError(error);
    }
  } finally {
    if (renewalReader === reader) {
      renewalReader = undefined;
      updateRenewalControls();
      scheduleRenewalPoll();
    }
  }
}

async function writeRenewal(path, options, message) {
  renewalBusy = true;
  clearTimeout(renewalPoll);
  renewalReader?.abort();
  renewalReader = undefined;
  showRenewalError();
  renewalStatus.textContent = message;
  updateControls();
  let started = false;
  try {
    const response = await request(path, { method: 'POST', redirect: 'error', ...options });
    const next = await response.json();
    if (path === 'renewal/review' && next.status === 'ready') {
      renewalReviewId = next.reviewId;
      renewalReviewUntil = Date.parse(next.reviewExpiresAt);
      renewalReviewTimer = setTimeout(() => {
        clearRenewalReview();
        renewalEdited = true;
        renderRenewal(renewal);
        showRenewalError(new Error('This review expired. Review the renewal again before arming.'));
      }, Math.max(0, renewalReviewUntil - Date.now()));
    }
    renewalEdited = false;
    renderRenewal(next);
    started = true;
  } catch (error) {
    if (renewal) renderRenewal(renewal);
    if (path === 'renewal/review' && ['RENEWAL_TIME_PASSED', 'RENEWAL_PREFLIGHT_WINDOW_TOO_SHORT'].includes(error.code)
        && named('renewal-schedule').value) named('renewal-schedule').setAttribute('aria-invalid', 'true');
    showRenewalError(error);
  } finally {
    renewalBusy = false;
    updateControls();
    if (started) scheduleRenewalPoll();
    else void refreshRenewal(false);
  }
  return started;
}

renewalForm.addEventListener('input', () => {
  named('renewal-schedule').removeAttribute('aria-invalid');
  if (!renewalReviewId) return;
  clearRenewalReview();
  renewalEdited = true;
  renderRenewal(renewal);
});

renewalForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (named('renewal-review').disabled || renewalBusy || busy) return;
  const body = new FormData(renewalForm);
  if (!body.get('brandRequest')?.size) body.delete('brandRequest');
  if (!body.get('mandate')) body.delete('mandate');
  const schedule = named('renewal-schedule');
  if (schedule.value) {
    const time = new Date(schedule.value + 'Z');
    if (!Number.isFinite(time.getTime())) {
      schedule.setAttribute('aria-invalid', 'true');
      showRenewalError(new Error('Enter a valid UTC date and time.'));
      schedule.focus();
      return;
    }
    body.set('scheduleAt', time.toISOString());
  } else body.delete('scheduleAt');
  schedule.removeAttribute('aria-invalid');
  clearRenewalReview();
  await writeRenewal('renewal/review', { body }, 'Reviewing the renewal…');
  if (canArmRenewal()) renewalArm.focus();
});

renewalArm.addEventListener('click', async () => {
  if (!canArmRenewal()) return;
  const reviewId = renewalReviewId;
  clearRenewalReview();
  await writeRenewal('renewal/arm', { headers: { 'x-cleared-review': reviewId } }, 'Arming the reviewed renewal…');
});

renewalDisarm.addEventListener('click', async () => {
  if (renewalDisarm.disabled) return;
  const body = JSON.stringify({ id: renewal.id });
  const headers = { 'Content-Type': 'application/json' };
  if (await writeRenewal('renewal/disarm', { body, headers }, 'Disarming the scheduled renewal…') && renewal?.status === 'disarmed') {
    named('renewal-refresh').focus();
  }
});

named('renewal-refresh').addEventListener('click', () => { void refreshRenewal(); });

function downloadFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function run(message, work) {
  if (!token || busy || renewalBusy) return;
  busy = true;
  showError();
  stateStatus.textContent = message;
  updateControls();
  try {
    await work();
  } catch (error) {
    render(state);
    showError(error);
  } finally {
    busy = false;
    updateControls();
  }
}

function refresh() {
  return run('Checking operator status…', async () => {
    const response = await request('status');
    render(await response.json());
  });
}

bindingRequest.addEventListener('change', async () => {
  const file = bindingRequest.files[0];
  bindingFile = undefined;
  renderRows('binding-details', []);
  bindingRequest.removeAttribute('aria-invalid');
  bindingStatus.textContent = 'Choose a binding request to review.';
  updateControls();
  if (!file) return;
  try {
    if (!file.size || file.size > 4096) throw new Error();
    const { format, owner, delegate, tokenId, nonce, deadline } = JSON.parse(await file.text());
    if (bindingRequest.files[0] !== file) return;
    if (format !== 'cleared.registry-binding-request/1' || !Number.isFinite(+new Date(deadline)) ||
      ![owner, delegate, tokenId, nonce].every((value) => typeof value === 'string' && value.length <= 64)) throw new Error();
    renderRows('binding-details', [
      ['Agency account', owner], ['Delegate wallet', delegate], ['Agent ID', tokenId], ['Wallet nonce', nonce],
      ['Expires (UTC)', new Date(deadline).toISOString()],
    ]);
    bindingFile = file;
    bindingStatus.textContent = 'Confirm the agency, delegate and agent ID. Signing checks the registry and only creates the proof file.';
  } catch {
    if (bindingRequest.files[0] !== file) return;
    bindingRequest.setAttribute('aria-invalid', 'true');
    bindingStatus.textContent = 'Choose the request JSON exported from the owner’s wallet workspace (up to 4 KiB).';
  }
  updateControls();
});

named('binding-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!token || busy || renewalBusy || !bindingFile) return;
  busy = true;
  bindingStatus.textContent = 'Checking the registry and delegate credential…';
  updateControls();
  try {
    const response = await request('binding-proof', {
      method: 'POST', body: bindingFile, headers: { 'Content-Type': 'application/json' },
    });
    downloadFile(await response.blob(), 'cleared-binding-proof.json');
    bindingStatus.textContent = 'Binding proof downloaded. The owner can import it into their wallet workspace before the request expires.';
  } catch (error) {
    bindingStatus.textContent = error.message;
  } finally {
    busy = false;
    updateControls();
  }
});

reviewForm.addEventListener('change', () => {
  filesChanged = true;
  reviewedId = undefined;
  feeCap.value = '';
  showFeeError('');
  showError();
  stateStatus.textContent = 'Review the selected files to refresh the settlement plan.';
  stateDetail.textContent = '';
  updateControls();
});

reviewForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const body = new FormData(reviewForm);
  filesChanged = true;
  reviewedId = undefined;
  void run('Reviewing the work order and checking testnet…', async () => {
    const response = await request('review', { method: 'POST', body });
    const next = await response.json();
    filesChanged = false;
    reviewedId = next.status === 'ready' ? next.reviewId : undefined;
    render(next);
  });
});

feeCap.addEventListener('input', () => showFeeError(''));
executeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (executeForm.hidden || busy) return;
  const fee = feeCap.value.trim();
  const amount = /^(\d{1,20})(?:\.(\d{1,6}))?$/.exec(fee);
  if (!amount || !/[1-9]/.test(fee)) {
    showFeeError('Enter a positive test CCD amount with up to six decimal places.');
    feeCap.focus();
    return;
  }
  const approvedFee = BigInt(amount[1]) * 1_000_000n + BigInt((amount[2] ?? '').padEnd(6, '0'));
  if (approvedFee > 18_446_744_073_709_551_615n) {
    showFeeError('This limit exceeds the largest CCD amount.');
    feeCap.focus();
    return;
  }
  if (state.quotedFeeMicroCcd != null && approvedFee < BigInt(state.quotedFeeMicroCcd)) {
    showFeeError('Enter at least the current network fee estimate of ' + units(state.quotedFeeMicroCcd) + '.');
    feeCap.focus();
    return;
  }
  if (state.maxFeeMicroCcd != null && approvedFee > BigInt(state.maxFeeMicroCcd)) {
    showFeeError('Enter no more than the operator fee ceiling of ' + units(state.maxFeeMicroCcd) + '.');
    feeCap.focus();
    return;
  }
  const reviewId = state.reviewId;
  feeCap.value = '';
  reviewedId = undefined;
  void run('Executing the approved plan…', async () => {
    const response = await request('execute', {
      method: 'POST',
      headers: { 'x-cleared-review': reviewId, 'x-cleared-max-fee': fee },
    });
    render(await response.json());
  });
});

named('refresh').addEventListener('click', refresh);
download.addEventListener('click', () => {
  if (download.hidden) return;
  void run('Preparing the verified handoff…', async () => {
    const response = await request('handoff');
    downloadFile(await response.blob(), 'cleared-cut-and-receipt.zip');
    render(state);
  });
});

if (token) {
  void refresh();
  void refreshRenewal();
} else {
  const message = 'Open the private agency operator link printed in your terminal.';
  stateStatus.textContent = message;
  renewalStatus.textContent = message;
}
