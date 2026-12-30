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
import { mergeDictatedText, VoiceDictationController } from './voice-dictation-controller.js';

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

test('VoiceDictationController records, uploads to /api/voice/transcribe, and delivers transcript', async () => {
  const host = createHost();
  const harness = createFakeRecorderHarness(['audio/webm;codecs=opus']);
  let fetchedUrl = '';
  let fetchedMethod = '';
  let fetchedContentType = '';
  let receivedTranscript = '';

  const controller = new VoiceDictationController<MediaStreamLike>(host, {
    getUserMedia: harness.getUserMedia,
    recorderFactory: harness.recorderFactory,
  });
  const engine = gatewayVoiceEngine(ENABLED_CAPABILITY, async (url, init) => {
    fetchedUrl = url;
    fetchedMethod = init?.method ?? '';
    fetchedContentType = new Headers(init?.headers).get('Content-Type') ?? '';
    return new Response(
      JSON.stringify({
        text: 'ship it to staging',
        latencyMs: 120,
        provider: 'openai-compatible',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  await controller.start(engine, 'draft', (text) => {
    receivedTranscript = text;
  });
  assert.equal(controller.phase, 'recording');
  assert.equal(controller.target, 'draft');

  await controller.stop();
  assert.equal(controller.phase, 'idle');
  assert.equal(receivedTranscript, 'ship it to staging');
  assert.equal(fetchedUrl, '/api/voice/transcribe');
  assert.equal(fetchedMethod, 'POST');
  assert.equal(fetchedContentType, 'audio/webm;codecs=opus');
  assert.equal(harness.getStoppedTracks(), 1);
});

test('VoiceDictationController auto-stops when maxDurationSec expires and transcribes', async () => {
  const host = createHost();
  const harness = createFakeRecorderHarness(['audio/webm']);
  let timeoutCallback: (() => void) | undefined;
  let scheduledMs = 0;
  let receivedTranscript = '';

  const controller = new VoiceDictationController<MediaStreamLike>(host, {
    getUserMedia: harness.getUserMedia,
    recorderFactory: harness.recorderFactory,
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      timeoutCallback = fn;
      scheduledMs = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as typeof clearTimeout,
  });
  const engine = gatewayVoiceEngine(
    { ...ENABLED_CAPABILITY, maxDurationSec: 15 },
    async () =>
      new Response(
        JSON.stringify({ text: 'auto stopped clip', latencyMs: 50, provider: 'whisper-cli' }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
  );

  await controller.start(engine, 'new-prompt', (text) => {
    receivedTranscript = text;
  });
  assert.equal(scheduledMs, 15_000);
  const triggerTimeout = timeoutCallback as (() => void) | undefined;
  assert.ok(triggerTimeout);
  triggerTimeout();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(controller.phase, 'idle');
  assert.equal(receivedTranscript, 'auto stopped clip');
});

test('VoiceDictationController surfaces gateway errors cleanly and cancel stops hardware', async () => {
  const host = createHost();
  const harness = createFakeRecorderHarness(['audio/mp4']);
  let called = false;

  const controller = new VoiceDictationController<MediaStreamLike>(host, {
    getUserMedia: harness.getUserMedia,
    recorderFactory: harness.recorderFactory,
  });
  const engine = gatewayVoiceEngine(
    ENABLED_CAPABILITY,
    async () =>
      new Response(
        JSON.stringify({
          error: 'VOICE_STT_DISABLED',
          message: 'Gateway voice dictation is disabled.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ),
  );

  await controller.start(engine, 'draft', () => {
    called = true;
  });
  await controller.stop();
  assert.equal(controller.phase, 'error');
  assert.equal(controller.error, 'Gateway voice dictation is disabled.');
  assert.equal(called, false);

  controller.dismissError();
  assert.equal(controller.phase, 'idle');
  assert.equal(controller.error, null);

  await controller.start(engine, 'draft', () => {
    called = true;
  });
  assert.equal(controller.phase, 'recording');
  controller.cancel();
  assert.equal(controller.phase, 'idle');
  assert.equal(harness.getStoppedTracks(), 2);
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
