import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { checkReleaseWindow, ensure, plainObject, utcDay } from '../site/rights-scope.mjs';
import { checkCompositionPackage, readReleaseConfig } from './check-composition-package.mjs';

const FORMAT = 'cleared.brand-release/1';
const MAX_RECORD_BYTES = 16 * 1024;
const PREFIX_BYTES = 4;
const STORE = 'approved-release';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function brandRoot(destination) {
  const root = resolve(destination);
  const stat = await lstat(root);
  ensure(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid(),
    'DESTINATION_PERMISSIONS', 'Use a brand-owned private destination directory.');
  return root;
}

async function brandConfig(root) {
  const path = join(root, 'destination.json');
  ensure((await lstat(path)).isFile(), 'INVALID_DESTINATION', 'Use a regular brand-owned destination.json file.');
  return readReleaseConfig(path);
}

export async function readBrandPlacement(destination) {
  const config = await brandConfig(await brandRoot(destination));
  const { placement, expected } = config;
  ensure(plainObject(placement), 'INVALID_BRIEF', 'Provide a placement in the brand’s destination.json.');
  const fields = (value, keys) => Object.fromEntries(keys.map((key) => [key, typeof value?.[key] === 'string' ? value[key] : '']));
  return {
    placement: fields(placement, ['licensee', 'channel', 'territory', 'start', 'endExclusive']),
    video: fields(expected?.video, ['creator', 'agreementRef']),
    audio: fields(expected?.audio, ['creator', 'agreementRef']),
    version: sha256(JSON.stringify(config)),
  };
}

export function brandReleaseStatus(record, now) {
  const { start, endExclusive } = record.placement;
  const startMs = utcDay(start);
  const endMs = utcDay(endExclusive);
  ensure(Number.isSafeInteger(now) && now >= 0 && startMs < endMs, 'INVALID_RELEASE_RECORD',
    'The publication has an invalid release window.');
  if (BigInt(now) < startMs) return 'scheduled';
  return BigInt(now) < endMs ? 'active' : 'expired';
}

async function readStoredRelease(root) {
  const handle = await open(join(root, STORE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    ensure(stat.isFile() && stat.size > PREFIX_BYTES && stat.size <= PREFIX_BYTES + MAX_RECORD_BYTES + MAX_RELEASE_FILE_BYTES,
      'INVALID_RELEASE_RECORD', 'The publication has an invalid size.');
    const stored = await handle.readFile();
    ensure(stored.length === stat.size, 'INVALID_RELEASE_RECORD', 'The publication changed while being read.');
    const recordSize = stored.readUInt32BE(0);
    const mediaStart = PREFIX_BYTES + recordSize;
    ensure(recordSize > 0 && recordSize <= MAX_RECORD_BYTES && mediaStart < stored.length,
      'INVALID_RELEASE_RECORD', 'The publication record cannot be read.');
    const record = JSON.parse(stored.subarray(PREFIX_BYTES, mediaStart).toString('utf8'));
    const bytes = stored.subarray(mediaStart);
    ensure(plainObject(record) && record.format === FORMAT && plainObject(record.placement) &&
      record.outputSha256 === sha256(bytes), 'INVALID_RELEASE_RECORD', 'The stored cut does not match its approved fingerprint.');
    return { record, bytes };
  } finally { await handle.close(); }
}

export async function readBrandRelease(destination, { now = Date.now() } = {}) {
  const release = await readStoredRelease(await brandRoot(destination));
  if (!release) return null;
  return { ...release, status: brandReleaseStatus(release.record, now) };
}

function finalizedClock(components) {
  return Math.max(0, ...Object.values(components).map((component) =>
    Math.max(component.blockTimeMs, component.purchase?.latestFinalizedTimeMs ?? 0)));
}

async function commit(root, record, bytes, beforeCommit) {
  const metadata = Buffer.from(JSON.stringify(record));
  ensure(metadata.length <= MAX_RECORD_BYTES, 'INVALID_RELEASE_RECORD', 'The publication record exceeds its size limit.');
  const prefix = Buffer.alloc(PREFIX_BYTES);
  prefix.writeUInt32BE(metadata.length);
  const temporary = join(root, `.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(Buffer.concat([prefix, metadata, bytes]));
      await handle.sync();
    } finally { await handle.close(); }
    await beforeCommit();
    try { await link(temporary, join(root, STORE)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const { record: previous } = await readStoredRelease(root);
      ensure(previous.outputSha256 === record.outputSha256 && JSON.stringify(previous.placement) === JSON.stringify(record.placement) &&
        JSON.stringify(previous.purchases) === JSON.stringify(record.purchases), 'DESTINATION_OCCUPIED',
      'This destination already has a different approved release. Use another brand-owned test slot.');
      return false;
    }
    const directory = await open(root, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
    return true;
  } finally { await unlink(temporary).catch(() => {}); }
}

export async function publishBrandRelease({ destination, package: path, video, audio, policyVersion }, {
  check = checkCompositionPackage, now = Date.now,
} = {}) {
  const root = await brandRoot(destination);
  const config = await brandConfig(root);
  ensure(policyVersion === undefined || policyVersion === sha256(JSON.stringify(config)), 'DESTINATION_CHANGED',
    'The brand’s destination changed. Reload its placement before approving this release.');
  const { result, file } = await check({ package: path, config, video, audio });
  ensure(result.status === 'verified', result.code, result.message);
  const bytes = Buffer.from(await file.arrayBuffer());
  ensure(bytes.length > 0 && bytes.length <= MAX_RELEASE_FILE_BYTES && sha256(bytes) === result.recipe.outputSha256,
    'OUTPUT_CHANGED', 'The cut changed after verification. Nothing was published.');
  const chainTimeMs = finalizedClock(result.components);
  const record = {
    format: FORMAT, outputSha256: result.recipe.outputSha256, placement: result.placement,
    purchases: result.paidPurchases, verifiedAt: new Date(Math.max(now(), chainTimeMs)).toISOString(),
  };
  const committed = await commit(root, record, bytes, async () => {
    ensure(JSON.stringify(await brandConfig(root)) === JSON.stringify(config), 'DESTINATION_CHANGED',
      'The destination policy changed during verification. Run the check again.');
    checkReleaseWindow(utcDay(record.placement.endExclusive), { now: now(), chainTimeMs });
  });
  const stored = await readBrandRelease(root, { now: Math.max(now(), chainTimeMs) });
  return { status: stored.status, committed, record: stored.record };
}
