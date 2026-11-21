import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../scripts/clear-revision.mjs', import.meta.url));

test('revision job refuses outside and repeated paths before reading permissions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cleared-job-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobDir = join(root, 'job');
  await mkdir(jobDir);
  await Promise.all([
    writeFile(join(root, 'outside.mp4'), 'outside'),
    ...['picture.mp4', 'picture.json', 'audio.mp4', 'audio.json'].map((name) => writeFile(join(jobDir, name), 'fixture')),
  ]);
  await symlink(join(root, 'outside.mp4'), join(jobDir, 'linked.mp4'));
  const job = join(jobDir, 'job.json');
  for (const file of [join(root, 'outside.mp4'), '../outside.mp4', 'linked.mp4', 'picture.mp4']) {
    await writeFile(job, JSON.stringify({ placement: {}, picture: { file: 'picture.mp4', permission: 'picture.json', expected: {} },
      soundtracks: [{ id: 'track', file, permission: 'audio.json', expected: {} }] }));
    await assert.rejects(run(process.execPath, [cli, '--job', job]), (error) =>
      error.code === 1 && /must be relative|must be inside|separate source file/.test(error.stderr));
  }
});
