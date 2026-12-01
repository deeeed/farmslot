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
