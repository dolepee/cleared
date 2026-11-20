import {
  BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MP4, Mp4OutputFormat, Output,
} from 'mediabunny';

// This recipe is tied to the exact Mediabunny version in the lockfile. A muxer
// upgrade that changes output bytes requires its own recipe version.
export const CUT_RECIPE_FORMAT = 'cleared.soundtrack-replacement/1';
const MAX_VIDEO_SECONDS = 60;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const TIME_EPSILON = 0.000001;
const HASH = /^[0-9a-f]{64}$/;

export class CutError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'CutError';
    this.code = code;
  }
}

function requireThat(condition, code, message) {
  if (!condition) throw new CutError(code, message);
}

function checkFiles(video, audio) {
  requireThat(video instanceof Blob && video.size > 0, 'INVALID_INPUT', 'Choose the AVC MP4 video to preserve.');
  requireThat(audio instanceof Blob && audio.size > 0, 'INVALID_INPUT', 'Choose the AAC soundtrack in an M4A or MP4 file.');
  requireThat(video.size + audio.size <= MAX_SOURCE_BYTES, 'INVALID_INPUT', 'Use source files totaling at most 64 MiB.');
}

async function digest(file) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function selectTrack(input, kind, codec) {
  const message = kind === 'video' ? 'Choose an MP4 with exactly one AVC (H.264) video track.'
    : 'Choose an M4A or MP4 with exactly one AAC audio track.';
  try {
    const tracks = kind === 'video' ? await input.getVideoTracks() : await input.getAudioTracks();
    requireThat(tracks.length === 1 && await tracks[0].getCodec() === codec, 'UNSUPPORTED_FORMAT', message);
    const track = tracks[0];
    const decoderConfig = await track.getDecoderConfig();
    requireThat(decoderConfig?.description?.byteLength > 0, 'UNSUPPORTED_FORMAT', message);
    return { track, decoderConfig, packets: new EncodedPacketSink(track) };
  } catch (error) {
    if (error instanceof CutError) throw error;
    throw new CutError('UNSUPPORTED_FORMAT', message, { cause: error });
  }
}

function checkPacket(packet, kind) {
  requireThat(packet.data.byteLength > 0 && Number.isFinite(packet.timestamp) &&
    Number.isFinite(packet.duration) && packet.duration > 0, 'INVALID_TIMING', `The ${kind} track has an unusable packet.`);
}

async function writeAudio(source, soundtrack, videoEnd) {
  let nextTimestamp;
  for await (const packet of soundtrack.packets.packets()) {
    if (packet.timestamp >= videoEnd - TIME_EPSILON) break;
    checkPacket(packet, 'soundtrack');
    if (nextTimestamp === undefined) {
      // Keep short negative AAC priming packets. The MP4 edit list trims
      // them from playback while giving the decoder samples to warm up.
      requireThat(packet.timestamp >= -1 && packet.timestamp <= TIME_EPSILON,
        'INVALID_TIMING', 'The replacement soundtrack must start at campaign video time zero.');
    } else {
      requireThat(Math.abs(packet.timestamp - nextTimestamp) <= TIME_EPSILON,
        'INVALID_TIMING', 'The replacement soundtrack has a gap or overlapping packets.');
    }
    const duration = Math.min(packet.duration, videoEnd - packet.timestamp);
    await source.add(duration === packet.duration ? packet : packet.clone({ duration }),
      nextTimestamp === undefined ? { decoderConfig: soundtrack.decoderConfig } : undefined);
    nextTimestamp = packet.timestamp + duration;
  }
  requireThat(nextTimestamp !== undefined && nextTimestamp >= videoEnd - TIME_EPSILON,
    'AUDIO_TOO_SHORT', 'The replacement soundtrack must cover the full video.');
  source.close();
}

async function writeVideo(source, picture, videoEnd) {
  let first = true;
  for await (const packet of picture.packets.packets()) {
    checkPacket(packet, 'video');
    requireThat(packet.timestamp >= -TIME_EPSILON && packet.timestamp + packet.duration <= videoEnd + TIME_EPSILON &&
      (!first || (packet.type === 'key' && Math.abs(packet.timestamp) <= TIME_EPSILON)),
    'INVALID_TIMING', 'The video must start at zero on a keyframe and keep its original presentation timeline.');
    await source.add(packet, first ? { decoderConfig: picture.decoderConfig } : undefined);
    first = false;
  }
  requireThat(!first, 'INVALID_TIMING', 'The video track has no picture packets.');
  source.close();
}

async function assemble(video, audio) {
  const videoInput = new Input({ source: new BlobSource(video), formats: [MP4] });
  const audioInput = new Input({ source: new BlobSource(audio), formats: [MP4] });
  let output;
  try {
    const [picture, soundtrack] = await Promise.all([
      selectTrack(videoInput, 'video', 'avc'), selectTrack(audioInput, 'audio', 'aac'),
    ]);
    const [durationSeconds, audioEnd, transformationMatrix] = await Promise.all([
      picture.track.computeDuration(), soundtrack.track.computeDuration(), picture.track.getTransformationMatrix(),
    ]);
    requireThat(Number.isFinite(durationSeconds) && durationSeconds > 0 && durationSeconds <= MAX_VIDEO_SECONDS,
      'INVALID_TIMING', 'Choose a video no longer than 60 seconds.');
    requireThat(Number.isFinite(audioEnd) && audioEnd >= durationSeconds - TIME_EPSILON,
      'AUDIO_TOO_SHORT', 'The replacement soundtrack must cover the full video.');

    const target = new BufferTarget();
    output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
    const videoSource = new EncodedVideoPacketSource('avc');
    const audioSource = new EncodedAudioPacketSource('aac');
    output.addVideoTrack(videoSource, { transformationMatrix });
    output.addAudioTrack(audioSource);
    // Mediabunny defaults to the current time in MP4 headers. Omit that
    // wall-clock metadata so identical input bytes produce identical output.
    output.setMetadataTags({ creationTime: null });
    await output.start();
    // Feed the smaller track first to bound the muxer's inter-track buffer.
    await writeAudio(audioSource, soundtrack, durationSeconds);
    await writeVideo(videoSource, picture, durationSeconds);
    await output.finalize();
    requireThat(target.buffer?.byteLength > 0, 'MUX_FAILED', 'The soundtrack replacement did not produce an MP4.');
    return { file: new Blob([target.buffer], { type: 'video/mp4' }), durationSeconds };
  } catch (error) {
    if (output?.state === 'started') await output.cancel().catch(() => {});
    if (error instanceof CutError) throw error;
    throw new CutError('MUX_FAILED', 'Could not assemble these tracks into an MP4. Check the media exports and try again.', { cause: error });
  } finally {
    videoInput.dispose();
    audioInput.dispose();
  }
}

export async function renderCut({ video, audio }) {
  checkFiles(video, audio);
  const videoSha256 = await digest(video);
  const audioSha256 = await digest(audio);
  const { file, durationSeconds } = await assemble(video, audio);
  const recipe = {
    format: CUT_RECIPE_FORMAT, videoSha256, audioSha256, outputSha256: await digest(file), durationSeconds,
  };
  return { file, recipe, durationSeconds };
}

export async function verifyCutRecipe({ recipe, video, audio, file }) {
  requireThat(recipe?.format === CUT_RECIPE_FORMAT &&
    [recipe.videoSha256, recipe.audioSha256, recipe.outputSha256].every((hash) => typeof hash === 'string' && HASH.test(hash)) &&
    Number.isFinite(recipe.durationSeconds) && recipe.durationSeconds > 0 && recipe.durationSeconds <= MAX_VIDEO_SECONDS,
  'INVALID_RECIPE', 'Choose a valid Cleared soundtrack replacement recipe.');
  checkFiles(video, audio);
  requireThat(file instanceof Blob && file.size > 0 && file.size <= MAX_SOURCE_BYTES + 4 * 1024 * 1024,
    'INVALID_INPUT', 'Choose the finished MP4 referenced in the recipe.');
  requireThat(await digest(video) === recipe.videoSha256 && await digest(audio) === recipe.audioSha256,
    'SOURCE_MISMATCH', 'The supplied video or soundtrack differs from the recipe.');
  requireThat(await digest(file) === recipe.outputSha256,
    'OUTPUT_MISMATCH', 'The supplied final cut differs from the recipe.');
  const regenerated = await assemble(video, audio);
  requireThat(regenerated.durationSeconds === recipe.durationSeconds && await digest(regenerated.file) === recipe.outputSha256,
    'RECIPE_MISMATCH', 'The same sources do not reproduce the file described by this recipe.');

  // This attests assembly from supplied bytes only. Check permission for the
  // finished cut or for each original source and the requested edit separately.
  const { format, videoSha256, audioSha256, outputSha256, durationSeconds } = recipe;
  return { format, videoSha256, audioSha256, outputSha256, durationSeconds };
}
