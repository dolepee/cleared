import { createHash, randomUUID } from 'node:crypto';
import { constants, openAsBlob } from 'node:fs';
import { link, lstat, open, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MAX_RELEASE_FILE_BYTES } from '../site/limits.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, plainObject, utcDay } from '../site/rights-scope.mjs';
import { parseEvidenceAttachment, RELEASE_PACKET_FORMAT } from '../site/release-evidence.mjs';
import { releaseWindowStatus } from './brand-delivery.mjs';
import { checkCompositionPackage, readReleaseConfig } from './check-composition-package.mjs';
import { checkFinishedRelease } from './check-finished-release.mjs';

const FORMAT = 'cleared.brand-release/1';
const MAX_RECORD_BYTES = 16 * 1024;
const PREFIX_BYTES = 4;
const STORE = 'approved-release';
const EXTENSION = 'approved-extension';
const MAX_RENEWALS = 24;
const hashPattern = /^[a-f0-9]{64}$/;
const placementFields = ['licensee', 'channel', 'territory', 'start', 'endExclusive'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const extensionName = (index) => index === 0 ? EXTENSION : `${EXTENSION}-${index + 1}`;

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

function renewalPolicies(config) {
  if (!Object.hasOwn(config, 'renewals')) return null;
  ensure(config.mode === 'finished-file' && config.evidence === 'signed' &&
    Array.isArray(config.renewals) && config.renewals.length > 0 && config.renewals.length <= MAX_RENEWALS,
  'INVALID_BRIEF', `Preapprove up to ${MAX_RENEWALS} adjacent paid renewals alongside the signed baseline.`);
  const { renewalAgent: agent } = config;
  ensure(plainObject(agent) && typeof agent.principal === 'string' && typeof agent.buyerTokenId === 'string' &&
    /^(0|[1-9]\d{0,19})$/.test(agent.buyerTokenId) && BigInt(agent.buyerTokenId) < 2n ** 64n &&
    typeof agent.cardSha256 === 'string' && hashPattern.test(agent.cardSha256),
  'INVALID_BRIEF', 'Pin the agency and its exact Agent Card in the renewal policy.');
  const original = normalizeRightsScope({
    ...config.placement, creator: config.expected?.creator, agreementRef: config.expected?.agreementRef,
  }, { requireAgreement: true });
  const { creator, agreementRef } = original;
  const { creator: principal } = normalizeRightsScope({ ...original, creator: agent.principal });
  const agentPin = { principal, buyerTokenId: agent.buyerTokenId, cardSha256: agent.cardSha256 };
  const placement = Object.fromEntries(placementFields.map((name) => [name, original[name]]));
  const baseline = { ...config, placement, expected: { creator, agreementRef } };
  let start = original.endExclusive;
  const renewals = config.renewals.map((entry) => {
    ensure(plainObject(entry) && typeof entry.termsDigest === 'string' && hashPattern.test(entry.termsDigest),
      'INVALID_BRIEF', 'Pin one exact purchase terms fingerprint for each preapproved renewal.');
    const { endExclusive } = normalizeRightsScope({ ...original, start, endExclusive: entry.endExclusive });
    const policy = { mode: 'finished-file', evidence: 'paid', placement: { ...placement, start, endExclusive },
      expected: { creator, agreementRef, termsDigest: entry.termsDigest, agent: agentPin } };
    start = endExclusive;
    return policy;
  });
  return { baseline, renewals };
}

function checkRenewalProgress(plan, original, extensions) {
  const { placement, expected } = plan.baseline;
  ensure(original.verification?.kind === 'signed' && original.verification.creator === expected.creator &&
    original.verification.agreementRef === expected.agreementRef &&
    placementFields.every((key) => original.placement[key] === placement[key]) &&
    extensions.every((record, index) => record.placement.endExclusive === plan.renewals[index]?.placement.endExclusive &&
      record.verification.termsDigest === plan.renewals[index]?.expected.termsDigest),
  'DESTINATION_CHANGED', 'Keep the signed baseline and accepted windows in the brand’s renewal policy.');
}

export async function readBrandPlacement(destination) {
  const root = await brandRoot(destination);
  const config = await brandConfig(root);
  const plan = renewalPolicies(config);
  const original = plan && await readStoredRelease(root);
  const extensions = original ? await readExtensions(root, original.record) : [];
  if (original) checkRenewalProgress(plan, original.record, extensions);
  const next = original ? plan.renewals[extensions.length] : plan?.baseline;
  const complete = Boolean(original && !next);
  const current = next ?? (complete ? plan.renewals.at(-1) : config);
  const { placement, expected } = current;
  ensure(plainObject(placement), 'INVALID_BRIEF', 'Provide a placement in the brand’s destination.json.');
  const fields = (value, keys) => Object.fromEntries(keys.map((key) => [key, typeof value?.[key] === 'string' ? value[key] : '']));
  if (config.mode === 'finished-file') return {
    mode: config.mode, evidence: current.evidence, creator: expected?.creator,
    placement: fields(placement, placementFields),
    ...(plan && { renewal: { complete, approved: extensions.length, total: plan.renewals.length } }),
    ...(original && next && { paidPolicy: next }),
    version: sha256(JSON.stringify(config)),
  };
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
  return releaseWindowStatus(startMs, endMs, BigInt(now));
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
    ensure(plainObject(record) && record.format === FORMAT && plainObject(record.placement) && Array.isArray(record.purchases) &&
      record.outputSha256 === sha256(bytes), 'INVALID_RELEASE_RECORD', 'The stored cut does not match its approved fingerprint.');
    return { record, bytes };
  } finally { await handle.close(); }
}

export async function readBrandRelease(destination, { now = Date.now() } = {}) {
  const root = await brandRoot(destination);
  const release = await readStoredRelease(root);
  if (!release) return null;
  const extensions = await readExtensions(root, release.record);
  const extension = extensions.at(-1);
  const record = extension ? {
    ...release.record,
    placement: { ...release.record.placement, endExclusive: extension.placement.endExclusive },
    purchases: [...release.record.purchases, ...extensions.flatMap(({ purchases }) => purchases)],
    extension,
  } : release.record;
  return { bytes: release.bytes, record, status: brandReleaseStatus(record, now) };
}

function assertExtension(original, next) {
  ensure(original.verification && next.verification?.kind === 'paid' &&
    original.verification.creator === next.verification.creator &&
    original.outputSha256 === next.outputSha256 &&
    ['licensee', 'channel', 'territory'].every((key) => original.placement[key] === next.placement[key]) &&
    next.placement.start === original.placement.endExclusive &&
    utcDay(next.placement.start) < utcDay(next.placement.endExclusive),
  'EXTENSION_MISMATCH', 'An extension must buy the next adjacent window for the same finished file, licensor and placement.');
}

async function readExtension(root, original, index) {
  const handle = await open(join(root, extensionName(index)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    ensure(stat.isFile() && stat.size > 0 && stat.size <= MAX_RECORD_BYTES,
      'INVALID_RELEASE_RECORD', 'The approved extension has an invalid size.');
    const data = await handle.readFile();
    ensure(data.length === stat.size, 'INVALID_RELEASE_RECORD', 'The approved extension changed while being read.');
    const extension = JSON.parse(data.toString('utf8'));
    ensure(plainObject(extension) && extension.format === FORMAT && plainObject(extension.placement) &&
      Array.isArray(extension.purchases) && extension.purchases.length === 1 &&
      typeof extension.purchases[0]?.tx === 'string' && hashPattern.test(extension.purchases[0].tx) &&
      Date.parse(extension.verifiedAt) < Number(utcDay(original.placement.endExclusive)),
    'INVALID_RELEASE_RECORD', 'The approved extension is invalid or was recorded after the original window ended.');
    assertExtension(original, extension);
    return extension;
  } finally { await handle.close(); }
}

async function readExtensions(root, original) {
  const names = (await readdir(root)).filter((name) => name === EXTENSION || name.startsWith(`${EXTENSION}-`));
  ensure(names.length <= MAX_RENEWALS, 'INVALID_RELEASE_RECORD', 'Too many approved renewal records.');
  const extensions = [];
  const settled = new Set(original.purchases.map(({ tx }) => tx));
  for (let index = 0; index < names.length; index += 1) {
    ensure(names.includes(extensionName(index)), 'INVALID_RELEASE_RECORD', 'The approved renewal sequence is incomplete.');
    const record = await readExtension(root, extensions.at(-1) ?? original, index);
    ensure(record && !settled.has(record.purchases[0].tx),
      'INVALID_RELEASE_RECORD', 'The approved renewal history repeats a purchase or is unavailable.');
    extensions.push(record);
    settled.add(record.purchases[0].tx);
  }
  return extensions;
}

function finalizedClock(components) {
  return Math.max(0, ...Object.values(components).map((component) =>
    Math.max(component.blockTimeMs, component.purchase?.latestFinalizedTimeMs ?? 0)));
}

function sameApproval(previous, next) {
  return previous?.outputSha256 === next.outputSha256 &&
    ['placement', 'purchases', 'verification'].every((key) => JSON.stringify(previous[key]) === JSON.stringify(next[key]));
}

async function commit(root, name, record, data, beforeCommit, readPrevious) {
  const temporary = join(root, `.${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally { await handle.close(); }
    await beforeCommit();
    try { await link(temporary, join(root, name)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      ensure(sameApproval(await readPrevious(), record), 'DESTINATION_OCCUPIED',
        'This destination already has a different approved release or extension.');
      return false;
    }
    const directory = await open(root, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
    return true;
  } finally { await unlink(temporary).catch(() => {}); }
}

async function verifyComposition(input, check) {
  const { result, file } = await check(input);
  ensure(result.status === 'verified', result.code, result.message);
  return {
    bytes: Buffer.from(await file.arrayBuffer()), outputSha256: result.recipe.outputSha256,
    placement: result.placement, purchases: result.paidPurchases, chainTimeMs: finalizedClock(result.components),
  };
}

async function selectRenewal(plan, original, extensions, { tx, authorization, card, evidence }) {
  if (!tx && !authorization && !card) return { config: plan.baseline };
  ensure(original, 'MISSING_APPROVAL', 'Approve the brand’s signed baseline before accepting a paid renewal.');
  const attachment = typeof evidence === 'string' ? await openAsBlob(evidence) : evidence;
  const packet = attachment && await parseEvidenceAttachment(attachment);
  const reference = tx ?? (packet?.format === RELEASE_PACKET_FORMAT ? packet.purchaseTx : undefined);
  const purchaseTx = typeof reference === 'string' ? reference.trim().toLowerCase() : null;
  const retryIndex = extensions.findIndex((record) => record.purchases[0].tx === purchaseTx);
  const index = retryIndex < 0 ? extensions.length : retryIndex;
  const config = plan.renewals[index];
  ensure(config, 'NO_PREAPPROVED_RENEWAL', 'The brand did not preapprove another renewal for this slot.');
  return { config, index, previous: extensions[index], predecessor: extensions[index - 1] ?? original };
}

export async function publishBrandRelease({ destination, package: path, video, audio, file, tx, evidence, authorization, card, policyVersion }, {
  check = checkCompositionPackage, verify, verifyAuthorization, verifyAuthority, verifyBadge, badgeOptions, now = Date.now,
} = {}) {
  const root = await brandRoot(destination);
  const config = await brandConfig(root);
  ensure(policyVersion === undefined || policyVersion === sha256(JSON.stringify(config)), 'DESTINATION_CHANGED',
    'The brand’s destination changed. Reload its placement before approving this release.');
  const finished = config.mode === 'finished-file';
  ensure(finished || config.mode === undefined, 'INVALID_BRIEF', 'Use a supported brand destination policy mode.');
  ensure(finished ? !path && !video && !audio : path && !file && !tx && !evidence && !authorization && !card,
    'INVALID_INPUT', 'Use the release inputs required by the brand’s destination policy.');
  const plan = renewalPolicies(config);
  const original = (await readStoredRelease(root))?.record;
  const extensions = original && finished ? await readExtensions(root, original) : [];
  if (original && plan) checkRenewalProgress(plan, original, extensions);
  const next = plan ? await selectRenewal(plan, original, extensions, { tx, authorization, card, evidence })
    : { config, index: 0, previous: extensions[0], predecessor: original };
  const { bytes, outputSha256, placement, purchases, verification, issuerBlock, chainTimeMs } = finished
    ? await checkFinishedRelease({ file, tx, evidence, authorization, card, config: next.config }, {
      verify, verifyAuthorization, verifyAuthority, verifyBadge, badgeOptions,
      now: now(), ...(plan && next.previous && { mode: 'historical' }),
    })
    : await verifyComposition({ package: path, config, video, audio }, check);
  ensure(bytes.length > 0 && bytes.length <= MAX_RELEASE_FILE_BYTES && sha256(bytes) === outputSha256,
    'OUTPUT_CHANGED', 'The cut changed after verification. Nothing was published.');
  const approval = {
    format: FORMAT, outputSha256, placement, purchases,
    ...(verification && { verification }), ...(issuerBlock && { issuerBlock }),
    verifiedAt: new Date(Math.max(now(), chainTimeMs)).toISOString(),
  };
  if (original && sameApproval(original, approval)) {
    const stored = await readBrandRelease(root, { now: Math.max(now(), chainTimeMs) });
    return { status: stored.status, committed: false, record: stored.record };
  }
  const extending = Boolean(original && finished && verification.kind === 'paid');
  if (extending) {
    assertExtension(next.predecessor, approval);
    if (sameApproval(next.previous, approval)) {
      const stored = await readBrandRelease(root, { now: Math.max(now(), chainTimeMs) });
      return { status: stored.status, committed: false, record: stored.record, appliedExtension: next.previous };
    }
    ensure(!next.previous, 'DESTINATION_OCCUPIED', 'This renewal already has a different approved handoff.');
  }
  const beforeCommit = async () => {
    ensure(JSON.stringify(await brandConfig(root)) === JSON.stringify(config), 'DESTINATION_CHANGED',
      'The destination policy changed during verification. Run the check again.');
    if (extending) ensure(BigInt(Math.max(now(), chainTimeMs)) < utcDay(next.predecessor.placement.endExclusive),
      'EXTENSION_TOO_LATE', 'Approve the extension before the current release window ends.');
    checkReleaseWindow(utcDay(placement.endExclusive), { now: now(), chainTimeMs });
  };
  const metadata = Buffer.from(JSON.stringify(approval));
  ensure(metadata.length <= MAX_RECORD_BYTES, 'INVALID_RELEASE_RECORD', 'The publication record exceeds its size limit.');
  const prefix = Buffer.alloc(PREFIX_BYTES);
  prefix.writeUInt32BE(metadata.length);
  const data = extending ? metadata : Buffer.concat([prefix, metadata, bytes]);
  const committed = await commit(root, extending ? extensionName(next.index) : STORE, approval, data, beforeCommit,
    async () => extending ? readExtension(root, next.predecessor, next.index) : (await readStoredRelease(root))?.record);
  const stored = await readBrandRelease(root, { now: Math.max(now(), chainTimeMs) });
  const appliedExtension = extending && (committed ? approval : await readExtension(root, next.predecessor, next.index));
  return { status: stored.status, committed, record: stored.record, ...(appliedExtension && { appliedExtension }) };
}
