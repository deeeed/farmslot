import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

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

/** The most microphones that were open at the same moment, over every field. */
let live = 0;
let mostLive = 0;

/** A field with its own fake microphone. Each transcript waits for its `answer`. */
function dictatedField(
  clips: VoiceClipStore,
  transcript: string,
  { value = '', maxLength = -1, slowRecorder = false } = {},
) {
  let openTracks = 0;
  let folded = false;
  const answers = [0, 1].map(() => {
    let give = () => {};
    const given = new Promise<void>((resolve) => (give = resolve));
    return { given, give };
  });
  let recordings = 0;
  const heard: string[] = [];
  const root = new EventTarget();
  const field = Object.assign(new EventTarget(), {
    value,
    maxLength,
    matches: (selectors: string) => selectors.startsWith('details') && folded,
    getRootNode: () => root,
  });
  field.addEventListener('input', () => heard.push(field.value));
  const controllers: ReactiveController[] = [];
  const host: DictationFieldHost & { disabled: boolean } = {
    disabled: false,
    field,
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
      await answers[(recordings += 1) - 1]?.given;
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
        const finish = () => {
          fake.ondataavailable?.({ data: new Blob(['sound']) });
          fake.onstop?.();
        };
        if (slowRecorder) setTimeout(finish, 20);
        else finish();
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
          live += 1;
          mostLive = Math.max(mostLive, live);
          let open = true;
          const stop = () => {
            if (!open) return;
            open = false;
            openTracks -= 1;
            live -= 1;
          };
          return { getTracks: () => [{ label: 'Fake', stop }] };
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
    /** Finishes the transcription of the recording with this number. */
    answer: (index = 0) => answers[index]?.give(),
    fold() {
      folded = true;
      root.dispatchEvent(new Event('toggle'));
    },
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

test('a slow recorder still gives up the microphone before the next field opens it', async () => {
  const clips = clipStore();
  const first = dictatedField(clips, 'first', { slowRecorder: true });
  const second = dictatedField(clips, 'second');
  mostLive = 0;
  first.dictation.press();
  await settled();
  second.dictation.press();
  await settled();
  assert.deepEqual([second.dictation.recording, live, mostLive], [true, 1, 1]);
  await delay(40);
  assert.equal(clips.snapshot[0]?.audio.size, 5, 'the end of the first recording is kept');
  first.leave();
  second.leave();
});

test('no text reaches the field while its recordings are dropped', async () => {
  const clips = clipStore();
  const field = dictatedField(clips, 'for the old record');
  for (let i = 0; i < 4; i += 1) {
    field.dictation.press();
    await settled();
  }
  field.answer(1);
  await settled();
  assert.deepEqual(
    clips.snapshot.map(({ stage }) => stage),
    ['transcribing', 'ready'],
  );
  field.dictation.drop();
  field.answer(0);
  await settled();
  assert.deepEqual([clips.snapshot.length, field.heard], [0, []]);
});

test('a recording ends when its field is folded away, and waits there', async () => {
  const clips = clipStore();
  const field = dictatedField(clips, 'unseen');
  field.dictation.press();
  await settled();
  field.fold();
  await settled();
  assert.deepEqual([field.openTracks(), field.field.value], [0, '']);
  assert.match(clips.snapshot[0]?.error ?? '', /its field was closed/);
  field.leave();
});

test('a field that was folded away while its dictation loaded records nothing', async () => {
  const field = dictatedField(clipStore(), 'unseen');
  field.fold();
  mostLive = 0;
  field.dictation.press();
  await settled();
  assert.deepEqual([mostLive, activeDictation()], [0, null]);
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
