import assert from 'node:assert/strict';
import test from 'node:test';

import { keyChordEvent } from './cdp-key-chord.mjs';
import { parsePointerGesture, pointerGestureEvents } from './cdp-pointer.mjs';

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
  assert.deepEqual(keyChordEvent('Shift+?'), {
    key: '?',
    code: 'Slash',
    modifiers: 8,
    windowsVirtualKeyCode: 191,
    nativeVirtualKeyCode: 191,
    text: '?',
  });
  assert.deepEqual(
    [keyChordEvent('Meta+[')?.code, keyChordEvent('Meta+]')?.windowsVirtualKeyCode],
    ['BracketLeft', 221],
  );
  for (const chord of ['Ctl+Enter', 'alt+Enter', 'Option+Enter', 'toString+Enter', 'Alt+F'])
    assert.equal(keyChordEvent(chord), undefined, chord);
});

test('click gestures: single, double and horizontal or vertical drag at the element center', () => {
  const at = { x: 100, y: 50 };
  assert.deepEqual(
    pointerGestureEvents(at, undefined).map((e) => [e.type, e.clickCount]),
    [
      ['mousePressed', 1],
      ['mouseReleased', 1],
    ],
  );
  const double = pointerGestureEvents(at, parsePointerGesture('--double'));
  assert.deepEqual(
    double.map((e) => e.clickCount),
    [1, 1, 2, 2],
  );
  const drag = pointerGestureEvents(at, parsePointerGesture('--drag', '-80'));
  assert.equal(drag[0].type, 'mousePressed');
  assert.ok(drag.slice(1, -1).every((e) => e.type === 'mouseMoved' && e.buttons === 1));
  assert.deepEqual([drag.at(-1).type, drag.at(-1).x, drag.at(-1).y], ['mouseReleased', 20, 50]);
  assert.equal(parsePointerGesture('--drag', 'wide'), undefined);
  const vertical = pointerGestureEvents(at, parsePointerGesture('--drag', '0,70'));
  assert.deepEqual([vertical.at(-1).x, vertical.at(-1).y], [100, 120]);
  assert.equal(parsePointerGesture('--drag', '0,tall'), undefined);
  assert.equal(parsePointerGesture('--drag', '1,2,3'), undefined);
  assert.equal(parsePointerGesture('--allow-disabled'), undefined);
});

test('key chords cover arrows, Home/End and letters for shortcut proofs', () => {
  assert.equal(keyChordEvent('ArrowLeft').windowsVirtualKeyCode, 37);
  assert.equal(keyChordEvent('End').code, 'End');
  const metaJ = keyChordEvent('Meta+j');
  assert.deepEqual([metaJ.code, metaJ.modifiers, metaJ.windowsVirtualKeyCode], ['KeyJ', 4, 74]);
  assert.equal(keyChordEvent('PageDown'), undefined);
});
