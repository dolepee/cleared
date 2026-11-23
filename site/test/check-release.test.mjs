import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountAddress } from '@concordium/web-sdk';
import { strToU8, zipSync } from 'fflate';

const cli = fileURLToPath(new URL('../../scripts/check-release.mjs', import.meta.url));
const creator = AccountAddress.toBase58(AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, () => 1)));
const brand = {
  placement: { licensee: 'Brand', channel: 'paid-social', territory: 'US', start: '2020-01-01', endExclusive: '2020-02-01' },
  expected: { video: { creator, agreementRef: 'Picture' }, audio: { creator, agreementRef: 'Soundtrack' } },
};

function refused(args, reason) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
}

function packageFixture(includeSources) {
  const approval = { format: 'cleared.component-rights/1' };
  const packet = { format: 'cleared.composition-release/1', recipe: {}, approvals: { video: approval, audio: approval } };
  return zipSync({
    'campaign.mp4': Uint8Array.of(1),
    ...(includeSources ? { 'picture.mp4': Uint8Array.of(2), 'soundtrack-original.mp4': Uint8Array.of(3) } : {}),
    'cleared-composition-receipt.json': strToU8(JSON.stringify(packet)),
  }, { level: 0 });
}

test('composition package mode requires a separate brief and refuses legacy flags', () => {
  refused(['--package', 'cut.zip'], /Use --package and --brief/);
  refused(['--package', 'cut.zip', '--brief', 'brand.json', '--file', 'cut.mp4'], /Use --package and --brief/);
  refused(['--package', 'cut.zip', '--brief', 'brand.json', '--historical'], /current composition release/);
  refused(['--package', 'cut.zip', '--brief', 'brand.json', '--card', 'agent.json'], /current composition release/);
  refused(['--file', 'cut.mp4', '--brief', 'brand.json'], /exactly one of --evidence or --tx/);
  refused(['--file', 'cut.mp4', '--brief', 'brand.json', '--tx', '00'.repeat(32), '--video', 'picture.mp4'],
    /Use --video and --audio with --package/);
});

test('finished-ad verification requires both signed authorization and Agent Card', () => {
  const args = ['--file', 'cut.mp4', '--brief', 'brand.json', '--tx', '00'.repeat(32)];
  const expected = /Use --file, --brief, --tx, --authorization and --card together/;
  refused([...args, '--authorization', 'extension.json'], expected);
  refused([...args, '--card', 'agent.json'], expected);
  refused([...args, '--authorization', 'extension.json', '--card', 'agent.json', '--evidence', 'approval.json'], expected);
});

test('composition package mode bounds the brief and requires brand-owned expected agreements', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-check-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const brief = join(directory, 'brand.json');
  const args = ['--package', join(directory, 'missing.zip'), '--brief', brief];
  await writeFile(brief, JSON.stringify({ placement: brand.placement }));
  refused(args, /expected picture and soundtrack agreements/);
  await writeFile(brief, ' '.repeat(16 * 1024 + 1));
  refused(args, /at most 16 KiB/);
  await writeFile(brief, '{');
  refused(args, /valid brand brief JSON/);
});

test('composition package mode opens the canonical ZIP and blocks an expired brand placement', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-check-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const brief = join(directory, 'brand.json');
  const archive = join(directory, 'cut.zip');
  const args = ['--package', archive, '--brief', brief];
  await writeFile(brief, JSON.stringify(brand));
  await writeFile(archive, 'not a ZIP');
  refused(args, /Cleared package under the supported media and receipt limits/);

  await writeFile(archive, packageFixture(true));
  // The placement gate runs before decoding media or checking credentials.
  refused(args, /EXPIRED The requested campaign window has ended/);
  refused([...args, '--video', 'absent.mp4'], /already includes both source tracks/);
});

test('a cut-and-receipt ZIP requires both separately supplied tracks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-check-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const brief = join(directory, 'brand.json');
  const archive = join(directory, 'cut.zip');
  const video = join(directory, 'picture.mp4');
  const audio = join(directory, 'soundtrack.mp4');
  await Promise.all([
    writeFile(brief, JSON.stringify(brand)), writeFile(archive, packageFixture(false)),
    writeFile(video, Uint8Array.of(2)), writeFile(audio, Uint8Array.of(3)),
  ]);
  const args = ['--package', archive, '--brief', brief];
  refused(args, /MISSING_MEDIA/);
  refused([...args, '--video', video], /MISSING_MEDIA/);
  refused([...args, '--audio', audio], /MISSING_MEDIA/);
  // With both tracks, the same placement checks apply as for a complete ZIP.
  refused([...args, '--video', video, '--audio', audio], /EXPIRED The requested campaign window has ended/);
});

test('legacy file verification still accepts larger briefs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cleared-check-release-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const brief = join(directory, 'brand.json');
  const file = join(directory, 'cut.mp4');
  await writeFile(brief, JSON.stringify({ ...brand.placement, creator, notes: 'x'.repeat(16 * 1024) }));
  await writeFile(file, '');
  // The legacy verifier reaches the media check even above the package brief limit.
  refused(['--file', file, '--brief', brief, '--tx', '00'.repeat(32)], /Choose the ad file to verify/);
});
