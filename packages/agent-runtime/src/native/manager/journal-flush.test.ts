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
import { readSession, readWorkerSession } from './session-control.js';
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

async function flushedInBackground(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 4_000;
  while (!done() && performance.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), 'the background flush ran');
}

test('a stream and its process tree never block on the disk, and one flush covers them', async (t) => {
  const { state, record, journal, disk, stream } = await liveSession(t);
  disk.blocking = 0;
  for (let pid = 1; pid <= 50; pid++) {
    stream(`token ${pid} `);
    recordProcessSnapshot(state, record, [child(999_990), child(999_990 - pid)]);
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
  // A restart needs a process list to prove cleanup; without one the session stays blocked.
  durable('first process list', () => {
    delete record.processes;
    state.persisted.get(record)!.processes = undefined;
    recordProcessSnapshot(state, record, [child(999_980)]);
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

test('a flush overtaken by a close and an archive is not a failure', async (t) => {
  const { state, append, stream } = startSession(t);
  const reported = reports(t, 'EIO');
  const handles = await fileHandles();
  let overtaken = false;
  t.mock.method(handles, 'sync', () => {
    append({ type: 'session.closed', data: { processStopped: true } });
    const [receipt] = archiveSessions(state, OWNER, ['live']);
    assert.equal(receipt?.outcome, 'archived');
    overtaken = true;
    return Promise.reject(new Error('EIO'));
  });
  stream('text');
  await flushedInBackground(() => overtaken);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reported(), 0);
});

test('after a failed background flush, the next append or read flushes and reports', async (t) => {
  const { state, journal, disk, append, stream } = await liveSession(t);
  const handles = await fileHandles();
  const reported = reports(t, 'live failed to flush its journal: Error: EIO');
  const failOnce = async () => {
    const before = reported();
    const { sync } = handles;
    let tries = 0;
    handles.sync = () => {
      tries++;
      return Promise.reject(new Error('EIO'));
    };
    stream('text');
    assert.ok(disk.bytes < statSync(journal).size);
    await flushedInBackground(() => reported() > before);
    // Other sessions' flushes do not try this journal again.
    const other = reserveSessionRecord(state, makeInfo(`other-${before}`), {}, []);
    const tried = tries;
    appendSessionEvent(state, other, { type: 'text.delta', text: 'text' });
    await flushedInBackground(() => tries > tried);
    await new Promise((resolve) => setImmediate(resolve));
    handles.sync = sync;
  };
  const flushes = () => assert.equal(disk.bytes, statSync(journal).size);

  await failOnce();
  // The read reports a disk that still fails, and works again once it does not.
  const works = faultSync(() => {
    throw new Error('still failing');
  });
  for (let read = 0; read < 2; read++)
    assert.throws(() => readSession(state, OWNER, 'live'), /still failing/);
  works();
  assert.equal(readSession(state, OWNER, 'live').cursor, 1);
  flushes();

  await failOnce();
  stream('more');
  flushes();
  await failOnce();
  append({ type: 'turn.completed', status: 'completed' });
  flushes();
  assert.equal(reported(), 3, 'each failure is reported once');
  assert.equal(replayJournal(makeState(state.root), journal)!.events.length, 5);
});

test('an append during a background flush gets a flush of its own', async (t) => {
  const { journal, disk, stream } = await liveSession(t);
  const handles = await fileHandles();
  const { sync } = handles;
  let raced = false;
  handles.sync = async function (this: typeof handles) {
    handles.sync = sync;
    await sync.call(this);
    raced = true;
    stream('during');
  };
  stream('before');
  await flushedInBackground(() => raced);
  assert.ok(disk.bytes < statSync(journal).size, 'the first flush missed the second append');
  await flushedInBackground(() => disk.bytes === statSync(journal).size);
  assert.equal(disk.background, 2);
});

for (const failing of ['background flush', 'read', 'append'] as const)
  test(`entries the disk drops when its ${failing} fails are never read or appended past`, async (t) => {
    const { state, journal, disk, append, stream } = await liveSession(t);
    append({ type: 'turn.started' });
    const kept = disk.bytes;
    const reported = reports(t, 'live failed to flush its journal: Error: EIO');
    const handles = await fileHandles();
    const drop = () => {
      fs.truncateSync(journal, kept);
      return new Error('EIO');
    };
    const lost = /lost entries that its disk failed to flush/;
    const complete = () => append({ type: 'turn.completed', status: 'completed' });
    const read = () => readSession(state, OWNER, 'live');
    stream('dropped');
    if (failing === 'background flush') {
      const { sync } = handles;
      handles.sync = () => {
        handles.sync = sync;
        const error = drop();
        // The host does not know of the failure yet.
        assert.throws(complete, lost);
        return Promise.reject(error);
      };
      await flushedInBackground(() => reported() === 1);
    } else {
      const works = faultSync(() => {
        throw drop();
      });
      assert.throws(failing === 'read' ? read : complete, /EIO/);
      works();
      // The background flush that was due succeeds, which must not settle the dropped entries.
      const { background } = disk;
      const other = reserveSessionRecord(state, makeInfo('other'), {}, []);
      appendSessionEvent(state, other, { type: 'text.delta', text: 'text' });
      await flushedInBackground(() => disk.background > background);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.throws(read, lost);
    assert.throws(complete, lost);
    assert.throws(read, lost);
    assert.equal(statSync(journal).size, kept, 'nothing follows the gap');
    assert.equal(replayJournal(makeState(state.root), journal)!.events.length, 1);
  });

for (const [name, scenario] of [
  ['a queued message whose submission was not flushed', 'submission'],
  ['a background flush that failed before an ACP turn ended', 'background'],
] as const)
  test(`a host survives ${name}`, () => {
    const host = fileURLToPath(new URL('./flush-failure.test-support.ts', import.meta.url));
    const run = spawnSync(process.execPath, ['--import', 'tsx', host, scenario], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /survived/);
  });
