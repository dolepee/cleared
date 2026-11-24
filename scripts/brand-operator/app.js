const element = (id) => document.getElementById(id);
const token = location.hash.slice(1);
const operatorHeaders = { 'X-Cleared-Operator-Token': token };
const form = element('handoff');
const submit = element('publish');
const feedback = element('publish-status');
const video = element('cut');
const evidenceInput = element('finished-evidence');
const transactionInput = element('purchase-tx');
const policyExport = element('policy-export');
const downloadPolicy = element('download-policy');
const incompleteCodes = new Set([
  'MISSING_RELEASE_FILE', 'MISSING_RELEASE_EVIDENCE', 'MISSING_AGENT_CARD', 'NOT_FINALIZED',
  'CHAIN_UNAVAILABLE', 'OPERATOR_UNAVAILABLE', 'PUBLISH_IN_PROGRESS',
]);
const releaseOutcome = { scheduled: 'Scheduled', active: 'Released', expired: 'Expired' };
let policyVersion;
let evidenceKind;
let renewalPlan;
let scheduleRefresh;
let slotRequest = 0;

async function read(path, options) {
  const response = await fetch(path, options);
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(value.message || 'The release slot could not be reached.');
    error.code = value.code;
    throw error;
  }
  return value;
}

function showInputs(id, visible) {
  const fields = element(id);
  fields.hidden = !visible;
  fields.disabled = !visible;
}

async function loadPlacement() {
  const note = element('placement-note');
  submit.disabled = true;
  policyVersion = undefined;
  policyExport.hidden = true;
  if (!token) {
    note.textContent = 'Open the private operator link printed in your terminal.';
    return;
  }
  try {
    const policy = await read('./placement', { headers: operatorHeaders });
    const { placement, video: pictureTerms, audio: soundtrackTerms, version, mode, evidence, creator, renewal } = policy;
    const finished = mode === 'finished-file';
    const fields = Object.entries(placement);
    const expectedFields = finished ? [creator] : [...Object.values(pictureTerms), ...Object.values(soundtrackTerms)];
    if ([...Object.values(placement), ...expectedFields].some((value) => typeof value !== 'string' || !value.trim())) {
      throw new Error(finished
        ? 'Complete the placement and expected licensor in destination.json, then reload.'
        : 'Complete the placement and both expected agreements in destination.json, then reload.');
    }
    if (finished && evidence !== 'paid' && evidence !== 'signed') {
      throw new Error('Choose paid or signed evidence in destination.json, then reload.');
    }

    for (const [key, value] of fields) element(key).textContent = value;
    if (finished) {
      element('finished-creator').textContent = creator;
      element('publish-note').textContent = 'The gate checks the exact MP4 and placement against the approved rights.';
    } else {
      element('video-terms').textContent = `${pictureTerms.agreementRef} · ${pictureTerms.creator}`;
      element('audio-terms').textContent = `${soundtrackTerms.agreementRef} · ${soundtrackTerms.creator}`;
      element('publish-note').textContent = 'The gate checks the source permissions against Concordium testnet and stores the verified cut in this slot.';
    }
    element('placement').hidden = false;
    element('expected').hidden = finished;
    element('finished-expected').hidden = !finished;
    policyExport.hidden = !policy.paidPolicy;
    note.textContent = renewal?.complete
      ? 'The brand has applied every preapproved renewal for this slot.'
      : renewal && evidence === 'paid'
        ? `Ready for preapproved renewal ${renewal.approved + 1} of ${renewal.total}.`
        : 'Loaded from the brand’s destination file.';
    evidenceKind = finished ? evidence : undefined;
    evidenceInput.required = evidenceKind === 'signed';
    showInputs('composition-inputs', !finished);
    showInputs('finished-inputs', finished);
    showInputs('paid-inputs', evidenceKind === 'paid');
    renewalPlan = renewal;
    policyVersion = version;
    submit.disabled = renewal?.complete ?? false;
  } catch (error) { note.textContent = error.message; }
}

downloadPolicy.addEventListener('click', async () => {
  downloadPolicy.disabled = true;
  try {
    const { paidPolicy, version } = await read('./placement', { headers: operatorHeaders });
    if (!paidPolicy || version !== policyVersion) {
      await loadPlacement();
      return;
    }
    const file = new Blob([JSON.stringify(paidPolicy, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cleared-paid-placement-${paidPolicy.placement.start}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    element('placement-note').textContent = `Downloaded the paid placement policy for ${paidPolicy.placement.start} to before ${paidPolicy.placement.endExclusive} UTC.`;
  } catch (error) {
    element('placement-note').textContent = error.message;
  } finally {
    downloadPolicy.disabled = false;
  }
});

async function refreshSlot() {
  const request = ++slotRequest;
  const refresh = element('refresh');
  const status = element('slot-status');
  const approved = element('approved-placement');
  const extensionProof = element('extension-proof');
  refresh.disabled = true;
  clearTimeout(scheduleRefresh);
  try {
    const slot = await read('./status', { headers: operatorHeaders });
    if (request !== slotRequest) return;
    const stored = slot.placement;
    const messages = {
      empty: 'This slot has no approved cut yet.',
      scheduled: `Scheduled for ${stored?.start} at 00:00 UTC.`,
      active: `Available until ${stored?.endExclusive} at 00:00 UTC.`,
      expired: `The placement ended on ${stored?.endExclusive} at 00:00 UTC.`,
    };
    status.textContent = messages[slot.status] ?? 'The slot returned an unknown state.';
    approved.hidden = !stored;
    approved.textContent = stored ? `Approved for ${stored.licensee} · ${stored.channel} · ${stored.territory}. ` +
      `UTC window ${stored.start} to before ${stored.endExclusive}.` : '';
    element('fingerprint').hidden = !slot.outputSha256;
    element('digest').textContent = slot.outputSha256 ?? '';
    const extension = slot.extension;
    extensionProof.hidden = !extension;
    if (extension) {
      element('extension-window').textContent = `${extension.start} to before ${extension.endExclusive} UTC`;
      element('extension-transaction').href = `https://ccdexplorer.io/testnet/transaction/${extension.tx}`;
      element('extension-agent').textContent = `Verified agency agent #${extension.buyerTokenId} · Card SHA-256`;
      element('extension-card').textContent = extension.cardSha256;
    }
    video.hidden = slot.status !== 'active';
    if (!video.hidden && !video.hasAttribute('src')) video.src = '/campaign.mp4';
    const boundary = slot.status === 'scheduled' ? stored.start : slot.status === 'active' ? stored.endExclusive : null;
    const delay = boundary && Date.parse(`${boundary}T00:00:00Z`) - Date.now();
    if (delay > 0) scheduleRefresh = setTimeout(refreshSlot, Math.min(delay, 2_147_483_647));
  } catch (error) {
    if (request !== slotRequest) return;
    status.textContent = error.message;
    approved.hidden = true;
    element('fingerprint').hidden = true;
    extensionProof.hidden = true;
    video.hidden = true;
  } finally {
    if (request === slotRequest) {
      if (video.hidden && video.hasAttribute('src')) {
        video.removeAttribute('src');
        video.load();
      }
      refresh.disabled = false;
    }
  }
}

function publishFeedback(result) {
  if (!evidenceKind) return result.committed ? 'Release verified and stored.' : 'This exact release is already stored.';
  if (evidenceKind === 'paid' && result.extension) {
    const { status, start, endExclusive } = result.extension;
    const action = result.committed ? 'Extension verified and stored' : 'This extension is already stored';
    return `${releaseOutcome[status]} · ${action} for ${start} to before ${endExclusive} UTC.`;
  }
  const action = result.committed ? 'Release verified and stored.' : 'This exact release is already stored.';
  return `${releaseOutcome[result.status]} · ${action}`;
}

function showPublishProblem(outcome, message) {
  feedback.classList.add('error');
  feedback.textContent = evidenceKind ? `${outcome} · ${message}` : message;
}

form.addEventListener('invalid', ({ target }) => {
  if (!evidenceKind) return;
  if (target.validity.valueMissing) showPublishProblem('Incomplete', 'Provide the required release files.');
  else showPublishProblem('Refused', 'Check the entered release details.');
}, true);

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!policyVersion || submit.disabled) return;
  const hasEvidence = Boolean(evidenceInput.files.length);
  if (evidenceKind === 'paid' && hasEvidence === Boolean(transactionInput.value)) {
    for (const input of [evidenceInput, transactionInput]) input.setAttribute('aria-invalid', 'true');
    showPublishProblem(hasEvidence ? 'Refused' : 'Incomplete', 'Provide either the rights evidence JSON or the purchase transaction hash.');
    evidenceInput.focus();
    return;
  }
  submit.disabled = true;
  form.setAttribute('aria-busy', 'true');
  feedback.classList.remove('error');
  feedback.textContent = evidenceKind ? 'Checking the finished file and its release evidence…' : 'Checking the cut and its source permissions…';
  let refreshPlan = false;
  try {
    const result = await read('./publish', {
      method: 'POST', body: new FormData(form),
      headers: { ...operatorHeaders, 'X-Cleared-Policy-Version': policyVersion },
    });
    feedback.textContent = publishFeedback(result);
    form.reset();
    refreshPlan = Boolean(renewalPlan);
  } catch (error) {
    const message = error.code ? `${error.message} (${error.code})` : 'Could not confirm the release. Check the slot status before retrying.';
    showPublishProblem(!error.code || incompleteCodes.has(error.code) ? 'Incomplete' : 'Refused', message);
    if (error.code === 'DESTINATION_CHANGED') {
      policyVersion = undefined;
      element('placement').hidden = true;
      element('expected').hidden = true;
      element('finished-expected').hidden = true;
      element('placement-note').textContent = 'Reload this page to see the latest destination settings.';
    }
  } finally {
    form.setAttribute('aria-busy', 'false');
    if (refreshPlan) await loadPlacement();
    else submit.disabled = !policyVersion;
    await refreshSlot();
  }
});
for (const input of [evidenceInput, transactionInput]) {
  input.addEventListener('input', () => {
    if (!input.hasAttribute('aria-invalid')) return;
    evidenceInput.removeAttribute('aria-invalid');
    transactionInput.removeAttribute('aria-invalid');
    feedback.textContent = '';
  });
}
element('refresh').addEventListener('click', refreshSlot);
loadPlacement();
refreshSlot();
