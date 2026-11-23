import { openAsBlob } from 'node:fs';
import { checkFinishedRelease as verifyFinishedRelease } from '../site/check-finished-release.mjs';

async function attachment(input) {
  return typeof input === 'string' ? openAsBlob(input) : input;
}

export async function checkFinishedRelease({ file, evidence, authorization, card, ...fields }, options) {
  const [media, signedApproval, signedExtension, agentCard] = await Promise.all([
    attachment(file), attachment(evidence), attachment(authorization), attachment(card),
  ]);
  const result = await verifyFinishedRelease({
    ...fields, file: media, evidence: signedApproval, authorization: signedExtension, card: agentCard,
  }, options);
  const { file: verifiedMedia, ...proof } = result;
  return { ...proof, bytes: Buffer.from(await verifiedMedia.arrayBuffer()) };
}
