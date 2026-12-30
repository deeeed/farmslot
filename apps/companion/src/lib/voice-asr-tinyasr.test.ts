import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { beforeEach, mock } from 'node:test';

const require = createRequire(import.meta.url);
const DIR = 'file:///docs/tinyasr/en-ru-uk';
const extra: { sherpaAsrModelDir?: string } = {};

/** The device's files by URI, with their sizes. */
const files = new Map<string, number>();
const events: string[] = [];
let downloadSize = (_uri: string, size: number) => size;
let downloadStatus = 200;

mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    NativeModules: {},
    NativeEventEmitter: class {
      addListener() {
        return { remove() {} };
      }
    },
    TurboModuleRegistry: { getEnforcing: () => ({}), get: () => ({}) },
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: { extra } } });
mock.module('expo-file-system/legacy', {
  namedExports: {
    documentDirectory: 'file:///docs/',
    getFreeDiskStorageAsync: async () => 5 * 1024 ** 3,
    getInfoAsync: async (uri: string) => {
      const inside = [...files.keys()].some((file) => file.startsWith(`${uri}/`));
      return { exists: files.has(uri) || inside, size: files.get(uri) ?? 0 };
    },
    makeDirectoryAsync: async () => undefined,
    deleteAsync: async (uri: string) => {
      for (const file of files.keys()) {
        if (file === uri || file.startsWith(`${uri}/`)) files.delete(file);
      }
    },
    createDownloadResumable: (
      url: string,
      target: string,
      _options: unknown,
      onProgress: (data: { totalBytesWritten: number }) => void,
    ) => ({
      downloadAsync: async () => {
        const size = downloadSize(target, packedSize(url));
        onProgress({ totalBytesWritten: size });
        files.set(target, size);
        return { status: downloadStatus };
      },
    }),
  },
});

const tinyAsr = require('@siteed/tinyasr.rn') as typeof import('@siteed/tinyasr.rn');
const PACK = tinyAsr.TINYASR_MODEL_PACKS.find((pack) => pack.id === 'en-ru-uk')!;
const CATALOG = [PACK, tinyAsr.TINYASR_VAD_FILE];

function packedSize(url: string): number {
  return CATALOG.find((file) => file.url === url)!.packedBytes;
}

function installFiles(): void {
  for (const file of CATALOG) {
    files.set(`${DIR}/${file.fileName.replace(/\.gz$/, '')}`, file.unpackedBytes);
  }
}

type Transcribe = (
  source: unknown,
  options: { language: string; signal?: AbortSignal },
) => Promise<{ text: string }>;
let transcribe: Transcribe;
let loadModel: () => void;

mock.method(
  tinyAsr.default,
  'loadModel',
  async ({ model, vad }: { model: string; vad: string }) => {
    events.push(`load ${model.split('/').pop()} ${vad.split('/').pop()}`);
    loadModel();
    // The engine unpacks beside the packed files.
    if (model.endsWith('.gz')) installFiles();
    return {
      transcribeFile: (source: unknown, options: Parameters<Transcribe>[1]) =>
        transcribe(source, options),
      unload: async () => {
        events.push('unload');
      },
    };
  },
);

const voice = import('./voice-copilot');

beforeEach(() => {
  files.clear();
  events.length = 0;
  delete extra.sherpaAsrModelDir;
  downloadSize = (_uri, size) => size;
  downloadStatus = 200;
  loadModel = () => undefined;
  transcribe = async () => ({ text: ' Please report current status. ' });
});

test('the TinyASR entry matches the pack that is downloaded', async () => {
  const { getVoiceAsrModel } = await voice;
  const model = getVoiceAsrModel('tinyasr-en-ru-uk');
  assert.ok(model.engine === 'tinyasr');
  assert.equal(
    model.compressedSizeBytes,
    CATALOG.reduce((total, file) => total + file.packedBytes, 0),
  );
  assert.ok(PACK.languages.includes(model.language));
  const onDiskMb = CATALOG.reduce((total, file) => total + file.unpackedBytes, 0) / 1024 ** 2;
  assert.ok(model.description.includes(`${onDiskMb.toFixed(1)} MB on disk`));
});

test('TinyASR is the default, except for a configured Sherpa directory', async () => {
  const { getPreferredVoiceAsrModelId, getVoiceAsrModelState } = await voice;
  assert.equal(getPreferredVoiceAsrModelId(), 'tinyasr-en-ru-uk');
  assert.equal((await getVoiceAsrModelState()).status, 'not_downloaded');

  extra.sherpaAsrModelDir = '/models/custom';
  assert.equal(getPreferredVoiceAsrModelId(), 'whisper-tiny-en');
  assert.equal((await getVoiceAsrModelState('tinyasr-en-ru-uk')).source, 'managed');
});

test('a download reports progress over both files, unpacks them and keeps only the unpacked ones', async () => {
  const { downloadVoiceAsrModel } = await voice;
  const states: Array<[string, number | null]> = [];
  const state = await downloadVoiceAsrModel('tinyasr-en-ru-uk', (next) =>
    states.push([next.status, next.progress]),
  );
  assert.equal(state.status, 'ready');
  assert.equal(state.modelDir, DIR);
  assert.deepEqual(
    states.map(([status]) => status),
    ['downloading', 'downloading', 'downloading', 'extracting'],
  );
  const progress = states.map(([, value]) => value);
  assert.ok(progress[1]! > 0.9 && progress[1]! < 1);
  assert.equal(progress[2], 1);
  assert.deepEqual(events, ['load en-ru-uk.tzf.gz silero_vad.onnx.gz', 'unload']);
  assert.deepEqual([...files.keys()], [`${DIR}/en-ru-uk.tzf`, `${DIR}/silero_vad.onnx`]);
});

test('a failed download or unpack rejects and leaves nothing behind', async () => {
  const { downloadVoiceAsrModel, getVoiceAsrModelState } = await voice;
  const attempts: Array<[() => void, RegExp]> = [
    [() => (downloadStatus = 503), /HTTP 503/],
    [() => (downloadSize = (_uri, size) => size - 1), /stopped early/],
    [
      () => {
        loadModel = () => {
          throw new Error('The gzip file is damaged');
        };
      },
      /damaged/,
    ],
  ];
  for (const [arrange, expected] of attempts) {
    downloadStatus = 200;
    downloadSize = (_uri, size) => size;
    arrange();
    await assert.rejects(downloadVoiceAsrModel('tinyasr-en-ru-uk'), expected);
    assert.equal(files.size, 0);
    assert.equal((await getVoiceAsrModelState('tinyasr-en-ru-uk')).status, 'not_downloaded');
  }
});

test('downloading again keeps a model that is already installed', async () => {
  const { downloadVoiceAsrModel } = await voice;
  installFiles();
  downloadStatus = 503;
  assert.equal((await downloadVoiceAsrModel('tinyasr-en-ru-uk')).status, 'ready');
  assert.equal(files.size, 2);
});

test('a truncated model file is incomplete, and deleting the model removes it', async () => {
  const { getVoiceAsrModelState, resetVoiceAsrModel } = await voice;
  installFiles();
  files.set(`${DIR}/en-ru-uk.tzf`, 12);
  const state = await getVoiceAsrModelState('tinyasr-en-ru-uk');
  assert.equal(state.status, 'incomplete');
  assert.deepEqual(state.missingFiles, ['en-ru-uk.tzf']);
  assert.equal((await resetVoiceAsrModel('tinyasr-en-ru-uk')).status, 'not_downloaded');
  assert.equal(files.size, 0);
});

test('the smoke test transcribes with the unpacked model and unloads it', async () => {
  const { smokeTestVoiceAsrModelFile } = await voice;
  installFiles();
  const languages: string[] = [];
  transcribe = async (_source, options) => {
    languages.push(options.language);
    return { text: 'Please report current status.' };
  };
  const result = await smokeTestVoiceAsrModelFile('file:///clip.wav', 'tinyasr-en-ru-uk');
  assert.equal(result.transcript, 'Please report current status.');
  assert.deepEqual(languages, ['en']);
  assert.deepEqual(events, ['load en-ru-uk.tzf silero_vad.onnx', 'unload']);

  transcribe = async () => ({ text: 'Something else.' });
  await assert.rejects(
    smokeTestVoiceAsrModelFile('file:///clip.wav', 'tinyasr-en-ru-uk'),
    /smoke test mismatch/,
  );
});

test('failed, empty and cancelled transcriptions unload the model and do not block the next one', async () => {
  const { transcribeVoiceInstructionFile } = await voice;
  installFiles();
  const run = (signal?: AbortSignal) =>
    transcribeVoiceInstructionFile('file:///clip.wav', 'tinyasr-en-ru-uk', signal);

  transcribe = async () => ({ text: '  ' });
  assert.match((await run()).message, /returned no transcript/);

  const controller = new AbortController();
  transcribe = (_source, { signal }) =>
    new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(new Error('CANCELLED')));
      events.push('running');
    });
  const running = run(controller.signal);
  while (!events.includes('running')) await new Promise((resolve) => setImmediate(resolve));
  // This one is still waiting for its turn, so it must not even load the model.
  const waiting = run(controller.signal);
  controller.abort();
  assert.equal((await running).status, 'error');
  assert.match((await waiting).message, /cancelled/);
  assert.equal(events.filter((event) => event.startsWith('load')).length, 2);
  assert.equal(events.filter((event) => event === 'unload').length, 2);

  transcribe = async () => ({ text: 'Next one.' });
  assert.equal((await run()).transcript, 'Next one.');
});

test('a build without the TinyASR library is reported without touching Sherpa', async (t) => {
  const { getVoiceCopilotRuntimeState } = await voice;
  t.mock.method(tinyAsr.default, 'getEngineInfo', async () => {
    throw new Error('library missing');
  });
  const state = await getVoiceCopilotRuntimeState('tinyasr-en-ru-uk');
  assert.equal(state.available, false);
  assert.match(state.message, /TinyASR native runtime is unavailable: library missing/);
});

test('a recording URI with one slash, as Android returns it, reaches TinyASR as a file:// URI', async () => {
  const { transcribeVoiceInstructionFile } = await voice;
  installFiles();
  const sources: unknown[] = [];
  transcribe = async (source) => {
    sources.push(source);
    return { text: 'Heard.' };
  };
  for (const uri of ['file:/data/clip.wav', 'file:///data/clip.wav', '/data/clip.wav']) {
    await transcribeVoiceInstructionFile(uri, 'tinyasr-en-ru-uk');
  }
  assert.deepEqual(sources, ['file:///data/clip.wav', 'file:///data/clip.wav', '/data/clip.wav']);
});
