import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Command } from 'commander';

import {
  NATIVE_RUN_WATCH_DEFAULT_STATES,
  normalizeNativeSessionWatchSpec,
} from '@farmslot/protocol';

import { chatWatchSpec, registerChatWatch, resolveWatchSession } from './chat-watch.js';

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

test('chat watch --pr builds PR spec and resolves session ref from native session env', async () => {
  const spec = chatWatchSpec({ pr: ' deeeed/farmslot#3178 ', on: 'ci-settled,merged' });
  assert.deepEqual(spec, {
    kind: 'pr',
    pr: 'deeeed/farmslot#3178',
    on: ['ci-settled', 'merged'],
  });
  const normalized = normalizeNativeSessionWatchSpec(spec, 0);
  assert.ok(normalized.ok && normalized.value.kind === 'pr');
  assert.equal(normalized.value.repo, 'deeeed/farmslot');
  assert.equal(normalized.value.number, 3178);

  const sessionId = '11111111-2222-4333-8444-555555555555';
  const ref = await resolveWatchSession(
    {
      call: async () => {
        throw new Error('should not list sessions when env claim is present');
      },
    },
    undefined,
    undefined,
    {
      FARMSLOT_NATIVE_SESSION_ID: sessionId,
      FARMSLOT_NATIVE_EXECUTION_NODE_ID: 'macwork',
    },
  );
  assert.deepEqual(ref, { sessionId, executionNodeId: 'macwork' });
});

test('chat watch --on accepts every PR trigger, names them in help, and rejects unknown ones', () => {
  const list = 'ci-settled,merged,feedback,changes-requested,conflict';
  const spec = normalizeNativeSessionWatchSpec(chatWatchSpec({ pr: 'o/r#1', on: list }), 0);
  assert.ok(spec.ok && spec.value.kind === 'pr');
  assert.deepEqual(spec.value.on, list.split(',').sort());
  const chat = new Command('chat');
  registerChatWatch(chat);
  const on = chat.commands
    .find((command) => command.name() === 'watch')
    ?.options.find((option) => option.long === '--on');
  assert.ok(on?.description.includes(list));
  const unknown = normalizeNativeSessionWatchSpec(chatWatchSpec({ pr: 'o/r#1', on: 'nope' }), 0);
  assert.equal(unknown.ok, false);
});
