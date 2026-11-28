import cutoffRecord from '../examples/testnet-workspace-renewal/cutoff-record.json';

const controls = document.getElementById('cutoff-controls');
const screen = document.getElementById('cutoff-screen');
const video = document.getElementById('cutoff-video');
const expiredSlate = document.getElementById('cutoff-expired');
const response = document.getElementById('cutoff-response');
const screenLabel = document.getElementById('cutoff-screen-label');
const outcome = document.getElementById('cutoff-outcome');
const explanation = document.getElementById('cutoff-explanation');
const formatDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });

document.getElementById('cutoff-date').textContent = `${formatDate.format(new Date(cutoffRecord.us.originalEnd))} · 00:00 UTC`;

function showCutoff() {
  const territory = controls.elements.territory.value;
  const before = controls.elements.moment.value === 'before';
  const placement = cutoffRecord[territory];
  const status = before ? placement.httpBefore : placement.httpAfter;
  const expired = status === 404;

  screen.dataset.expired = String(expired);
  response.textContent = `HTTP ${status}`;
  if (expired) video.pause();
  video.hidden = expired;
  expiredSlate.hidden = !expired;
  screenLabel.textContent = expired ? 'Recorded endpoint response' : 'Historical ad copy';

  if (before) {
    outcome.textContent = 'Original release served.';
    explanation.textContent = `HTTP ${status}. The ${territory.toUpperCase()} placement was inside its original approved window.`;
  } else if (expired) {
    outcome.textContent = 'Release expired.';
    explanation.textContent = 'HTTP 404 in the recorded request after cutoff. The brand’s test publisher required an EU grant for this placement.';
  } else {
    outcome.textContent = 'US extension accepted.';
    explanation.textContent = `HTTP ${status} in the recorded request after cutoff. The brand’s test publisher accepted the US extension through ${formatDate.format(new Date(placement.endExclusive))} at 00:00 UTC.`;
  }
}

controls.addEventListener('change', showCutoff);
showCutoff();
controls.hidden = false;
