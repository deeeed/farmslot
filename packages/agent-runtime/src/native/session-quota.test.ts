// @farmslot:serial. Drives a live native process tree through limited turns.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Methods, NATIVE_SESSION_COMMAND_SUPERSEDED } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { sessionRecordOf, setup, stopNativeStack, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { routeNativeSession } from './service.js';

const superseded = { code: NATIVE_SESSION_COMMAND_SUPERSEDED };

test('a limited chat reports its account, and a guarded wake never lands after a newer message', async () => {
  const fixture = setup();
  const resetsAt = Math.floor(Date.now() / 1000) + 3_600;
  const account = (extra: object) =>
    writeFileSync(
      join(fixture.cwd, 'quota.json'),
      JSON.stringify({ email: 'ann@example.test', resetsAt, ...extra }),
    );
  account({ blocked: true });
  const manager = new NativeSessionManager(fixture.root);
  try {
    const { id } = await manager.create('owner', { runner: 'codex', cwd: fixture.cwd });
    const outcome = (commandId: string) =>
      manager.read('owner', id).commands.find((command) => command.commandId === commandId)
        ?.outcome;
    const failed = async (commandId: string) => {
      await until(() => outcome(commandId) === 'failed');
      await until(() => manager.read('owner', id).session.state === 'idle');
    };
    await manager.send('owner', id, 'first', 'first');
    await failed('first');

    const [state] = manager.quotaStates('owner', []);
    assert.equal(state?.sessionId, id);
    assert.deepEqual(state?.lastCommand, {
      commandId: 'first',
      state: 'failed',
      outcome: 'failed',
      usageLimited: true,
    });
    assert.deepEqual(manager.quotaStates('someone-else', [id]), []);
    const limited = await manager.quotaRead('owner', id);
    assert.equal(limited.ordinaryUsageAllowed, false);
    assert.equal(limited.windows[0]?.remainingPercent, 0);
    // The windows look free, but the provider gives no permission: that is passed on as unknown.
    account({ allowed: null });
    const unknown = await manager.quotaRead('owner', id);
    assert.equal(unknown.ordinaryUsageAllowed, null);
    assert.equal(unknown.windows[0]?.remainingPercent, 80);
    account({ allowed: true });
    assert.equal((await manager.quotaRead('owner', id)).ordinaryUsageAllowed, true);
    account({ blocked: true });

    // A recovered host may hold the chat before its runner runs again: permission is then unknown.
    const record = sessionRecordOf(manager, id) as { adapter?: unknown };
    const { adapter } = record;
    record.adapter = undefined;
    assert.equal((await manager.quotaRead('owner', id)).ordinaryUsageAllowed, null);
    record.adapter = adapter;

    const wake = async (commandId: string, expected: string) =>
      manager.send('owner', id, commandId, commandId, undefined, expected);
    // Same instant, reply first: the wake is refused and leaves no trace.
    const [reply, late] = await Promise.allSettled([
      manager.send('owner', id, 'reply', 'reply'),
      wake('wake-late', 'first'),
    ]);
    assert.equal(reply.status, 'fulfilled');
    assert.equal(late.status, 'rejected');
    assert.equal(late.reason.code, NATIVE_SESSION_COMMAND_SUPERSEDED);
    assert.equal(outcome('wake-late'), undefined);
    await failed('reply');
    // Wake first: both are taken, and repeating the wake returns its receipt, not a second turn.
    await wake('wake', 'reply');
    await manager.send('owner', id, 'after', 'after');
    const before = manager.read('owner', id).commands.length;
    assert.equal((await wake('wake', 'reply')).commandId, 'wake');
    assert.equal(manager.read('owner', id).commands.length, before);
    await assert.rejects(wake('wake-again', 'reply'), superseded);
  } finally {
    await stopNativeStack(fixture);
  }
});

test('the refusal keeps its code through the host process and the method route', async () => {
  const fixture = setup();
  try {
    const client = new NativeSessionClient(fixture.root);
    const { id } = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
    const send = (commandId: string, extra = {}) =>
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SEND, {
        sessionId: id,
        commandId,
        text: commandId,
        ...extra,
      });
    await send('manual');
    await assert.rejects(send('wake', { expectedLastCommandId: 'older' }), superseded);
    await send('wake', { expectedLastCommandId: 'manual' });
  } finally {
    await stopNativeStack(fixture);
  }
});
