import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { NativeEventInput } from '../types.js';
import { NativeWorkerHistory } from '../worker-history.js';

import { DELTA_BATCH_BYTES, DELTA_BATCH_MS, flushAllDeltas } from './delta-batch.js';
import { appendSessionEvent } from './events.js';
import { persistRecord } from './journal.js';
import { replayJournal } from './journal-replay.js';
import { readSession, readWorkerSession } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { type JournalEntry, NativeCommandReceipts, type SessionRecord } from './types.js';
import { cancelWorker } from './worker-lifecycle.js';

function liveSession(t: TestContext, id = 'live', workerLeaseId?: string) {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const record: SessionRecord = {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info: makeInfo(id, {
      state: 'running',
      ...(workerLeaseId ? { workerManaged: true, workerLeaseId } : {}),
    }),
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
  state.sessions.set(record.info.id, record);
  persistRecord(state, record);
  const journal = join(state.root, `${id}.journal`);
  return {
    state,
    record,
    journal,
    append: (event: NativeEventInput) => appendSessionEvent(state, record, event),
    /** What a crash at this moment would leave: only the file. */
    durable: () =>
      readFileSync(journal, 'utf8')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => (JSON.parse(line) as JournalEntry).event ?? [])
        .map((event) => [event.type, event.text ?? event.chunk]),
  };
}

const text = (value: string): NativeEventInput => ({ type: 'text.delta', text: value });

/** File and directory syncs while `work` runs. */
function countSyncs(t: TestContext, work: () => void): { files: number; directories: number } {
  const counts = { files: 0, directories: 0 };
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    counts[fs.fstatSync(fd).isDirectory() ? 'directories' : 'files']++;
    fsyncSync(fd);
  });
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  return counts;
}

test('a first delta is journaled at once, a burst after it in one merged write', async (t) => {
  // The first append of a process can outlast a batch while its code is compiled.
  liveSession(t).append(text('warm-up'));
  const { append, durable } = liveSession(t);
  append(text('a'));
  assert.deepEqual(durable(), [['text.delta', 'a']]);
  for (const part of ['b', 'c', 'd']) append(text(part));
  assert.equal(durable().length, 1, 'the burst waits');
  await new Promise((resolve) => setTimeout(resolve, DELTA_BATCH_MS * 3));
  assert.deepEqual(durable(), [
    ['text.delta', 'a'],
    ['text.delta', 'bcd'],
  ]);
});

for (const [name, event] of [
  ['the turn settles', { type: 'turn.completed', status: 'completed' }],
  [
    'an approval pauses the turn',
    { type: 'approval.requested', nativeId: 'n1', request: { id: 'n1', title: 'approve' } },
  ],
  ['an error', { type: 'error', text: 'failed' }],
  ['the session closes', { type: 'session.closed' }],
] as [string, NativeEventInput][])
  test(`held deltas are journaled before ${name}`, (t) => {
    const { append, durable, journal, state } = liveSession(t);
    append(text('a'));
    append(text('b'));
    append(text('c'));
    append(event);
    assert.deepEqual(durable(), [
      ['text.delta', 'a'],
      ['text.delta', 'bc'],
      [event.type, event.text],
    ]);
    const replayed = replayJournal(state, journal)!;
    assert.deepEqual(
      replayed.events.map((entry) => entry.sequence),
      [1, 2, 3],
    );
  });

test('a state write, a read, another stream, the size limit and a host stop all flush', (t) => {
  const { append, durable, record, state } = liveSession(t);
  append(text('a'));
  append(text('b'));
  record.info.state = 'closing';
  persistRecord(state, record);
  assert.deepEqual(durable().at(-1), ['text.delta', 'b']);

  append(text('c'));
  const page = readSession(state, OWNER, 'live', 0, 10);
  assert.equal(page.events.at(-1)?.text, 'c', 'a read sees all the runner sent');

  append(text('d'));
  append({ type: 'thinking.delta', text: 'e' });
  assert.deepEqual(durable().at(-1), ['text.delta', 'd'], 'streams never merge or reorder');

  append({ type: 'thinking.delta', text: 'f'.repeat(DELTA_BATCH_BYTES), durationMs: 7 });
  assert.deepEqual(
    durable()
      .slice(-2)
      .map(([, value]) => value?.length),
    [1, DELTA_BATCH_BYTES],
  );
  assert.equal(record.events.at(-1)?.durationMs, 7);

  append({ type: 'tool.output.delta', nativeId: 't1', chunk: 'g' });
  append({ type: 'tool.output.delta', nativeId: 't1', chunk: 'h' });
  flushAllDeltas();
  assert.deepEqual(durable().at(-1), ['tool.output.delta', 'gh']);
});

test('a latest-turn read includes text still held for a live standalone session', (t) => {
  const { append, state } = liveSession(t);
  append(text('first'));
  append(text('held'));
  const page = readSession(state, OWNER, 'live', 0, -1);
  assert.equal(page.cursor, 2);
  assert.deepEqual(
    page.events.map((event) => event.text),
    ['first', 'held'],
  );
});

test('handoff cancellation keeps held output in the source lease after replay', async (t) => {
  const id = randomUUID();
  const source = randomUUID();
  const successor = randomUUID();
  const { append, state, journal } = liveSession(t, id, source);
  append(text('first'));
  append(text('held'));
  await cancelWorker(state, OWNER, id, successor, 'gen-1', source);
  const replay = makeState(state.root);
  replay.sessions.set(id, replayJournal(replay, journal)!);
  for (const host of [state, replay]) {
    const read = (lease: string) =>
      readWorkerSession(host, OWNER, id, lease).events.flatMap((event) => event.text ?? []);
    assert.deepEqual(read(source), ['first', 'held']);
    assert.deepEqual(read(successor), []);
  }
});

test('two legal tool chunks never merge past the journal truncation limit', (t) => {
  const { append, durable } = liveSession(t);
  const chunks = ['first', 'a'.repeat(12 * 1024), 'b'.repeat(24 * 1024)];
  for (const chunk of chunks) append({ type: 'tool.output.delta', nativeId: 'tool', chunk });
  flushAllDeltas();
  assert.deepEqual(
    durable().map(([, chunk]) => chunk?.length),
    chunks.map((chunk) => chunk.length),
  );
});

test('an overdue batch flushes on arrival before the timer can run', (t) => {
  const { append, durable } = liveSession(t);
  append(text('first'));
  append(text('held'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, DELTA_BATCH_MS + 5);
  append(text('next'));
  flushAllDeltas();
  assert.deepEqual(
    durable().map(([, value]) => value),
    ['first', 'held', 'next'],
  );
});

/** A host process that streams a counter until `signal` ends it; what it sent and what is durable. */
async function streamUntil(t: TestContext, signal: NodeJS.Signals) {
  const { journal, state, durable } = liveSession(t);
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./delta-stream.test-support.ts', import.meta.url))],
    { env: { ...process.env, STREAM_ROOT: state.root }, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => child.kill('SIGKILL'));
  let sent = '';
  child.stdout.on('data', (chunk: Buffer) => {
    sent += chunk.toString();
    // Mid-burst: some of what was sent is still held. Signal once: a second SIGTERM would end the
    // host by default while its handler still writes.
    if (sent.length > 2 * DELTA_BATCH_BYTES && !child.killed) child.kill(signal);
  });
  const [, endedBy] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
  assert.equal(endedBy, signal);
  const kept = durable()
    .map(([, value]) => value)
    .join('');
  assert.ok(replayJournal(makeState(state.root), journal), 'the journal replays');
  return { sent, kept };
}

test('a stopped host journals all it streamed; a killed one loses only its last batch', async (t) => {
  const stopped = await streamUntil(t, 'SIGTERM');
  assert.ok(stopped.kept.startsWith(stopped.sent), 'nothing the runner sent is lost');

  const killed = await streamUntil(t, 'SIGKILL');
  assert.ok(killed.sent.startsWith(killed.kept) || killed.kept.startsWith(killed.sent));
  assert.ok(killed.sent.length > 2 * DELTA_BATCH_BYTES);
  assert.ok(killed.sent.length - killed.kept.length <= DELTA_BATCH_BYTES);
});

test('a failed immediate tool append fences the record after the preceding batch', (t) => {
  const { append, journal, state, durable } = liveSession(t);
  const tool = (chunk: string) => append({ type: 'tool.output.delta', nativeId: 'tool', chunk });
  tool('first');
  tool('a'.repeat(12 * 1024));
  flushAllDeltas();
  renameSync(journal, `${journal}.saved`);
  mkdirSync(journal);
  assert.throws(() => tool('b'.repeat(24 * 1024)), /EISDIR/);
  rmSync(journal, { recursive: true });
  renameSync(`${journal}.saved`, journal);
  assert.throws(() => readSession(state, OWNER, 'live', 0, -1), /EISDIR/);
  assert.throws(() => tool('later'), /EISDIR/);
  assert.equal(durable().length, 2);
  const replay = makeState(state.root);
  const restored = replayJournal(replay, journal)!;
  appendSessionEvent(replay, restored, text('next'));
  assert.deepEqual(
    restored.events.map((event) => event.sequence),
    [1, 2, 3],
  );
});

test('a failed timer append fences reads and writes until replay', async (t) => {
  const { append, journal, state, durable } = liveSession(t);
  append(text('first'));
  append(text('held'));
  renameSync(journal, `${journal}.saved`);
  mkdirSync(journal);
  await new Promise((resolve) => setTimeout(resolve, DELTA_BATCH_MS * 3));
  rmSync(journal, { recursive: true });
  renameSync(`${journal}.saved`, journal);
  assert.throws(() => readSession(state, OWNER, 'live', 0, -1), /EISDIR/);
  assert.throws(() => append({ type: 'turn.completed', status: 'completed' }), /EISDIR/);
  assert.throws(() => append(text('later')), /EISDIR/);
  assert.deepEqual(durable(), [['text.delta', 'first']]);
  const replay = makeState(state.root);
  const restored = replayJournal(replay, journal)!;
  appendSessionEvent(replay, restored, text('next'));
  assert.deepEqual(
    restored.events.map((event) => event.sequence),
    [1, 2],
  );
});

test('a write that fails on the timer reaches the next writer, not the process', async (t) => {
  const { append } = liveSession(t);
  append(text('a'));
  append(text('b'));
  const { writeFileSync } = fs;
  t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  await new Promise((resolve) => setTimeout(resolve, DELTA_BATCH_MS * 3));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(fs.writeFileSync, writeFileSync);
  assert.throws(() => append({ type: 'turn.completed', status: 'completed' }), /disk full/);
});

test('streaming never waits for the disk', (t) => {
  const { append, journal } = liveSession(t);
  const before = statSync(journal).size;
  const counts = countSyncs(t, () => {
    for (let index = 0; index < 200; index++) append(text('token '));
    flushAllDeltas();
  });
  assert.deepEqual(counts, { files: 0, directories: 0 });
  assert.ok(statSync(journal).size > before);

  // Creating a journal still makes its directory entry durable.
  const created = countSyncs(t, () => void liveSession(t));
  assert.ok(created.directories >= 1);
});
