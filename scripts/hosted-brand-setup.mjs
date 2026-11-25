const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Set up a campaign · Cleared</title>
  <script src="/brand-setup/app.js" type="module"></script>
  <style>
    :root {
      color-scheme: light;
      --paper: #f6f6ed;
      --sheet: #fffef8;
      --ink: #172520;
      --muted: #53635a;
      --line: #ccd5c4;
      --green: #1c513e;
      --lime: #d5ee77;
      font: 1rem/1.55 system-ui, sans-serif;
      color: var(--ink);
      background: var(--paper);
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body { margin: 0; }
    .frame { width: min(51rem, calc(100% - 2rem)); margin-inline: auto; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: .35rem 1rem; padding-block: 1rem; border-bottom: 1px solid var(--line); }
    .wordmark { font-size: 1.2rem; font-weight: 800; letter-spacing: -.035em; }
    .network { color: var(--green); font-size: .8rem; font-weight: 700; }
    main { padding-block: clamp(1.5rem, 5vw, 3.5rem); }
    h1 { margin: 0; font: 400 clamp(2.15rem, 6vw, 4.1rem)/1.05 Georgia, serif; letter-spacing: -.05em; }
    .intro { max-width: 62ch; color: var(--muted); margin: .75rem 0 1.6rem; }
    form { padding: clamp(1rem, 4vw, 1.8rem); background: var(--sheet); border: 1px solid var(--line); border-radius: .75rem; }
    fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
    fieldset + fieldset { margin-top: 1.35rem; }
    legend { padding: 0; margin-bottom: .4rem; font-size: 1rem; font-weight: 800; }
    .fields { display: grid; gap: .75rem 1rem; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    label { display: block; font-weight: 700; font-size: .88rem; margin-bottom: .25rem; }
    .hint { color: var(--muted); font-size: .82rem; margin: .3rem 0 0; }
    input, select { display: block; width: 100%; min-height: 2.6rem; padding: .4rem .55rem; border: 1px solid #829589;
      border-radius: .35rem; background: #fff; color: inherit; font: inherit; font-size: .88rem; }
    .approval { display: flex; align-items: flex-start; gap: .5rem; margin-top: 1.35rem; }
    .approval input { width: 1.15rem; min-height: 1.15rem; margin: .15rem 0 0; accent-color: var(--green); }
    input::file-selector-button { min-height: 1.8rem; margin-right: .55rem; padding: .15rem .55rem; border: 0;
      border-radius: .2rem; color: var(--ink); background: #e8eedc; font: inherit; font-weight: 700; cursor: pointer; }
    button { min-height: 2.75rem; margin-top: 1.3rem; padding: .45rem .9rem; border: 1px solid #78902b;
      border-radius: .4rem; background: var(--lime); color: var(--ink); font: inherit; font-weight: 750; cursor: pointer; }
    button:disabled { background: #e3e9dd; color: var(--muted); border-color: var(--line); cursor: default; }
    :focus-visible { outline: 2px solid var(--green); outline-offset: 3px; }
    a { color: var(--green); font-weight: 750; }
    .feedback > p:empty { margin: 0; }
    #error { color: #8c241e; }
    @media (max-width: 37rem) { .fields { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <header class="frame"><span class="wordmark">Cleared</span><span class="network">Concordium Testnet</span></header>
  <main class="frame">
    <h1>Set up a campaign</h1>
    <p class="intro">Set the placement you approve and add the signed permissions. Send the agency the resulting renewal request so it can buy the exact extension. Cleared checks Concordium before extending the same release.</p>
    <noscript><p>Enable JavaScript to complete campaign setup.</p></noscript>
    <form id="setup" method="post" enctype="multipart/form-data">
      <fieldset>
        <legend>Release slot</legend>
        <div class="fields">
          <div>
            <label for="slug">Campaign URL name</label>
            <input id="slug" type="text" pattern="[a-z0-9]+(?:\\x2d[a-z0-9]+)*" minlength="3" maxlength="48" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="slug-hint" required>
            <p id="slug-hint" class="hint">Use 3–48 lowercase letters, digits and single hyphens.</p>
          </div>
          <div>
            <label for="key">Test operator key</label>
            <input id="key" type="password" pattern="[a-f0-9]{64}" maxlength="64" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="key-hint" required>
            <p id="key-hint" class="hint">Use the key for this test publisher.</p>
          </div>
        </div>
      </fieldset>
      <fieldset>
        <legend>Placement and dates</legend>
        <p class="hint" id="window-hint">The renewal starts at the original cutoff. Each ending date is excluded.</p>
        <div class="fields">
          <div><label for="licensee">Brand or licensee</label><input id="licensee" name="licensee" maxlength="160" autocomplete="organization" required></div>
          <div><label for="channel">Channel</label><select id="channel" name="channel" required><option value="">Choose a channel</option><option value="paid-social">Paid social</option><option value="organic-social">Organic social</option></select></div>
          <div><label for="territory">Territory</label><select id="territory" name="territory" required><option value="">Choose a territory</option><option value="US">United States</option><option value="EU">European Union</option><option value="UK">United Kingdom</option><option value="NG">Nigeria</option></select></div>
          <div><label for="start">Original start date (UTC)</label><input id="start" name="start" type="date" aria-describedby="window-hint" required></div>
          <div><label for="cutoff">Original cutoff date (UTC)</label><input id="cutoff" name="cutoff" type="date" aria-describedby="window-hint" required></div>
          <div><label for="renewalEnd">Renewal end date (UTC)</label><input id="renewalEnd" name="renewalEnd" type="date" aria-describedby="window-hint" required></div>
        </div>
      </fieldset>
      <fieldset>
        <legend>Creator permissions</legend>
        <div class="fields">
          <div><label for="creator">Creator’s Concordium account</label><input id="creator" name="creator" maxlength="64" autocomplete="off" spellcheck="false" required></div>
          <div><label for="agreementRef">Agreement reference</label><input id="agreementRef" name="agreementRef" maxlength="180" autocomplete="off" required></div>
          <div><label for="file">Approved finished MP4</label><input id="file" name="file" type="file" accept=".mp4,video/mp4" required></div>
          <div><label for="baselineApproval">Signed original approval JSON</label><input id="baselineApproval" name="baselineApproval" type="file" accept=".json,application/json" required></div>
          <div><label for="renewalAuthorization">Signed renewal authorization JSON</label><input id="renewalAuthorization" name="renewalAuthorization" type="file" accept=".json,application/json" required></div>
        </div>
      </fieldset>
      <fieldset>
        <legend>Agency authority</legend>
        <div class="fields">
          <div><label for="agency">Agency’s Concordium account</label><input id="agency" name="agency" maxlength="64" autocomplete="off" spellcheck="false" required></div>
          <div><label for="buyerTokenId">Agency registry agent ID</label><input id="buyerTokenId" name="buyerTokenId" inputmode="numeric" pattern="[0-9]+" maxlength="20" autocomplete="off" required></div>
          <div><label for="card">Agency Agent Card JSON</label><input id="card" name="card" type="file" accept=".json,application/json" required></div>
        </div>
      </fieldset>
      <label class="approval" for="approve"><input id="approve" type="checkbox" required>Approve this placement and renewal for the brand</label>
      <button id="submit" type="submit" disabled>Verify and set up campaign</button>
    </form>
    <div class="feedback">
      <p id="status" role="status"></p>
      <p id="error" role="alert"></p>
      <div id="result" hidden>
        <p>Send the renewal request to the agency. The agency loads it with the approved MP4 in Cleared.</p>
        <ul>
          <li><a id="renewal-request" download="cleared-renewal-request.json">Download agency renewal request</a></li>
          <li><a id="agency-workspace" href="https://cleared.dolepee.com/workspace/?view=campaign">Open agency workspace</a></li>
          <li><a id="release">Open campaign release</a></li>
        </ul>
      </div>
    </div>
  </main>
</body>
</html>`;

export async function prepareCampaign(fields) {
  const text = (name) => typeof fields.get(name) === 'string' ? fields.get(name).trim().normalize('NFC') : '';
  const placement = { licensee: text('licensee'), channel: text('channel'), territory: text('territory') };
  const expected = { creator: text('creator'), agreementRef: text('agreementRef') };
  const principal = text('agency');
  const buyerTokenId = text('buyerTokenId');
  if (!placement.licensee || !expected.creator || !expected.agreementRef || !principal || !/^(0|[1-9][0-9]{0,19})$/.test(buyerTokenId)) {
    throw new Error('Enter the brand, creator, agreement and agency authority fields.');
  }
  if (!['paid-social', 'organic-social'].includes(placement.channel) || !['US', 'EU', 'UK', 'NG'].includes(placement.territory)) {
    throw new Error('Choose the approved channel and territory.');
  }
  const start = text('start');
  const cutoff = text('cutoff');
  const renewalEnd = text('renewalEnd');
  if (![start, cutoff, renewalEnd].every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)) ||
      !(start < cutoff && cutoff < renewalEnd)) {
    throw new Error('Choose an original start, a later cutoff and a renewal end after that cutoff.');
  }

  const files = new FormData();
  const parts = [
    ['file', 16 * 1024 * 1024, 'an approved MP4 no larger than 16 MiB'],
    ['baselineApproval', 16 * 1024, 'a signed original approval of up to 16 KiB'],
    ['renewalAuthorization', 16 * 1024, 'a signed renewal authorization of up to 16 KiB'],
    ['card', 64 * 1024, 'an Agency Agent Card of up to 64 KiB'],
  ];
  for (const [name, limit, label] of parts) {
    const part = fields.get(name);
    if (!(part instanceof Blob) || !part.size || part.size > limit) throw new Error(`Choose ${label}.`);
    files.set(name, part);
  }

  let signed;
  try {
    signed = JSON.parse(await files.get('renewalAuthorization').text());
  } catch {
    throw new Error('Choose a valid signed renewal authorization JSON file.');
  }
  const termsDigest = signed?.terms?.purchaseTermsDigest;
  if (signed?.format !== 'cleared.finished-extension/1' || typeof termsDigest !== 'string' || !/^[a-f0-9]{64}$/.test(termsDigest)) {
    throw new Error('The signed renewal authorization must identify the exact purchase terms.');
  }
  // Carry the signed fields and signature, without unrelated metadata in the uploaded file.
  const terms = Object.fromEntries(['creator', 'licensee', 'channel', 'territory', 'start', 'endExclusive', 'agreementRef',
    'assetHash', 'purchaseTermsDigest'].map((name) => [name, signed.terms[name]]));
  const authorization = { format: signed.format, terms, signature: signed.signature };

  const card = new Uint8Array(await files.get('card').arrayBuffer());
  const hash = await crypto.subtle.digest('SHA-256', card);
  const cardSha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  let cardBytes = '';
  for (const byte of card) cardBytes += String.fromCharCode(byte);
  const cardBase64 = btoa(cardBytes);

  const baseline = { mode: 'finished-file', evidence: 'signed', placement: { ...placement, start, endExclusive: cutoff }, expected };
  const policy = { mode: 'finished-file', evidence: 'paid', placement: { ...placement, start: cutoff, endExclusive: renewalEnd },
    expected: { ...expected, termsDigest, agent: { principal, buyerTokenId, cardSha256 } } };
  files.set('baselinePolicy', new Blob([JSON.stringify(baseline)], { type: 'application/json' }), 'baseline-policy.json');
  files.set('renewalPolicy', new Blob([JSON.stringify(policy)], { type: 'application/json' }), 'renewal-policy.json');
  return { files, policy, authorization, cardBase64 };
}

function startSetup(prepare) {
  const form = document.querySelector('#setup');
  const submit = document.querySelector('#submit');
  const key = document.querySelector('#key');
  const status = document.querySelector('#status');
  const error = document.querySelector('#error');
  const release = document.querySelector('#release');
  const resultPanel = document.querySelector('#result');
  const requestLink = document.querySelector('#renewal-request');
  const fields = Array.from(form.querySelectorAll('fieldset'));

  function messageFor(httpStatus, code) {
    if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
      return 'The publisher refused access. Check the test operator key and try again.';
    }
    if (httpStatus === 409) return 'The campaign name or release window is unavailable. Check the name and signed dates.';
    if (httpStatus === 413) return 'The upload is too large. Choose the approved MP4 and its matching JSON files.';
    if (httpStatus >= 500) return 'Verification is temporarily unavailable. You can try the same setup again.';
    if (code === 'SCOPE_MISMATCH') return 'The signed permissions differ from the approved placement, dates or account.';
    if (code === 'FILE_MISMATCH') return 'The MP4 differs from the file named in the signed permissions.';
    if (code === 'AGENT_CARD_MISMATCH') return 'The Agency Agent Card differs from the brand’s approved agency record.';
    const detail = /^[A-Z][A-Z0-9_]{1,63}$/.test(code ?? '') ? ' Reference ' + code + '.' : '';
    return 'The publisher could not verify this setup. Check that all files belong to the same campaign.' + detail;
  }

  let pending = false;
  let requestUrl;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pending) return;
    const slug = document.querySelector('#slug').value;
    const path = '/campaigns/' + slug + '/';
    const token = key.value;
    const picked = new FormData(form);
    pending = true;
    submit.disabled = true;
    for (const fieldset of fields) fieldset.disabled = true;
    form.setAttribute('aria-busy', 'true');
    error.textContent = '';
    resultPanel.hidden = true;
    release.removeAttribute('href');
    requestLink.removeAttribute('href');
    if (requestUrl) URL.revokeObjectURL(requestUrl);
    requestUrl = undefined;
    status.textContent = 'Verifying the signed placement and approved file…';
    try {
      let prepared;
      try {
        prepared = await prepare(picked);
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : 'Check the campaign setup fields.';
        return;
      }
      const response = await fetch('/operator/campaigns/' + slug, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        body: prepared.files,
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.campaign !== slug || result?.path !== path) {
        error.textContent = messageFor(response.status, result?.code);
        return;
      }
      form.reset();
      status.textContent = result.committed ? 'Campaign set up. Cleared will check for the renewal.' : 'This campaign is already set up.';
      release.href = path;
      const { policy, authorization, cardBase64 } = prepared;
      const request = { format: 'cleared.finished-renewal-request/1', releaseUrl: location.origin + path,
        policy, authorization, cardBase64 };
      requestUrl = URL.createObjectURL(new Blob([JSON.stringify(request, null, 2)], { type: 'application/json' }));
      requestLink.href = requestUrl;
      resultPanel.hidden = false;
      requestLink.focus();
    } catch {
      error.textContent = 'The request was interrupted. Check your connection and try the same setup again.';
    } finally {
      if (error.textContent) status.textContent = '';
      pending = false;
      submit.disabled = false;
      for (const fieldset of fields) fieldset.disabled = false;
      form.removeAttribute('aria-busy');
    }
  });
  submit.disabled = false;
}

export function setupPage() {
  return new Response(page, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    },
  });
}

export function setupScript() {
  return new Response(`(${startSetup.toString()})(${prepareCampaign.toString()});`, {
    headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' },
  });
}
