const element = (id) => document.getElementById(id);
const token = location.hash.slice(1);
const operatorHeaders = { 'X-Cleared-Operator-Token': token };
const form = element('handoff');
const submit = element('publish');
const feedback = element('publish-status');
const video = element('cut');
let policyVersion;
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

async function loadPlacement() {
  const note = element('placement-note');
  if (!token) {
    note.textContent = 'Open the private operator link printed in your terminal.';
    return;
  }
  try {
    const { placement, video: pictureTerms, audio: soundtrackTerms, version } = await read('./placement', { headers: operatorHeaders });
    const fields = Object.entries(placement);
    if ([...Object.values(placement), ...Object.values(pictureTerms), ...Object.values(soundtrackTerms)].some((value) => !value.trim())) {
      throw new Error('Complete the placement and both expected agreements in destination.json, then reload.');
    }
    for (const [key, value] of fields) element(key).textContent = value;
    element('video-terms').textContent = `${pictureTerms.agreementRef} · ${pictureTerms.creator}`;
    element('audio-terms').textContent = `${soundtrackTerms.agreementRef} · ${soundtrackTerms.creator}`;
    element('placement').hidden = false;
    element('expected').hidden = false;
    note.textContent = 'Loaded from the brand’s destination file.';
    policyVersion = version;
    submit.disabled = false;
  } catch (error) { note.textContent = error.message; }
}

async function refreshSlot() {
  const request = ++slotRequest;
  const refresh = element('refresh');
  const status = element('slot-status');
  const approved = element('approved-placement');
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

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!policyVersion || submit.disabled) return;
  submit.disabled = true;
  form.setAttribute('aria-busy', 'true');
  feedback.classList.remove('error');
  feedback.textContent = 'Checking the cut and its source permissions…';
  try {
    const result = await read('./publish', {
      method: 'POST', body: new FormData(form),
      headers: { ...operatorHeaders, 'X-Cleared-Policy-Version': policyVersion },
    });
    feedback.textContent = result.committed ? 'Release verified and stored.' : 'This exact release is already stored.';
    form.reset();
  } catch (error) {
    feedback.classList.add('error');
    feedback.textContent = error.code ? `${error.message} (${error.code})` : 'Could not confirm the release. Check the slot status before retrying.';
    if (error.code === 'DESTINATION_CHANGED') {
      policyVersion = undefined;
      element('placement').hidden = true;
      element('expected').hidden = true;
      element('placement-note').textContent = 'Reload this page to see the latest destination settings.';
    }
  } finally {
    form.setAttribute('aria-busy', 'false');
    submit.disabled = !policyVersion;
    await refreshSlot();
  }
});
element('refresh').addEventListener('click', refreshSlot);
loadPlacement();
refreshSlot();
