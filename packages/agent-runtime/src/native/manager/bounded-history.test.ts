import assert from 'node:assert/strict';
import fs, { rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

import { NativeWorkerHistory } from '../worker-history.js';

import { openConversation } from './conversation-view.js';
import { eventCount, RETAINED_EVENT_BYTES, RETAINED_EVENTS } from './event-window.js';
import { appendSessionEvent } from './events.js';
import { loadPersistedSessions, persistRecord } from './journal.js';
import { readSession } from './session-control.js';
import { HYDRATED_SETTLED_SESSIONS, hydratedOf } from './session-hydration.js';
import {
  makeInfo,
  makeState,
  OWNER,
  textEvent,
  writeJournal,
} from './session-state.test-support.js';
import { reserveSessionRecord } from './startup-record.js';
import { NativeCommandReceipts, type SessionRecord } from './types.js';

const TOTAL = 5_000;

function sequences(state: ReturnType<typeof makeState>, id: string, after: number, limit: number) {
  return readSession(state, OWNER, id, after, limit).events.map((event) => event.sequence);
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

test('a replayed journal keeps a bounded event window and pages its history from disk', () => {
  const state = makeState();
  try {
    const info = makeInfo('long');
    writeJournal(state, info, TOTAL, (sequence) =>
      sequence === 1
        ? { ...textEvent(info.id, 1), type: 'turn.started', text: undefined }
        : textEvent(info.id, sequence),
    );
    loadPersistedSessions(state, () => {});
    const record = state.sessions.get(info.id)!;
    assert.ok(record.events.length <= RETAINED_EVENTS, `${record.events.length} retained`);
    assert.equal(eventCount(record), TOTAL);
    assert.equal(record.events[0]!.sequence, record.eventWindow!.before + 1);
    assert.equal(record.events.at(-1)!.sequence, TOTAL);

    // Every cursor page continues exactly where the previous one ended.
    const seen: number[] = [];
    let after = 0;
    for (;;) {
      const page = readSession(state, OWNER, info.id, after, 500);
      seen.push(...page.events.map((event) => event.sequence));
      assert.equal(page.cursor, after + page.events.length);
      after = page.cursor;
      if (!page.hasMore) break;
    }
    assert.deepEqual(seen, range(1, TOTAL));
    // Old pages read from either end of the journal, and the newest from memory.
    assert.deepEqual(sequences(state, info.id, 1_000, 7), range(1_001, 1_007));
    assert.deepEqual(sequences(state, info.id, 3_500, 7), range(3_501, 3_507));
    const before = record.eventWindow!.before;
    assert.deepEqual(sequences(state, info.id, before - 2, 5), range(before - 1, before + 3));
    assert.deepEqual(sequences(state, info.id, TOTAL - 3, 500), range(TOTAL - 2, TOTAL));
    assert.throws(() => readSession(state, OWNER, info.id, TOTAL + 1, 1), /cursor/);

    // The latest turn starts before the retained window: its first page comes from disk.
    const turn = readSession(state, OWNER, info.id, 0, -1);
    assert.deepEqual(
      turn.events.map((event) => event.sequence),
      range(1, 500),
    );
    assert.equal(turn.hasMore, true);
    // Reads never grow the retained window.
    assert.ok(record.events.length <= RETAINED_EVENTS);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('live events past the byte bound are trimmed and stay readable by sequence', () => {
  const state = makeState();
  try {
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
    const big = (index: number) => `${index}:${'x'.repeat(40 * 1024)}`;
    for (let index = 1; index <= 130; index++)
      appendSessionEvent(state, record, { type: 'text.delta', text: big(index) });
    assert.ok(record.eventWindow!.bytes <= RETAINED_EVENT_BYTES);
    assert.ok(record.eventWindow!.before > 0, 'older events left memory');
    assert.equal(eventCount(record), 130);
    const first = readSession(state, OWNER, record.info.id, 0, 3).events;
    assert.deepEqual(
      first.map((event) => [event.sequence, event.text]),
      [1, 2, 3].map((index) => [index, big(index)]),
    );
    appendSessionEvent(state, record, { type: 'text.delta', text: 'tail' });
    assert.equal(record.events.at(-1)!.sequence, 131);
    // Multibyte text counts in UTF-8 bytes, as written.
    for (let index = 0; index < 200; index++)
      appendSessionEvent(state, record, { type: 'text.delta', text: '文'.repeat(20_000) });
    const encoded = record.events.reduce(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event)),
      0,
    );
    assert.equal(record.eventWindow!.bytes, encoded);
    assert.ok(encoded <= RETAINED_EVENT_BYTES, `${encoded} bytes retained`);
    // The journal index built by the first old read extends over events trimmed since.
    const before = record.eventWindow!.before;
    assert.deepEqual(sequences(state, record.info.id, before - 2, 2), [before - 1, before]);
    assert.deepEqual(sequences(state, record.info.id, 0, 1), [1]);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('settled sessions read after startup go back to dormant once more recent ones are read', () => {
  const state = makeState();
  try {
    const ids = Array.from({ length: HYDRATED_SETTLED_SESSIONS + 4 }, (_, index) => `s${index}`);
    for (const id of ids)
      writeJournal(state, makeInfo(id, { state: 'closed', processStopped: true }), 30);
    loadPersistedSessions(state, () => {});
    const records = ids.map((id) => state.sessions.get(id)!);
    assert.ok(records.every((record) => state.dormant.has(record)));

    // An open conversation holds its session replayed. A read from the start replays a session;
    // a later page of a dormant one reads its journal instead.
    readSession(state, OWNER, 's1', 0, 10);
    const unlisten = openConversation(state, records[1]!).listen(() => {});
    const expected = sequences(state, 's0', 0, 10);
    assert.deepEqual(expected, range(1, 10));
    for (const id of ids.slice(2)) sequences(state, id, 0, 10);

    const replayed = records.filter((record) => !state.dormant.has(record));
    assert.ok(
      replayed.length <= HYDRATED_SETTLED_SESSIONS + 1,
      `${replayed.length} sessions stay replayed`,
    );
    assert.ok(hydratedOf(state).has(records[1]!), 'a watched session stays listed for eviction');
    assert.equal(state.dormant.has(records[0]!), true, 'least recently read is dormant again');
    assert.deepEqual(records[0]!.events, []);
    assert.equal(state.dormant.has(records[1]!), false, 'a watched session stays replayed');
    // A dormant session reads the same again.
    assert.deepEqual(sequences(state, 's0', 0, 10), expected);
    assert.equal(records[0]!.info.state, 'closed');
    // Once its viewer leaves, more reads return the watched session to dormant too.
    unlisten();
    for (const id of ids.slice(2)) sequences(state, id, 0, 10);
    assert.equal(state.dormant.has(records[1]!), true, 'an unwatched session is evicted');
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('a dormant session pages its latest long turn without loading the rest of it', (t) => {
  const state = makeState();
  try {
    const info = makeInfo('settled-long', { state: 'closed', processStopped: true });
    writeJournal(state, info, TOTAL, (sequence) =>
      sequence === 1
        ? { ...textEvent(info.id, 1), type: 'turn.started', text: undefined }
        : textEvent(info.id, sequence),
    );
    loadPersistedSessions(state, () => {});
    const record = state.sessions.get(info.id)!;
    const first = readSession(state, OWNER, info.id, 0, -1);
    assert.deepEqual(
      first.events.map((event) => event.sequence),
      range(1, 500),
    );
    const next = readSession(state, OWNER, info.id, first.cursor, -1);
    assert.deepEqual(
      next.events.map((event) => event.sequence),
      range(501, 1_000),
    );
    assert.equal(state.dormant.has(record), true, 'paging never replays it');

    // Following the turn to its end reads the journal about once, not once per page.
    let bytesRead = 0;
    const readSync = fs.readSync;
    t.mock.method(fs, 'readSync', (...args: Parameters<typeof readSync>) => {
      const bytes = readSync(...args);
      bytesRead += bytes;
      return bytes;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const seen: number[] = [];
    let page = readSession(state, OWNER, info.id, next.cursor, -1);
    for (;;) {
      seen.push(...page.events.map((event) => event.sequence));
      if (!page.hasMore) break;
      page = readSession(state, OWNER, info.id, page.cursor, -1);
    }
    assert.deepEqual(seen, range(1_001, TOTAL));
    const journalBytes = fs.statSync(join(state.root, 'settled-long.journal')).size;
    assert.ok(bytesRead <= 2 * journalBytes, `read ${bytesRead} bytes of ${journalBytes}`);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('a later page of a dormant session seeks its journal instead of replaying it', (t) => {
  const state = makeState();
  try {
    const info = makeInfo('dormant-pages', { state: 'closed', processStopped: true });
    const padding = 'x'.repeat(1_024);
    writeJournal(state, info, 10_000, (sequence) =>
      textEvent(info.id, sequence, `${sequence} ${padding}`),
    );
    const journalBytes = fs.statSync(join(state.root, 'dormant-pages.journal')).size;
    loadPersistedSessions(state, () => {});
    const record = state.sessions.get(info.id)!;
    assert.equal(state.dormant.has(record), true);

    let bytesRead = 0;
    const readSync = fs.readSync;
    t.mock.method(fs, 'readSync', (...args: Parameters<typeof readSync>) => {
      const bytes = readSync(...args);
      bytesRead += bytes;
      return bytes;
    });
    syncBuiltinESMExports();
    const restore = () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    };
    t.after(restore);
    const page = (after: number, limit: number) => {
      bytesRead = 0;
      const result = readSession(state, OWNER, info.id, after, limit);
      return { ...result, bytesRead };
    };

    // A cold index costs one scan up to the cursor, never a replay of the whole journal.
    const cold = page(7_000, 200);
    assert.equal(state.dormant.has(record), true, 'a later page never replays the session');
    assert.ok(cold.bytesRead < journalBytes, `read ${cold.bytesRead} bytes of ${journalBytes}`);
    // Once indexed, a page reads from its nearest checkpoint: a small share of the journal.
    const warm = page(2_500, 200);
    assert.ok(warm.bytesRead <= journalBytes / 10, `read ${warm.bytesRead} of ${journalBytes}`);
    const near = page(6_000, 200);
    assert.ok(near.bytesRead <= journalBytes / 10, `read ${near.bytesRead} of ${journalBytes}`);
    // Past the indexed part, a page reads on from its end, not from the start.
    const last = page(9_950, 200);
    assert.ok(last.bytesRead <= journalBytes / 2, `read ${last.bytesRead} of ${journalBytes}`);
    assert.equal(state.dormant.has(record), true);
    restore();

    // The same slices after a full replay.
    readSession(state, OWNER, info.id, 0, 500);
    assert.equal(state.dormant.has(record), false, 'a read from the start replays it');
    for (const [after, dormant] of [
      [7_000, cold],
      [2_500, warm],
      [6_000, near],
      [9_950, last],
    ] as const) {
      const replayed = readSession(state, OWNER, info.id, after, 200);
      assert.deepEqual(dormant.events, replayed.events);
      assert.equal(dormant.cursor, replayed.cursor);
      assert.equal(dormant.hasMore, replayed.hasMore);
      assert.deepEqual(dormant.commands, replayed.commands);
      assert.equal(dormant.session.state, replayed.session.state);
    }
    assert.deepEqual(
      last.events.map((event) => event.sequence),
      range(9_951, 10_000),
    );
    assert.equal(last.hasMore, false);
    assert.throws(() => readSession(state, OWNER, info.id, 10_001, 1), /cursor/);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});

test('a session resumed after its history was trimmed continues its sequence', () => {
  const state = makeState();
  try {
    const info = makeInfo('resumed', { state: 'closed', processStopped: true });
    writeJournal(state, info, TOTAL);
    loadPersistedSessions(state, () => {});
    // A read from the start replays the dormant session.
    const previous = readSession(state, OWNER, info.id, 0, 2) && state.sessions.get(info.id)!;
    assert.ok(previous.eventWindow!.before > 0);
    const resumed = reserveSessionRecord(
      state,
      { ...previous.info, generation: 'gen-2', state: 'idle', processStopped: undefined },
      previous.context,
      [],
      previous,
    );
    persistRecord(state, resumed);
    appendSessionEvent(state, resumed, { type: 'text.delta', text: 'after resume' });
    assert.equal(resumed.events.at(-1)!.sequence, TOTAL + 1);
    assert.deepEqual(sequences(state, info.id, TOTAL - 1, 5), [TOTAL, TOTAL + 1]);
    // The next host replays the same sequence.
    const next = makeState(state.root);
    loadPersistedSessions(next, () => {});
    assert.equal(eventCount(next.sessions.get(info.id)!), TOTAL + 1);
    // An old positive cursor still reads the exact next event there.
    assert.deepEqual(sequences(next, info.id, TOTAL, 5), [TOTAL + 1]);
  } finally {
    rmSync(state.root, { recursive: true, force: true });
  }
});
