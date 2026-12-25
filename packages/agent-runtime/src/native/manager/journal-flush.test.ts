import assert from 'node:assert/strict';
import fs, { appendFileSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { ProcessIdentity } from '../process-tree.js';
import type { NativeEventInput } from '../types.js';

import { openConversation } from './conversation-view.js';
import { fenceRecord, flushAllDeltas, flushDeltas } from './delta-batch.js';
import { appendSessionEvent } from './events.js';
import { archiveSessions, persistRecord } from './journal.js';
import { replayJournal } from './journal-replay.js';
import { readSession, readWorkerSession, waitCommandStatus } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { recordProcessSnapshot } from './startup-launch.js';
import { reserveSessionRecord } from './startup-record.js';
import type { SessionRecord } from './types.js';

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

/** Wait until a failed background flush has fenced the record. */
const fenced = (record: SessionRecord) =>
  flushedInBackground(() => {
    try {
      flushDeltas(record);
      return false;
    } catch {
      return true;
    }
  });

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

test('a failed background flush blocks the session until it is replayed', async (t) => {
  const { state, record, journal, append, stream } = await liveSession(t);
  const other = reserveSessionRecord(state, makeInfo('other', { state: 'running' }), {}, []);
  stream('text');
  fs.renameSync(journal, `${journal}.gone`);
  await fenced(record);
  fs.renameSync(`${journal}.gone`, journal);
  assert.throws(() => readSession(state, OWNER, 'live'), /ENOENT/);
  assert.throws(() => append({ type: 'turn.completed', status: 'completed' }), /ENOENT/);
  assert.throws(() => stream('later'), /ENOENT/);
  appendSessionEvent(state, other, { type: 'text.delta', text: 'unaffected' });
  assert.equal(replayJournal(makeState(state.root), journal)!.events.length, 1);
});

test('a pending command observation fails with the session, not the host', async (t) => {
  const { state, record, journal, stream } = startSession(t);
  const { setTimeout: real } = globalThis;
  let deadline = () => {};
  // The observation's 30 s deadline, run by hand once the session is fenced.
  const timers = t.mock.method(globalThis, 'setTimeout', ((work: () => void, ms: number) => {
    if (ms === 30_000) deadline = work;
    return real(work, ms);
  }) as typeof setTimeout);
  const observed = waitCommandStatus(state, OWNER, 'live', 'c1', new AbortController().signal);
  const rejected = assert.rejects(observed, /ENOENT/);
  timers.mock.restore();
  stream('text');
  fs.renameSync(journal, `${journal}.gone`);
  await fenced(record);
  assert.doesNotThrow(deadline);
  await rejected;
  assert.ok([...record.conversations.values()].every((open) => !open.listenerCount));
});

test('a flush overtaken by a close and an archive is not a failure', async (t) => {
  const { state, record, append, stream } = startSession(t);
  const handles = await fileHandles();
  let overtaken = false;
  t.mock.method(handles, 'sync', () => {
    append({ type: 'session.closed', data: { processStopped: true } });
    const [receipt] = archiveSessions(state, OWNER, ['live']);
    assert.equal(receipt?.outcome, 'archived');
    overtaken = true;
    return Promise.reject(new Error('obsolete flush'));
  });
  stream('text');
  await flushedInBackground(() => overtaken);
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotThrow(() => flushDeltas(record));
});

test('text appended while a background flush runs is not a damaged journal', async (t) => {
  const { record, journal, disk, stream } = await liveSession(t);
  const handles = await fileHandles();
  const { stat } = handles;
  let appends = 0;
  t.mock.method(handles, 'stat', async function (this: typeof handles) {
    const found = await stat.call(this);
    if (!appends++) stream('meanwhile');
    return found;
  });
  stream('text');
  await flushedInBackground(() => appends > 0 && disk.bytes === statSync(journal).size);
  assert.doesNotThrow(() => flushDeltas(record));
});

for (const [name, damage] of [
  [
    'replaced',
    (path: string) => (fs.copyFileSync(path, `${path}.2`), fs.renameSync(`${path}.2`, path)),
  ],
  ['truncated', (path: string) => fs.truncateSync(path, statSync(path).size - 1)],
] as const)
  test(`a ${name} journal fails the next read, append and background flush`, async (t) => {
    for (const waiting of [true, false]) {
      const read = startSession(t);
      read.stream('text');
      if (!waiting) readSession(read.state, OWNER, 'live');
      damage(read.journal);
      assert.throws(() => readSession(read.state, OWNER, 'live'), /replaced or truncated/);

      const write = startSession(t);
      write.stream('text');
      if (!waiting) readSession(write.state, OWNER, 'live');
      damage(write.journal);
      const { size } = statSync(write.journal);
      assert.throws(() => write.append({ type: 'turn.started' }), /replaced or truncated/);
      assert.equal(statSync(write.journal).size, size);
    }
    const background = startSession(t);
    background.stream('text');
    damage(background.journal);
    await fenced(background.record);
  });

test('a fenced session drops the text it held and refuses more', (t) => {
  const { record, journal, append, stream } = startSession(t);
  stream('text');
  append({ type: 'text.delta', text: 'held' });
  const size = statSync(journal).size;
  fenceRecord(record, new Error('fenced'));
  assert.throws(() => append({ type: 'text.delta', text: 'more' }), /fenced/);
  assert.doesNotThrow(flushAllDeltas);
  assert.equal(statSync(journal).size, size);
});

test('an event that could not be flushed blocks the session; changed state is written again', (t) => {
  const { state, record, journal, append } = startSession(t);
  const failing = (work: () => void) => {
    const fault = t.mock.method(fs, 'fsyncSync', () => {
      throw Object.assign(new Error('disk error'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    assert.throws(work, /disk error/);
    fault.mock.restore();
    syncBuiltinESMExports();
  };
  record.info.name = 'renamed';
  failing(() => persistRecord(state, record));
  persistRecord(state, record);
  assert.equal(readSession(state, OWNER, 'live').cursor, 0);
  assert.equal(replayJournal(makeState(state.root), journal)!.info.name, 'renamed');

  failing(() => append({ type: 'tool.started', nativeId: 't1', tool: { name: 'Bash' } }));
  assert.throws(() => readSession(state, OWNER, 'live'), /disk error/);
});
