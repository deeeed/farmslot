import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { appendFileSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ProcessIdentity } from '../process-tree.js';
import type { NativeEventInput } from '../types.js';

import { openConversation } from './conversation-view.js';
import { flushAllDeltas } from './delta-batch.js';
import { appendSessionEvent } from './events.js';
import { archiveSessions, persistRecord } from './journal.js';
import { replayJournal } from './journal-replay.js';
import { commandStatus, readSession, readWorkerSession } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { recordProcessSnapshot } from './startup-launch.js';
import { reserveSessionRecord } from './startup-record.js';

const child = (pid: number): ProcessIdentity => ({
  pid,
  parent: 1,
  group: 999_990,
  identity: 'Thu Dec 17 00:00:00 2026',
});

function startSession(t: TestContext) {
  // Archived journals go beside the sessions.
  const home = fs.mkdtempSync(join(tmpdir(), 'farmslot-flush-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'sessions');
  fs.mkdirSync(root, { mode: 0o700 });
  const state = makeState(root);
  const journal = join(root, 'live.journal');
  const record = reserveSessionRecord(state, makeInfo('live', { state: 'running' }), {}, []);
  recordProcessSnapshot(state, record, [child(999_990)]);
  const append = (event: NativeEventInput) => appendSessionEvent(state, record, event);
  /** One journal entry per delta: a batch would hide how each entry is flushed. */
  const stream = (text: string) => {
    append({ type: 'text.delta', text });
    flushAllDeltas();
  };
  return { state, record, journal, append, stream };
}

/** A host process that runs a real child runner and whose disk fails one flush. */
function failingHost(scenario: string) {
  const host = fileURLToPath(new URL('./flush-failure.test-support.ts', import.meta.url));
  return spawnSync(process.execPath, ['--import', 'tsx', host, scenario], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

async function fileHandles() {
  const probe = await open(import.meta.filename);
  await probe.close();
  return Object.getPrototypeOf(probe) as typeof probe;
}

/** A live session, and how much of its journal a power loss at this moment would keep. */
async function liveSession(t: TestContext) {
  const session = startSession(t);
  const { journal } = session;
  const disk = { bytes: statSync(journal).size, blocking: 0, background: 0 };
  const flushed = (ino: number, size: number) => {
    if (ino === statSync(journal).ino) disk.bytes = Math.max(disk.bytes, size);
  };
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    const { ino, size } = fs.fstatSync(fd);
    fsyncSync(fd);
    disk.blocking++;
    flushed(ino, size);
  });
  syncBuiltinESMExports();
  const handles = await fileHandles();
  const sync = handles.sync;
  t.mock.method(handles, 'sync', async function (this: typeof handles) {
    const { ino, size } = await this.stat();
    await sync.call(this);
    disk.background++;
    flushed(ino, size);
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { ...session, disk };
}

/**
 * Fail the event loop's flushes until the returned function is called. A second mock over the one
 * of `liveSession` would put that one back when its test ends.
 */
function faultSync(fault: () => never): () => void {
  const { fsyncSync } = fs;
  fs.fsyncSync = fault;
  syncBuiltinESMExports();
  return () => {
    fs.fsyncSync = fsyncSync;
    syncBuiltinESMExports();
  };
}

/** How often the host's log has reported `error`; journals of finished tests report others. */
function reports(t: TestContext, error: string): () => number {
  const { mock } = t.mock.method(process.stderr, 'write', () => true);
  return () => mock.calls.filter((call) => String(call.arguments[0]).includes(error)).length;
}

type Live = Awaited<ReturnType<typeof liveSession>>;

/** Lets a flush that has finished its disk work settle in the host. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function flushedInBackground(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 4_000;
  while (!done() && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), 'the background flush ran');
}

test('a stream never blocks on the disk, and one flush covers it', async (t) => {
  const { journal, disk, append, stream } = await liveSession(t);
  disk.blocking = 0;
  for (let index = 0; index < 50; index++) {
    stream(`token ${index} `);
    append({ type: 'thinking.delta', text: 'thought' });
    append({ type: 'tool.output.delta', nativeId: 't1', chunk: 'output' });
    flushAllDeltas();
  }
  assert.equal(disk.blocking, 0);
  assert.ok(disk.bytes < statSync(journal).size, 'the tail waits');
  await flushedInBackground(() => disk.bytes === statSync(journal).size);
  assert.equal(disk.background, 1);
});

test('every other entry is on the disk when its append returns, with the text before it', async (t) => {
  const { state, record, journal, disk, append, stream } = await liveSession(t);
  const durable = (name: string, write: () => void) => {
    stream('text');
    assert.ok(disk.bytes < statSync(journal).size, `${name}: the text waits`);
    write();
    assert.equal(disk.bytes, statSync(journal).size, name);
  };
  const request = { id: 'n1', title: 'approve' };
  for (const event of [
    { type: 'turn.started' },
    { type: 'command.submitted', text: 'input' },
    { type: 'command.accepted' },
    { type: 'tool.started', nativeId: 't1', tool: { name: 'Bash' } },
    { type: 'tool.completed', nativeId: 't1', tool: { name: 'Bash' } },
    { type: 'approval.requested', nativeId: 'n1', request },
    { type: 'approval.resolved', nativeId: 'n1', request },
    { type: 'turn.completed', status: 'completed' },
  ] satisfies NativeEventInput[])
    durable(event.type, () => append(event));
  durable('receipt', () => {
    record.commands.set('c1', {
      commandId: 'c1',
      generation: 'gen-1',
      text: 'input',
      state: 'pending',
      submitted: true,
      accepted: false,
    });
    persistRecord(state, record);
  });
  durable('info', () => {
    record.info.name = 'renamed';
    persistRecord(state, record);
  });
  durable('process list', () => {
    recordProcessSnapshot(state, record, [child(999_990), child(999_980)]);
  });
  durable('close', () => append({ type: 'session.closed', data: { processStopped: true } }));
  stream('late');
  assert.equal(disk.bytes, statSync(journal).size, 'text after the close');
});

test('a power loss keeps every flushed entry and a prefix of the streamed tail', async (t) => {
  const { state, record, journal, disk, append, stream } = await liveSession(t);
  append({ type: 'turn.started' });
  append({ type: 'tool.started', nativeId: 't1', tool: { name: 'Bash' } });
  stream('one ');
  recordProcessSnapshot(state, record, [child(999_990), child(999_980)]);
  stream('two');
  const written = readFileSync(journal);
  assert.ok(disk.bytes < written.length);
  const whole = record.events.map(({ type, text }) => [type, text]);
  // Any length of the tail can be missing, or allocated and never written.
  const ends = [disk.bytes, written.length];
  for (let kept = disk.bytes; kept < written.length; kept++)
    if (written[kept] === 10) ends.push(kept, kept + 1, kept - 20);
  for (const kept of ends)
    for (const lost of kept < written.length ? [0, 64] : [0]) {
      const host = makeState(state.root);
      const path = join(state.root, 'cut.journal');
      writeFileSync(path, written.subarray(0, kept), { mode: 0o600 });
      appendFileSync(path, Buffer.alloc(lost));
      const replayed = replayJournal(host, path)!;
      const events = replayed.events.map(({ type, text }) => [type, text]);
      assert.ok(events.length >= 2);
      assert.deepEqual(events, whole.slice(0, events.length));
      assert.equal(replayed.processes?.[0]?.pid, 999_990);
      // The next host continues the journal where it ends.
      host.sessions.set('live', replayed);
      assert.equal(readSession(host, OWNER, 'live').cursor, events.length);
    }
});

test('no viewer keeps a position a power loss could take back', async (t) => {
  const { state, record, journal, disk, stream } = await liveSession(t);
  for (const lastTurn of [false, true]) {
    stream('text');
    assert.ok(disk.bytes < statSync(journal).size);
    const { cursor } = readSession(state, OWNER, 'live', 0, lastTurn ? -1 : 200);
    assert.equal(cursor, record.events.length);
    assert.equal(disk.bytes, statSync(journal).size, 'the read waited for the disk');
  }

  const lease = { workerManaged: true, workerLeaseId: 'lease' };
  const worker = reserveSessionRecord(state, makeInfo('worker', lease), {}, []);
  recordProcessSnapshot(state, worker, [child(999_970)]);
  appendSessionEvent(state, worker, { type: 'text.delta', text: 'text' });
  const { blocking } = disk;
  assert.equal(readWorkerSession(state, OWNER, 'worker', 'lease').cursor, 1);
  assert.equal(disk.blocking, blocking + 1, "a worker's read waited too");

  // A live stream does not wait. Its position names this host, so the next one starts it over.
  stream('lost');
  const { cursor } = openConversation(state, record).resume() as { cursor: { sequence: number } };
  assert.equal(cursor.sequence, 3);
  const next = { ...makeState(state.root), conversationGeneration: 'host-gen-2' };
  fs.truncateSync(journal, disk.bytes);
  const replayed = replayJournal(next, journal)!;
  const ahead = cursor as Parameters<ReturnType<typeof openConversation>['resume']>[0];
  const resumed = openConversation(next, replayed).resume(ahead);
  assert.equal(resumed.kind, 'reset');
  assert.equal(resumed.kind === 'reset' && resumed.cursor.sequence, 2);
});

test('a session closed and archived before its background flush is not a failure', async (t) => {
  const { state, journal, append, stream } = startSession(t);
  const reported = reports(t, journal);
  const { open: openFile } = fs.promises;
  t.after(() => {
    fs.promises.open = openFile;
    syncBuiltinESMExports();
  });
  let archived = false;
  fs.promises.open = async (...args) => {
    if (args[0] === journal) {
      append({ type: 'session.closed', data: { processStopped: true } });
      archived = archiveSessions(state, OWNER, ['live'])[0]?.outcome === 'archived';
    }
    return openFile(...args);
  };
  syncBuiltinESMExports();
  stream('text');
  await flushedInBackground(() => archived);
  await settle();
  assert.equal(reported(), 0);
});

test('an append during a background flush gets a flush of its own', async (t) => {
  const { state, journal, disk, stream } = await liveSession(t);
  const handles = await fileHandles();
  const { sync } = handles;
  let raced = false;
  handles.sync = async function (this: typeof handles) {
    // In the second flush only what the first one missed is written again, in its place.
    handles.sync = async function (this: typeof handles) {
      handles.sync = sync;
      fs.truncateSync(journal, disk.bytes);
      stream('during the second');
      await sync.call(this);
    };
    await sync.call(this);
    raced = true;
    stream('during');
  };
  stream('before');
  await flushedInBackground(() => raced);
  assert.ok(disk.bytes < statSync(journal).size, 'the first flush missed the second append');
  await flushedInBackground(() => disk.bytes === statSync(journal).size);
  assert.ok(disk.background >= 2);
  assert.deepEqual(
    replayJournal(makeState(state.root), journal)!.events.map((event) => event.text),
    ['before', 'during', 'during the second'],
  );
});

for (const failing of ['background flush', 'read', 'append'] as const)
  test(`a failed ${failing} that covers streamed text blocks the session until a new host replays it`, async (t) => {
    const { state, record, journal, disk, append, stream } = await liveSession(t);
    append({ type: 'turn.started' });
    const reported = reports(t, 'live failed to flush its journal: Error: EIO');
    const handles = await fileHandles();
    const read = () => readSession(state, OWNER, 'live');
    const close = () => append({ type: 'session.closed', data: { processStopped: true } });
    stream('text');
    if (failing === 'background flush') {
      const { sync } = handles;
      handles.sync = () => {
        handles.sync = sync;
        // The second of these is held, and can no longer be written.
        for (const text of ['written', 'held']) append({ type: 'text.delta', text });
        return Promise.reject(new Error('EIO'));
      };
      await flushedInBackground(() => reported() === 1);
    } else {
      const works = faultSync(() => {
        throw new Error('EIO');
      });
      assert.throws(failing === 'read' ? read : close, /EIO/);
      works();
    }
    // The disk works again, and flushes another session. That does not clear the failure.
    const { background } = disk;
    const other = reserveSessionRecord(state, makeInfo('other'), {}, []);
    appendSessionEvent(state, other, { type: 'text.delta', text: 'text' });
    await flushedInBackground(() => disk.background > background);
    await settle();
    const { size } = statSync(journal);
    for (const use of [
      read,
      () => readSession(state, OWNER, 'live', 0, -1),
      () => commandStatus(state, OWNER, 'live', 'c1'),
      () => stream('more'),
      () => recordProcessSnapshot(state, record, [child(999_990), child(999_970)]),
      close,
    ])
      assert.throws(use, /EIO/);
    const [receipt] = archiveSessions(state, OWNER, ['live']);
    assert.equal(receipt?.outcome, 'kept');
    assert.equal(statSync(journal).size, size, 'nothing is appended');
    flushAllDeltas(); // Nothing is still held.
    assert.equal(readSession(state, OWNER, 'other').cursor, 1);

    const next = makeState(state.root);
    next.sessions.set('live', replayJournal(next, journal)!);
    appendSessionEvent(next, next.sessions.get('live')!, { type: 'text.delta', text: 'next' });
    const { events } = readSession(next, OWNER, 'live');
    assert.deepEqual(
      events.map((event) => event.sequence),
      events.map((_, index) => index + 1),
    );
  });

test('a background flush under way does not clear a failure', async (t) => {
  const { state, stream } = await liveSession(t);
  const handles = await fileHandles();
  const { sync } = handles;
  const read = () => readSession(state, OWNER, 'live');
  let done = false;
  handles.sync = async function (this: typeof handles) {
    handles.sync = sync;
    const works = faultSync(() => {
      throw new Error('EIO');
    });
    assert.throws(read, /EIO/);
    works();
    await sync.call(this);
    done = true;
  };
  stream('text');
  await flushedInBackground(() => done);
  await settle();
  assert.throws(read, /EIO/);
});

for (const [name, drop] of [
  ['truncated', (journal: string, kept: number) => fs.truncateSync(journal, kept)],
  [
    'zero-filled',
    (journal: string, kept: number) => {
      const lost = statSync(journal).size - kept;
      fs.truncateSync(journal, kept);
      appendFileSync(journal, Buffer.alloc(lost));
    },
  ],
] as const) {
  /** The disk fails a background flush and drops its text; then `use` runs at the given moment. */
  const failWith = async (
    t: TestContext,
    use: (session: Live) => void,
    moment: 'during' | 'after',
  ) => {
    const session = await liveSession(t);
    const { journal, disk, append, stream } = session;
    append({ type: 'turn.started' });
    const reported = reports(t, 'live failed to flush its journal: Error: EIO');
    const kept = disk.bytes;
    const handles = await fileHandles();
    const { sync } = handles;
    let used = false;
    const run = () => {
      use(session);
      used = true;
    };
    handles.sync = async () => {
      handles.sync = sync;
      drop(journal, kept);
      if (moment === 'during') run();
      else setImmediate(run);
      throw new Error('EIO');
    };
    stream('dropped');
    await flushedInBackground(() => used && reported() === 1);
    return session;
  };
  const uses = (state: Live['state'], append: Live['append']) => ({
    read: () => readSession(state, OWNER, 'live'),
    complete: () => append({ type: 'turn.completed', status: 'completed' }),
  });

  test(`nothing is read or appended past a ${name} tail once its flush has failed`, async (t) => {
    // The read comes while the host still closes the file, before it does anything else.
    const { state, journal, append } = await failWith(
      t,
      (session) => {
        const { read, complete } = uses(session.state, session.append);
        assert.throws(read, /EIO/);
        assert.throws(complete, /EIO/);
      },
      'after',
    );
    assert.throws(uses(state, append).read, /EIO/);
    assert.equal(replayJournal(makeState(state.root), journal)!.events.length, 1);
    assert.equal(archiveSessions(state, OWNER, ['live'])[0]?.outcome, 'kept');
  });

  for (const first of ['read', 'append'] as const)
    test(`what a first ${first} acknowledges over a ${name} tail before its failure is known is on the disk`, async (t) => {
      const { state, record, journal, append } = await failWith(
        t,
        (session) => {
          const { read, complete } = uses(session.state, session.append);
          const replayed = () =>
            replayJournal(makeState(session.state.root), session.journal)!.events.length;
          if (first === 'append') session.stream('more');
          else assert.equal(read().cursor, 2);
          assert.equal(replayed(), first === 'append' ? 3 : 2);
          assert.equal(read().cursor, replayed());
          complete();
          assert.equal(replayed(), first === 'append' ? 4 : 3);
          assert.equal(session.disk.bytes, statSync(session.journal).size);
          // Text the failed flush may also cover.
          session.stream('later');
        },
        'during',
      );
      // The failure still ends the session, as a failed write does.
      assert.throws(uses(state, append).read, /EIO/);
      assert.deepEqual(
        replayJournal(makeState(state.root), journal)!.events.map((event) => event.sequence),
        record.events.map((event) => event.sequence),
      );
    });
}

test('a failed flush with no text waiting fails only its own entry', async (t) => {
  const { state, append } = await liveSession(t);
  const works = faultSync(() => {
    throw new Error('EIO');
  });
  assert.throws(() => append({ type: 'turn.started' }), /EIO/);
  works();
  append({ type: 'turn.completed', status: 'completed' });
  assert.equal(readSession(state, OWNER, 'live').cursor, 2);
});

for (const [name, scenario, output] of [
  ['stops a runner whose process list was not flushed', 'process', 'runner stopped'],
  ['stops it when that flush also covered streamed text', 'process-with-text', 'runner stopped'],
  [
    'refuses to resume a session whose text was not flushed',
    'resume',
    'resume refused: Error: EIO',
  ],
] as const)
  test(`a host ${name}`, () => {
    const run = failingHost(scenario);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes(output), run.stdout);
  });

test('a turn that ends after a failed text flush ends the host, which replays on its next start', () => {
  const run = failingHost('turn-end');
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /failed to flush its journal: Error: EIO[^]*Error: EIO/);
  assert.doesNotMatch(run.stdout, /survived/);
});
