import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { beforeEach, mock } from 'node:test';

const require = createRequire(import.meta.url);
const DIR = 'file:///docs/tinyasr/en';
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
const PACK = tinyAsr.TINYASR_MODEL_PACKS.find((pack) => pack.id === 'en')!;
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

let engineVersion = tinyAsr.TINYASR_ENGINE_VERSION;
mock.method(tinyAsr.default, 'getEngineInfo', async () => ({ engineVersion }));

const voice = import('./voice-copilot');

beforeEach(() => {
  files.clear();
  events.length = 0;
  delete extra.sherpaAsrModelDir;
  downloadSize = (_uri, size) => size;
  downloadStatus = 200;
  engineVersion = tinyAsr.TINYASR_ENGINE_VERSION;
  loadModel = () => undefined;
  transcribe = async () => ({ text: ' Please report current status. ' });
});

test('each TinyASR entry matches the pack that is downloaded', async () => {
  const { VOICE_ASR_MODELS } = await voice;
  const entries = VOICE_ASR_MODELS.filter((model) => model.engine === 'tinyasr');
  assert.deepEqual(
    entries.map((model) => model.packId),
    ['en', 'en-ru-uk'],
  );
  for (const model of entries) {
    const pack = tinyAsr.TINYASR_MODEL_PACKS.find(({ id }) => id === model.packId)!;
    const downloads = [pack, tinyAsr.TINYASR_VAD_FILE];
    assert.equal(
      model.compressedSizeBytes,
      downloads.reduce((total, file) => total + file.packedBytes, 0),
    );
    assert.ok(pack.languages.includes(model.language));
    const onDiskMb = downloads.reduce((total, file) => total + file.unpackedBytes, 0) / 1024 ** 2;
    assert.ok(model.description.includes(`${onDiskMb.toFixed(1)} MB on disk`));
  }
});

test('the default is the pack TinyASR selects for English', async () => {
  const { getDefaultVoiceAsrModel } = await voice;
  const model = getDefaultVoiceAsrModel();
  assert.ok(model.engine === 'tinyasr');
  const selection = tinyAsr.selectTinyAsrModelPack('en');
  assert.equal(model.packId, selection?.pack.id);
  assert.equal(model.language, selection?.language);
});

test('TinyASR is the default, except for a configured Sherpa directory', async () => {
  const { getPreferredVoiceAsrModelId, getVoiceAsrModelState } = await voice;
  assert.equal(getPreferredVoiceAsrModelId(), 'tinyasr-en');
  assert.equal((await getVoiceAsrModelState()).status, 'not_downloaded');

  extra.sherpaAsrModelDir = '/models/custom';
  assert.equal(getPreferredVoiceAsrModelId(), 'whisper-tiny-en');
  assert.equal((await getVoiceAsrModelState('tinyasr-en')).source, 'managed');
});

test('a download reports progress over both files, unpacks them and keeps only the unpacked ones', async () => {
  const { downloadVoiceAsrModel } = await voice;
  const states: Array<[string, number | null]> = [];
  const state = await downloadVoiceAsrModel('tinyasr-en', (next) =>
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
  assert.deepEqual(events, ['load en.tzf.gz silero_vad.onnx.gz', 'unload']);
  assert.deepEqual([...files.keys()], [`${DIR}/en.tzf`, `${DIR}/silero_vad.onnx`]);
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
    await assert.rejects(downloadVoiceAsrModel('tinyasr-en'), expected);
    assert.equal(files.size, 0);
    assert.equal((await getVoiceAsrModelState('tinyasr-en')).status, 'not_downloaded');
  }
});

test('downloading again keeps a model that is already installed', async () => {
  const { downloadVoiceAsrModel } = await voice;
  installFiles();
  downloadStatus = 503;
  assert.equal((await downloadVoiceAsrModel('tinyasr-en')).status, 'ready');
  assert.equal(files.size, 2);
});

test('a truncated model file is incomplete, and deleting the model removes it', async () => {
  const { getVoiceAsrModelState, resetVoiceAsrModel } = await voice;
  installFiles();
  files.set(`${DIR}/en.tzf`, 12);
  const state = await getVoiceAsrModelState('tinyasr-en');
  assert.equal(state.status, 'incomplete');
  assert.deepEqual(state.missingFiles, ['en.tzf']);
  assert.equal((await resetVoiceAsrModel('tinyasr-en')).status, 'not_downloaded');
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
  const result = await smokeTestVoiceAsrModelFile('file:///clip.wav', 'tinyasr-en');
  assert.equal(result.transcript, 'Please report current status.');
  assert.deepEqual(languages, ['en-US']);
  assert.deepEqual(events, ['load en.tzf silero_vad.onnx', 'unload']);

  transcribe = async () => ({ text: 'Something else.' });
  await assert.rejects(
    smokeTestVoiceAsrModelFile('file:///clip.wav', 'tinyasr-en'),
    /smoke test mismatch/,
  );
});

test('failed, empty and cancelled transcriptions unload the model and do not block the next one', async () => {
  const { transcribeVoiceInstructionFile } = await voice;
  installFiles();
  const run = (signal?: AbortSignal) =>
    transcribeVoiceInstructionFile('file:///clip.wav', 'tinyasr-en', signal);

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
  const state = await getVoiceCopilotRuntimeState('tinyasr-en');
  assert.equal(state.available, false);
  assert.match(state.message, /TinyASR native runtime is unavailable: library missing/);
});

test('an app with an older engine refuses the new model before downloading, and runs the earlier one', async () => {
  const { downloadVoiceAsrModel, getVoiceCopilotRuntimeState } = await voice;
  engineVersion = 10;
  const state = await getVoiceCopilotRuntimeState('tinyasr-en');
  assert.equal(state.available, false);
  assert.match(state.message, /needs engine 11, and this build has engine 10/);
  let downloads = 0;
  downloadSize = (_uri, size) => {
    downloads += 1;
    return size;
  };
  await assert.rejects(downloadVoiceAsrModel('tinyasr-en'), /needs engine 11/);
  assert.equal(downloads, 0);
  assert.equal((await getVoiceCopilotRuntimeState('tinyasr-en-ru-uk')).available, true);
});
