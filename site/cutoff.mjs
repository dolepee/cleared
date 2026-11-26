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
    explanation.textContent = 'HTTP 404. The US grant did not cover the EU placement, so its test URL stopped serving at cutoff.';
  } else {
    outcome.textContent = 'Same ad, same URL.';
    explanation.textContent = `HTTP ${status}. The verified US grant kept the test release playable until ${formatDate.format(new Date(placement.endExclusive))} at 00:00 UTC.`;
  }
}

controls.addEventListener('change', showCutoff);
showCutoff();
controls.hidden = false;
