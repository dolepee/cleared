import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AccountAddress } from '@concordium/web-sdk';
import {
  createCampaignProject, hashCampaignFile, MAX_CAMPAIGN_REVISIONS, planCampaignRevision,
  readCampaignProject, reviseCampaignProject,
} from '../campaign-revisions.mjs';

const placement = {
  licensee: ' North Brisa ',
  channel: 'paid-social',
  territory: 'US',
  start: '2026-12-01',
  endExclusive: '2026-12-31',
};
const creator = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(1)));
const audioCreator = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(2)));
const components = {
  video: { assetHash: '11'.repeat(32), creator, agreementRef: 'picture-1', approvalRef: '22'.repeat(32) },
  audio: { assetHash: '33'.repeat(32), creator: audioCreator, agreementRef: 'soundtrack-1' },
};
const outputHash = 'a1'.repeat(32);
const draft = { placement, components, outputHash };

function start() {
  return createCampaignProject({ projectId: ' campaign-1 ', ...draft });
}

test('keeps two required sources and lists affected components across three revisions', async () => {
  const original = await start();
  const firstPlan = planCampaignRevision(original);
  assert.equal(original.projectId, 'campaign-1');
  assert.equal(firstPlan.revision.placement.licensee, 'North Brisa');
  assert.deepEqual(firstPlan.affected, ['video', 'audio']);
  assert.equal(firstPlan.outputChanged, true);
  assert.equal(firstPlan.components.video.status, 'check-approval');
  assert.equal(firstPlan.components.audio.status, 'needs-approval');
  const { approvalRef: initialPin, ...videoWithoutPin } = firstPlan.revision.components.video;
  const alternate = {
    video: videoWithoutPin,
    audio: { assetHash: '44'.repeat(32), creator: audioCreator, agreementRef: 'soundtrack-2', approvalRef: '55'.repeat(32) },
  };
  const nextOutput = 'b2'.repeat(32);
  const second = await reviseCampaignProject(original, {
    expectedHead: original.headId, placement, components: alternate, outputHash: nextOutput,
  });
  const secondPlan = planCampaignRevision(second);
  assert.deepEqual(secondPlan.affected, ['audio']);
  assert.equal(secondPlan.outputChanged, true);
  assert.deepEqual(secondPlan.components.audio.sourceChanges, ['assetHash', 'agreementRef', 'approvalRef']);
  assert.equal(secondPlan.components.video.status, 'retained-approval');
  assert.equal(secondPlan.revision.components.video.approvalRef, initialPin);
  assert.equal(secondPlan.revision.previousId, original.headId);
  const third = await reviseCampaignProject(second, {
    expectedHead: second.headId, placement: { ...placement, territory: 'CA' }, components: alternate, outputHash: nextOutput,
  });
  const thirdPlan = planCampaignRevision(third);
  assert.deepEqual(thirdPlan.placementChanges, ['territory']);
  assert.deepEqual(thirdPlan.affected, ['video', 'audio']);
  assert.equal(thirdPlan.outputChanged, false);
  assert.equal(thirdPlan.components.audio.status, 'retained-approval');
  assert.equal(third.revisions.length, 3);
  assert.equal(original.revisions.length, 1);
  assert.equal(third.revisions[1].previousId, third.revisions[0].id);
});

test('requires an explicit current predecessor, deduplicates a repeated save and freezes revisions', async () => {
  const project = await start();
  assert.equal(await reviseCampaignProject(project, { ...draft, expectedHead: project.headId }), project);
  const changed = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId, placement: { ...placement, channel: 'organic-social' },
  });
  await assert.rejects(reviseCampaignProject(changed, {
    ...draft, expectedHead: project.headId,
  }), { code: 'STALE_CAMPAIGN' });
  assert.throws(() => { changed.revisions[0].components.video.agreementRef = 'injected'; }, TypeError);
  assert.throws(() => planCampaignRevision(JSON.parse(JSON.stringify(project))), { code: 'INVALID_CAMPAIGN' });
});

test('clears omitted approval references when a dependency changes and allows explicit removal', async () => {
  const project = await start();
  const updated = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId,
    components: {
      ...components,
      video: { assetHash: components.video.assetHash, creator, agreementRef: 'replacement-agreement' },
    },
  });
  assert.equal(planCampaignRevision(updated).components.video.status, 'needs-approval');
  assert.equal(updated.revisions.at(-1).components.video.approvalRef, null);
  const removed = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId,
    components: { ...components, video: { ...components.video, approvalRef: null } },
  });
  assert.deepEqual(planCampaignRevision(removed).components.video.sourceChanges, ['approvalRef']);
});

test('verifies portable history fingerprints and supports pinning an independent expected head', async () => {
  const project = await start();
  const later = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId, placement: { ...placement, endExclusive: '2027-01-10' },
  });
  const exported = JSON.stringify(later);
  const restored = await readCampaignProject(new Blob([exported]), { expectedHead: later.headId });
  assert.deepEqual(restored, later);
  const mutated = JSON.parse(exported);
  mutated.revisions[0].components.video.approvalRef = '55'.repeat(32);
  await assert.rejects(readCampaignProject(JSON.stringify(mutated)), { code: 'INVALID_CAMPAIGN' });
  mutated.revisions = [...later.revisions].reverse();
  await assert.rejects(readCampaignProject(JSON.stringify(mutated)), { code: 'INVALID_CAMPAIGN' });
  await assert.rejects(readCampaignProject(JSON.stringify(project), { expectedHead: later.headId }), { code: 'STALE_CAMPAIGN' });
  await assert.rejects(readCampaignProject('['.repeat(129 * 1024)), { code: 'INVALID_CAMPAIGN' });
});

test('restores a brand pairing policy, retains it through a revision and detects removal from saved history', async () => {
  const legacy = await start();
  const looseComponents = {
    video: { ...components.video, requireExactPair: false },
    audio: { ...components.audio, requireExactPair: false },
  };
  assert.equal(await reviseCampaignProject(legacy, { ...draft, expectedHead: legacy.headId, components: looseComponents }), legacy);
  const strict = await reviseCampaignProject(legacy, {
    ...draft, expectedHead: legacy.headId,
    components: { ...components, video: { ...components.video, requireExactPair: true } },
  });
  const restored = await readCampaignProject(JSON.stringify(strict), { expectedHead: strict.headId });
  assert.equal(restored.revisions[0].id, legacy.headId);
  assert.equal(restored.revisions[0].components.video.requireExactPair, undefined);
  assert.equal(restored.revisions[1].components.video.requireExactPair, true);

  const revised = await reviseCampaignProject(restored, { ...draft, expectedHead: restored.headId,
    placement: { ...placement, territory: 'CA' } });
  assert.equal(revised.revisions.at(-1).components.video.requireExactPair, true);
  const edited = JSON.parse(JSON.stringify(revised));
  delete edited.revisions.at(-1).components.video.requireExactPair;
  await assert.rejects(readCampaignProject(JSON.stringify(edited)), { code: 'INVALID_CAMPAIGN' });

  const looseRevision = { ...draft, placement: { ...placement, territory: 'CA' }, components: looseComponents };
  const reset = await reviseCampaignProject(revised, { ...looseRevision, expectedHead: revised.headId });
  assert.equal(reset.revisions.at(-1).components.video.requireExactPair, false);
  assert.deepEqual(planCampaignRevision(reset).affected, ['video']);
  const reopened = await readCampaignProject(JSON.stringify(reset), { expectedHead: reset.headId });
  assert.equal(reopened.revisions.at(-1).components.video.requireExactPair, false);
  assert.equal(await reviseCampaignProject(reopened, { ...looseRevision, expectedHead: reopened.headId }), reopened);
});

test('pins the delivered MP4 hash without treating output-only changes as source changes', async () => {
  const project = await start();
  const changed = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId, outputHash: 'c3'.repeat(32),
  });
  const plan = planCampaignRevision(changed);
  assert.notEqual(changed.headId, project.headId);
  assert.equal(plan.outputChanged, true);
  assert.deepEqual(plan.affected, []);
  assert.equal(plan.components.video.status, 'retained-approval');
  const corrupt = JSON.parse(JSON.stringify(changed));
  corrupt.revisions.at(-1).outputHash = outputHash;
  await assert.rejects(readCampaignProject(JSON.stringify(corrupt)), { code: 'INVALID_CAMPAIGN' });
  await assert.rejects(createCampaignProject({ projectId: project.projectId, placement, components }), { code: 'INVALID_CAMPAIGN' });
});

test('binds a purchase reference to a new revision and restores it as an unverified candidate', async () => {
  const project = await start();
  const purchaseTx = 'f6'.repeat(32);
  const recorded = await reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId,
    components: { ...components, video: { ...components.video, purchaseTx } },
  });
  const plan = planCampaignRevision(recorded);
  assert.notEqual(recorded.headId, project.headId);
  assert.equal(plan.outputChanged, false);
  assert.deepEqual(plan.affected, ['video']);
  assert.deepEqual(plan.components.video.sourceChanges, ['purchaseTx']);
  assert.equal(plan.components.video.status, 'retained-approval');
  const imported = await readCampaignProject(JSON.stringify(recorded), { expectedHead: recorded.headId });
  assert.equal(imported.revisions.at(-1).components.video.purchaseTx, purchaseTx);
  const next = await reviseCampaignProject(imported, {
    ...draft, expectedHead: imported.headId, placement: { ...placement, territory: 'CA' },
  });
  assert.equal(next.revisions.at(-1).components.video.purchaseTx, purchaseTx);

  const altered = JSON.parse(JSON.stringify(recorded));
  altered.revisions.at(-1).components.video.purchaseTx = '01'.repeat(32);
  await assert.rejects(readCampaignProject(JSON.stringify(altered)), { code: 'INVALID_CAMPAIGN' });
  delete altered.revisions.at(-1).components.video.purchaseTx;
  await assert.rejects(readCampaignProject(JSON.stringify(altered)), { code: 'INVALID_CAMPAIGN' });
  await assert.rejects(reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId,
    components: { ...components, video: { ...components.video, purchaseTx: purchaseTx.toUpperCase() } },
  }), { code: 'INVALID_CAMPAIGN' });
});

test('drops the old transaction when the source or its approval changes', async () => {
  const purchaseTx = 'f6'.repeat(32);
  const project = await createCampaignProject({
    ...draft, projectId: 'linked-campaign',
    components: { ...components, video: { ...components.video, purchaseTx } },
  });
  for (const replacement of [
    { approvalRef: 'e5'.repeat(32) },
    { assetHash: 'c3'.repeat(32) },
    { approvalRef: null },
    { purchaseTx: null },
  ]) {
    const updated = await reviseCampaignProject(project, {
      ...draft, expectedHead: project.headId,
      components: { ...components, video: { ...components.video, purchaseTx, ...replacement } },
    });
    assert.notEqual(updated.headId, project.headId);
    assert.equal(updated.revisions.at(-1).components.video.purchaseTx, null);
  }
  await assert.rejects(createCampaignProject({
    ...draft, projectId: 'no-approval',
    components: { ...components, audio: { ...components.audio, purchaseTx } },
  }), { code: 'INVALID_CAMPAIGN' });
});

test('bounds revision count and rejects unsupported media roles or fields', async () => {
  let project = await start();
  for (let i = 1; i < MAX_CAMPAIGN_REVISIONS; i++) {
    project = await reviseCampaignProject(project, {
      ...draft, expectedHead: project.headId, placement: { ...placement, channel: `placement-${i}` },
    });
  }
  await assert.rejects(reviseCampaignProject(project, {
    ...draft, expectedHead: project.headId,
  }), { code: 'CAMPAIGN_LIMIT' });
  await assert.rejects(createCampaignProject({
    ...draft, projectId: project.projectId, components: { ...components, image: components.video },
  }), { code: 'INVALID_CAMPAIGN' });
  await assert.rejects(createCampaignProject({
    ...draft, projectId: project.projectId, placement: { ...placement, cap: '1' },
  }), { code: 'INVALID_CAMPAIGN' });
});

test('fingerprints immutable bytes only once per file, including concurrent calls', async () => {
  class ObservedBlob extends Blob {
    reads = 0;

    async arrayBuffer() {
      this.reads += 1;
      return super.arrayBuffer();
    }
  }
  const file = new ObservedBlob(['approved attachment']);
  const expected = createHash('sha256').update('approved attachment').digest('hex');
  assert.deepEqual(await Promise.all([hashCampaignFile(file), hashCampaignFile(file)]), [expected, expected]);
  assert.equal(await hashCampaignFile(file), expected);
  assert.equal(file.reads, 1);
  await assert.rejects(hashCampaignFile(new Blob()), { code: 'INVALID_CAMPAIGN' });
});
