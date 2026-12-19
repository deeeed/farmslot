import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { nativeRunnerDefinitions } from './registry.js';
import type { NativeAdapterOptions, NativeEventInput } from './types.js';

const failedExit: NativeEventInput = {
  type: 'session.closed',
  status: 'failed',
  data: { exitCode: 1, signal: null, processStopped: true, error: 'runner died' },
};

/** Sessions on an adapter the test drives; `start` may hold or refuse the runner's start. */
function sessions(
  t: TestContext,
  hooks: {
    start?: (options: NativeAdapterOptions, emit: (event: NativeEventInput) => void) => unknown;
    close?: (emit: (event: NativeEventInput) => void) => void;
  } = {},
) {
  const fixture = setup();
  t.after(() => fixture.restore());
  let publish: ((event: NativeEventInput) => void) | undefined;
  t.mock.method(
    nativeRunnerDefinitions.codex.adapter,
    'start',
    async (options: NativeAdapterOptions, emit: (event: NativeEventInput) => void) => {
      publish = emit;
      options.onSpawn?.(100_038_200, 'fixture-process');
      await hooks.start?.(options, emit);
      return {
        nativeSessionId: 'conversation',
        send: async () => assert.fail('unexpected native send'),
        respond: async () => assert.fail('unexpected native response'),
        interrupt: async () => assert.fail('unexpected native interrupt'),
        close: async () => hooks.close?.(emit),
      };
    },
  );
  const manager = new NativeSessionManager(fixture.root);
  return {
    manager,
    reload: () => new NativeSessionManager(fixture.root),
    create: () => manager.create('owner', { runner: 'codex', cwd: fixture.cwd }),
    publish: (event: NativeEventInput) => {
      assert.ok(publish);
      publish(event);
    },
  };
}

test('closing a session whose runner already failed closes it for good, with its error', async (t) => {
  const f = sessions(t);
  const { id } = await f.create();
  f.publish(failedExit);
  const failed = f.manager.inspect('owner', id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.closedAt, undefined, 'a failed session is not closed yet');

  const before = Date.now();
  await f.manager.close('owner', id);
  const closed = f.manager.inspect('owner', id);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.error, 'runner died');
  assert.ok(closed.closedAt && Date.parse(closed.closedAt) >= before);

  // A later host reads the same, and closing again does not move the time.
  const reloaded = f.reload();
  await reloaded.close('owner', id);
  const { state, closedAt } = reloaded.inspect('owner', id);
  assert.deepEqual({ state, closedAt }, { state: 'closed', closedAt: closed.closedAt });
  assert.ok(
    reloaded.read('owner', id).events.some((event) => event.status === 'failed'),
    'the failure stays on record',
  );
});

test('a runner that fails while it is being closed ends closed', async (t) => {
  const f = sessions(t, { close: (emit) => emit(failedExit) });
  const { id } = await f.create();
  await f.manager.close('owner', id);
  const session = f.manager.inspect('owner', id);
  assert.equal(session.state, 'closed');
  assert.ok(session.closedAt);
  assert.equal(session.error, 'runner died');
});

test('closing a session that is still starting ends it closed, whenever its start fails', async (t) => {
  let spawned = false;
  let closed!: () => void;
  const afterClose = new Promise<void>((resolve) => {
    closed = resolve;
  });
  // A failed start asks the runner's account whether it is signed out; hold that past the close.
  t.mock.method(nativeRunnerDefinitions.codex.account, 'observe', async () => {
    await afterClose;
    throw new Error('no account to observe');
  });
  const f = sessions(t, {
    start: (options, emit) =>
      new Promise((_resolve, reject) => {
        spawned = true;
        options.signal?.addEventListener('abort', () => {
          emit(failedExit);
          reject(new Error('start aborted'));
        });
      }),
  });
  const creating = assert.rejects(f.create(), /start aborted/);
  await until(() => spawned);
  const [{ id }] = f.manager.list('owner');
  await f.manager.close('owner', id);
  // The start's own failure handling finishes after the close and must not undo it.
  closed();
  await creating;
  const session = f.manager.inspect('owner', id);
  assert.equal(session.state, 'closed');
  assert.ok(session.closedAt);
});
