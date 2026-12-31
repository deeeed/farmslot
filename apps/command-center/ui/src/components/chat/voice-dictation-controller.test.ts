import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import type { ReactiveController, ReactiveControllerHost } from 'lit';

import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import { TINYASR_ENGLISH_FILES } from './voice/tinyasr-model.js';
import { formatVoiceElapsed } from './voice/voice-dictation-view.js';
import { gatewayVoiceEngine, localVoiceEngine, selectVoiceEngine } from './voice/voice-engine.js';
import {
  type MediaRecorderLike,
  type MediaStreamLike,
  resolveVoiceCapture,
  selectSupportedVoiceMimeType,
  type VoiceRecorderFactory,
} from './voice/voice-recorder.js';
import {
  activeDictation,
  mergeDictatedText,
  type RecordedVoice,
  VoiceDictationController,
} from './voice-dictation-controller.js';

function createHost(): ReactiveControllerHost & { updates: number } {
  const controllers: ReactiveController[] = [];
  return {
    updates: 0,
    addController(c) {
      controllers.push(c);
    },
    removeController() {},
    requestUpdate() {
      this.updates += 1;
    },
    get updateComplete() {
      return Promise.resolve(true);
    },
  };
}

function createFakeRecorderHarness(supportedTypes: string[] = ['audio/webm;codecs=opus']) {
  let stoppedTracks = 0;

  const recorderFactory: VoiceRecorderFactory<MediaStreamLike> = {
    isTypeSupported: (mimeType) => supportedTypes.includes(mimeType),
    create: (_stream, options) => {
      const mimeType = options.mimeType ?? supportedTypes[0] ?? 'audio/webm';
      let state = 'inactive';
      const rec: MediaRecorderLike = {
        get state() {
          return state;
        },
        mimeType,
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start() {
          state = 'recording';
        },
        stop() {
          state = 'inactive';
          rec.ondataavailable?.({ data: new Blob(['fake-opus-audio'], { type: mimeType }) });
          rec.onstop?.();
        },
      };
      return rec;
    },
  };

  const stream: MediaStreamLike = {
    getTracks: () => [
      {
        label: 'BlackHole 2ch (Virtual)',
        stop() {
          stoppedTracks += 1;
        },
      },
    ],
  };

  return {
    recorderFactory,
    getUserMedia: async () => stream,
    getStoppedTracks: () => stoppedTracks,
  };
}

const ENABLED_CAPABILITY: GatewayVoiceSttCapability = {
  enabled: true,
  maxDurationSec: 30,
  maxBytes: 2 * 1024 * 1024,
  acceptedMimeTypes: ['audio/ogg', 'audio/webm', 'audio/mp4'],
  provider: 'openai-compatible',
};

test('resolveVoiceCapture needs both a microphone and a recorder', () => {
  const { getUserMedia, recorderFactory } = createFakeRecorderHarness();
  const capture = resolveVoiceCapture({ getUserMedia, recorderFactory });
  assert.equal(capture?.selectMimeType(['audio/webm']), 'audio/webm;codecs=opus');
  assert.equal(capture?.selectMimeType(['audio/ogg']), null);
  assert.equal(resolveVoiceCapture({ getUserMedia, recorderFactory: null }), null);
  assert.equal(resolveVoiceCapture({ recorderFactory }), null);
});

test('selectSupportedVoiceMimeType prefers webm/opus then webm then mp4 respecting gateway allowlist', () => {
  const opus = createFakeRecorderHarness(['audio/webm;codecs=opus', 'audio/mp4']);
  assert.equal(
    selectSupportedVoiceMimeType(['audio/webm', 'audio/mp4'], opus.recorderFactory),
    'audio/webm;codecs=opus',
  );
  assert.equal(selectSupportedVoiceMimeType(['audio/mp4'], opus.recorderFactory), 'audio/mp4');

  const mp4Only = createFakeRecorderHarness(['audio/mp4']);
  assert.equal(
    selectSupportedVoiceMimeType(['audio/webm', 'audio/mp4'], mp4Only.recorderFactory),
    'audio/mp4',
  );
});

test('mergeDictatedText and formatVoiceElapsed handle spacing and duration formatting', () => {
  assert.equal(mergeDictatedText('', 'run tests'), 'run tests');
  assert.equal(mergeDictatedText('please', 'run tests'), 'please run tests');
  assert.equal(mergeDictatedText('line 1\n', 'line 2'), 'line 1\nline 2');
  assert.equal(mergeDictatedText('keep me', '   '), 'keep me');
  assert.equal(formatVoiceElapsed(0), '0:00');
  assert.equal(formatVoiceElapsed(65_000), '1:05');
});

const transcribe = async () => ({ text: 'ship it' });
const aroundBlockedSite = async () => ({
  secure: true,
  origin: 'https://farm.test',
  desktop: false,
  mac: true,
  sitePermission: 'denied' as const,
});

test('a stopped recording is handed over at once, and the composer is free', async () => {
  const harness = createFakeRecorderHarness(['audio/webm;codecs=opus']);
  let now = 1_000;
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), {
    ...harness,
    now: () => now,
  });
  const kept: RecordedVoice[] = [];
  await controller.start(gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe), 'draft', (voice) =>
    kept.push(voice),
  );
  assert.equal(controller.phase, 'recording');
  assert.equal(controller.target, 'draft');
  now += 2_400;
  await controller.stop();
  assert.equal(controller.phase, 'idle');
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.durationMs, 2_400);
  assert.equal(kept[0]?.microphone, 'BlackHole 2ch (Virtual)');
  assert.equal(kept[0]?.audio.type, 'audio/webm;codecs=opus');
  assert.equal(await kept[0]?.audio.text(), 'fake-opus-audio');
  assert.equal(kept[0]?.transcribe, transcribe);
  assert.equal(kept[0]?.interruption, undefined);
  assert.equal(harness.getStoppedTracks(), 1);
});

test('the longest recording of the engine ends by itself and is kept', async () => {
  let timeoutCallback: (() => void) | undefined;
  let scheduledMs = 0;
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), {
    ...createFakeRecorderHarness(['audio/webm']),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      timeoutCallback = fn;
      scheduledMs = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as typeof clearTimeout,
  });
  const capability = { ...ENABLED_CAPABILITY, maxDurationSec: 15 };
  const kept = new Promise<RecordedVoice>((resolve) => {
    void controller
      .start(gatewayVoiceEngine(capability, transcribe), 'new-prompt', resolve)
      .then(() => timeoutCallback?.());
  });
  assert.equal((await kept).interruption, undefined);
  assert.equal(scheduledMs, 15_000);
});

test('leaving the conversation keeps the recording; cancelling does not', async () => {
  const harness = createFakeRecorderHarness();
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), harness);
  const engine = gatewayVoiceEngine({ ...ENABLED_CAPABILITY, maxBytes: 4 }, transcribe);
  const kept: RecordedVoice[] = [];
  const keep = (voice: RecordedVoice) => void kept.push(voice);

  await controller.start(engine, 'draft', keep);
  controller.leave('You left.');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(kept[0]?.interruption, 'You left.');

  await controller.start(engine, 'draft', keep);
  await controller.stop();
  assert.match(kept[1]?.interruption ?? '', /^Too large for the gateway/, 'kept although too big');

  await controller.start(engine, 'draft', keep);
  controller.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.phase, 'idle');
  assert.equal(kept.length, 2);
  assert.equal(harness.getStoppedTracks(), 3);
});

test('one chat dictates at a time: a second one ends and keeps the first recording', async () => {
  const [first, second] = [createFakeRecorderHarness(), createFakeRecorderHarness()];
  const one = new VoiceDictationController<MediaStreamLike>(createHost(), first);
  const two = new VoiceDictationController<MediaStreamLike>(createHost(), second);
  const engine = gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe);
  const kept: RecordedVoice[] = [];
  await one.start(engine, 'draft', (voice) => kept.push(voice));
  assert.equal(activeDictation(), one);
  await two.start(engine, 'draft', () => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([one.phase, two.phase], ['idle', 'recording']);
  assert.equal(first.getStoppedTracks(), 1, 'the first microphone is closed');
  assert.match(kept[0]?.interruption ?? '', /another chat/);
  assert.equal(activeDictation(), two, 'the end of the first does not hide the second');
  two.cancel();
  assert.equal(activeDictation(), null);
});

/** A recorder whose end the test plays by hand. */
function manualRecorder() {
  const harness = createFakeRecorderHarness();
  let recorder: MediaRecorderLike | undefined;
  let state = 'inactive';
  const recorderFactory: VoiceRecorderFactory<MediaStreamLike> = {
    isTypeSupported: () => true,
    create: () =>
      (recorder = {
        get state() {
          return state;
        },
        mimeType: 'audio/webm',
        ondataavailable: null,
        onstop: null,
        onerror: null,
        start: () => void (state = 'recording'),
        stop: () => void (state = 'inactive'),
      }),
  };
  return {
    deps: { getUserMedia: harness.getUserMedia, recorderFactory },
    fail: (message: string) => {
      state = 'inactive';
      recorder?.onerror?.({ error: new DOMException(message) });
    },
    end: async () => {
      recorder?.ondataavailable?.({ data: new Blob(['last words'], { type: 'audio/webm' }) });
      recorder?.onstop?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('Cancel while the recorder writes its last sound keeps and sends nothing', async () => {
  const { deps, end } = manualRecorder();
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), deps);
  const kept: RecordedVoice[] = [];
  await controller.start(gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe), 'draft', (voice) =>
    kept.push(voice),
  );
  const stopped = controller.stop();
  assert.equal(controller.phase, 'stopping');
  controller.cancel();
  await end();
  await stopped;
  assert.deepEqual(kept, []);
  assert.equal(controller.phase, 'idle');
});

test('a recorder that fails still gives its last sound', async () => {
  const { deps, end, fail } = manualRecorder();
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), deps);
  const kept: RecordedVoice[] = [];
  await controller.start(gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe), 'draft', (voice) =>
    kept.push(voice),
  );
  fail('encoder broke');
  await end();
  assert.equal(kept.length, 1);
  assert.equal(await kept[0]?.audio.text(), 'last words');
  assert.equal(kept[0]?.interruption, 'Recording stopped: encoder broke.');
});

test('a refused microphone says why, can be tried again and dismissed', async () => {
  const harness = createFakeRecorderHarness();
  let refuse = true;
  const controller = new VoiceDictationController<MediaStreamLike>(createHost(), {
    recorderFactory: harness.recorderFactory,
    surroundings: aroundBlockedSite,
    getUserMedia: async () => {
      if (refuse) throw new DOMException('Permission denied', 'NotAllowedError');
      return harness.getUserMedia();
    },
  });
  await controller.start(gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe), 'draft', () => {});
  assert.equal(controller.phase, 'error');
  assert.equal(controller.problem?.kind, 'site-blocked');
  assert.match(controller.problem?.message ?? '', /https:\/\/farm\.test/);

  controller.dismissError();
  assert.equal(controller.phase, 'idle');
  assert.equal(controller.problem, null);

  await controller.start(gatewayVoiceEngine(ENABLED_CAPABILITY, transcribe), 'draft', () => {});
  refuse = false;
  controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.phase, 'recording');
  controller.cancel();
});

test('an on-device choice never falls back to the gateway; no choice keeps the gateway', () => {
  const gateway = gatewayVoiceEngine(ENABLED_CAPABILITY);
  const both = [localVoiceEngine, gateway];
  assert.equal(selectVoiceEngine(both, null), gateway);
  assert.equal(selectVoiceEngine(both, 'local'), localVoiceEngine);
  assert.equal(selectVoiceEngine([localVoiceEngine], 'gateway'), localVoiceEngine);
  assert.equal(selectVoiceEngine([localVoiceEngine], null), localVoiceEngine);
  assert.equal(selectVoiceEngine([gateway], 'local'), undefined, 'never sent away unasked');
  assert.equal(selectVoiceEngine([], 'local'), undefined);
});

test('the pinned English model is the one the installed engine lists', async () => {
  // The package entry needs a browser; its catalog file does not.
  const packageJson = createRequire(import.meta.url).resolve('@siteed/tinyasr.rn/package.json');
  const source = await readFile(join(dirname(packageJson), 'src/models/catalog.ts'), 'utf8');
  for (const { url, bytes, sha256 } of Object.values(TINYASR_ENGLISH_FILES)) {
    const [, revision, fileName] = /resolve\/(\w+)\/models\/(.+)$/.exec(url) ?? [];
    assert.ok(revision && source.includes(`revision: '${revision}'`));
    const entry = source.slice(source.indexOf(`fileName: '${fileName}'`)).slice(0, 220);
    assert.ok(entry.includes(`packedBytes: ${bytes},`) && entry.includes(sha256), fileName);
  }
});
