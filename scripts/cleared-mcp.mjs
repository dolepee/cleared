import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createBuyerActions, parseCcd, PurchaseError, validateBrief } from '../site/buyer.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { prepareExistingRights, verifyFinishedExtensionTerms } from '../site/existing-rights.mjs';
import { checkOfferDecision } from '../site/offer-decision.mjs';
import { ensure, normalizeRightsScope, plainObject, utcDay, VerificationError } from '../site/rights-scope.mjs';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().trim().min(1);
const manifestSchema = z.strictObject({
  name: text.max(120), file: text, policy: text, authorization: text, card: text,
  tx: hash.optional(), comparisonBlock: hash.optional(),
});
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

async function loadCampaign(path) {
  const manifest = manifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const fromManifest = (file) => resolve(dirname(path), file);
  const [config, file, authorization, card] = await Promise.all([
    readFile(fromManifest(manifest.policy), 'utf8').then(JSON.parse),
    openAsBlob(fromManifest(manifest.file)),
    openAsBlob(fromManifest(manifest.authorization)),
    openAsBlob(fromManifest(manifest.card)),
  ]);
  const expected = config?.expected;
  ensure(config?.mode === 'finished-file' && config.evidence === 'paid' && plainObject(expected?.agent) &&
    hash.safeParse(expected.termsDigest).success, 'INVALID_BRIEF', 'Use a brand-pinned paid finished-ad policy.');
  const { creator, agreementRef } = expected;
  const scope = normalizeRightsScope({ ...config.placement, creator, agreementRef }, { requireAgreement: true });
  return { ...manifest, config, expected, scope, file, authorization, card };
}

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const blocked = (code, message) => ({ status: 'blocked', code, message });

async function confirmedPurchase(campaign, tx, requested) {
  const [grant, decision] = await Promise.all([
    checkFinishedRelease({ ...campaign, tx, requested }, { mode: 'historical' }),
    checkOfferDecision({ tx, comparisonBlock: campaign.comparisonBlock, discover: true }),
  ]);
  ensure(decision.matches, 'DECISION_MISMATCH', 'The finalized purchase differs from the reconstructed offer decision.');
  return {
    status: 'verified_settlement', placement: grant.placement, outputSha256: grant.outputSha256,
    licencePaidMicroCcd: grant.purchases[0].paidMicroCcd, newLicenceSpendMicroCcd: '0',
    selectedOfferId: decision.selectedOfferId, comparisonBlock: decision.comparisonBlock,
    offers: decision.choices.filter(({ id }) => decision.placementOfferIds.includes(id)),
    transaction: tx, explorer: `https://ccdexplorer.io/testnet/transaction/${tx}`,
  };
}

async function assess(campaign, { media, licenceCapCcd, ...intended }) {
  if (media === 'changed') return blocked('NEW_CLEARANCE_REQUIRED', 'A changed cut needs its own rights check. Ask for the exact new cut and source permissions.');
  if (media === 'unclear') return blocked('CONFIRM_CUT', 'Confirm whether the delivered MP4 changes before applying a whole-cut renewal.');
  const { creator, agreementRef, ...placement } = campaign.scope;
  const requested = normalizeRightsScope({ ...intended, creator, agreementRef }, { requireAgreement: true });
  ensure(Object.keys(campaign.scope).every((key) => campaign.scope[key] === requested[key]),
    'SCOPE_MISMATCH', 'The requested licensee, channel, territory or dates differ from the brand-approved placement. Ask the brand for a new policy and creator approval.');
  if (campaign.tx) return confirmedPurchase(campaign, campaign.tx, requested);

  const asset = await prepareExistingRights({ ...requested, file: campaign.file });
  const brief = await validateBrief(asset);
  brief.termsDigest = campaign.expected.termsDigest;
  const buyer = createBuyerActions();
  const mandate = await buyer.findPurchaseMandate({ account: campaign.expected.agent.principal, brief, expectedTermsDigest: brief.termsDigest });
  if (mandate) {
    ensure(mandate.termsMatch, 'MANDATE_TERMS_CHANGED', 'An indexed mandate exists for different terms. Ask the agency to check it.');
    if (mandate.txHash) return confirmedPurchase(campaign, mandate.txHash, requested);
    const inspection = await buyer.inspectMandate(mandate.id);
    ensure(inspection?.isOpen, 'MANDATE_STATE_CHANGED', 'The mandate changed during verification. Recheck its indexed state before continuing.');
    if (inspection.expired || inspection.authority === 'changed') {
      const code = inspection.expired ? 'MANDATE_EXPIRED' : 'BUYER_AUTHORITY_CHANGED';
      return { ...blocked(code, 'Ask the funding agency to cancel unused escrow before preparing a replacement mandate.'), mandateId: mandate.id };
    }
    ensure(inspection.authority === 'current', 'BUYER_AUTHORITY_UNAVAILABLE', 'The registry did not confirm the delegate. Recheck the mandate before continuing.');
    return { status: 'agency_review_required', mandateId: mandate.id, authority: 'current',
      message: 'Review the existing escrow and delegate in the agency workspace.' };
  }
  if (licenceCapCcd === undefined) return blocked('LICENCE_CAP_REQUIRED', 'Ask for the agency’s separate licence ceiling in test CCD.');
  const capMicroCcd = parseCcd(licenceCapCcd);
  if (capMicroCcd === 0n) return blocked('ZERO_LICENCE_CAP', 'The agency has authorized no new licence spend.');
  ensure(utcDay(placement.start) > BigInt(Date.now()), 'EXTENSION_TOO_LATE', 'A new grant must finalize before the requested placement starts.');
  await verifyFinishedExtensionTerms({ approval: JSON.parse(await campaign.authorization.text()), scope: requested,
    assetHash: brief.assetHash, termsDigest: brief.termsDigest });
  const plan = await buyer.plan({ ...brief, capMicroCcd });
  if (!plan.selected) return blocked('NO_MATCHING_OFFER', 'No live offer matches the signed terms and licence cap.');
  return { status: 'agency_approval_required', offerId: plan.selected.id,
    priceMicroCcd: plan.selected.price, comparisonBlock: plan.snapshot,
    message: 'Review this exact offer in the agency workspace before funding a mandate.' };
}

export function createClearedMcpServer(campaign) {
  const server = new McpServer({ name: 'cleared', version: '1.0.0' }, {
    instructions: 'Interpret a producer brief and use check_campaign_rights for a decision. Ask about ambiguous channel, territory, dates or edits. Media spend is separate from licence approval. Both tools are read-only and return evidence or the next human decision.',
  });
  const readOnly = { readOnlyHint: true, openWorldHint: true };
  server.registerTool('get_campaign_context', {
    description: 'Read the trusted campaign name, original cutoff and brand-approved extension for the fixed MP4.',
    annotations: readOnly,
  }, () => {
    const { licensee, channel, territory, start, endExclusive } = campaign.scope;
    return result({ campaign: campaign.name, originalCutoffUtc: start,
      brandPlacement: { licensee, channel, territory, start, endExclusive }, network: 'Concordium testnet' });
  });
  server.registerTool('check_campaign_rights', {
    description: 'Check the requested exact placement against the fixed campaign. Reconstruct a finalized purchase or quote an exact live offer for agency approval. This cannot sign, fund or publish.',
    annotations: readOnly,
    inputSchema: {
      licensee: text.max(180).describe('The actual requested brand or licensee, using the campaign context if the producer keeps it unchanged.'),
      channel: text.max(32).describe('Requested channel, such as paid-social or organic.'),
      territory: text.max(32).describe('Requested territory such as US, EU, UK or NG.'),
      start: date.describe('UTC campaign start date.'),
      endExclusive: date.describe('UTC date at which the campaign stops.'),
      media: z.enum(['unchanged', 'changed', 'unclear']).describe('Whether the producer wants different delivered MP4 bytes.'),
      licenceCapCcd: z.string().regex(/^\d{1,20}(?:\.\d{1,6})?$/).optional().describe('Explicitly approved licence ceiling in test CCD, separate from ad spend.'),
    },
  }, async (input) => {
    try {
      return result(await assess(campaign, input));
    } catch (error) {
      return result(error instanceof VerificationError || error instanceof PurchaseError
        ? blocked(error.code, error.message)
        : blocked('VERIFICATION_UNAVAILABLE', 'Could not complete the rights check. Retry before relying on the result.'));
    }
  });
  return server;
}

async function main() {
  const { values } = parseArgs({ options: { campaign: { type: 'string' } } });
  ensure(values.campaign, 'INVALID_CAMPAIGN', 'Supply --campaign with a trusted local campaign manifest.');
  const campaign = await loadCampaign(resolve(values.campaign));
  await createClearedMcpServer(campaign).connect(new StdioServerTransport());
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(`Cleared MCP could not start: ${error.message}`);
    process.exitCode = 1;
  });
}
