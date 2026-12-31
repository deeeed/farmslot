import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_MAX_UPLOAD_BYTES, encodeWav, maxPcmBytes } from './pcm.js';
import { recorderCommands, VoiceRecorder } from './recorder.js';
import { isAlive, testRecorder, until } from './voice.test-support.js';

const MISSING = { bin: 'farmslot-no-such-recorder', args: [] };

test('recorderCommands prefers rec, then the ffmpeg inputs of the platform', () => {
  const inputs = (platform: NodeJS.Platform) =>
    recorderCommands(platform).map(({ bin, args }) =>
      bin === 'rec'
        ? bin
        : `${bin} ${args[args.indexOf('-i') - 1]} ${args[args.indexOf('-i') + 1]}`,
    );
  assert.deepEqual(inputs('darwin'), ['rec', 'ffmpeg avfoundation :default']);
  assert.deepEqual(inputs('linux'), ['rec', 'ffmpeg pulse default', 'ffmpeg alsa default']);
});

test('stop keeps the audio and reaps the recorder', async (t) => {
  const source = testRecorder(t);
  let heard = 0;
  const recorder = new VoiceRecorder([source.command], (chunk) => (heard += chunk.length));
  await until(() => heard > 3_200, 'audio');
  const pid = await source.pid();
  assert.equal(isAlive(pid), true);
  recorder.stop();
  const pcm = await recorder.finished;
  assert.equal(pcm?.length, heard);
  assert.equal(isAlive(pid), false);
});

test('cancel drops the audio and reaps the recorder, also right after stop', async (t) => {
  for (const stopFirst of [false, true]) {
    const source = testRecorder(t);
    const recorder = new VoiceRecorder([source.command], () => undefined);
    const pid = await source.pid();
    if (stopFirst) recorder.stop();
    recorder.cancel();
    assert.equal(await recorder.finished, null);
    assert.equal(isAlive(pid), false);
  }
});

test('a recorder that ignores SIGTERM is killed', async (t) => {
  const source = testRecorder(t, { ignoreSigterm: true });
  const recorder = new VoiceRecorder([source.command], () => undefined);
  const pid = await source.pid();
  recorder.cancel();
  await recorder.finished;
  assert.equal(isAlive(pid), false);
});

test('a recording ends by itself at the size limit', async () => {
  const flood = `const pcm = Buffer.alloc(1 << 20); const write = () => process.stdout.write(pcm, write); write();`;
  const flooding = { bin: process.execPath, args: ['-e', flood] };
  const recording = await new VoiceRecorder([flooding], () => undefined).finished;
  assert.equal(encodeWav(recording!).length, DEFAULT_MAX_UPLOAD_BYTES);

  const roomy = new VoiceRecorder([flooding], () => undefined);
  roomy.maxBytes = maxPcmBytes(25_000_000);
  assert.equal((await roomy.finished)?.length, 120 * 32_000, 'two minutes');
});

test('a limit that arrives below what is already captured ends the recording at that size', async (t) => {
  const source = testRecorder(t);
  let heard = 0;
  const recorder = new VoiceRecorder([source.command], (chunk) => (heard += chunk.length));
  await until(() => heard > 32_000, 'a second of audio');
  recorder.maxBytes = 16_000;
  assert.equal((await recorder.finished)?.length, 16_000);
  assert.equal(isAlive(await source.pid()), false);
});

test('the next recorder takes over from one that is missing or cannot open the input', async (t) => {
  const broken = {
    bin: process.execPath,
    args: ['-e', "console.error('can not open audio device'); process.exit(2)"],
  };
  const source = testRecorder(t);
  let heard = 0;
  const recorder = new VoiceRecorder([MISSING, broken, source.command], (chunk) => {
    heard += chunk.length;
  });
  await until(() => heard > 0, 'audio from the last recorder');
  recorder.stop();
  assert.ok(await recorder.finished);

  await assert.rejects(
    new VoiceRecorder([MISSING, broken], () => undefined).finished,
    /Could not open the microphone.*Microphone.*brew install sox.*ffmpeg.*can not open audio device/u,
  );
  await assert.rejects(
    new VoiceRecorder([MISSING], () => undefined).finished,
    /No audio recorder found.*brew install sox.*ffmpeg.*Microphone/u,
  );
});
