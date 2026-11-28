import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ConcordiumGRPCWebClient } from '@concordium/web-sdk';
import { createBuyerActions } from '../site/buyer.mjs';
import { createFinalizedGrantReader, TESTNET_NODE } from '../site/chain.mjs';
import { checkFinishedRelease } from '../site/check-finished-release.mjs';
import { TRUSTED_DEPLOYMENTS } from '../site/deployments.mjs';
import { verifyFinishedExtension } from '../site/existing-rights.mjs';
import { verifyFinishedReleaseAuthority } from '../site/finished-release-authority.mjs';
import { checkOfferDecision } from '../site/offer-decision.mjs';
import {
  checkReplayPurchaseControls, matchesCutoffRecord, matchesFundingApproval, matchesScheduledRun,
} from '../site/hosted-replay.mjs';
import { ensure } from '../site/rights-scope.mjs';

const campaignDirectory = new URL('../examples/testnet-workspace-renewal/', import.meta.url);

export async function loadDemoEvidence() {
  const [manifest, config, cutoff, media, authorization, card] = await Promise.all([
    readFile(new URL('agent-campaign.json', campaignDirectory), 'utf8').then(JSON.parse),
    readFile(new URL('extension-policy.json', campaignDirectory), 'utf8').then(JSON.parse),
    readFile(new URL('cutoff-record.json', campaignDirectory), 'utf8').then(JSON.parse),
    readFile(new URL('campaign.mp4', campaignDirectory)),
    readFile(new URL('extension-approval.json', campaignDirectory)),
    readFile(new URL('../site/agents/licence-agent-1389.json', import.meta.url)),
  ]);
  return { manifest, config, cutoff, file: new Blob([media], { type: 'video/mp4' }),
    authorization: new Blob([authorization]), card: new Blob([card]) };
}

export function createDemoReadClient(fetchImpl = fetch, timeoutMs = 10_000) {
  const url = new URL(TESTNET_NODE);
  return new ConcordiumGRPCWebClient(url.protocol + '//' + url.hostname, Number(url.port), {
    timeout: timeoutMs,
    fetch(resource, options) {
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
      return fetchImpl(resource, { ...options, signal });
    },
  });
}

function verificationOperations(tx) {
  const client = createDemoReadClient();
  const readGrant = createFinalizedGrantReader(tx, { client });
  return {
    readGrant,
    decision: (input) => checkOfferDecision(input, { client, readGrant }),
    release: (input) => checkFinishedRelease(input, { mode: 'historical', readGrant,
      verifyAuthorization: (input, options) => verifyFinishedExtension(input, { ...options, client }),
      verifyAuthority: (input) => verifyFinishedReleaseAuthority(input, { client }),
    }),
    funding: (grant, txHash) => {
      const deployment = TRUSTED_DEPLOYMENTS.find(({ id }) => id === grant.deployment);
      ensure(deployment?.buyerAuthority, 'WRONG_CONTRACT', 'The recorded mandate needs a trusted buyer-authority deployment.');
      return createBuyerActions(client, deployment).recoverCreation({ txHash, kind: 'mandate' });
    },
    controls: (decision, rejectedOfferId) => checkReplayPurchaseControls(decision, rejectedOfferId, client),
  };
}

export async function verifyDemo(evidence, operations = verificationOperations(evidence.manifest.tx)) {
  const { manifest, config, cutoff, ...handoff } = evidence;
  const report = {
    format: 'cleared.demo-verification/1', status: 'failed', network: 'Concordium Testnet',
    campaign: manifest.name, transaction: manifest.tx, checkedAt: new Date().toISOString(), checks: [],
  };
  async function check(id, label, category, operation) {
    try {
      const result = await operation();
      report.checks.push({ id, label, category, status: category === 'operator-record' ? 'matched' : 'passed' });
      return result;
    } catch (error) {
      report.checks.push({ id, label, category, status: 'failed', code: error.code ?? 'VERIFICATION_FAILED', message: error.message });
      throw error;
    }
  }
  try {
    const grant = await check('settlement', 'Finalized grant, trusted contract and creator payment', 'chain', () => operations.readGrant(manifest.tx));
    report.settlement = { contract: grant.contract, mandateId: grant.mandateId, offerId: grant.offerId,
      buyerTokenId: grant.buyerTokenId, principal: grant.principal, delegate: grant.agent,
      licencePaidMicroCcd: grant.paidMicroCcd, redemptionFeeMicroCcd: grant.feeMicroCcd,
      transaction: grant.tx, blockHash: grant.blockHash };

    const decision = await check('offer-decision', 'Recorded offers reconstructed at the finalized comparison block', 'chain', async () => {
      const result = await operations.decision({ tx: manifest.tx, comparisonBlock: manifest.comparisonBlock,
        offerIds: [cutoff.scheduledRun?.rejectedOfferId, cutoff.scheduledRun?.offerId] });
      ensure(result.matches === true, 'DECISION_MISMATCH', 'The reconstructed choice differs from the finalized purchase.');
      return result;
    });
    await check('funding', 'Finalized agency funding matches the settled mandate', 'chain', async () => {
      const funding = await operations.funding(grant, cutoff.scheduledRun?.fundingTx);
      ensure(matchesFundingApproval(cutoff.scheduledRun, { ...decision, funding }) === true,
        'FUNDING_MISMATCH', 'The funding transaction did not verify against the exact settled mandate.');
      report.fundingTransaction = funding.txHash;
    });
    const release = await check('release', 'Exact MP4, creator signature and registered Agent Card', 'brand-policy',
      () => operations.release({ ...handoff, tx: manifest.tx, config }));
    report.assetSha256 = release.outputSha256;
    report.placement = release.placement;
    await check('purchase-controls', 'Contract accepts the delegate and refuses the wrong caller and terms', 'simulation',
      () => operations.controls(decision, cutoff.scheduledRun.rejectedOfferId));
    await check('eu-refusal', 'The brand verifier refuses the same grant for an EU placement', 'brand-policy', async () => {
      try {
        await operations.release({ ...handoff, tx: manifest.tx,
          config: { ...config, placement: { ...config.placement, territory: 'EU' } } });
      } catch (error) {
        if (error.code === 'SCOPE_MISMATCH') return;
        throw error;
      }
      ensure(false, 'EU_CONTROL_ACCEPTED', 'The EU control unexpectedly passed verification.');
    });
    await check('cutoff-record', 'Recorded schedule and synthetic cutoff observations match the grant', 'operator-record', async () => {
      ensure(matchesCutoffRecord(cutoff, { ...decision, outputSha256: release.outputSha256 }) === true &&
        matchesScheduledRun(cutoff, decision) === true,
      'CUTOFF_RECORD_MISMATCH', 'The operator record is inconsistent with the verified purchase or recorded schedule.');
      report.operatorRecord = {
        capturedOn: cutoff.capturedOn, clockMode: cutoff.clockMode,
        usSamples: cutoff.scheduledRun.continuity.usObservations.length,
        euSamples: cutoff.scheduledRun.continuity.euObservations.length,
        evidence: 'Checked-in operator observations checked for consistency with the finalized grant.',
      };
    });
    report.status = 'passed';
  } catch {
    // The failed required check remains in the report. Later checks are incomplete.
  }
  return report;
}

function ccd(microCcd) {
  const value = BigInt(microCcd);
  return String(value / 1_000_000n) + '.' + String(value % 1_000_000n).padStart(6, '0') + ' test CCD';
}

export function formatDemoReport(report) {
  const lines = ['Cleared recorded Testnet renewal', report.campaign ?? '', ''];
  for (const check of report.checks) {
    const status = { passed: 'PASS', matched: 'MATCHED RECORD', failed: 'FAIL' }[check.status];
    lines.push(status + '  ' + check.label);
    if (check.message) lines.push('  ' + check.code + ' — ' + check.message);
  }
  if (report.operatorRecord) lines.push('', report.operatorRecord.evidence,
    'Synthetic accelerated clock. US samples ' + report.operatorRecord.usSamples + ', EU samples ' + report.operatorRecord.euSamples + '.');
  if (report.settlement) lines.push('', 'Licence payment  ' + ccd(report.settlement.licencePaidMicroCcd),
    'Recorded redemption fee  ' + ccd(report.settlement.redemptionFeeMicroCcd));
  if (report.transaction) lines.push('', 'Settlement  https://ccdexplorer.io/testnet/transaction/' + report.transaction);
  if (report.fundingTransaction) lines.push('Agency funding  https://ccdexplorer.io/testnet/transaction/' + report.fundingTransaction);
  if (report.assetSha256) lines.push('MP4 SHA-256  ' + report.assetSha256);
  lines.push('', report.status === 'passed' ? 'All seven required checks completed.' : 'Verification incomplete. A required check failed.');
  return lines.join('\n');
}

export async function runDemoCli({ argv = process.argv.slice(2), load = loadDemoEvidence, verify = verifyDemo, timeoutMs = 60_000 } = {}) {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: false });
  if (values.help) {
    console.log('npm run verify:demo -- [--json]\nVerify the recorded renewal using public Testnet reads and the checked-in fixtures.\nRequires access to the Concordium Testnet node. Purchase controls use read-only contract simulations.\nThe command reports incomplete verification if public reads take longer than 60 seconds.');
    return;
  }
  let evidence;
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    const report = {
      format: 'cleared.demo-verification/1', status: 'failed', network: 'Concordium Testnet',
      campaign: evidence?.manifest.name, transaction: evidence?.manifest.tx, checkedAt: new Date().toISOString(),
      checks: [{ id: 'timeout', label: 'Complete public Testnet verification', category: 'availability', status: 'failed',
        code: 'VERIFICATION_TIMEOUT', message: 'The public reads did not finish before the command deadline. Verification is incomplete.' }],
    };
    const output = values.json ? JSON.stringify(report, null, 2) : formatDemoReport(report);
    // Flush the failed report before stopping any network handles still held by the SDK.
    process.stdout.write(output + '\n', () => process.exit(1));
  }, timeoutMs);
  try {
    evidence = await load();
    const report = await verify(evidence);
    if (expired) return;
    console.log(values.json ? JSON.stringify(report, null, 2) : formatDemoReport(report));
    if (report.status !== 'passed') process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runDemoCli().catch((error) => {
    console.error('Verification failed — ' + (error.code ? error.code + ' ' : '') + error.message);
    process.exitCode = 1;
  });
}
