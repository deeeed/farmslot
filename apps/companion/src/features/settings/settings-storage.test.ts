import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const storage = new Map<string, string>();
let failNextRead: Error | null = null;
let failNextWrite: Error | null = null;

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => {
      if (failNextRead) {
        const error = failNextRead;
        failNextRead = null;
        throw error;
      }
      return storage.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      if (failNextWrite) {
        const error = failNextWrite;
        failNextWrite = null;
        throw error;
      }
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      storage.delete(key);
    },
  },
});

const notifiedEngines: string[] = [];
mock.module('../native-conversation/gateway-voice-dictation', {
  namedExports: {
    VOICE_DICTATION_ENGINE_STORAGE_KEY: '@farmslot/voice-dictation-engine',
    normalizeVoiceDictationEngine: (raw: string | null) =>
      raw === 'gateway' ? 'gateway' : 'device',
    notifyVoiceDictationEngineChanged: (engine: string) => {
      notifiedEngines.push(engine);
    },
  },
});

mock.module('../../lib/voice-copilot', {
  namedExports: {
    VOICE_MODEL_STORAGE_KEY: '@farmslot/voice-asr-model-id',
  },
});

let storageModule: typeof import('./settings-storage');
test.before(async () => {
  storageModule = await import('./settings-storage');
});

test('voice dictation engine preference persists, normalizes, and notifies listeners', async () => {
  storage.clear();
  notifiedEngines.length = 0;

  assert.equal(await storageModule.readVoiceDictationEnginePreference(), 'device');

  await storageModule.saveVoiceDictationEnginePreference('gateway');
  assert.equal(storage.get('@farmslot/voice-dictation-engine'), 'gateway');
  assert.deepEqual(notifiedEngines, ['gateway']);
  assert.equal(await storageModule.readVoiceDictationEnginePreference(), 'gateway');

  storage.set('@farmslot/voice-dictation-engine', 'unexpected-value');
  assert.equal(await storageModule.readVoiceDictationEnginePreference(), 'device');
});

test('voice dictation engine write failure does not notify listeners', async () => {
  storage.clear();
  notifiedEngines.length = 0;
  failNextWrite = new Error('disk full');

  await assert.rejects(
    () => storageModule.saveVoiceDictationEnginePreference('gateway'),
    /disk full/,
  );
  assert.deepEqual(notifiedEngines, []);
});

test('voice model preference reads, writes, and removes stored model ID', async () => {
  storage.clear();

  assert.equal(await storageModule.readStoredVoiceModelId(), null);

  await storageModule.saveStoredVoiceModelId('sherpa-parakeet');
  assert.equal(await storageModule.readStoredVoiceModelId(), 'sherpa-parakeet');

  await storageModule.removeStoredVoiceModelId();
  assert.equal(await storageModule.readStoredVoiceModelId(), null);
});

test('storage read failures propagate to caller', async () => {
  storage.clear();
  failNextRead = new Error('storage locked');

  await assert.rejects(() => storageModule.readVoiceDictationEnginePreference(), /storage locked/);
});
