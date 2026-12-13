// @farmslot:serial. Uses owned detached hosts and OS process cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import { NativeHostKeeper } from './host-keeper.js';
import type { HostIdentity } from './ipc.js';
import { alive, readJson, type RecordedProcess } from './storage.js';

const supervisorPid = (root: string) => readJson<HostIdentity>(join(root, 'host.json')).pid;

async function stopHost(root: string): Promise<void> {
  const pid = supervisorPid(root);
  process.kill(pid, 'SIGTERM');
  await until(() => !alive(pid));
}

test('a kept host that gets a signal is replaced, and its idle session takes input again', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const client = new NativeSessionClient(root);
  const logs: string[] = [];
  // No timer tick falls inside the test: only the watch can notice the stop.
  const keeper = new NativeHostKeeper(client, {
    checkMs: 60_000,
    onLog: (_level, message) => logs.push(message),
  });
  try {
    await client.warm();
    keeper.start();
    const session = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', session.id, 'first', 'first');
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    // As a viewer does: it opens its stream again whenever that ends, at most twice in a row. The
    // first time may still reach the stopping host; the second waits for the next one.
    const seen: string[] = [];
    let opened = 0;
    const view = async (): Promise<void> => {
      opened += 1;
      const stream = await client.subscribe('owner', session.id, undefined, (update) => {
        if (update.kind === 'terminal' && opened < 3) void view();
        if (update.kind === 'delta')
          seen.push(...update.page.events.flatMap((event) => event.text ?? []));
      });
      stream.activate();
    };
    await view();
    const before = supervisorPid(root);
    process.kill(before, 'SIGTERM');
    await until(() => !alive(before));

    // A list never starts a host itself; it waits for the one the keeper starts.
    const listed = await client.list('owner');
    assert.deepEqual(
      listed.map(({ id }) => id),
      [session.id],
    );
    assert.notEqual(supervisorPid(root), before);
    assert.equal((await client.send('owner', session.id, 'second', 'second')).state, 'accepted');
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    const { session: resumed } = await client.read('owner', session.id);
    assert.equal(resumed.nativeSessionId, session.nativeSessionId);
    assert.notEqual(resumed.generation, session.generation);
    assert.equal(readFileSync(join(cwd, 'inputs'), 'utf8'), 'first\nsecond\n');
    assert.ok(seen.includes('second'), 'the viewer sees the next message');
    assert.deepEqual(logs, ['[native] the native host was gone; started it again']);
  } finally {
    keeper.stop();
    await stopNativeStack(fixture);
  }
});

test('a session stopped mid-turn is resumed without repeating its message, and a closed one is not', async () => {
  const fixture = setup({ manualTurns: true });
  const { cwd, root } = fixture;
  const client = new NativeSessionClient(root);
  try {
    const closed = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', closed.id, 'done', 'done');
    await fixture.completeTurn();
    await until(async () => (await client.read('owner', closed.id)).session.state === 'idle');
    await client.close('owner', closed.id);
    const session = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', session.id, 'cut-off', 'cut-off');
    await until(async () => (await client.read('owner', session.id)).session.state === 'running');
    await stopHost(root);

    await client.warm();
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    const page = await client.read('owner', session.id);
    assert.notEqual(page.session.generation, session.generation);
    const stop = page.events.find((event) => event.type === 'session.closed');
    assert.equal(stop?.status, 'failed', 'the cut-off turn says why it ended');
    assert.equal((await client.read('owner', closed.id)).session.state, 'closed');
    assert.equal(readFileSync(join(cwd, 'inputs'), 'utf8'), 'done\ncut-off\n');
  } finally {
    await stopNativeStack(fixture);
  }
});

test('a worker waits for its run, and a crashed host resumes a session only on input', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const client = new NativeSessionClient(root);
  try {
    const worker = await client.ensureWorker(
      'owner',
      { runner: 'codex', cwd, sessionId: randomUUID() },
      { leaseId: randomUUID(), safetyTier: 'sandboxed', environment: { set: {}, unset: [] } },
    );
    const session = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', session.id, 'first', 'first');
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    const before = supervisorPid(root);
    process.kill(readJson<RecordedProcess>(join(root, 'worker.json')).pid, 'SIGKILL');
    await until(() => !alive(before));

    await client.warm();
    assert.equal((await client.read('owner', session.id)).session.state, 'failed');
    const [one, two] = await Promise.all([
      client.send('owner', session.id, 'second', 'second'),
      client.steer('owner', session.id, 'third', 'third'),
    ]);
    assert.equal(one.state, 'accepted');
    assert.equal(two.queued, true, 'both reach one resumed runner');
    const states = new Map((await client.list('owner')).map((row) => [row.id, row.state]));
    assert.equal(states.get(worker.id), 'failed');
    await until(() => readFileSync(join(cwd, 'inputs'), 'utf8') === 'first\nsecond\nthird\n');
  } finally {
    await stopNativeStack(fixture);
  }
});
