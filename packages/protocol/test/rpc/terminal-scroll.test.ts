import assert from 'node:assert/strict';
import test from 'node:test';

import { GATEWAY_COMMAND_METHODS } from '../../src/client-cache/command-method.js';
import { Methods } from '../../src/rpc/registry.js';
import {
  clampTerminalScrollLines,
  TERMINAL_SCROLL_MAX_LINES,
  TERMINAL_SCROLL_MIN_LINES,
  validateTerminalScrollParams,
} from '../../src/rpc/terminal.js';

test('terminal scroll methods are registered as gateway command methods', () => {
  assert.equal(Methods.TERMINAL_SCROLL, 'terminal.scroll');
  assert.equal(Methods.TERMINAL_WORKER_SCROLL, 'terminal.worker.scroll');
  assert.ok(GATEWAY_COMMAND_METHODS.includes(Methods.TERMINAL_SCROLL));
  assert.ok(GATEWAY_COMMAND_METHODS.includes(Methods.TERMINAL_WORKER_SCROLL));
});

test('validateTerminalScrollParams accepts valid up/down directions and integer lines 1..50', () => {
  assert.deepEqual(validateTerminalScrollParams('up', TERMINAL_SCROLL_MIN_LINES), {
    direction: 'up',
    lines: 1,
  });
  assert.deepEqual(validateTerminalScrollParams('down', TERMINAL_SCROLL_MAX_LINES), {
    direction: 'down',
    lines: 50,
  });
  assert.deepEqual(validateTerminalScrollParams('up', 12), { direction: 'up', lines: 12 });
});

test('validateTerminalScrollParams rejects invalid directions and out-of-range or non-integer lines', () => {
  for (const badDirection of ['', 'left', 'right', 'UP', null, undefined, 1]) {
    assert.throws(() => validateTerminalScrollParams(badDirection, 3), /direction must be/);
  }
  for (const badLines of [0, -1, 51, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
    assert.throws(() => validateTerminalScrollParams('up', badLines), /lines must be an integer/);
  }
});

test('clampTerminalScrollLines clamps into 1..50', () => {
  assert.equal(clampTerminalScrollLines(0), 1);
  assert.equal(clampTerminalScrollLines(-10), 1);
  assert.equal(clampTerminalScrollLines(Number.NaN), 1);
  assert.equal(clampTerminalScrollLines(3.6), 4);
  assert.equal(clampTerminalScrollLines(25), 25);
  assert.equal(clampTerminalScrollLines(100), 50);
});
