import assert from 'node:assert/strict';
import test from 'node:test';

import { mountHook } from '../../hooks/hook-harness.fixtures';

import type { useVoiceSettingsController } from './use-voice-settings-controller';

type Controller = ReturnType<typeof useVoiceSettingsController>;
type ModelState = { model: { id: string; name: string }; status: string; message: string };

const MODELS = [
  { id: 'tiny', name: 'Tiny' },
  { id: 'whisper', name: 'Whisper' },
];
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function mount(voice: Record<string, unknown>, savePreference = async () => undefined) {
  const calls: string[] = [];
  const hook = mountHook<[{ connected: boolean; gatewayVoiceStt: null }]>(
    new URL('./use-voice-settings-controller.ts', import.meta.url),
    'useVoiceSettingsController',
    {
      'expo-asset': { Asset: { loadAsync: async () => [{ localUri: 'file:///clip.wav' }] } },
      '../../../assets/asr/voice-command-status.wav': 1,
      '../../lib/theme': { colors: {} },
      '../../lib/voice-copilot': {
        VOICE_ASR_MODELS: MODELS,
        formatVoiceAsrSmokeTestResult: () => 'heard it',
        getConfiguredSherpaAsrModelId: () => null,
        getPreferredVoiceAsrModelId: () => 'tiny',
        getStoredVoiceAsrModelPreference: () => ({}),
        getVoiceCopilotRuntimeState: async () => ({ available: true, message: 'ok' }),
        resetVoiceAsrModel: async () => calls.push('reset'),
        ...voice,
      },
      '../native-conversation/gateway-voice-dictation': {
        DEFAULT_VOICE_DICTATION_ENGINE: 'device',
        formatGatewayVoiceSttStatus: () => ({ ready: false, label: '', detail: '' }),
      },
      './settings-errors': { formatSettingsError: (error: Error) => error.message },
      './settings-storage': {
        readStoredVoiceModelId: async () => null,
        readVoiceDictationEnginePreference: async () => 'device',
        saveStoredVoiceModelId: async (id: string) => {
          calls.push(`save ${id}`);
          await savePreference();
        },
      },
      './settings-summary-model': { summarizeVoiceAsrRow: () => ({ label: '', tone: 'ok' }) },
      './use-microphone-permission': {
        useMicrophonePermission: () => ({ microphoneSetupState: {} }),
      },
    },
  );
  const render = () =>
    (hook.render({ connected: false, gatewayVoiceStt: null }) as Controller).voiceSheetBodyProps;
  return { calls, render };
}

test('a running model test blocks switching and reset, so its result stays with its model', async () => {
  let finishTest: () => void = () => undefined;
  const { calls, render } = mount({
    getVoiceAsrModelState: async (id: string): Promise<ModelState> => ({
      model: MODELS.find((model) => model.id === id)!,
      status: 'ready',
      message: 'Ready.',
    }),
    smokeTestVoiceAsrModelFile: () => new Promise<void>((resolve) => (finishTest = resolve)),
  });
  render();
  await flush();
  render().onTestVoiceModel();
  await flush();

  const testing = render();
  assert.equal(testing.voiceModelBusy, true);
  testing.onSelectVoiceModel('whisper');
  testing.onResetVoiceModel();
  await flush();
  assert.deepEqual(calls, []);

  finishTest();
  await flush();
  const done = render();
  assert.equal(done.voiceModelBusy, false);
  assert.equal(done.selectedVoiceModelId, 'tiny');
  assert.equal(done.voiceModelMessage, 'Test OK: heard it');
  assert.equal(done.showVoiceModelStatusDetail, true);
});

test('a model that is still being selected cannot be tested, so no result lands on it', async () => {
  let saved: () => void = () => undefined;
  let tests = 0;
  const { render } = mount(
    {
      getVoiceAsrModelState: async (id: string): Promise<ModelState> => ({
        model: MODELS.find((model) => model.id === id)!,
        status: 'ready',
        message: 'Ready.',
      }),
      smokeTestVoiceAsrModelFile: async () => void tests++,
    },
    () => new Promise((resolve) => (saved = () => resolve(undefined))),
  );
  assert.equal(render().voiceModelBusy, true, 'the stored choice is still loading');
  await flush();
  assert.equal(render().voiceModelBusy, false);

  render().onSelectVoiceModel('whisper');
  render().onTestVoiceModel();
  await flush();
  assert.equal(tests, 0);

  saved();
  await flush();
  render();
  await flush();
  const switched = render();
  assert.equal(switched.selectedVoiceModelId, 'whisper');
  assert.equal(switched.voiceModelMessage, 'Ready.');
  switched.onTestVoiceModel();
  await flush();
  assert.equal(tests, 1);
});

test('a failed setup shows what is left on disk instead of the last progress', async () => {
  const state = (status: string): ModelState => ({ model: MODELS[0]!, status, message: status });
  const { render } = mount({
    getVoiceAsrModelState: async () => state('not_downloaded'),
    downloadVoiceAsrModel: async (_id: string, onState: (next: ModelState) => void) => {
      onState(state('extracting'));
      throw new Error('damaged file');
    },
  });
  render();
  await flush();
  render().onDownloadVoiceModel();
  await flush();

  const failed = render();
  assert.equal(failed.voiceModelState?.status, 'not_downloaded');
  assert.equal(failed.voiceModelMessage, 'Model setup failed: damaged file');
  assert.equal(failed.voiceModelMessageFailed, true);
});
