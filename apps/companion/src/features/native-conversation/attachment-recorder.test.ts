import assert from 'node:assert/strict';
import test from 'node:test';

import { ActiveMic } from './active-mic';
import { AttachmentRecorder } from './attachment-recorder';

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const allow = async () => true;

function setup() {
  const mic = new ActiveMic();
  const log: string[] = [];
  const opening = deferred();
  const closing = deferred();
  const recorder = new AttachmentRecorder({
    mic,
    start: async () => {
      log.push('open');
      await opening.promise;
    },
    stop: async () => {
      log.push('close');
      await closing.promise;
      return { fileUri: 'clip.wav' };
    },
    deleteFile: async (uri) => {
      log.push(`delete ${uri}`);
    },
    onRecording: () => undefined,
  });
  const takeNext = () =>
    mic.take({ yieldMic: async () => undefined }).then(() => log.push('next records'));
  return { log, opening, closing, recorder, takeNext };
}

test('the next recorder waits for an attachment that is still opening', async () => {
  const { log, opening, closing, recorder, takeNext } = setup();
  const started = recorder.start(allow);
  await settle();
  const next = takeNext();
  await settle();
  assert.deepEqual(log, ['open']);
  opening.resolve();
  closing.resolve();
  await next;
  assert.equal(await started, false);
  assert.deepEqual(log, ['open', 'close', 'delete clip.wav', 'next records']);
});

test('the next recorder waits for an attachment that is still closing', async () => {
  const { log, opening, closing, recorder, takeNext } = setup();
  opening.resolve();
  assert.equal(await recorder.start(allow), true);
  // The sheet closes, and dictation starts at once.
  void recorder.discard();
  const next = takeNext();
  await settle();
  assert.deepEqual(log, ['open', 'close']);
  closing.resolve();
  await next;
  assert.deepEqual(log, ['open', 'close', 'delete clip.wav', 'next records']);
});

test('an attachment that lost the microphone while asking for permission never opens', async () => {
  const { log, recorder, takeNext } = setup();
  const permission = deferred();
  const started = recorder.start(async () => {
    await permission.promise;
    return true;
  });
  await settle();
  await takeNext();
  permission.resolve();
  assert.equal(await started, false);
  assert.deepEqual(log, ['next records']);
});
