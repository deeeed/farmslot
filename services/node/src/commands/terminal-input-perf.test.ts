import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTerminalInputWriter } from './terminal-input.js';

test('steady-state tmux.send skips redundant pane_id, receipt read, and per-keystroke GC spawns', async () => {
  const calls: string[][] = [];
  let clock = 1_000;
  const run = async (args: string[]): Promise<string> => {
    calls.push([...args]);
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_id}') return '%7\n';
    if (args[0] === 'display-message' && args.at(-1) === '#{pane_in_mode}') return '0\n';
    if (args[0] === 'show-options') return '';
    return '';
  };

  const sendOnce = createTerminalInputWriter(run, () => clock);

  // Batch 1 (cold stream): resolves pane_id, reads option, checks copy-mode, loads/pastes, sets option, runs GC.
  assert.equal(await sendOnce('%7', 'a', false, { stream: 'q1', n: 1 }, true), true);
  const coldSpawns = calls.length;
  assert.equal(coldSpawns, 7);

  // Batch 2 (steady-state on pinned %7 within 60s): skips pane_id, show-options -pqv, and show-options -p GC!
  clock += 100;
  const beforeSteady = calls.length;
  assert.equal(await sendOnce('%7', 'b', false, { stream: 'q1', n: 2 }, true), true);
  const steadyCalls = calls.slice(beforeSteady);
  assert.equal(steadyCalls.length, 4, `expected 4 spawns, got: ${JSON.stringify(steadyCalls)}`);
  assert.equal(
    steadyCalls.some((c) => c[0] === 'show-options'),
    false,
    'steady-state batch should not spawn show-options',
  );

  // After 60s, GC runs once again.
  clock += 60_000;
  const beforeGc = calls.length;
  assert.equal(await sendOnce('%7', 'c', false, { stream: 'q1', n: 3 }, true), true);
  const gcCalls = calls.slice(beforeGc);
  assert.equal(
    gcCalls.some((c) => c[0] === 'show-options' && c[1] === '-p'),
    true,
    'GC should resume after 60s throttle window',
  );
});
