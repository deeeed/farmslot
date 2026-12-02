import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { mock } from 'node:test';

const require = createRequire(import.meta.url);

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    NativeModules: {},
    NativeEventEmitter: class {
      addListener() {
        return { remove() {} };
      }
    },
    TurboModuleRegistry: {
      getEnforcing: () => ({}),
      get: () => ({}),
    },
  },
});

mock.module('expo-constants', {
  defaultExport: { expoConfig: { extra: {} } },
});

mock.module('expo-file-system/legacy', {
  namedExports: {
    getFreeDiskStorageAsync: async () => 5 * 1024 * 1024 * 1024,
    getInfoAsync: async () => ({ exists: true }),
    deleteAsync: async () => undefined,
  },
});

test('downloadVoiceAsrModel deduplicates concurrent downloads for the same modelId and fans out progress', async (t) => {
  const sherpaModule = require('@siteed/sherpa-onnx.rn') as typeof import('@siteed/sherpa-onnx.rn');
  const SherpaOnnx = sherpaModule.default;
  const { downloadVoiceAsrModel } = await import('./voice-copilot');

  let downloadCallCount = 0;
  let extractCallCount = 0;
  const downloadGate = createDeferred<string>();
  let progressCallback: ((progress: number) => void) | undefined;

  t.mock.method(
    SherpaOnnx.Archive,
    'getModelPath',
    async (_kind: string, id: string) => `/models/${id}`,
  );
  t.mock.method(SherpaOnnx.Archive, 'isModelDownloaded', async () => true);
  t.mock.method(
    SherpaOnnx.Archive,
    'downloadModel',
    async (
      _kind: string,
      _fileName: string,
      _url: string,
      onProgress?: (progress: number) => void,
    ) => {
      downloadCallCount += 1;
      progressCallback = onProgress;
      return downloadGate.promise;
    },
  );
  t.mock.method(SherpaOnnx.Archive, 'extractTarBz2', async () => {
    extractCallCount += 1;
    return { success: true };
  });

  const firstStates: Array<{ status: string; progress: number | null }> = [];
  const secondStates: Array<{ status: string; progress: number | null }> = [];

  const firstPromise = downloadVoiceAsrModel('whisper-tiny-en', (state) => {
    firstStates.push({ status: state.status, progress: state.progress });
  });

  // Yield until the first download registers and reaches Archive.downloadModel.
  await new Promise((resolve) => setTimeout(resolve, 0));
  progressCallback?.(0.35);

  const secondPromise = downloadVoiceAsrModel('whisper-tiny-en', (state) => {
    secondStates.push({ status: state.status, progress: state.progress });
  });

  progressCallback?.(0.8);
  downloadGate.resolve('/tmp/whisper.tar.bz2');

  const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

  assert.equal(downloadCallCount, 1);
  assert.equal(extractCallCount, 1);
  assert.equal(firstResult.status, 'ready');
  assert.equal(secondResult.status, 'ready');
  // Second subscriber received the replayed 0.35 state, the 0.8 update, and extracting.
  assert.ok(secondStates.some((s) => s.status === 'downloading' && s.progress === 0.35));
  assert.ok(secondStates.some((s) => s.status === 'downloading' && s.progress === 0.8));
  assert.ok(secondStates.some((s) => s.status === 'extracting'));
  assert.ok(firstStates.some((s) => s.status === 'downloading' && s.progress === 0.8));
});

test('transcribeVoiceInstructionFile serializes concurrent Sherpa ASR initialize/recognize/release calls', async (t) => {
  const sherpaModule = require('@siteed/sherpa-onnx.rn') as typeof import('@siteed/sherpa-onnx.rn');
  const SherpaOnnx = sherpaModule.default;
  const { ASR } = sherpaModule;
  const { transcribeVoiceInstructionFile } = await import('./voice-copilot');

  const asrEvents: string[] = [];
  const gate1 = createDeferred<{ success: boolean; text: string }>();
  const gate2 = createDeferred<{ success: boolean; text: string }>();
  const recognizeGates = [gate1, gate2];

  t.mock.method(
    SherpaOnnx.Archive,
    'getModelPath',
    async (_kind: string, id: string) => `/models/${id}`,
  );
  t.mock.method(SherpaOnnx.Archive, 'isModelDownloaded', async () => true);
  t.mock.method(ASR, 'initialize', async () => {
    asrEvents.push('init');
    return { success: true };
  });
  t.mock.method(ASR, 'recognizeFromFile', async (uri: string) => {
    asrEvents.push(`recognize:start:${uri}`);
    const gate = recognizeGates.shift();
    const result = gate ? await gate.promise : { success: true, text: `heard ${uri}` };
    asrEvents.push(`recognize:end:${uri}`);
    return result;
  });
  t.mock.method(ASR, 'release', async () => {
    asrEvents.push('release');
  });

  const p1 = transcribeVoiceInstructionFile('file:///clip-1.wav', 'whisper-tiny-en');
  const p2 = transcribeVoiceInstructionFile('file:///clip-2.wav', 'whisper-tiny-en');

  // Allow both callers to reach the ASR queue; only clip-1 may have initialized so far.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(asrEvents, ['init', 'recognize:start:file:///clip-1.wav']);

  gate1.resolve({ success: true, text: 'first clip' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(asrEvents, [
    'init',
    'recognize:start:file:///clip-1.wav',
    'recognize:end:file:///clip-1.wav',
    'release',
    'init',
    'recognize:start:file:///clip-2.wav',
  ]);

  gate2.resolve({ success: true, text: 'second clip' });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 'transcript_ready');
  assert.equal(r1.transcript, 'first clip');
  assert.equal(r2.status, 'transcript_ready');
  assert.equal(r2.transcript, 'second clip');
  assert.deepEqual(asrEvents, [
    'init',
    'recognize:start:file:///clip-1.wav',
    'recognize:end:file:///clip-1.wav',
    'release',
    'init',
    'recognize:start:file:///clip-2.wav',
    'recognize:end:file:///clip-2.wav',
    'release',
  ]);
});
