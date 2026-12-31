// @farmslot:serial. Uses owned detached hosts and OS process cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { delay, setup, stopNativeStack, until } from './durability.test-support.js';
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

test('a hung host is killed and cleanup is not marked graceful', async () => {
  const fixture = setup();
  const { root } = fixture;
  try {
    await new NativeSessionClient(root).warm();
    const worker = hostPid(root);
    process.kill(worker, 'SIGSTOP');
    const start = Date.now();
    await stopHost(root);
    assert.ok(Date.now() - start < 10_000);
    assert.equal(alive(worker), false);
    const cleanup = readJson<{ state: string; graceful?: boolean; error: string }>(
      join(root, 'cleanup.json'),
    );
    assert.equal(cleanup.state, 'complete');
    assert.equal(cleanup.graceful, undefined);
    assert.match(cleanup.error, /did not stop after SIGTERM/);
  } finally {
    await stopNativeStack(fixture);
  }
});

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
    const lost = (await client.read('owner', session.id)).session;
    assert.equal(lost.state, 'failed');
    assert.match(lost.recovery!, /confirmed stopped\. Send a message to resume/);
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

/** A message whose turn ends at once. */
const QUICK = 'self-resolved';

/** A home whose host was killed with one session open, and managers for the hosts after it. */
async function killedHome(t: test.TestContext) {
  const fixture = setup();
  const { cwd, root } = fixture;
  const opened: NativeSessionManager[] = [];
  t.after(async () => {
    await Promise.allSettled(
      opened.flatMap((manager) =>
        manager.list('owner').map(({ id }) => manager.close('owner', id)),
      ),
    );
    // Every runner has the fixture's directory in its argv: one that is still there is killed.
    await stopNativeStack({ ...fixture, root: cwd });
  });
  const open = (home: string) => {
    const manager = new NativeSessionManager(home);
    opened.push(manager);
    return manager;
  };
  const before = open(root);
  const session = await before.create('owner', { runner: 'codex', cwd });
  await before.send('owner', session.id, 'first', QUICK);
  await until(() => before.inspect('owner', session.id).state === 'idle');
  const { processPid } = before.inspect('owner', session.id);
  // The home as a killed host leaves it: the session live in its journal, its runner gone.
  const killed = join(cwd, 'killed');
  execFileSync('cp', ['-Rp', root, killed]);
  await before.close('owner', session.id);
  await until(() => !alive(processPid!));
  const runner = join(cwd, 'codex');
  const working = readFileSync(runner, 'utf8');
  return {
    cwd,
    session,
    nextHost: () => open(killed),
    /** Puts `line` first in the runner, or takes it out again. */
    patchRunner: (line = '') => writeFileSync(runner, working.replace('\n', `\n${line}\n`)),
    /** What the journal says of the session after each write. */
    journal: () =>
      readFileSync(join(killed, `${session.id}.journal`), 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => (JSON.parse(line) as { info?: NativeSessionInfo }).info ?? []),
  };
}

test('closing a session while it is being resumed leaves it closed, also for the next host', async (t) => {
  const { session, nextHost } = await killedHome(t);
  const next = nextHost();
  const lost = next.inspect('owner', session.id);
  // Idle when its host was killed: closed without an error, resumed by its next message.
  assert.deepEqual([lost.state, lost.resumesOnInput, lost.error], ['closed', true, undefined]);
  const sent = next.send('owner', session.id, 'second', 'second');
  const refused = assert.rejects(sent, /closed before it was resumed/);
  await next.close('owner', session.id);
  await refused;
  for (const manager of [next, nextHost()]) {
    const closed = manager.inspect('owner', session.id);
    assert.deepEqual([closed.state, closed.resumesOnInput], ['closed', undefined]);
    assert.equal(closed.generation, session.generation, 'no runner was started');
    await assert.rejects(
      manager.send('owner', session.id, 'third', 'third'),
      /cannot accept input in its current state/,
    );
  }
});

test('a resume that fails can be tried again whenever its host is killed', async (t) => {
  const { session, nextHost, patchRunner, journal } = await killedHome(t);
  patchRunner("if (!process.argv.includes('--version')) process.exit(7);");
  const next = nextHost();
  await assert.rejects(next.send('owner', session.id, 'second', 'second'), /code=7/);
  // Each write is what a kill right after it leaves for the next host.
  const resume = journal().filter((info) => info.generation !== session.generation);
  assert.ok(resume.some((info) => info.state === 'failed'));
  assert.ok(resume.every((info) => info.resumesOnInput));

  patchRunner();
  const last = nextHost();
  assert.equal((await last.send('owner', session.id, 'third', 'third')).state, 'accepted');
  assert.equal(last.inspect('owner', session.id).resumesOnInput, undefined);
});

test('a message sent while a changed resume is failing is taken by the one after it', async (t) => {
  const { cwd, session, nextHost, patchRunner, journal } = await killedHome(t);
  // The runner exits at its start. The account check after it waits for `checked`, and then says
  // that nobody is signed in: the failure is recorded once more, with that reason.
  patchRunner(`if (!process.argv.includes('--version')) {
    const fs = require('node:fs');
    if (!fs.existsSync('exited')) {
      fs.writeFileSync('exited', '');
      process.exit(7);
    }
    fs.writeFileSync('checking', '');
    while (!fs.existsSync('checked')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const { id } = JSON.parse(line);
      const result = { account: null, requiresOpenaiAuth: true };
      if (id !== undefined) console.log(JSON.stringify({ id, result }));
    });
    return;
  }`);
  const next = nextHost();
  const resume = { runner: 'codex' as const, cwd, resumeSessionId: session.nativeSessionId };
  const changed = next.create('owner', { ...resume, effort: 'low' });
  const failed = assert.rejects(changed, /not signed in/);
  await until(() => existsSync(join(cwd, 'checking')));
  assert.equal(
    next.inspect('owner', session.id).state,
    'failed',
    'its failure is not recorded yet',
  );
  patchRunner();
  const sent = next.send('owner', session.id, 'second', QUICK);
  // A second runner would take the message within this time.
  await Promise.race([sent, delay(500)]);
  writeFileSync(join(cwd, 'checked'), '');
  await failed;
  assert.equal((await sent).accepted, true);

  const { generation } = next.inspect('owner', session.id);
  const order = [...new Set(journal().map((info) => info.generation))];
  assert.deepEqual([order.length, order.at(-1)], [3, generation]);
  assert.equal(journal().at(-1)?.generation, generation, 'nothing older is recorded after it');
  await until(() => next.inspect('owner', session.id).state === 'idle');
  await next.close('owner', session.id);
  const replayed = nextHost();
  assert.equal(replayed.inspect('owner', session.id).generation, generation);
  const receipt = await replayed.send('owner', session.id, 'second', QUICK);
  assert.equal(receipt.accepted, true, 'the message is known and not sent again');
  assert.equal(readFileSync(join(cwd, 'inputs'), 'utf8'), `${QUICK}\n${QUICK}\n`);
});
