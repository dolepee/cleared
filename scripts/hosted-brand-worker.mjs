import { DurableObject } from 'cloudflare:workers';
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import baselinePolicy from '../examples/hosted-brand-reconcile/baseline-policy.json' with { type: 'json' };
import baselineApproval from '../examples/hosted-brand-reconcile/baseline-approval.json' with { type: 'json' };
import renewalPolicy from '../examples/hosted-brand-reconcile/extension-policy.json' with { type: 'json' };
import renewalAuthorization from '../examples/hosted-brand-reconcile/extension-approval.json' with { type: 'json' };
import { reconcileFinishedRenewal } from '../site/brand-reconcile.mjs';
import { TESTNET_NODE } from '../site/chain.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { verifyEvidence } from '../site/release-evidence.mjs';
import { createHostedBrand } from './hosted-brand.mjs';

const operators = new Map([
  ['/operator/initialize', 'initialize'],
  ['/operator/reconcile', 'reconcile'],
]);
const publicPaths = new Set(['/', '/status', '/campaign.mp4']);
const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' };
const response = (value, status) => Response.json(value, { status, headers: noStore });
const encoder = new TextEncoder();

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
      checkBaseline: (input, options) => {
        const client = readClient();
        return checkFinishedRelease(input, { ...options, verify: (proof, scope) => verifyEvidence(proof, { ...scope, client }) });
      },
      checkRenewal: (input, options) => reconcileFinishedRenewal(input, { ...options, client: readClient() }),
      cutover: env.BRAND_TEST_CUTOVER ?? null, clockRate: Number(env.BRAND_TEST_CLOCK_RATE ?? 1),
    });
  }

  async fetch(request) {
    const action = operators.get(new URL(request.url).pathname);
    try {
      if (action) return response(await this.brand[action](), 200);
      return await this.brand.fetch(request);
    } catch (error) {
      const code = error?.code ?? 'BRAND_UNAVAILABLE';
      if (!action) return new Response(null, { status: 503, headers: noStore });
      if (code === 'RENEWAL_NOT_SETTLED') return response({ code }, 202);
      if (['RENEWAL_CUTOFF_PASSED', 'BASELINE_NOT_INITIALIZED', 'RENEWAL_CONFLICT', 'BRAND_POLICY_CHANGED'].includes(code)) {
        return response({ code }, 409);
      }
      const unavailable = ['CHAIN_UNAVAILABLE', 'MISSING_BRAND_FILE', 'BRAND_UNAVAILABLE'].includes(code);
      return response({ code }, unavailable ? 503 : 422);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.href.includes('?')) return new Response(null, { status: 404, headers: noStore });
    if (operators.has(url.pathname)) {
      if (!await authorized(request, env.BRAND_OPERATOR_TOKEN)) return new Response(null, { status: 404, headers: noStore });
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...noStore, Allow: 'POST' } });
      if (await hasBody(request)) return response({ code: 'OPERATOR_BODY_UNSUPPORTED' }, 400);
      return slot(env).fetch(new Request(`https://brand.internal${url.pathname}`, { method: 'POST' }));
    }
    if (!publicPaths.has(url.pathname)) return new Response(null, { status: 404, headers: noStore });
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
