import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { unzipSync } from 'fflate';
import cutoff from '../../examples/testnet-workspace-renewal/cutoff-record.json' with { type: 'json' };
import legacyCutoff from '../../examples/testnet-workspace-renewal/legacy-cutoff-record.json' with { type: 'json' };
import { matchesCutoffRecord, packageReplayEvidence } from '../hosted-replay.mjs';

const grant = {
  tx: '1ec39f982c653e067ec3554d2ae3777139377165a98d8baa4a58d6fa8708d961',
  grantedAtMs: Date.parse('2026-11-26T11:41:36.495Z'),
  assetHash: '45ca8474359cd2d5e873089ac7b173077704344398bac2239863ccc939c2c610',
  runStart: '2026-12-14', runEnd: '2026-12-21', territory: 'US',
};
const comparisonBlock = 'fc986fd396869ea6600497a56b603afc7c62d9656cf4c34b6c0b78a679252996';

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
  assert(!matchesCutoffRecord({ ...cutoff, firstAppliedObservationAt: '2026-11-26T11:41:36.494Z' }, { grant, comparisonBlock, outputSha256 }));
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
