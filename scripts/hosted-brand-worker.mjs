import { DurableObject } from 'cloudflare:workers';
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import baselinePolicy from '../examples/hosted-brand-reconcile/baseline-policy.json' with { type: 'json' };
import baselineApproval from '../examples/hosted-brand-reconcile/baseline-approval.json' with { type: 'json' };
import renewalPolicy from '../examples/hosted-brand-reconcile/extension-policy.json' with { type: 'json' };
import renewalAuthorization from '../examples/hosted-brand-reconcile/extension-approval.json' with { type: 'json' };
import { proofBadgeFault } from './proof-badge-fault.mjs';
import { reconcileFinishedRenewal } from '../site/brand-reconcile.mjs';
import { TESTNET_NODE } from '../site/chain.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { verifyEvidence } from '../site/release-evidence.mjs';
import { verifyFinishedExtensionTerms } from '../site/existing-rights.mjs';
import { createHostedBrand } from './hosted-brand.mjs';
import { CAMPAIGN_SLUG, createHostedCampaign } from './hosted-brand-campaign.mjs';
import { setupPage, setupScript } from './hosted-brand-setup.mjs';

const operators = new Map([
  ['/operator/initialize', 'initialize'],
  ['/operator/reconcile', 'reconcile'],
]);
const publicPaths = new Set(['/', '/status', '/campaign.mp4']);
const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' };
const response = (value, status) => Response.json(value, { status, headers: noStore });
const notFound = () => new Response(null, { status: 404, headers: noStore });
const methodNotAllowed = (allow) => new Response(null, { status: 405, headers: { ...noStore, Allow: allow } });
const encoder = new TextEncoder();
const campaignSetupPath = /^\/operator\/campaigns\/([^/]+)$/;
const campaignResetPath = /^\/operator\/campaigns\/([^/]+)\/reset$/;
const campaignProofPath = /^\/operator\/campaigns\/([^/]+)\/proof$/;
const PROOF_RESULT_KEY = 'proof-last-alarm';
const campaignDeliveryPath = /^\/campaigns\/([^/]+)(\/|\/status|\/campaign\.mp4)?$/;
const maxSetupBytes = 18 * 1024 * 1024;

function readClient() {
  const { protocol, hostname, port } = new URL(TESTNET_NODE);
  let requests = 0;
  return new ConcordiumGRPCWebClient(`${protocol}//${hostname}`, Number(port), {
    timeout: 10_000,
    async fetch(input, init) {
      if (++requests > 45) throw new Error('Testnet read budget exhausted');
      const result = await fetch(input, init);
      if (requests >= 45 || init?.signal?.aborted || ![502, 503, 504].includes(result.status)) return result;
      await result.body?.cancel();
      if (++requests > 45) throw new Error('Testnet read budget exhausted');
      return fetch(input, init);
    },
  });
}

async function authorized(request, token) {
  const supplied = request.headers.get('Authorization') ?? '';
  if (!/^[a-f0-9]{64}$/.test(token ?? '') || !/^Bearer [a-f0-9]{64}$/.test(supplied)) return false;
  const [actual, expected] = await Promise.all([supplied.slice(7), token].map((value) =>
    crypto.subtle.digest('SHA-256', encoder.encode(value))));
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function slot(env) {
  return env.BRAND_SLOT.get(env.BRAND_SLOT.idFromName('finished-ad'));
}

function checkBaseline(input, options) {
  const client = readClient();
  return checkFinishedRelease(input, { ...options, verify: (proof, scope) => verifyEvidence(proof, { ...scope, client }) });
}

const checkRenewal = (input, options) => reconcileFinishedRenewal(input, { ...options, client: readClient() });

function requestError(error) {
  const code = error?.code ?? 'BRAND_UNAVAILABLE';
  if (code === 'RENEWAL_NOT_SETTLED') return response({ code }, 202);
  if (['RENEWAL_CUTOFF_PASSED', 'BASELINE_NOT_INITIALIZED', 'RENEWAL_CONFLICT', 'BRAND_POLICY_CHANGED'].includes(code)) {
    return response({ code }, 409);
  }
  if (code === 'SETUP_TOO_LARGE') return response({ code }, 413);
  const unavailable = ['CHAIN_UNAVAILABLE', 'MISSING_BRAND_FILE', 'BRAND_UNAVAILABLE', 'BADGE_UNAVAILABLE'].includes(code);
  return response({ code }, unavailable ? 503 : 422);
}

async function setupForm(request) {
  const type = request.headers.get('Content-Type') ?? '';
  if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) {
    throw Object.assign(new Error('Expected campaign files.'), { code: 'INVALID_SETUP_FORM' });
  }
  const advertisedLength = Number(request.headers.get('Content-Length'));
  let received = 0;
  if (advertisedLength <= maxSetupBytes) {
    const bounded = request.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxSetupBytes) throw new Error('Campaign setup exceeds the upload limit.');
        controller.enqueue(chunk);
      },
    }));
    try {
      return await new Response(bounded, { headers: { 'Content-Type': type } }).formData();
    } catch (error) {
      if (received <= maxSetupBytes) throw Object.assign(error, { code: 'INVALID_SETUP_FORM' });
    }
  }
  throw Object.assign(new Error('Campaign setup exceeds the upload limit.'), { code: 'SETUP_TOO_LARGE' });
}

async function hasBody(request) {
  if (!request.body) return false;
  const reader = request.body.getReader();
  try {
    const part = await reader.read();
    if (!part.done) await reader.cancel();
    return !part.done;
  } finally {
    reader.releaseLock();
  }
}

export class BrandSlot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const read = async (name) => {
      const result = await env.ASSETS.fetch(`https://brand.internal/${name}`);
      if (!result.ok) throw Object.assign(new Error('Pinned brand file is unavailable.'), { code: 'MISSING_BRAND_FILE' });
      return result.blob();
    };
    this.brand = createHostedBrand({
      fixture: { commit: env.BRAND_SOURCE_COMMIT, baselinePolicy, baselineApproval, renewalPolicy, renewalAuthorization },
      storage: ctx.storage, readFile: () => read('private-campaign.mp4'), readCard: () => read('private-agent-card.json'),
      checkBaseline, checkRenewal,
      cutover: env.BRAND_TEST_CUTOVER ?? null, clockRate: Number(env.BRAND_TEST_CLOCK_RATE ?? 1),
    });
  }

  async fetch(request) {
    const action = operators.get(new URL(request.url).pathname);
    try {
      if (action) return response(await this.brand[action](), 200);
      return await this.brand.fetch(request);
    } catch (error) {
      if (!action) return new Response(null, { status: 503, headers: noStore });
      return requestError(error);
    }
  }
}

export class BrandCampaign extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const slug = ctx.id.name;
    const testClocks = env.BRAND_CAMPAIGN_TEST_CLOCKS;
    const clocks = testClocks === undefined ? {} : JSON.parse(testClocks);
    const clock = Object.hasOwn(clocks, slug) ? clocks[slug] : null;
    this.proofMode = env.BRAND_PROOF_MODE === '1';
    const spec = this.proofMode ? env.BRAND_BADGE_FAULT : undefined;
    const verifyBadge = spec && spec !== 'none' ? proofBadgeFault(ctx.storage, spec) : null;
    this.campaign = createHostedCampaign({ storage: ctx.storage, commit: env.BRAND_SOURCE_COMMIT, slug,
      cutover: clock?.cutover ?? null, clockRate: clock?.rate ?? 1, checkBaseline,
      checkRenewal: verifyBadge ? (input, options) => checkRenewal(input, { ...options, verifyBadge }) : checkRenewal,
      checkAuthorization: (input) => verifyFinishedExtensionTerms(input, { client: readClient() }) });
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (this.proofMode && path === '/reset') {
      await this.ctx.storage.deleteAll();
      return response({ campaign: this.ctx.id.name, reset: true }, 200);
    }
    if (this.proofMode && path === '/proof') {
      return response({ campaign: this.ctx.id.name, last: (await this.ctx.storage.get(PROOF_RESULT_KEY)) ?? null }, 200);
    }
    const setup = path === '/setup';
    try {
      if (setup) {
        const campaign = this.ctx.id.name;
        const result = await this.campaign.setup(await setupForm(request));
        return response({ campaign, path: `/campaigns/${campaign}/`, ...result }, 200);
      }
      return await this.campaign.fetch(request);
    } catch (error) {
      return setup ? requestError(error) : new Response(null, { status: 503, headers: noStore });
    }
  }

  async alarm() {
    try {
      const result = await this.campaign.alarm();
      if (this.proofMode) {
        await this.ctx.storage.put(PROOF_RESULT_KEY, {
          at: new Date().toISOString(), state: result?.state ?? null, code: result?.code ?? null,
          tx: result?.tx ?? null, committed: Boolean(result?.committed),
        });
      }
      if (result?.committed) console.log('Campaign renewal applied', { campaign: this.ctx.id.name, tx: result.tx });
      else if (result?.code) console.log('Campaign renewal held', { campaign: this.ctx.id.name, code: result.code });
    } catch (error) {
      if (!this.proofMode) throw error;
      await this.ctx.storage.put(PROOF_RESULT_KEY, {
        at: new Date().toISOString(), state: 'refused', code: error?.code ?? 'ALARM_FAILED',
        message: error?.message ?? null, committed: false,
      });
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.href.includes('?')) return notFound();
    if (url.pathname === '/brand-setup/' || url.pathname === '/brand-setup/app.js') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      return url.pathname.endsWith('/app.js') ? setupScript() : setupPage();
    }
    if (env.BRAND_PROOF_MODE === '1') {
      const reset = campaignResetPath.exec(url.pathname);
      const proof = campaignProofPath.exec(url.pathname);
      const target = reset ?? proof;
      if (target && CAMPAIGN_SLUG.test(target[1])) {
        if (!await authorized(request, env.BRAND_OPERATOR_TOKEN)) return notFound();
        if (reset ? request.method !== 'POST' : request.method !== 'GET') {
          return methodNotAllowed(reset ? 'POST' : 'GET');
        }
        if (reset && await hasBody(request)) return response({ code: 'OPERATOR_BODY_UNSUPPORTED' }, 400);
        return env.BRAND_CAMPAIGN.getByName(target[1]).fetch(new Request(`https://brand.internal${reset ? '/reset' : '/proof'}`,
          { method: request.method }));
      }
    }
    const setup = campaignSetupPath.exec(url.pathname);
    if (setup && CAMPAIGN_SLUG.test(setup[1])) {
      if (!await authorized(request, env.BRAND_OPERATOR_TOKEN)) return notFound();
      if (request.method !== 'POST') return methodNotAllowed('POST');
      return env.BRAND_CAMPAIGN.getByName(setup[1]).fetch(new Request('https://brand.internal/setup', {
        method: 'POST', body: request.body, headers: {
          'Content-Type': request.headers.get('Content-Type') ?? '',
          ...(request.headers.has('Content-Length') && { 'Content-Length': request.headers.get('Content-Length') }),
        },
      }));
    }
    const delivery = campaignDeliveryPath.exec(url.pathname);
    if (delivery && CAMPAIGN_SLUG.test(delivery[1])) {
      const [, slug, path] = delivery;
      if (!path) {
        if (request.method !== 'GET') return methodNotAllowed('GET');
        return new Response(null, { status: 308, headers: { ...noStore, Location: `/campaigns/${slug}/` } });
      }
      const allow = path === '/campaign.mp4' ? 'GET, HEAD' : 'GET';
      if (request.method !== 'GET' && !(path === '/campaign.mp4' && request.method === 'HEAD')) return methodNotAllowed(allow);
      const headers = new Headers();
      for (const name of ['Range', 'If-Range']) {
        const value = request.headers.get(name);
        if (value !== null) headers.set(name, value);
      }
      return env.BRAND_CAMPAIGN.getByName(slug).fetch(new Request(`https://brand.internal${path}`, { method: request.method, headers }));
    }
    if (operators.has(url.pathname)) {
      if (!await authorized(request, env.BRAND_OPERATOR_TOKEN)) return notFound();
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (await hasBody(request)) return response({ code: 'OPERATOR_BODY_UNSUPPORTED' }, 400);
      return slot(env).fetch(new Request(`https://brand.internal${url.pathname}`, { method: 'POST' }));
    }
    if (!publicPaths.has(url.pathname)) return notFound();
    return slot(env).fetch(request);
  },
  async scheduled(_controller, env) {
    const reconcileAfter = env.BRAND_RECONCILE_AFTER;
    if (reconcileAfter !== undefined && !(Date.now() >= Date.parse(reconcileAfter))) return;
    const result = await slot(env).fetch(new Request('https://brand.internal/operator/reconcile', { method: 'POST' }));
    const outcome = await result.json();
    if (outcome.committed) console.log('Brand renewal applied', { tx: outcome.tx });
    else if (result.status >= 500) console.warn('Brand reconciliation unavailable', { code: outcome.code });
  },
};
