// @farmslot:serial. Uses owned detached hosts and OS process cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { setup, stopNativeStack, until } from './durability.test-support.js';
import { NativeHostKeeper } from './host-keeper.js';
import { nativeHostPresence } from './host-presence.js';
import type { HostIdentity } from './ipc.js';
import { NativeSessionManager } from './manager.js';
import { alive, readJson, type RecordedProcess } from './storage.js';

const supervisorPid = (root: string) => readJson<HostIdentity>(join(root, 'host.json')).pid;

const hostPid = (root: string) => readJson<RecordedProcess>(join(root, 'worker.json')).pid;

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
    const before = supervisorPid(root);
    process.kill(before, 'SIGTERM');
    // Nothing asks for a host until it runs, so only the keeper's watch can have started it.
    await until(() => nativeHostPresence(root) === 'running' && supervisorPid(root) !== before);
    const listed = await client.list('owner');
    assert.deepEqual(
      listed.map(({ id }) => id),
      [session.id],
    );
    assert.equal((await client.send('owner', session.id, 'second', 'second')).state, 'accepted');
    const resumed = await client.inspect('owner', session.id);
    assert.equal(resumed.nativeSessionId, session.nativeSessionId);
    assert.notEqual(resumed.generation, session.generation);
    assert.equal(readFileSync(join(cwd, 'inputs'), 'utf8'), 'first\nsecond\n');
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

test('a viewer whose host stops opens its stream again on the next one', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const client = new NativeSessionClient(root);
  const keeper = new NativeHostKeeper(client, { checkMs: 60_000, onLog: () => {} });
  let viewing = true;
  try {
    await client.warm();
    keeper.start();
    const session = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', session.id, 'first', 'first');
    await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
    // It opens the stream again whenever that ends, at most twice in a row. The first time may
    // still reach the stopping host; the second waits for the next one.
    const seen: string[] = [];
    let opened = 0;
    const view = async (): Promise<void> => {
      opened += 1;
      const stream = await client.subscribe('owner', session.id, undefined, (update) => {
        if (update.kind === 'terminal' && viewing && opened < 3) void view();
        if (update.kind === 'delta')
          seen.push(...update.page.events.flatMap((event) => event.text ?? []));
      });
      stream.activate();
    };
    await view();
    await stopHost(root);
    await client.send('owner', session.id, 'second', 'second');
    await until(() => seen.includes('second'));
  } finally {
    // Stopping the last host ends the stream too.
    viewing = false;
    keeper.stop();
    await stopNativeStack(fixture);
  }
});

test('a supervisor killed alone leaves a host that the next supervisor stops and replaces', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const client = new NativeSessionClient(root);
  try {
    const session = await client.create('owner', { runner: 'codex', cwd });
    await client.send('owner', session.id, 'first', 'first');
    const { processPid } = await client.inspect('owner', session.id);
    const [supervisor, orphan] = [supervisorPid(root), hostPid(root)];
    process.kill(supervisor, 'SIGKILL');
    await until(() => !alive(supervisor));
    assert.ok(
      alive(orphan) && alive(processPid!),
      'the host and its runner outlive the supervisor',
    );

    await client.warm();
    assert.ok(!alive(orphan) && !alive(processPid!), 'both were stopped first');
    assert.equal((await client.send('owner', session.id, 'second', 'second')).state, 'accepted');
    await until(() => readFileSync(join(cwd, 'inputs'), 'utf8') === 'first\nsecond\n');
  } finally {
    await stopNativeStack(fixture);
  }
});

test('a session lost to one killed host is still resumed by its next message after another', async () => {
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
    // Nobody reads the session or sends to it between the two.
    for (let kills = 0; kills < 2; kills += 1) {
      const pids = [supervisorPid(root), hostPid(root)];
      for (const pid of pids) process.kill(pid, 'SIGKILL');
      await until(() => !pids.some(alive));
      await client.warm();
    }
    assert.equal((await client.read('owner', session.id)).session.state, 'failed');
    const [one, two] = await Promise.all([
      client.send('owner', session.id, 'second', 'second'),
      client.steer('owner', session.id, 'third', 'third'),
    ]);
    assert.equal(one.state, 'accepted');
    assert.equal(two.queued, true, 'both reach one resumed runner');
    const states = new Map((await client.list('owner')).map((row) => [row.id, row.state]));
    assert.equal(states.get(worker.id), 'failed', 'a worker waits for its run');
  } finally {
    await stopNativeStack(fixture);
  }
});

test('closing a session while it is being resumed leaves it closed, also for the next host', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const before = new NativeSessionManager(root);
  try {
    const session = await before.create('owner', { runner: 'codex', cwd });
    await before.send('owner', session.id, 'first', 'first');
    await until(() => before.inspect('owner', session.id).state === 'idle');
    const { processPid } = before.inspect('owner', session.id);
    // The home as a killed host leaves it: the session live in its journal, its runner gone.
    const killed = join(cwd, 'killed');
    execFileSync('cp', ['-Rp', root, killed]);
    await before.close('owner', session.id);
    await until(() => !alive(processPid!));

    const next = new NativeSessionManager(killed);
    const lost = next.inspect('owner', session.id);
    assert.deepEqual([lost.state, lost.resumesOnInput], ['failed', true]);
    const sent = next.send('owner', session.id, 'second', 'second');
    const refused = assert.rejects(sent, /closed before it was resumed/);
    await next.close('owner', session.id);
    await refused;
    for (const manager of [next, new NativeSessionManager(killed)]) {
      const closed = manager.inspect('owner', session.id);
      assert.deepEqual([closed.state, closed.resumesOnInput], ['failed', undefined]);
      assert.equal(closed.generation, session.generation, 'no runner was started');
      await assert.rejects(
        manager.send('owner', session.id, 'third', 'third'),
        /cannot accept input in its current state/,
      );
    }
  } finally {
    fixture.restore();
  }
});

test('a resume that fails can be tried again whenever its host is killed', async () => {
  const fixture = setup();
  const { cwd, root } = fixture;
  const before = new NativeSessionManager(root);
  try {
    const session = await before.create('owner', { runner: 'codex', cwd });
    await before.send('owner', session.id, 'first', 'first');
    await until(() => before.inspect('owner', session.id).state === 'idle');
    const { processPid } = before.inspect('owner', session.id);
    const killed = join(cwd, 'killed');
    execFileSync('cp', ['-Rp', root, killed]);
    await before.close('owner', session.id);
    await until(() => !alive(processPid!));

    const runner = join(cwd, 'codex');
    const working = readFileSync(runner, 'utf8');
    const broken = "if (!process.argv.includes('--version')) process.exit(7);";
    writeFileSync(runner, working.replace('\n', `\n${broken}\n`));
    const next = new NativeSessionManager(killed);
    await assert.rejects(next.send('owner', session.id, 'second', 'second'), /code=7/);
    // Each line is what a kill right after it leaves for the next host.
    const resume = readFileSync(join(killed, `${session.id}.journal`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { info?: NativeSessionInfo }).info)
      .filter((info) => info && info.generation !== session.generation);
    assert.ok(resume.some((info) => info?.state === 'failed'));
    assert.ok(resume.every((info) => info?.resumesOnInput));

    writeFileSync(runner, working);
    const last = new NativeSessionManager(killed);
    assert.equal((await last.send('owner', session.id, 'third', 'third')).state, 'accepted');
    assert.equal(last.inspect('owner', session.id).resumesOnInput, undefined);
    await until(() => last.inspect('owner', session.id).state === 'idle');
    await last.close('owner', session.id);
  } finally {
    fixture.restore();
  }
});
