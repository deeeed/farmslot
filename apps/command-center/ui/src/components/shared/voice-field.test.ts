import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const loaded: string[] = [];
registerHooks({
  load(url, context, nextLoad) {
    loaded.push(url);
    return nextLoad(url, context);
  },
});

test('a field loads no recorder, engine or waveform before its first press', async () => {
  await import('./voice-field.js');
  assert.ok(loaded.some((url) => url.includes('/shared/voice-field.')));
  assert.deepEqual(
    loaded.filter((url) => url.includes('/chat/voice') || url.includes('voice-dictation')),
    [],
  );
  // The probe does see them once they load.
  await import('../chat/voice/voice-recorder.js');
  assert.ok(loaded.some((url) => url.includes('/chat/voice/voice-recorder.')));
});
