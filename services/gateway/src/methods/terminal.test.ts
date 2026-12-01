import assert from 'node:assert/strict';
import test from 'node:test';

import { parseTerminalKey, selectPtyKey, terminalKey } from './terminal.js';

test('parseTerminalKey preserves colon-bearing context ids', () => {
  assert.deepEqual(parseTerminalKey('runner-browser-4:ctx:review:1'), {
    slotId: 'runner-browser-4',
    contextId: 'ctx:review:1',
  });
});

test('parseTerminalKey maps role context ids to roles', () => {
  assert.deepEqual(parseTerminalKey('runner-browser-4:review'), {
    slotId: 'runner-browser-4',
    role: 'review',
    contextId: 'review',
  });
});

test('selectPtyKey does not route role-scoped input into the bare-slot PTY', () => {
  const active = new Set(['runner-browser-4']);
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4:review', (key) => active.has(key)),
    null,
  );
});

test('selectPtyKey preserves legacy slot PTY routing for unscoped terminals', () => {
  const active = new Set(['runner-browser-4']);
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4', (key) => active.has(key)),
    'runner-browser-4',
  );
});

test('selectPtyKey prefers the resolved role key when present', () => {
  const active = new Set(['runner-browser-4', 'runner-browser-4:review']);
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4:review', (key) => active.has(key)),
    'runner-browser-4:review',
  );
});

test('terminalKey keeps bareSession attachments distinct from primary slot PTYs', () => {
  assert.equal(
    terminalKey({ slotId: 'runner-browser-4', bareSession: true }),
    'runner-browser-4:bare',
  );
  assert.equal(
    terminalKey({ slotId: 'runner-browser-4', role: 'primary', bareSession: true }),
    'runner-browser-4:bare',
  );
  assert.equal(terminalKey({ slotId: 'runner-browser-4', role: 'primary' }), 'runner-browser-4');
  assert.deepEqual(parseTerminalKey('runner-browser-4:bare'), { slotId: 'runner-browser-4' });
  // Neither mode may fall back into the other's PTY.
  const onlyPrimary = new Set(['runner-browser-4']);
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4:bare', (key) => onlyPrimary.has(key)),
    null,
  );
  const onlyBare = new Set(['runner-browser-4:bare']);
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4', (key) => onlyBare.has(key)),
    null,
  );
  assert.equal(
    selectPtyKey('runner-browser-4', 'runner-browser-4:bare', (key) => onlyBare.has(key)),
    'runner-browser-4:bare',
  );
});
