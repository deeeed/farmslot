import assert from 'node:assert/strict';
import test from 'node:test';

import { mountHook } from '../../hooks/hook-harness.fixtures';

import type { useTerminalVoiceRuntime } from './use-terminal-voice-runtime';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('selecting a model whose engine works clears the warning of the one that did not', async () => {
  let warning: string | null = null;
  let message = 'Voice ready';
  const setWarning = (next: unknown) => {
    warning = typeof next === 'function' ? next(warning) : next;
  };
  const setMessage = (next: unknown) => {
    message = typeof next === 'function' ? next(message) : next;
  };
  const hook = mountHook<[string, typeof setWarning, typeof setMessage]>(
    new URL('./use-terminal-voice-runtime.ts', import.meta.url),
    'useTerminalVoiceRuntime',
    {
      '../../lib/voice-copilot': {
        getVoiceCopilotAvailability: () => ({ message: 'Voice ready' }),
        getVoiceCopilotRuntimeState: async (modelId: string) =>
          modelId === 'tiny'
            ? { available: false, message: 'Rebuild the app.' }
            : { available: true, message: 'ok' },
      },
    },
  );
  const render = (modelId: string) =>
    hook.render(modelId, setWarning, setMessage) as ReturnType<typeof useTerminalVoiceRuntime>;

  assert.equal(render('tiny').ready, null);
  await flush();
  const failed = render('tiny');
  assert.equal(failed.ready, false);
  assert.equal(warning, 'Rebuild the app.');
  assert.equal(message, 'Rebuild the app.');

  // Tapping the mic replaces the warning with a shorter one about the same engine.
  failed.showModelWarning('Voice runtime is unavailable.');
  assert.equal(warning, 'Voice runtime is unavailable.');

  assert.equal(render('whisper').ready, null, 'the old engine must not answer for the new one');
  assert.equal(warning, null);
  assert.equal(message, 'Voice ready');
  await flush();
  assert.equal(render('whisper').ready, true);

  render('tiny');
  await flush();
  setWarning('Send failed: offline');
  render('whisper');
  assert.equal(warning, 'Send failed: offline', 'a warning from elsewhere stays');
});
