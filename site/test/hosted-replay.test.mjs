import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { AccountAddress, BlockHash, ContractAddress, Parameter, ReceiveName } from '@concordium/web-sdk';
import cutoff from '../../examples/testnet-workspace-renewal/cutoff-record.json' with { type: 'json' };
import legacyCutoff from '../../examples/testnet-workspace-renewal/legacy-cutoff-record.json' with { type: 'json' };
import { checkReplayPurchaseControls, currentTestnetBadgeUrl, matchesCutoffRecord, matchesFundingApproval, matchesScheduledRun, packageReplayEvidence } from '../hosted-replay.mjs';

const grant = {
  tx: '2ce7a7268141d104cf095b16ba8345337f70474cef65b774d63197d142a93d15',
  grantedAtMs: '1795767925433',
  mandateId: '19', offerId: '31', paidMicroCcd: '650000',
  principal: '3sEfMd2vtYC3dMr3umw7d5geh1CKkBMHrd3yE1kuspdmXyusBn',
  agent: '4dxuzjaQ2EsKTocyfwxZrReNCrP5z5gtDHacfXnXERJ2zcjvJb',
  buyerTokenId: '1389', buyerWalletNonce: '1',
  termsDigest: '0303a3ca25eb37a1fb5bd86ae2d1d46229c17bd0216958297c041905e55b8859',
  deployment: 'keyed-campaign-purchase',
  assetHash: '45ca8474359cd2d5e873089ac7b173077704344398bac2239863ccc939c2c610',
  runStart: '2026-12-14', runEnd: '2026-12-21', territory: 'US',
};
const comparisonBlock = 'ed7b58d48653ebe6917d4933b8b1e324713944844d672fac31f65768890c4099';

test('the recorded purchase controls change just one input against the same deployed contract and block', async () => {
  const contract = ContractAddress.create(13103, 0);
  const method = ReceiveName.fromString('cleared.redeem');
  const rejected = (rejectReason) => ({
    tag: 'failure', reason: { tag: 'RejectedReceive', rejectReason, contractAddress: contract, receiveName: method },
  });
  const expected = [
    [grant.agent, '13000000000000001f00000000000000', { tag: 'success' }],
    [grant.principal, '13000000000000001f00000000000000', rejected(-4)],
    [grant.agent, '13000000000000001e00000000000000', rejected(-11)],
  ];
  let calls = 0;
  const decision = { grant, comparisonBlock };
  await checkReplayPurchaseControls(decision, '30', {
    async invokeContract(request, block) {
      const [invoker, parameter, result] = expected[calls++];
      assert.equal(AccountAddress.toBase58(request.invoker), invoker);
      assert.equal(Parameter.toHexString(request.parameter), parameter);
      assert(ContractAddress.equals(request.contract, contract));
      assert.equal(ReceiveName.toString(request.method), 'cleared.redeem');
      assert.equal(BlockHash.toHexString(block), comparisonBlock);
      return result;
    },
  });
  assert.equal(calls, expected.length);

  calls = 0;
  await assert.rejects(checkReplayPurchaseControls(decision, '30', {
    async invokeContract() {
      const result = expected[calls++][2];
      if (calls === 2) return { tag: 'failure', reason: { tag: 'OutOfEnergy' } };
      return result;
    },
  }), /did not return the expected/);
});

test('the live badge link uses the exact Testnet buyer token', () => {
  assert.equal(currentTestnetBadgeUrl(grant.buyerTokenId),
    'https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9VwivV2xzGWQn1UKwR?network=testnet');
  assert.equal(currentTestnetBadgeUrl('1324'),
    'https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9UiacwMYfLPy5bqkhG?network=testnet');
  for (const invalid of [null, 1389, '01389', '18446744073709551616', '1389?network=mainnet']) {
    assert.equal(currentTestnetBadgeUrl(invalid), null);
  }
});

test('the recorded cutoff is presented for the exact settled grant and uploaded verification copy', async () => {
  const file = await readFile(new URL('../../examples/testnet-workspace-renewal/campaign.mp4', import.meta.url));
  const outputSha256 = createHash('sha256').update(file).digest('hex');
  assert(matchesCutoffRecord(cutoff, { grant, comparisonBlock, outputSha256 }));
  assert(!matchesCutoffRecord(cutoff, { grant, comparisonBlock, outputSha256: 'a'.repeat(64) }));
  assert(!matchesCutoffRecord(cutoff, { grant, comparisonBlock: 'a'.repeat(64), outputSha256 }));
  const { comparisonBlock: recordedBlock, ...incompleteRecord } = cutoff;
  assert(!matchesCutoffRecord(incompleteRecord, { grant, comparisonBlock: recordedBlock, outputSha256 }));
  assert(!matchesCutoffRecord({ ...cutoff, eu: { ...cutoff.eu, endExclusive: grant.runEnd } },
    { grant, comparisonBlock, outputSha256 }));
  assert(!matchesCutoffRecord({ ...cutoff, mediaRequest: 'byte-range' },
    { grant, comparisonBlock, outputSha256 }));
  const { firstAppliedObservationAt: observed, ...withoutObservation } = cutoff;
  assert(!matchesCutoffRecord(withoutObservation, { grant, comparisonBlock, outputSha256 }));
  assert(!matchesCutoffRecord({ ...withoutObservation, applicationAlarmAt: observed }, { grant, comparisonBlock, outputSha256 }));
  assert(!matchesCutoffRecord({ ...cutoff, firstAppliedObservationAt: cutoff.us.wallClockCutoff }, { grant, comparisonBlock, outputSha256 }));
  const beforeGrant = new Date(Number(grant.grantedAtMs) - 1).toISOString();
  assert(!matchesCutoffRecord({ ...cutoff, firstAppliedObservationAt: beforeGrant }, { grant, comparisonBlock, outputSha256 }));
});

test('the funding transaction is matched to the exact settled mandate and agency authority', () => {
  const { mandateId, deployment, principal, agent, buyerTokenId, buyerWalletNonce, termsDigest } = grant;
  const settled = { grant, capMicroCcd: '650000' };
  const run = cutoff.scheduledRun;
  const funding = {
    status: 'finalized', txHash: 'c7ec35dc0edbbe71dc2f9931ba71131d198b678f86bcfabaece45c4d6481a6a4', id: mandateId,
    record: { id: mandateId, deployment, principal, agent, buyerTokenId, buyerWalletNonce,
      terms: { termsDigest }, maxPrice: '650000' },
  };
  assert(matchesFundingApproval(run, { ...settled, funding }));
  assert(!matchesFundingApproval(run, { ...settled, funding: { ...funding, status: 'pending' } }));
  assert(!matchesFundingApproval(run, { ...settled, funding: { ...funding, id: '18' } }));
  assert(!matchesFundingApproval(run, { ...settled, funding: { ...funding, txHash: 'a'.repeat(64) } }));
  for (const change of [{ agent: principal }, { buyerWalletNonce: '7' }, { maxPrice: '800000' },
    { terms: { termsDigest: 'a'.repeat(64) } }]) {
    assert(!matchesFundingApproval(run, { ...settled, funding: { ...funding, record: { ...funding.record, ...change } } }));
  }
});

test('the recorded schedule spans browser closure, the finalized payment, and observed cutoff', () => {
  const decision = {
    grant, capMicroCcd: '650000', selectedOfferId: '31', placementOfferIds: ['30', '31'],
    choices: [{ id: '30', price: '400000', reason: 'wrong channel' }, { id: '31', price: '650000', reason: 'eligible' }],
  };
  const run = cutoff.scheduledRun;
  assert(matchesScheduledRun(cutoff, decision));
  const { continuity } = run;
  const badUsResponse = continuity.usObservations.map((observation, index) =>
    index === 0 ? { ...observation, status: 200 } : observation);
  const badEuResponse = continuity.euObservations.map((observation) =>
    observation.beganMsFromCutoff >= 0 ? { ...observation, status: 206 } : observation);
  for (const change of [
    { operatorBrowserClosedAt: run.grantAt },
    { grantAt: cutoff.firstAppliedObservationAt },
    { producerLicenceCapMicroCcd: '400000' },
    { euWalletRequests: 1 },
    { replayNewSpendMicroCcd: '650000' },
    { continuity: { ...continuity, range: null } },
    { continuity: { ...continuity, usObservations: badUsResponse } },
    { continuity: { ...continuity, euObservations: badEuResponse } },
    { continuity: { ...continuity, usObservations: [null, ...continuity.usObservations] } },
    { continuity: { ...continuity, usObservations: continuity.usObservations.filter(({ beganMsFromCutoff }) => beganMsFromCutoff >= 0) } },
  ]) assert(!matchesScheduledRun({ ...cutoff, scheduledRun: { ...run, ...change } }, decision));
  assert(!matchesScheduledRun(cutoff, { ...decision, placementOfferIds: ['31'] }));
});

test('the historical byte-range record still verifies against its own finalized grant', () => {
  const originalGrant = {
    tx: 'c87c2ce4b188b5d4e6c2dfce1371053a2d0b462825afcf523cb1ff927aac12b9',
    grantedAtMs: Date.parse('2026-11-25T17:01:46Z'),
    assetHash: 'bb2e4c1f74e080d548b9ab8d62e96fcec38812d734106cefcf679ac80e38f132',
    runStart: '2026-12-10', runEnd: '2026-12-17', territory: 'US',
  };
  const original = { grant: originalGrant, outputSha256: originalGrant.assetHash,
    comparisonBlock: '3028cc82357ff2a87d0d6397bccbaa4fe9a5b2d8afed92c53d99f7b6071bb49b' };
  assert(matchesCutoffRecord(legacyCutoff, original));
  assert(!matchesCutoffRecord({ ...legacyCutoff, applicationAlarmAt: legacyCutoff.us.wallClockCutoff }, original));
  assert(!matchesCutoffRecord({ ...legacyCutoff, firstAppliedObservationAt: legacyCutoff.applicationAlarmAt }, original));
});

test('the replay evidence ZIP preserves the exact ad, policy, signed extension and pinned Card bytes', async () => {
  const fixtures = new URL('../../examples/testnet-workspace-renewal/', import.meta.url);
  const parts = {
    file: ['campaign.mp4', new URL('campaign.mp4', fixtures)],
    policy: ['extension-policy.json', new URL('extension-policy.json', fixtures)],
    authorization: ['extension-approval.json', new URL('extension-approval.json', fixtures)],
    card: ['agent-card.json', new URL('../agents/licence-agent-1389.json', import.meta.url)],
  };
  const originals = await Promise.all(Object.entries(parts).map(async ([field, [name, url]]) =>
    ({ field, name, bytes: await readFile(url) })));
  const files = Object.fromEntries(originals.map(({ field, bytes }) => [field, new Blob([bytes])]));

  const archive = await packageReplayEvidence({ ...files, cutoff });
  assert.equal(archive.type, 'application/zip');
  const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  assert.deepEqual(Object.keys(entries).sort(), [...originals.map(({ name }) => name), 'cutoff-record.json'].sort());
  for (const { name, bytes } of originals) assert.deepEqual(Buffer.from(entries[name]), bytes);
  assert.deepEqual(JSON.parse(Buffer.from(entries['cutoff-record.json'])), cutoff);
});
