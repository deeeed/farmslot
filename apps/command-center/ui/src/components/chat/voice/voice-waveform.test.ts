import assert from 'node:assert/strict';
import test from 'node:test';

import { speechLevel } from './voice-waveform.js';

test('speech fills the height at a fifth of full scale, on a square-root scale', () => {
  assert.deepEqual([0, 0.0005, 0.05, 0.2, 1].map(speechLevel), [0, 0, 0.5, 1, 1]);
});
