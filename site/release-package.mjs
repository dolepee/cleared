import { zipSync, strToU8 } from 'fflate';
import { sha256Hex } from './buyer.mjs';
import { RELEASE_NETWORK, RELEASE_PACKET_FORMAT, releaseProvenance, verifyEvidence } from './release-evidence.mjs';
import { checkReleaseWindow, ensure, normalizeRightsScope, utcDay } from './rights-scope.mjs';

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
