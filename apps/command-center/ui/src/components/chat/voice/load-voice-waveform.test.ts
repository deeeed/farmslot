import assert from 'node:assert/strict';
import test from 'node:test';

import { keepRecording } from './load-voice-waveform.js';

const prevents = (message: string) => {
  const failure = Object.assign(new Event('vite:preloadError', { cancelable: true }), {
    payload: new TypeError(message),
  });
  keepRecording(failure);
  return failure.defaultPrevented;
};

test('only the waveform goes missing quietly while it loads', () => {
  const chrome = 'Failed to fetch dynamically imported module: https://farm.test/assets/';
  assert.equal(prevents(`${chrome}voice-waveform-DYYDy1tq.js`), true);
  assert.equal(prevents('Importing a module script failed.'), true, 'Safari names no file');
  assert.equal(prevents(`${chrome}config-panel-2c4dkNOE.js`), false);
  assert.equal(prevents('Unable to preload CSS for /assets/config-panel-2c4dkNOE.css'), false);
});
