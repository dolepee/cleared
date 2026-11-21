import { openAsBlob } from 'node:fs';
import { verifyCompositionRelease } from '../site/composition-release.mjs';
import { openCompositionPackage } from '../site/release-package.mjs';
import { ensure, plainObject } from '../site/rights-scope.mjs';

const MAX_BRIEF_BYTES = 16 * 1024;
const mediaBlob = (input) => input instanceof Blob ? input : openAsBlob(input);

export async function readReleaseConfig(path) {
  const blob = await openAsBlob(path);
  ensure(blob.size > 0 && blob.size <= MAX_BRIEF_BYTES, 'INVALID_BRIEF',
    'Provide a nonempty brand brief JSON file of at most 16 KiB.');
  let config;
  try { config = JSON.parse(await blob.text()); }
  catch { ensure(false, 'INVALID_BRIEF', 'Provide a valid brand brief JSON file.'); }
  ensure(plainObject(config), 'INVALID_BRIEF', 'Provide your own intended campaign as a JSON object.');
  return config;
}

export async function checkCompositionPackage({ package: path, config, video: videoPath, audio: audioPath }, {
  verify = verifyCompositionRelease,
} = {}) {
  const { placement, expected } = config;
  ensure(plainObject(placement) && plainObject(expected) && plainObject(expected.video) && plainObject(expected.audio),
    'INVALID_BRIEF', 'Provide the brand’s placement and its expected picture and soundtrack agreements.');
  const { packet, file, video: packagedVideo, audio: packagedAudio } = await openCompositionPackage(await mediaBlob(path));
  ensure(!(packagedVideo || packagedAudio) || (videoPath === undefined && audioPath === undefined),
    'UNEXPECTED_SOURCES', 'This ZIP already includes both source tracks. Omit --video and --audio.');
  const [video, audio] = await Promise.all([
    packagedVideo ?? (videoPath ? mediaBlob(videoPath) : undefined),
    packagedAudio ?? (audioPath ? mediaBlob(audioPath) : undefined),
  ]);
  const result = await verify({ packet, file, video, audio, placement, expected });
  return { result, file };
}
