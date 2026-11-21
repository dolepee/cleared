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
let state = { status: 'empty' };
let busy = false;
let filesChanged = false;
let reviewedId;
let bindingFile;

function units(value) {
  if (value == null || !/^\d+$/.test(String(value))) return '';
  const amount = BigInt(value);
  const whole = amount / 1_000_000n;
  const decimals = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return String(whole) + (decimals ? '.' + decimals : '') + ' test CCD';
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

function purchaseDetail({ offerId, tx, paidMicroCcd }) {
  const detail = document.createDocumentFragment();
  detail.append(['Offer #' + String(offerId), units(paidMicroCcd)].filter(Boolean).join(' · '));
  if (typeof tx === 'string' && /^[a-f\d]{64}$/i.test(tx)) {
    const explorer = document.createElement('a');
    explorer.href = 'https://ccdexplorer.io/testnet/transaction/' + tx;
    explorer.target = '_blank';
    explorer.rel = 'noopener noreferrer';
    explorer.textContent = 'View offer #' + String(offerId) + ' transaction on CCDExplorer';
    detail.append(document.createElement('br'), explorer);
  }
  return detail;
}

function roleLabel(role) {
  if (role === 'video') return 'Picture';
  if (role === 'audio') return 'Soundtrack';
  return String(role);
}

function updateControls() {
  const requestInProgress = busy || state.status === 'running' || state.status === 'reviewing';
  bindingRequest.disabled = !token || requestInProgress;
  named('binding-sign').disabled = !token || requestInProgress || !bindingFile;
  named('refresh').disabled = !token || busy;
  named('review').disabled = !token || requestInProgress;
  fileInputs.forEach((input) => { input.disabled = !token || requestInProgress; });
  const ready = token && state.status === 'ready' && reviewedId && reviewedId === state.reviewId && !filesChanged;
  executeForm.hidden = !ready;
  feeCap.disabled = !ready || busy;
  named('execute').disabled = !ready || busy;
  download.hidden = state.handoff !== true || filesChanged;
  download.disabled = !token || busy || download.hidden;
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
  if (!token || busy) return;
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
  if (!token || busy || !bindingFile) return;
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

if (token) void refresh();
else stateStatus.textContent = 'Open the private agency operator link printed in your terminal.';
