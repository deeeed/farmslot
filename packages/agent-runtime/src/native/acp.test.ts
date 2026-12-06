import assert from 'node:assert/strict';
import test from 'node:test';

import { acpAdapters, registerReplayIdentity, setup, until } from './acp.test-support.js';
import type { NativeEventInput } from './types.js';

registerReplayIdentity(acpAdapters[0]);

test('ACP forwards agent_thought_chunk as thinking.delta and in-progress tool updates as tool.output.delta', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('thinking-and-stream', 'c-think');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    const turnEvents = events.filter((event) => event.commandId === 'c-think');
    assert.deepEqual(
      turnEvents.filter((event) => event.type === 'thinking.delta').map((event) => event.text),
      ['Checking ', 'dependencies'],
    );
    assert.deepEqual(
      turnEvents
        .filter((event) => event.type === 'tool.output.delta')
        .map((event) => ({ nativeId: event.nativeId, chunk: event.chunk })),
      [
        { nativeId: 'cmd1', chunk: 'step 1\n' },
        { nativeId: 'cmd1', chunk: 'step 2\n' },
      ],
    );
    assert.deepEqual(
      turnEvents.filter((event) => event.type === 'text.delta').map((event) => event.text),
      ['Built.'],
    );
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP computes cumulative stdout and stderr deltas separately without duplication', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('stream-stdout-stderr', 'c-streams');
    await until(() => events.some((event) => event.type === 'turn.completed'));
    const deltas = events
      .filter((event) => event.commandId === 'c-streams' && event.type === 'tool.output.delta')
      .map((event) => ({ nativeId: event.nativeId, stream: event.stream, chunk: event.chunk }));
    assert.deepEqual(deltas, [
      { nativeId: 'cmd2', stream: 'stdout', chunk: 'out2\n' },
      { nativeId: 'cmd2', stream: 'stderr', chunk: 'err2\n' },
    ]);
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP preserves structured JSON-RPC error code and data on failed prompt events', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const session = await adapter.start(f, (event) => events.push(event));
  try {
    await session.send('error', 'c-auth-err');
    await until(() =>
      events.some((event) => event.commandId === 'c-auth-err' && event.type === 'turn.completed'),
    );
    const authErrorEvent = events.find(
      (event) => event.commandId === 'c-auth-err' && event.type === 'error',
    );
    const authCompletedEvent = events.find(
      (event) => event.commandId === 'c-auth-err' && event.type === 'turn.completed',
    );
    assert.deepEqual(authErrorEvent?.data, {
      error: { code: -32000, message: 'ACP request failed (-32000): fixture failure' },
    });
    assert.equal(authCompletedEvent?.status, 'failed');
    assert.deepEqual(authCompletedEvent?.data, authErrorEvent?.data);

    await session.send('provider-error', 'c-provider-err');
    await until(() =>
      events.some(
        (event) => event.commandId === 'c-provider-err' && event.type === 'turn.completed',
      ),
    );
    const providerErrorEvent = events.find(
      (event) => event.commandId === 'c-provider-err' && event.type === 'error',
    );
    assert.deepEqual(providerErrorEvent?.data, {
      error: {
        code: -32603,
        message: 'ACP request failed (-32603): upstream unavailable',
        data: { httpStatusCode: 503 },
      },
    });
  } finally {
    await session.close();
    f.cleanup();
  }
});

test('ACP captures available_commands_update notifications without an active turn', async () => {
  const [, adapter] = acpAdapters[0];
  const f = setup();
  const events: NativeEventInput[] = [];
  const updates: unknown[] = [];
  const session = await adapter.start(
    {
      ...f,
      env: {
        ...process.env,
        ACP_FIXTURE_COMMANDS: JSON.stringify([
          { name: 'explain', description: 'Explain code', input: { hint: '<file>' } },
          { name: 'review', description: 'Review diff' },
        ]),
      },
      onCommands: (commands) => updates.push(commands),
    },
    (event) => events.push(event),
  );
  try {
    assert.deepEqual(session.availableCommands, [
      { name: 'explain', source: 'runner', description: 'Explain code', argumentHint: '<file>' },
      { name: 'review', source: 'runner', description: 'Review diff' },
    ]);
    assert.equal(updates.length, 1);
    assert.deepEqual(
      events.find((event) => event.type === 'session.started')?.availableCommands,
      session.availableCommands,
    );

    // Foreign or sessionId-less command updates after binding must not overwrite our catalog.
    await session.send('foreign-commands', 'c-foreign-cmd');
    await until(() =>
      events.some(
        (event) => event.commandId === 'c-foreign-cmd' && event.type === 'turn.completed',
      ),
    );
    assert.deepEqual(session.availableCommands, [
      { name: 'explain', source: 'runner', description: 'Explain code', argumentHint: '<file>' },
      { name: 'review', source: 'runner', description: 'Review diff' },
    ]);
    assert.equal(updates.length, 1);
  } finally {
    await session.close();
    f.cleanup();
  }
});
