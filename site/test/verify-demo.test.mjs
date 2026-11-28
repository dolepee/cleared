import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createDemoReadClient, formatDemoReport, loadDemoEvidence, verifyDemo } from '../../scripts/verify-demo.mjs';

test('a stalled verification flushes failed JSON and exits despite a pending network handle', async () => {
  const moduleUrl = new URL('../../scripts/verify-demo.mjs', import.meta.url).href;
  const source = 'import { runDemoCli } from ' + JSON.stringify(moduleUrl) + ';' +
    'setInterval(() => {}, 10000);' +
    'await runDemoCli({ argv: ["--json"], timeoutMs: 20,' +
    'load: async () => ({ manifest: { name: "Stalled fixture", tx: "a".repeat(64) } }),' +
    'verify: () => new Promise(() => {}) });';
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], { timeout: 2000 }), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.killed, false);
    const report = JSON.parse(error.stdout);
    assert.equal(report.status, 'failed');
    assert.equal(report.checks.length, 1);
    assert.equal(report.checks[0].status, 'failed');
    assert.equal(report.checks[0].code, 'VERIFICATION_TIMEOUT');
    assert.equal(report.settlement, undefined);
    return true;
  });
});

test('the public read transport aborts an unreachable request', { timeout: 2000 }, async () => {
  const requests = [];
  const client = createDemoReadClient((url, options) => {
    requests.push(url);
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  }, 20);
  // AbortSignal.timeout is unref'd; the mock has no socket to keep Node alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(client.getConsensusStatus());
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/GetConsensusInfo$/);
  } finally {
    clearInterval(keepAlive);
  }
});

async function recordedRun() {
  const evidence = await loadDemoEvidence();
  const { manifest, config, cutoff } = evidence;
  const run = cutoff.scheduledRun;
  const grant = {
    tx: manifest.tx, contract: '13103,0', deployment: 'keyed-campaign-purchase',
    mandateId: run.mandateId, offerId: run.offerId,
    principal: config.expected.agent.principal, agent: 'test-delegate',
    buyerTokenId: config.expected.agent.buyerTokenId, buyerWalletNonce: '1',
    termsDigest: config.expected.termsDigest, assetHash: cutoff.assetSha256,
    paidMicroCcd: '650000', feeMicroCcd: '45435205', blockHash: 'a'.repeat(64),
    territory: 'US', runStart: config.placement.start, runEnd: config.placement.endExclusive,
    grantedAtMs: String(Date.parse(run.grantAt)),
  };
  const decision = {
    grant, matches: true, capMicroCcd: '650000', comparisonBlock: manifest.comparisonBlock,
    selectedOfferId: run.offerId, placementOfferIds: [run.rejectedOfferId, run.offerId],
    choices: [{ id: run.rejectedOfferId, reason: 'wrong channel', price: '500000' },
      { id: run.offerId, reason: 'selected', price: '650000' }],
  };
  const calls = [];
  const operations = {
    async readGrant(tx) {
      calls.push('grant');
      assert.equal(tx, manifest.tx);
      return grant;
    },
    async decision(input) {
      calls.push('decision');
      assert.deepEqual(input, { tx: manifest.tx, comparisonBlock: manifest.comparisonBlock,
        offerIds: [run.rejectedOfferId, run.offerId] });
      return decision;
    },
    async funding(settlement, txHash) {
      calls.push('funding');
      assert.equal(settlement, grant);
      assert.equal(txHash, run.fundingTx);
      return { status: 'finalized', txHash, id: grant.mandateId,
        record: { id: grant.mandateId, deployment: grant.deployment, principal: grant.principal,
          agent: grant.agent, buyerTokenId: grant.buyerTokenId, buyerWalletNonce: grant.buyerWalletNonce,
          maxPrice: decision.capMicroCcd, terms: { termsDigest: grant.termsDigest } } };
    },
    async release(input) {
      calls.push('release-' + input.config.placement.territory);
      assert.equal(input.tx, manifest.tx);
      assert.equal(input.file, evidence.file);
      assert.equal(input.authorization, evidence.authorization);
      assert.equal(input.card, evidence.card);
      if (input.config.placement.territory === 'EU') {
        throw Object.assign(new Error('Scope refused.'), { code: 'SCOPE_MISMATCH' });
      }
      return { outputSha256: cutoff.assetSha256, placement: config.placement };
    },
    async controls(result, rejectedOfferId) {
      calls.push('simulations');
      assert.equal(result, decision);
      assert.equal(rejectedOfferId, run.rejectedOfferId);
    },
  };
  return { evidence, operations, calls, decision };
}

test('demo verification requires every check and labels recorded observations separately', async () => {
  const { evidence, operations, calls } = await recordedRun();
  const report = await verifyDemo(evidence, operations);
  assert.equal(report.status, 'passed');
  assert.deepEqual(calls, ['grant', 'decision', 'funding', 'release-US', 'simulations', 'release-EU']);
  assert.equal(report.checks.length, 7);
  assert.equal(report.checks.filter(({ status }) => status === 'passed').length, 6);
  assert.equal(report.checks.at(-1).category, 'operator-record');
  assert.equal(report.checks.at(-1).status, 'matched');
  const output = formatDemoReport(report);
  assert.match(output, /MATCHED RECORD/);
  assert.match(output, /Checked-in operator observations/);
  assert.match(output, /Licence payment  0\.650000 test CCD/);
  assert.match(output, /Recorded redemption fee  45\.435205 test CCD/);
});

test('a failed decision, pending funding, unavailable simulation or inconsistent record cannot pass', async (t) => {
  const cases = [
    ['decision differs', 'offer-decision', ({ decision }) => { decision.matches = false; }],
    ['funding is pending', 'funding', ({ operations }) => { operations.funding = async () => ({ status: 'pending' }); }],
    ['simulation unavailable', 'purchase-controls', ({ operations }) => {
      operations.controls = async () => { throw new Error('Testnet unavailable.'); };
    }],
    ['record names another transaction', 'cutoff-record', ({ evidence }) => { evidence.cutoff.tx = 'b'.repeat(64); }],
  ];
  for (const [name, failedId, change] of cases) {
    await t.test(name, async () => {
      const run = await recordedRun();
      change(run);
      const report = await verifyDemo(run.evidence, run.operations);
      assert.equal(report.status, 'failed');
      assert.equal(report.checks.at(-1).id, failedId);
      assert.equal(report.checks.at(-1).status, 'failed');
      assert.doesNotMatch(formatDemoReport(report), /All seven required checks completed/);
    });
  }
});

test('the EU control requires the precise scope refusal, including when the node is unavailable', async (t) => {
  for (const code of [null, 'CHAIN_UNAVAILABLE']) {
    await t.test(code ?? 'unexpected acceptance', async () => {
      const { evidence, operations } = await recordedRun();
      const release = operations.release;
      operations.release = async (input) => {
        if (input.config.placement.territory !== 'EU') return release(input);
        if (code) throw Object.assign(new Error('Node unavailable.'), { code });
        return { outputSha256: evidence.cutoff.assetSha256 };
      };
      const report = await verifyDemo(evidence, operations);
      assert.equal(report.status, 'failed');
      assert.equal(report.checks.at(-1).id, 'eu-refusal');
      assert.equal(report.checks.at(-1).code, code ?? 'EU_CONTROL_ACCEPTED');
      assert.equal(report.operatorRecord, undefined);
    });
  }
});
