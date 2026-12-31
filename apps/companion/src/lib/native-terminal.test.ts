import assert from 'node:assert/strict';
import test from 'node:test';

import { terminalSurfaceAvailable } from '@t3tools/mobile-terminal-native';

import {
  chooseTerminalEngine,
  remoteScrollEvent,
  terminalPasteInput,
  terminalResetOutput,
} from './native-terminal';

test('the native terminal needs the setting, a build that has it, and no failure', () => {
  assert.equal(
    chooseTerminalEngine(false, () => assert.fail('off never looks for the module'), false),
    'web',
  );
  assert.equal(
    chooseTerminalEngine(true, () => false, false),
    'web',
  );
  assert.equal(
    chooseTerminalEngine(true, () => true, true),
    'web',
  );
  assert.equal(
    chooseTerminalEngine(true, () => true, false),
    'native',
  );
});

test('a runtime without the native module reports it as unavailable instead of throwing', () => {
  assert.equal(terminalSurfaceAvailable(), false);
});

test('a reset ends lines with CR LF once, whichever ending they had', () => {
  assert.equal(terminalResetOutput('a\nb\r\nc'), '\x1b[m\x1b[H\x1b[2J\x1b[3Ja\r\nb\r\nc');
});

test('a paste keeps its text and drops control characters, framed or not', () => {
  assert.equal(terminalPasteInput('a\nb\r\nc', false), 'a\rb\rc');
  assert.equal(terminalPasteInput('x\x1b[201~y', true), '\x1b[200~x\u241b[201~y\x1b[201~');
  const controls = 'a\x03\x15\x00\tb\x7f\x9b👍é';
  assert.equal(terminalPasteInput(controls, false), 'a\tb👍é');
  assert.equal(terminalPasteInput(controls, true), '\x1b[200~a\tb👍é\x1b[201~');
});

test('swiped rows become a bounded tmux scroll', () => {
  assert.deepEqual(remoteScrollEvent(-3), { direction: 'up', lines: 3 });
  assert.deepEqual(remoteScrollEvent(2), { direction: 'down', lines: 2 });
  assert.equal(remoteScrollEvent(0), null);
  assert.equal(remoteScrollEvent(Number.NaN), null);
  assert.ok((remoteScrollEvent(-100_000)?.lines ?? 0) < 100_000);
});
