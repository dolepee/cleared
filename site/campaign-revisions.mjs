import { sha256Hex } from './buyer.mjs';
import { MAX_RELEASE_FILE_BYTES } from './limits.mjs';
import { ensure, normalizeRightsScope, plainObject, VerificationError } from './rights-scope.mjs';

export const CAMPAIGN_PROJECT_FORMAT = 'cleared.campaign-project/1';
export const CAMPAIGN_ROLES = Object.freeze(['video', 'audio']);
export const MAX_CAMPAIGN_REVISIONS = 32;
const MAX_PROJECT_BYTES = 128 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const placementKeys = ['licensee', 'channel', 'territory', 'start', 'endExclusive'];
const identityKeys = ['assetHash', 'creator', 'agreementRef'];
const componentKeys = [...identityKeys, 'approvalRef', 'purchaseTx', 'requireExactPair'];
const encoder = new TextEncoder();
const validatedProjects = new WeakSet();
const fileDigests = new WeakMap();

function exactKeys(value, keys, description) {
  ensure(plainObject(value) && Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key)),
  'INVALID_CAMPAIGN', `Enter exactly the fields allowed for ${description}.`);
}

function validHash(value) {
  return typeof value === 'string' && HASH.test(value);
}

function normalizeProjectId(value) {
  const id = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  ensure(id && encoder.encode(id).length <= 96 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(id),
    'INVALID_CAMPAIGN', 'Enter a campaign identifier on one line using up to 96 UTF-8 bytes.');
  return id;
}

function normalizeSnapshot({ placement, components, outputHash }, previous = null) {
  exactKeys(placement, placementKeys, 'the brand placement');
  exactKeys(components, CAMPAIGN_ROLES, 'the source list');
  ensure(validHash(outputHash), 'INVALID_CAMPAIGN', 'Enter the delivered MP4 SHA-256.');
  const normalized = {};
  let normalizedPlacement;
  for (const role of CAMPAIGN_ROLES) {
    const source = components[role];
    ensure(plainObject(source), 'INVALID_CAMPAIGN', `Enter the ${role} source details.`);
    const hasApproval = Object.hasOwn(source, 'approvalRef');
    const hasPurchase = Object.hasOwn(source, 'purchaseTx');
    const hasPairPolicy = Object.hasOwn(source, 'requireExactPair');
    const allowedKeys = [...identityKeys];
    if (hasApproval) allowedKeys.push('approvalRef');
    if (hasPurchase) allowedKeys.push('purchaseTx');
    if (hasPairPolicy) allowedKeys.push('requireExactPair');
    exactKeys(source, allowedKeys, `the ${role} source`);
    ensure(!hasPairPolicy || typeof source.requireExactPair === 'boolean',
      'INVALID_CAMPAIGN', `Choose whether the ${role} agreement requires permission for the exact pairing.`);
    const { creator, agreementRef, ...scope } = normalizeRightsScope({
      ...placement, creator: source.creator, agreementRef: source.agreementRef,
    }, { requireAgreement: true });
    ensure(validHash(source.assetHash), 'INVALID_CAMPAIGN', `Enter the ${role} source SHA-256.`);
    normalizedPlacement ??= Object.freeze(scope);
    const prior = previous?.components[role];
    const requireExactPair = hasPairPolicy ? source.requireExactPair : prior?.requireExactPair;
    // Keep default policy out of legacy fingerprints. Once a policy is recorded, preserve explicit changes to it.
    const recordPairPolicy = requireExactPair === true || prior?.requireExactPair !== undefined;
    const sameSource = prior?.assetHash === source.assetHash && prior.creator === creator &&
      prior.agreementRef === agreementRef;
    // The reference identifies the parsed approval record. An approval still needs current
    // credential and full scope verification before it can clear a release.
    const approvalRef = hasApproval ? source.approvalRef : sameSource ? prior.approvalRef : null;
    ensure(approvalRef === null || validHash(approvalRef),
      'INVALID_CAMPAIGN', `Enter the SHA-256 of the ${role} approval attachment, or leave it empty.`);
    const sameApproval = sameSource && prior.approvalRef === approvalRef;
    const requestedPurchase = hasPurchase ? source.purchaseTx : sameApproval ? prior.purchaseTx : null;
    ensure(requestedPurchase === null || validHash(requestedPurchase),
      'INVALID_CAMPAIGN', `Enter a lowercase Concordium transaction hash for the ${role} approval, or leave it empty.`);
    // A reference remains a candidate until the release verifier confirms
    // finality and its match to the current component permission.
    const purchaseTx = !sameApproval && prior?.purchaseTx === requestedPurchase ? null : requestedPurchase;
    ensure(purchaseTx === null || approvalRef !== null,
      'INVALID_CAMPAIGN', `Attach the ${role} approval before adding its transaction reference.`);
    normalized[role] = Object.freeze({ assetHash: source.assetHash, creator, agreementRef, approvalRef, purchaseTx,
      ...(recordPairPolicy ? { requireExactPair } : {}),
    });
  }
  return { placement: normalizedPlacement, components: Object.freeze(normalized), outputHash };
}

function snapshotText({ placement, components, outputHash }) {
  return JSON.stringify({ placement, components, outputHash });
}

async function makeRevision(projectId, previousId, snapshot) {
  const payload = JSON.stringify([CAMPAIGN_PROJECT_FORMAT, projectId, previousId, snapshot]);
  const id = await sha256Hex(encoder.encode(payload));
  return Object.freeze({ id, previousId, ...snapshot });
}

function makeProject(projectId, revisions) {
  const project = Object.freeze({
    format: CAMPAIGN_PROJECT_FORMAT,
    projectId,
    headId: revisions.at(-1).id,
    revisions: Object.freeze(revisions),
  });
  validatedProjects.add(project);
  return project;
}

function currentRevision(project) {
  ensure(validatedProjects.has(project), 'INVALID_CAMPAIGN', 'Create or import a valid campaign project first.');
  return project.revisions.at(-1);
}

export async function hashCampaignFile(file) {
  ensure(file instanceof Blob && file.size > 0 && file.size <= MAX_RELEASE_FILE_BYTES,
    'INVALID_CAMPAIGN', 'Choose a nonempty file no larger than 128 MiB.');
  let pending = fileDigests.get(file);
  if (!pending) {
    pending = file.arrayBuffer().then(sha256Hex).catch((cause) => {
      fileDigests.delete(file);
      throw new VerificationError('INVALID_CAMPAIGN', 'Could not read the file to fingerprint it.', { cause });
    });
    fileDigests.set(file, pending);
  }
  return pending;
}

export async function createCampaignProject({ projectId, placement, components, outputHash }) {
  const id = normalizeProjectId(projectId);
  const initial = await makeRevision(id, null, normalizeSnapshot({ placement, components, outputHash }));
  return makeProject(id, [initial]);
}

export async function reviseCampaignProject(project, { expectedHead, placement, components, outputHash }) {
  const previous = currentRevision(project);
  ensure(expectedHead === previous.id, 'STALE_CAMPAIGN', 'The campaign changed. Apply this edit to the latest revision.');
  const snapshot = normalizeSnapshot({ placement, components, outputHash }, previous);
  if (snapshotText(previous) === snapshotText(snapshot)) return project;
  ensure(project.revisions.length < MAX_CAMPAIGN_REVISIONS, 'CAMPAIGN_LIMIT',
    `A campaign project can contain at most ${MAX_CAMPAIGN_REVISIONS} revisions.`);
  const revision = await makeRevision(project.projectId, previous.id, snapshot);
  return makeProject(project.projectId, [...project.revisions, revision]);
}

async function readProjectJson(input) {
  const size = input instanceof Blob ? input.size : typeof input === 'string' ? input.length : 0;
  ensure(size > 0 && size <= MAX_PROJECT_BYTES, 'INVALID_CAMPAIGN', 'Choose a campaign JSON file up to 128 KiB.');
  const raw = input instanceof Blob ? await input.text() : input;
  ensure(encoder.encode(raw).length <= MAX_PROJECT_BYTES, 'CAMPAIGN_LIMIT', 'Choose a campaign JSON file up to 128 KiB.');
  try {
    return JSON.parse(raw);
  } catch (cause) {
    throw new VerificationError('INVALID_CAMPAIGN', 'The campaign file is not valid JSON.', { cause });
  }
}

export async function readCampaignProject(input, { expectedHead } = {}) {
  const record = await readProjectJson(input);
  exactKeys(record, ['format', 'projectId', 'headId', 'revisions'], 'the project');
  ensure(record.format === CAMPAIGN_PROJECT_FORMAT && validHash(record.headId) &&
    Array.isArray(record.revisions) && record.revisions.length > 0 &&
    record.revisions.length <= MAX_CAMPAIGN_REVISIONS,
  'INVALID_CAMPAIGN', 'The campaign file has an unsupported format or revision history.');
  const projectId = normalizeProjectId(record.projectId);
  ensure(projectId === record.projectId, 'INVALID_CAMPAIGN', 'The stored project identifier changed.');

  const revisions = [];
  for (const stored of record.revisions) {
    const previous = revisions.at(-1);
    exactKeys(stored, ['id', 'previousId', 'placement', 'components', 'outputHash'], 'a revision');
    ensure(stored.previousId === (previous?.id ?? null) && validHash(stored.id),
      'INVALID_CAMPAIGN', 'The campaign revisions are out of order or incomplete.');
    const snapshot = normalizeSnapshot(stored, previous);
    for (const role of CAMPAIGN_ROLES) {
      ensure(componentKeys.every((key) => stored.components[role][key] === snapshot.components[role][key]),
        'INVALID_CAMPAIGN', 'A stored source, pairing policy, approval or transaction reference changed.');
    }
    ensure(placementKeys.every((key) => stored.placement[key] === snapshot.placement[key]) &&
      (!previous || snapshotText(previous) !== snapshotText(snapshot)),
    'INVALID_CAMPAIGN', 'A stored revision has invalid placement fields or repeats its predecessor.');
    const revision = await makeRevision(projectId, stored.previousId, snapshot);
    ensure(stored.id === revision.id, 'INVALID_CAMPAIGN', 'A stored campaign revision does not match its fingerprint.');
    revisions.push(revision);
  }
  ensure(record.headId === revisions.at(-1).id, 'INVALID_CAMPAIGN', 'The campaign head does not match its latest revision.');
  ensure(expectedHead === undefined || expectedHead === record.headId,
    'STALE_CAMPAIGN', 'The campaign file does not match the expected revision.');
  return makeProject(projectId, revisions);
}

export function planCampaignRevision(project) {
  const revision = currentRevision(project);
  const predecessor = project.revisions.at(-2) ?? null;
  const outputChanged = revision.outputHash !== predecessor?.outputHash;
  const placementChanges = placementKeys.filter((key) =>
    predecessor && revision.placement[key] !== predecessor.placement[key]);
  const affected = [];
  const components = {};
  for (const role of CAMPAIGN_ROLES) {
    const source = revision.components[role];
    const prior = predecessor?.components[role];
    const sourceChanges = prior ? componentKeys.filter((key) => source[key] !== prior[key]) : [];
    if (!prior || placementChanges.length || sourceChanges.length) affected.push(role);
    let status = 'check-approval';
    if (!source.approvalRef) status = 'needs-approval';
    else if (prior?.approvalRef === source.approvalRef && sourceChanges.every((key) => key === 'purchaseTx')) {
      status = 'retained-approval';
    }
    components[role] = { source, status, sourceChanges };
  }
  return { revision, predecessor, affected, placementChanges, outputChanged, components };
}
