import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import cutoff from '../../examples/testnet-workspace-renewal/cutoff-record.json' with { type: 'json' };
import legacyCutoff from '../../examples/testnet-workspace-renewal/legacy-cutoff-record.json' with { type: 'json' };
import { matchesCutoffRecord } from '../hosted-replay.mjs';

const grant = {
  tx: '47587fc340f95601c50118c5b047e0b05a7d0dd399a3f249b52b3b1c97152ea2',
  grantedAtMs: Date.parse('2026-11-26T10:27:36.495Z'),
  assetHash: 'c78d1a225a3e12110937ed7feb6bc55d089e3a6a99dc3b0455487acdcb165762',
  runStart: '2026-12-12', runEnd: '2026-12-19', territory: 'US',
};
const comparisonBlock = '2192a64075fddc39a35c356379c4441dbcf0d633bbb7c21a54239e3301a72b70';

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
  assert(!matchesCutoffRecord({ ...cutoff, firstAppliedObservationAt: '2026-11-26T10:27:36.494Z' }, { grant, comparisonBlock, outputSha256 }));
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
