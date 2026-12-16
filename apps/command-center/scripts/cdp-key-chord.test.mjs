import assert from 'node:assert/strict';
import test from 'node:test';

import { keyChordEvent } from './cdp-key-chord.mjs';

test('key chords carry known modifiers and reject unknown ones', () => {
  assert.equal(keyChordEvent('Alt+Enter')?.modifiers, 1);
  assert.equal(keyChordEvent('Meta+Shift+Enter')?.modifiers, 12);
  assert.deepEqual(keyChordEvent('/'), {
    key: '/',
    code: 'Slash',
    modifiers: 0,
    windowsVirtualKeyCode: 191,
    nativeVirtualKeyCode: 191,
    text: '/',
  });
  for (const chord of ['Ctl+Enter', 'alt+Enter', 'Option+Enter', 'toString+Enter', 'Alt+F'])
    assert.equal(keyChordEvent(chord), undefined, chord);
});
