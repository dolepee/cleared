import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { prepareCampaign, setupPage, setupScript } from '../../scripts/hosted-brand-setup.mjs';

const baseline = JSON.parse(await readFile(new URL('../../examples/hosted-brand-reconcile/baseline-policy.json', import.meta.url)));
const renewal = JSON.parse(await readFile(new URL('../../examples/hosted-brand-reconcile/extension-policy.json', import.meta.url)));
const approval = JSON.parse(await readFile(new URL('../../examples/hosted-brand-reconcile/extension-approval.json', import.meta.url)));
const card = await readFile(new URL('../agents/licence-agent-1324-v2.json', import.meta.url));

function setupFields() {
  const fields = new FormData();
  for (const [name, value] of Object.entries({
    licensee: renewal.placement.licensee, channel: renewal.placement.channel, territory: renewal.placement.territory,
    start: baseline.placement.start, cutoff: baseline.placement.endExclusive, renewalEnd: renewal.placement.endExclusive,
    creator: renewal.expected.creator, agreementRef: renewal.expected.agreementRef,
    agency: renewal.expected.agent.principal, buyerTokenId: renewal.expected.agent.buyerTokenId, key: 'private-key-field',
  })) fields.set(name, value);
  fields.set('file', new Blob(['test ad'], { type: 'video/mp4' }), 'approved-ad.mp4');
  fields.set('baselineApproval', new Blob(['{"private":"baseline-only"}']), 'original-approval.json');
  fields.set('renewalAuthorization', new Blob([JSON.stringify({ ...approval, private: 'do not share',
    terms: { ...approval.terms, note: 'not in the signature' } })]), 'signed-renewal.json');
  fields.set('card', new Blob([card], { type: 'application/json' }), 'agent-card.json');
  return fields;
}

test('brand setup generates the exact policies and keeps the uploaded Agent Card bytes', async () => {
  const { files, policy, authorization, cardBase64 } = await prepareCampaign(setupFields());
  assert.deepEqual([...files.keys()].sort(), ['baselineApproval', 'baselinePolicy', 'card', 'file', 'renewalAuthorization', 'renewalPolicy']);
  assert.deepEqual(JSON.parse(await files.get('baselinePolicy').text()), baseline);
  assert.equal(await files.get('renewalPolicy').text(), JSON.stringify(policy));
  assert.deepEqual(policy, renewal);
  assert.deepEqual(authorization, approval);
  assert.deepEqual(Buffer.from(cardBase64, 'base64'), card);
  assert.equal(policy.expected.agent.cardSha256, createHash('sha256').update(card).digest('hex'));
});

test('brand choices determine the policy even when the uploaded renewal has another scope', async () => {
  const fields = setupFields();
  fields.set('territory', 'EU');
  const { policy, authorization } = await prepareCampaign(fields);
  assert.equal(policy.placement.territory, 'EU');
  assert.equal(authorization.terms.territory, 'US');
  fields.set('cutoff', fields.get('renewalEnd'));
  await assert.rejects(prepareCampaign(fields), /renewal end after that cutoff/);
});

test('the standalone form publishes its verified agency handoff without sending the operator secret in the body', async () => {
  const page = setupPage();
  const html = await page.text();
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(html, /<label class="approval" for="approve">/);
  assert.match(html, /id="renewal-request" download="cleared-renewal-request.json"/);

  let onSubmit;
  let download;
  let request;
  const form = { querySelectorAll: () => [], addEventListener: (_, listener) => { onSubmit = listener; },
    setAttribute() {}, removeAttribute() {}, reset() {} };
  const elements = {
    '#setup': form, '#submit': {}, '#key': { value: 'private-key-field' }, '#slug': { value: 'new-placement' },
    '#status': {}, '#error': {}, '#result': {}, '#release': { removeAttribute() {} },
    '#renewal-request': { removeAttribute() {}, focus() {} },
  };
  class PageFormData extends FormData {
    constructor(input) {
      super();
      if (input === form) for (const [name, value] of setupFields()) this.set(name, value);
    }
  }
  const script = await setupScript().text();
  runInNewContext(script, {
    document: { querySelector: (name) => elements[name] }, Blob, FormData: PageFormData, crypto, btoa,
    location: { origin: 'https://brand.example' },
    URL: { createObjectURL: (blob) => { download = blob; return 'blob:agency-request'; } },
    fetch: async (path, init) => {
      request = { path, ...init };
      return { ok: true, json: async () => ({ campaign: 'new-placement', path: '/campaigns/new-placement/', committed: true }) };
    },
  });
  assert.equal(elements['#submit'].disabled, false);
  await onSubmit({ preventDefault() {} });
  assert.equal(request.path, '/operator/campaigns/new-placement');
  assert.equal(request.headers.Authorization, 'Bearer private-key-field');
  assert.equal(request.body.has('key'), false);
  assert.deepEqual(JSON.parse(await download.text()), {
    format: 'cleared.finished-renewal-request/1', releaseUrl: 'https://brand.example/campaigns/new-placement/',
    policy: renewal, authorization: approval, cardBase64: card.toString('base64'),
  });
  assert.equal(elements['#result'].hidden, false);
});
