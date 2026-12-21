import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Command } from 'commander';

import {
  NATIVE_RUN_WATCH_DEFAULT_STATES,
  normalizeNativeSessionWatchSpec,
} from '@farmslot/protocol';

import { chatWatchSpec, registerChatWatch } from './chat-watch.js';

const statesFor = (state?: string) => {
  const spec = normalizeNativeSessionWatchSpec(chatWatchSpec({ run: 'run-1', state }), 0);
  assert.ok(spec.ok && spec.value.kind === 'run');
  return spec.value.states;
};

test('a run watch wakes on pending decisions unless the caller names other states', () => {
  assert.deepEqual(statesFor(), ['archived', 'cancelled', 'done', 'failed', 'needs-decision']);
  assert.deepEqual(statesFor('done,failed,cancelled,archived'), [
    'archived',
    'cancelled',
    'done',
    'failed',
  ]);
});

test('chat watch help names every default run state', () => {
  const chat = new Command('chat');
  registerChatWatch(chat);
  const run = chat.commands
    .find((command) => command.name() === 'watch')
    ?.options.find((option) => option.long === '--run');
  assert.ok(run?.description.includes(NATIVE_RUN_WATCH_DEFAULT_STATES.join('|')));
});
