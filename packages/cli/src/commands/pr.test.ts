import assert from 'node:assert/strict';
import test from 'node:test';

import { Command } from 'commander';

import { registerPRCommand } from './pr.js';

test('pr watch registers list, status, lifecycle verbs and prune', () => {
  const program = new Command();
  registerPRCommand(program);
  const watch = program.commands
    .find((cmd) => cmd.name() === 'pr')
    ?.commands.find((cmd) => cmd.name() === 'watch');
  assert.ok(watch, 'pr watch must register');
  assert.deepEqual(watch.commands.map((cmd) => cmd.name()).sort(), [
    'list',
    'pause',
    'prune',
    'resume',
    'status',
    'stop',
  ]);
  const list = watch.commands.find((cmd) => cmd.name() === 'list');
  assert.ok(list?.options.some((option) => option.long === '--active'));
});
