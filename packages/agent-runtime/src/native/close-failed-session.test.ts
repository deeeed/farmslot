import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeCheckpoints } from './checkpoint.js';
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
    cwd: fixture.cwd,
    root: fixture.root,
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

test('a close whose own shutdown fails leaves the session failed for a second close to end', async (t) => {
  const f = sessions(t, { close: (emit) => emit(failedExit) });
  const { id } = await f.create();
  await f.manager.close('owner', id);
  const failed = f.manager.inspect('owner', id);
  assert.deepEqual([failed.state, failed.closedAt], ['failed', undefined]);
  await f.manager.close('owner', id);
  const session = f.manager.inspect('owner', id);
  assert.equal(session.state, 'closed');
  assert.ok(session.closedAt);
  assert.equal(session.error, 'runner died');
});

test('closing a session that is still starting does not wait for its account', async (t) => {
  let spawned = false;
  const observe = t.mock.method(nativeRunnerDefinitions.codex.account, 'observe', async () =>
    assert.fail('a start aborted by its close asked for the account'),
  );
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
  await Promise.all([creating, f.manager.close('owner', id)]);
  assert.equal(observe.mock.callCount(), 0);
  assert.equal(f.manager.inspect('owner', id).state, 'failed');
  await f.manager.close('owner', id);
  assert.equal(f.manager.inspect('owner', id).state, 'closed');
});

test('a start still reporting its failure does not undo the close of its session', async (t) => {
  let release!: () => void;
  const afterClose = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = false;
  // A failed start asks the runner's account whether it is signed out; hold that past the close.
  t.mock.method(nativeRunnerDefinitions.codex.account, 'observe', async () => {
    asked = true;
    await afterClose;
    throw new Error('no account to observe');
  });
  const f = sessions(t, {
    start: async (_options, emit) => {
      emit(failedExit);
      throw new Error('start failed');
    },
  });
  const creating = assert.rejects(f.create(), /start failed/);
  await until(() => asked);
  const [{ id, state }] = f.manager.list('owner');
  assert.equal(state, 'failed');
  await f.manager.close('owner', id);
  const { closedAt } = f.manager.inspect('owner', id);
  release();
  await creating;
  const session = f.manager.inspect('owner', id);
  assert.equal(session.state, 'closed');
  assert.ok(session.closedAt);
  assert.equal(session.closedAt, closedAt);
  assert.equal(session.error, 'start failed');
});

for (const outcome of ['succeeds', 'fails'] as const)
  test(`a close whose checkpoint removal ${outcome} late leaves a session resumed meanwhile to its new run`, async (t) => {
    let release!: () => void;
    const removed = new Promise<void>((resolve, reject) => {
      release = outcome === 'succeeds' ? resolve : () => reject(new Error('refs are locked'));
    });
    let starts = 0;
    const f = sessions(t, {
      start: () => (++starts === 2 ? new Promise<never>(() => {}) : undefined),
    });
    const { id, nativeSessionId, generation } = await f.create();
    mkdirSync(path.join(f.root, 'checkpoints', id), { recursive: true });
    t.mock.method(NativeCheckpoints, 'open', async () => ({ remove: () => removed }));
    f.publish(failedExit);
    const closing = f.manager.close('owner', id);
    void f.manager.create('owner', {
      runner: 'codex',
      cwd: f.cwd,
      resumeSessionId: nativeSessionId,
    });
    await until(() => starts === 2);
    release();
    await closing;

    const resumed = f.manager.inspect('owner', id);
    assert.notEqual(resumed.generation, generation);
    assert.deepEqual([resumed.state, resumed.closedAt], ['starting', undefined]);
    // Listed without replaying its journal, so from what this host last wrote about it.
    const [listed] = f.reload().list('owner');
    assert.equal(listed.generation, resumed.generation, 'the next host finds the new run');
  });

test('a failed start reporting late leaves a session resumed meanwhile to its new run', async (t) => {
  let release!: () => void;
  const afterResume = new Promise<void>((resolve) => {
    release = resolve;
  });
  let asked = false;
  t.mock.method(nativeRunnerDefinitions.codex.account, 'observe', async () => {
    asked = true;
    await afterResume;
    throw new Error('no account to observe');
  });
  let starts = 0;
  const f = sessions(t, {
    start: (_options, emit) => {
      starts += 1;
      if (starts === 2) {
        emit(failedExit);
        throw new Error('start failed');
      }
      return starts === 3 ? new Promise<never>(() => {}) : undefined;
    },
  });
  const { id, nativeSessionId } = await f.create();
  f.publish(failedExit);
  await f.manager.close('owner', id);
  const resume = () =>
    f.manager.create('owner', { runner: 'codex', cwd: f.cwd, resumeSessionId: nativeSessionId });
  const failing = assert.rejects(resume(), /start failed/);
  await until(() => asked);
  await f.manager.close('owner', id);
  void resume();
  await until(() => starts === 3);
  const { generation } = f.manager.inspect('owner', id);
  release();
  await failing;
  const [listed] = f.reload().list('owner');
  assert.equal(listed.generation, generation, 'the next host finds the new run');
});
