import { zipSync, strToU8 } from 'fflate';
import { sha256Hex } from './buyer.mjs';
import { COMPOSITION_RELEASE_FORMAT, createCompositionPacket, verifyCompositionRelease } from './composition-release.mjs';
import { COMPONENT_RIGHTS_FORMAT, PAID_COMPONENT_RIGHTS_FORMAT, readComponentPermission } from './existing-rights.mjs';
import { PAID_EVIDENCE, RELEASE_NETWORK, RELEASE_PACKET_FORMAT, parseEvidenceAttachment, releaseProvenance, verifyEvidence } from './release-evidence.mjs';
import { gateReleaseBadge } from './badge-gate.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, plainObject, utcDay } from './rights-scope.mjs';

// Match the supported assembly recipe's combined source and delivered cut limits.
const maxSources = 64 * 1024 * 1024;
const maxCut = maxSources + 4 * 1024 * 1024;
const maxReceipt = 256 * 1024;
const compositionNames = {
  file: 'campaign.mp4', video: 'picture.mp4', audio: 'soundtrack-original.mp4', packet: 'cleared-composition-receipt.json',
};
const mediaRoles = ['file', 'video', 'audio'];
const localHeaderBytes = 30;
const directoryHeaderBytes = 46;
const endRecordBytes = 22;
const decoder = new TextDecoder();

function compositionLayout(roles, maxMediaBytes) {
  const entries = new Map([...roles, 'packet'].map((role) => [compositionNames[role], role]));
  const nameBytes = [...entries.keys()].reduce((total, name) => total + name.length, 0);
  const directoryBytes = entries.size * directoryHeaderBytes + nameBytes;
  const archiveOverhead = entries.size * localHeaderBytes + nameBytes + directoryBytes + endRecordBytes;
  return { entries, roles, directoryBytes, minimum: archiveOverhead + entries.size,
    maximum: archiveOverhead + maxMediaBytes + maxReceipt };
}

const fullLayout = compositionLayout(mediaRoles, maxSources + maxCut);
const handoffLayout = compositionLayout(['file'], maxCut);
const layouts = new Map([fullLayout, handoffLayout].map((layout) => [layout.entries.size, layout]));
export const MAX_COMPOSITION_PACKAGE_BYTES = fullLayout.maximum;

function packageBytes(media, record, recordName) {
  const files = { 'campaign.mp4': media, [recordName]: strToU8(JSON.stringify(record, null, 2)) };
  return new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
}

async function readPackageMedia(file, fingerprint) {
  // Copy once. The verifier and ZIP then use these same bytes, even if the
  // file handle no longer returns the original contents.
  const bytes = new Uint8Array(await file.arrayBuffer()).slice();
  ensure(await sha256Hex(bytes) === fingerprint, 'FILE_MISMATCH',
    'The file changed since verification. Check it again before downloading.');
  return bytes;
}

export async function packageRelease(release, options) {
  ensure(release.proof?.mode === 'release' && options?.mode !== 'historical', 'INVALID_INPUT',
    'Verify this file for current release before downloading.');
  const signed = release.authorization !== undefined;
  const scope = normalizeRightsScope(release.scope, { requireAgreement: signed });
  const media = await readPackageMedia(release.file, release.proof.assetHash);
  const evidence = signed ? structuredClone(release.authorization) : undefined;
  // The current keys and release clock can change while the page is open.
  const verified = await verifyEvidence({
    ...scope, file: new Blob([media]), evidence, tx: signed ? undefined : release.proof.tx,
  }, options);
  ensure(verified?.proof.assetHash === release.proof.assetHash, 'INVALID_PROOF',
    'The rights evidence no longer confirms the file. Verify it again.');
  // A paid release ZIP is a current-release export: re-apply the badge gate
  // against the fresh proof rather than trusting the earlier record.
  if (verified.evidence === PAID_EVIDENCE) await gateReleaseBadge(verified.proof);
  const receipt = {
    format: RELEASE_PACKET_FORMAT,
    network: RELEASE_NETWORK,
    evidence: verified.evidence,
    assetHash: verified.proof.assetHash,
    scope,
    provenance: releaseProvenance(verified.proof, verified.evidence),
    ...(signed ? { authorization: verified.authorization } : { purchaseTx: verified.proof.tx }),
  };
  const zip = packageBytes(media, receipt, 'cleared-rights.json');
  checkReleaseWindow(utcDay(scope.endExclusive), options);
  return zip;
}

export async function packageAssembly(file, recipe) {
  const record = structuredClone(recipe);
  const media = await readPackageMedia(file, record.outputSha256);
  return packageBytes(media, record, 'cleared-assembly.json');
}

function checkMediaSizes({ file, video, audio }) {
  ensure([file, video, audio].every((size) => Number.isSafeInteger(size) && size > 0) &&
    video + audio <= maxSources && file <= maxCut, 'INVALID_PACKAGE',
  'Use a nonempty delivered cut up to 68 MiB and two originals totaling at most 64 MiB.');
}

function compositionReceipt(value) {
  ensure(plainObject(value) && value.format === COMPOSITION_RELEASE_FORMAT && plainObject(value.approvals) &&
    Object.keys(value).every((key) => ['format', 'recipe', 'approvals', 'purchases'].includes(key)) &&
    ['video', 'audio'].every((role) => plainObject(value.approvals[role]) &&
      [COMPONENT_RIGHTS_FORMAT, PAID_COMPONENT_RIGHTS_FORMAT].includes(value.approvals[role].format)),
  'INVALID_PACKAGE', 'The package needs a composition receipt with both signed component permissions.');
  return createCompositionPacket(value);
}

async function packageComposition(request, options, archiveRoles) {
  const { placement, expected } = structuredClone({ placement: request.placement, expected: request.expected });
  const packet = compositionReceipt(request.packet);
  ensure(mediaRoles.every((role) => request[role] instanceof Blob), 'INVALID_PACKAGE',
    'Choose the delivered MP4 and both original sources.');
  checkMediaSizes(Object.fromEntries(mediaRoles.map((role) => [role, request[role].size])));
  const media = Object.fromEntries(await Promise.all(mediaRoles.map(async (role) =>
    [role, new Uint8Array(await request[role].arrayBuffer()).slice()])));
  checkMediaSizes(Object.fromEntries(mediaRoles.map((role) => [role, media[role].length])));
  const checkedMedia = Object.fromEntries(mediaRoles.map((role) => [role, new Blob([media[role]])]));
  const result = await verifyCompositionRelease({ ...checkedMedia, packet, placement, expected }, options);
  ensure(result.status === 'verified', result.code, result.message);
  const approvals = Object.fromEntries(Object.entries(packet.approvals).map(([role, approval]) => [role, readComponentPermission(approval)]));
  const receipt = createCompositionPacket({ recipe: result.recipe, approvals, purchases: packet.purchases });
  const json = strToU8(JSON.stringify(receipt, null, 2));
  ensure(json.length <= maxReceipt, 'INVALID_PACKAGE', 'The composition receipt exceeds 256 KiB.');
  const files = Object.fromEntries(archiveRoles.map((role) => [compositionNames[role], media[role]]));
  files[compositionNames.packet] = json;
  const zip = new Blob([zipSync(files, { level: 0 })], { type: 'application/zip' });
  checkReleaseWindow(utcDay(result.placement.endExclusive), {
    ...options, chainTimeMs: Math.max(result.components.video.blockTimeMs, result.components.audio.blockTimeMs),
  });
  return zip;
}

export function packageCompositionRelease(request, options = {}) {
  return packageComposition(request, options, mediaRoles);
}

export function packageCompositionHandoff(request, options = {}) {
  return packageComposition(request, options, ['file']);
}

async function archiveView(blob, offset, length) {
  return new DataView(await blob.slice(offset, offset + length).arrayBuffer());
}

function archiveName(view, start, length) {
  return decoder.decode(new Uint8Array(view.buffer, view.byteOffset + start, length));
}

export async function openCompositionPackage(blob) {
  ensure(blob instanceof Blob && blob.size >= handoffLayout.minimum && blob.size <= MAX_COMPOSITION_PACKAGE_BYTES,
    'INVALID_PACKAGE', 'Choose a Cleared package under the supported media and receipt limits.');
  const footerOffset = blob.size - endRecordBytes;
  const end = await archiveView(blob, footerOffset, endRecordBytes);
  const directoryOffset = end.getUint32(16, true);
  const entryCount = end.getUint16(10, true);
  const layout = layouts.get(entryCount);
  ensure(layout && end.getUint32(0, true) === 0x06054b50 && end.getUint32(4, true) === 0 &&
    end.getUint16(8, true) === entryCount && blob.size >= layout.minimum && blob.size <= layout.maximum &&
    end.getUint32(12, true) === layout.directoryBytes && directoryOffset + layout.directoryBytes === footerOffset &&
    end.getUint16(20, true) === 0, 'INVALID_PACKAGE', 'The ZIP has an invalid composition directory.');

  // Cleared emits a fixed ZIP32 layout with stored entries and no extras. Read
  // only the bounded headers before taking views of any entry. No inflater runs.
  const { directoryBytes } = layout;
  const directory = await archiveView(blob, directoryOffset, directoryBytes);
  let cursor = 0;
  const entries = new Map();
  for (let i = 0; i < entryCount; i += 1) {
    ensure(cursor + directoryHeaderBytes <= directoryBytes && directory.getUint32(cursor, true) === 0x02014b50,
      'INVALID_PACKAGE', 'The ZIP directory contains an invalid entry.');
    const nameLength = directory.getUint16(cursor + 28, true);
    const nameStart = cursor + directoryHeaderBytes;
    const size = directory.getUint32(cursor + 24, true);
    ensure(nameStart + nameLength <= directoryBytes && directory.getUint32(cursor + 8, true) === 0 &&
      directory.getUint32(cursor + 20, true) === size && size > 0 &&
      directory.getUint32(cursor + 30, true) === 0 && directory.getUint16(cursor + 34, true) === 0 &&
      directory.getUint32(cursor + 38, true) === 0,
    'INVALID_PACKAGE', 'The ZIP contains an unsupported, compressed or empty entry.');
    const name = archiveName(directory, nameStart, nameLength);
    const role = layout.entries.get(name);
    ensure(role && nameLength === name.length && !entries.has(role), 'INVALID_PACKAGE',
      'The ZIP contains an unexpected or duplicate file.');
    entries.set(role, { role, name, size, crc: directory.getUint32(cursor + 16, true), offset: directory.getUint32(cursor + 42, true) });
    cursor = nameStart + nameLength;
  }
  ensure(cursor === directoryBytes && entries.get('packet').size <= maxReceipt,
    'INVALID_PACKAGE', 'The ZIP receipt exceeds its size limit or the directory contains extra data.');
  if (layout === fullLayout) checkMediaSizes(Object.fromEntries(mediaRoles.map((role) => [role, entries.get(role).size])));
  else ensure(entries.get('file').size <= maxCut, 'INVALID_PACKAGE', 'Use a delivered cut up to 68 MiB.');

  const extracted = {};
  let localCursor = 0;
  for (const entry of [...entries.values()].sort((a, b) => a.offset - b.offset)) {
    const headerLength = localHeaderBytes + entry.name.length;
    const start = entry.offset + headerLength;
    const end = start + entry.size;
    ensure(entry.offset === localCursor && end <= directoryOffset, 'INVALID_PACKAGE',
      'The ZIP file locations overlap or leave unrecognized data.');
    const header = await archiveView(blob, entry.offset, headerLength);
    ensure(header.getUint32(0, true) === 0x04034b50 && header.getUint32(6, true) === 0 &&
      header.getUint32(14, true) === entry.crc && header.getUint32(18, true) === entry.size &&
      header.getUint32(22, true) === entry.size && header.getUint16(26, true) === entry.name.length &&
      header.getUint16(28, true) === 0 && archiveName(header, localHeaderBytes, entry.name.length) === entry.name,
    'INVALID_PACKAGE', 'A ZIP file header differs from its directory entry.');
    extracted[entry.role] = blob.slice(start, end);
    localCursor = end;
  }
  ensure(localCursor === directoryOffset, 'INVALID_PACKAGE', 'The ZIP contains data outside the composition files.');
  const packet = compositionReceipt(await parseEvidenceAttachment(extracted.packet));
  const media = Object.fromEntries(layout.roles.map((role) => [role,
    new File([extracted[role]], compositionNames[role], { type: 'video/mp4' })]));
  return { ...media, packet };
}
