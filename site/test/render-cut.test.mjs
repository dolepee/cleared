import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink, Input, MP4,
  Mp4OutputFormat, Output,
} from 'mediabunny';
import { CUT_RECIPE_FORMAT, renderCut, verifyCutRecipe } from '../render-cut.mjs';

const video = new Blob([await readFile(new URL('../../demo/assets/v2-demo-creative.mp4', import.meta.url))]);
const packetDuration = 1024 / 48000;
// One valid AAC-LC silence frame generated locally from mono FFmpeg anullsrc.
// The tests build a tiny M4A in memory and need no encoder installed in CI.
const silence = Uint8Array.of(0x01, 0x18, 0x20, 0x07);

async function soundtrack(count, start = -packetDuration) {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const source = new EncodedAudioPacketSource('aac');
  output.addAudioTrack(source);
  output.setMetadataTags({ creationTime: null });
  await output.start();
  for (let frame = 0; frame < count; frame += 1) {
    const packet = new EncodedPacket(silence, 'key', start + frame * packetDuration, packetDuration);
    await source.add(packet, frame === 0 ? { decoderConfig: {
      codec: 'mp4a.40.2', numberOfChannels: 1, sampleRate: 48000, description: Uint8Array.of(0x11, 0x88),
    } } : undefined);
  }
  source.close();
  await output.finalize();
  return new Blob([target.buffer], { type: 'audio/mp4' });
}

const audio = await soundtrack(450);

async function encodedPackets(track) {
  const packets = [];
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push(Buffer.from(packet.data));
  return packets;
}

test('preserves the AVC packets, trims the replacement AAC track, and reproduces the same final MP4', async () => {
  const { file, recipe, durationSeconds } = await renderCut({ video, audio });
  assert.equal(file.type, 'video/mp4');
  assert.equal(durationSeconds, 8);
  assert.equal(recipe.format, CUT_RECIPE_FORMAT);
  assert.notEqual(recipe.outputSha256, recipe.videoSha256);
  assert.deepEqual(await verifyCutRecipe({ recipe: JSON.parse(JSON.stringify(recipe)), video, audio, file }), recipe);

  const picture = new Input({ formats: [MP4], source: new BlobSource(video) });
  const replacement = new Input({ formats: [MP4], source: new BlobSource(audio) });
  const finalCut = new Input({ formats: [MP4], source: new BlobSource(file) });
  try {
    const [sourceVideo, sourceAudio, cutVideo, cutAudio] = await Promise.all([
      picture.getPrimaryVideoTrack(), replacement.getPrimaryAudioTrack(),
      finalCut.getPrimaryVideoTrack(), finalCut.getPrimaryAudioTrack(),
    ]);
    assert.equal(await finalCut.getFormat(), MP4);
    assert.equal(await cutVideo.getCodec(), 'avc');
    assert.equal(await cutAudio.getCodec(), 'aac');
    assert.equal(await cutVideo.computeDuration(), 8);
    assert.equal(await cutAudio.computeDuration(), 8);
    assert.equal((await finalCut.getMetadataTags()).creationTime, undefined);
    const [originalVideoPackets, originalAudioPackets, renderedVideoPackets, renderedAudioPackets] = await Promise.all([
      encodedPackets(sourceVideo), encodedPackets(sourceAudio), encodedPackets(cutVideo), encodedPackets(cutAudio),
    ]);
    assert.equal(renderedVideoPackets.length, 192);
    assert.deepEqual(renderedVideoPackets, originalVideoPackets);
    assert(renderedAudioPackets.length < originalAudioPackets.length);
    assert.deepEqual(renderedAudioPackets, originalAudioPackets.slice(0, renderedAudioPackets.length));
  } finally {
    picture.dispose();
    replacement.dispose();
    finalCut.dispose();
  }
});

test('rejects mismatched inputs, changed finished bytes, and a forged recipe duration', async () => {
  const { file, recipe } = await renderCut({ video, audio });
  await assert.rejects(verifyCutRecipe({ recipe, video: new Blob([video, 'changed']), audio, file }),
    { code: 'SOURCE_MISMATCH' });
  await assert.rejects(verifyCutRecipe({ recipe, video, audio: new Blob([audio, 'changed']), file }),
    { code: 'SOURCE_MISMATCH' });
  await assert.rejects(verifyCutRecipe({ recipe, video, audio, file: new Blob([file, 'changed']) }),
    { code: 'OUTPUT_MISMATCH' });
  await assert.rejects(verifyCutRecipe({ recipe: { ...recipe, durationSeconds: 8.1 }, video, audio, file }),
    { code: 'RECIPE_MISMATCH' });
});

test('refuses unsupported files and soundtracks that are short or start late', async () => {
  await assert.rejects(renderCut({ video: new Blob(['not a video']), audio }), { code: 'UNSUPPORTED_FORMAT' });
  await assert.rejects(renderCut({ video, audio: new Blob(['not a soundtrack']) }), { code: 'UNSUPPORTED_FORMAT' });
  await assert.rejects(renderCut({ video, audio: await soundtrack(100) }), { code: 'AUDIO_TOO_SHORT' });
  await assert.rejects(renderCut({ video, audio: await soundtrack(450, 0.25) }), { code: 'INVALID_TIMING' });
});
