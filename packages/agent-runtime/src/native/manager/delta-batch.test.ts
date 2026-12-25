import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { readFileSync, rmSync, statSync } from 'node:fs';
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
import { readSession } from './session-control.js';
import { makeInfo, makeState, OWNER } from './session-state.test-support.js';
import { type JournalEntry, NativeCommandReceipts, type SessionRecord } from './types.js';

function liveSession(t: TestContext) {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const record: SessionRecord = {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info: makeInfo('live', { state: 'running' }),
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
  state.sessions.set(record.info.id, record);
  persistRecord(state, record);
  const journal = join(state.root, 'live.journal');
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
  assert.equal(durable().at(-1)?.[1]?.length, DELTA_BATCH_BYTES + 1);
  assert.equal(record.events.at(-1)?.durationMs, 7);

  append({ type: 'tool.output.delta', nativeId: 't1', chunk: 'g' });
  append({ type: 'tool.output.delta', nativeId: 't1', chunk: 'h' });
  flushAllDeltas();
  assert.deepEqual(durable().at(-1), ['tool.output.delta', 'gh']);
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
    // Mid-burst: some of what was sent is still held.
    if (sent.length > 400) child.kill(signal);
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
  assert.ok(killed.kept.length > 0);
});

test('a write that fails on the timer reaches the next writer, not the process', async (t) => {
  const { append } = liveSession(t);
  append(text('a'));
  append(text('b'));
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  await new Promise((resolve) => setTimeout(resolve, DELTA_BATCH_MS * 3));
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(fs.fsyncSync, fsyncSync);
  assert.throws(() => append({ type: 'turn.completed', status: 'completed' }), /disk full/);
});

test('streaming syncs the directory never, and the file once per batch', (t) => {
  const { append, journal } = liveSession(t);
  const before = statSync(journal).size;
  const counts = countSyncs(t, () => {
    for (let index = 0; index < 200; index++) append(text('token '));
    flushAllDeltas();
  });
  assert.equal(counts.directories, 0);
  assert.ok(counts.files <= 100, `${counts.files} syncs for 200 deltas`);
  assert.ok(statSync(journal).size > before);

  // Creating a journal still makes its directory entry durable.
  const created = countSyncs(t, () => void liveSession(t));
  assert.ok(created.directories >= 1);
});
