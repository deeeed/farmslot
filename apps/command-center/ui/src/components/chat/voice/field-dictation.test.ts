import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReactiveController } from 'lit';

import '../../../testing/page-globals.js';

import { litText } from '../../../testing/lit-text.js';
import type { ChunkFailure } from '../../../utils/stale-chunk-reload.js';
import { activeDictation, VoiceDictationController } from '../voice-dictation-controller.js';

import { type DictationFieldHost, FieldDictation } from './field-dictation.js';
import { VoiceClipStore } from './voice-clip-store.js';
import type { VoiceEngine } from './voice-engine.js';
import type { MediaRecorderLike } from './voice-recorder.js';

class FakeInputEvent extends Event {}
Object.assign(globalThis, { InputEvent: FakeInputEvent });

const settled = () => new Promise((resolve) => setImmediate(resolve));

function clipStore(): VoiceClipStore {
  let id = 0;
  return new VoiceClipStore({
    records: { load: async () => [], save: async () => {}, remove: async () => {} },
    gateway: async () => ({ text: 'again', language: 'en', durationMs: 1 }),
    local: async () => ({ text: 'local', language: 'en', durationMs: 1 }),
    downloadModel: async () => {},
    account: () => '',
    gatewayAllowed: () => true,
    wait: async () => {},
    createId: () => `clip-${(id += 1)}`,
    now: () => id,
    warn: () => {},
  });
}

/** A field with its own fake microphone. Its transcript waits until `speak` when `slow`. */
function dictatedField(
  clips: VoiceClipStore,
  transcript: string,
  { value = '', maxLength = -1 } = {},
) {
  let openTracks = 0;
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const heard: string[] = [];
  const field = Object.assign(new EventTarget(), { value, maxLength, matches: () => false });
  field.addEventListener('input', () => heard.push(field.value));
  const controllers: ReactiveController[] = [];
  const host: DictationFieldHost & { disabled: boolean } = {
    disabled: false,
    // Only what the dictation uses of the element.
    field: field as EventTarget as HTMLTextAreaElement,
    addController(controller: ReactiveController) {
      controllers.push(controller);
      controller.hostConnected?.();
    },
    removeController() {},
    requestUpdate() {},
    updateComplete: Promise.resolve(true),
  };
  const engine: VoiceEngine = {
    id: 'local',
    maxDurationSec: 30,
    prepare: async () => async () => {
      await answered;
      return { text: transcript, language: 'en', durationMs: 1 };
    },
  };
  const recorder = (): MediaRecorderLike => {
    let state = 'inactive';
    const fake: MediaRecorderLike = {
      get state() {
        return state;
      },
      ondataavailable: null,
      onstop: null,
      onerror: null,
      start: () => void (state = 'recording'),
      stop() {
        state = 'inactive';
        fake.ondataavailable?.({ data: new Blob(['sound']) });
        fake.onstop?.();
      },
    };
    return fake;
  };
  const dictation = new FieldDictation(host, {
    clips,
    engines: () => [engine],
    controller: (owner) =>
      new VoiceDictationController(owner, {
        getUserMedia: async () => {
          openTracks += 1;
          return { getTracks: () => [{ label: 'Fake', stop: () => void (openTracks -= 1) }] };
        },
        recorderFactory: { create: recorder },
        microphoneChoice: () => '',
      }),
  });
  return {
    dictation,
    host,
    field,
    heard,
    answer,
    openTracks: () => openTracks,
    leave: () => controllers.forEach((controller) => controller.hostDisconnected?.()),
    update: () => controllers.forEach((controller) => controller.hostUpdated?.()),
    bar: () => litText(dictation.render()),
  };
}

test('what is said joins the field, and its owner hears an input event', async () => {
  const reason = dictatedField(clipStore(), 'the test is flaky', { value: 'Skipped:' });
  reason.dictation.press();
  await settled();
  assert.equal(reason.dictation.recording, true);
  assert.match(reason.bar(), /<voice-waveform/);
  assert.match(reason.bar(), /Transcribe[\s\S]*Cancel/);
  reason.dictation.press();
  await settled();
  assert.deepEqual([reason.openTracks(), reason.field.value], [0, 'Skipped:']);
  reason.answer();
  await settled();
  assert.deepEqual(reason.heard, ['Skipped: the test is flaky']);
});

test('the text is cut at the limit of the field', async () => {
  const short = dictatedField(clipStore(), 'far too long', { maxLength: 7 });
  short.dictation.press();
  await settled();
  short.dictation.press();
  short.answer();
  await settled();
  assert.equal(short.field.value, 'far too');
});

test('one field at a time has the microphone, and the first keeps its recording', async () => {
  const clips = clipStore();
  const first = dictatedField(clips, 'first');
  const second = dictatedField(clips, 'second');
  first.dictation.press();
  await settled();
  second.dictation.press();
  await settled();
  assert.deepEqual([first.dictation.recording, second.dictation.recording], [false, true]);
  assert.deepEqual([first.openTracks(), second.openTracks()], [0, 1]);
  assert.equal(clips.snapshot.length, 1);
  assert.match(clips.snapshot[0]?.error ?? '', /another one began/);
  assert.match(first.bar(), /data-testid="voice-clip"/);
  assert.doesNotMatch(second.bar(), /data-testid="voice-clip"/);
  second.dictation.press();
  second.answer();
  await settled();
  assert.deepEqual([first.field.value, second.field.value], ['', 'second']);
  first.leave();
  second.leave();
});

test('cancel closes the microphone and keeps nothing', async () => {
  const clips = clipStore();
  const field = dictatedField(clips, 'never');
  field.dictation.press();
  await settled();
  field.dictation.drop();
  field.answer();
  await settled();
  assert.deepEqual([field.openTracks(), clips.snapshot.length, field.field.value], [0, 0, '']);
  assert.equal(activeDictation(), null);
});

test('a field that goes takes its recordings with it, at every stage', async () => {
  const clips = clipStore();
  for (const presses of [1, 2]) {
    const field = dictatedField(clips, 'late');
    for (let i = 0; i < presses; i += 1) {
      field.dictation.press();
      await settled();
    }
    assert.equal(clips.snapshot.length, presses - 1);
    field.leave();
    field.answer();
    await settled();
    assert.deepEqual([field.openTracks(), clips.snapshot.length, field.field.value], [0, 0, '']);
  }
});

test('a text that is ready waits while the field is disabled', async () => {
  const field = dictatedField(clipStore(), 'patience');
  field.dictation.press();
  await settled();
  field.dictation.press();
  field.host.disabled = true;
  field.answer();
  await settled();
  assert.equal(field.field.value, '');
  field.host.disabled = false;
  field.update();
  assert.equal(field.field.value, 'patience');
});

test('a newer build does not reload the page while a recording would be lost', async () => {
  const held = () => {
    const failure: ChunkFailure = new Event('vite:preloadError');
    window.dispatchEvent(failure);
    return failure.held ?? false;
  };
  const field = dictatedField(clipStore(), 'kept');
  assert.equal(held(), false);
  field.dictation.press();
  await settled();
  assert.equal(held(), true, 'while it records');
  field.dictation.press();
  await settled();
  assert.equal(held(), true, 'while it is transcribed');
  field.answer();
  await settled();
  assert.equal(held(), false);
});

test('without an engine the press says so and opens nothing', () => {
  const field = dictatedField(clipStore(), '');
  const none = new FieldDictation(field.host, { clips: clipStore(), engines: () => [] });
  none.press();
  assert.match(litText(none.render()), /needs a gateway with a speech service/);
  assert.equal(field.openTracks(), 0);
});
