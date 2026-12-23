import assert from 'node:assert/strict';
import fs, { rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, test } from 'node:test';

import {
  accumulateNativeSessionAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { nativeTimeline } from '@farmslot/protocol/client-cache';

import { NativeConversationSubscription } from '../conversation.js';

import { openConversation, updateConversation } from './conversation-view.js';
import { eventsBetween } from './event-window.js';
import { loadPersistedSessions, sessionRecord } from './journal.js';
import {
  LARGE_JOURNAL_EVENTS,
  largeCommandCatalog,
  largeJournalEvent,
} from './large-journal.test-support.js';
import { makeInfo, makeState, OWNER, writeJournal } from './session-state.test-support.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const LEASE = 'lease-1';
const state = makeState();
const paths = new Map<string, string>();

function load(id: string, extra: Partial<NativeSessionInfo>): void {
  const info = makeInfo(id, { availableCommands: largeCommandCatalog, ...extra });
  paths.set(
    id,
    writeJournal(state, info, LARGE_JOURNAL_EVENTS, (sequence) => largeJournalEvent(id, sequence)),
  );
}

before(() => {
  load('standalone', {});
  load('worker', { workerManaged: true, workerLeaseId: LEASE });
  loadPersistedSessions(state, () => {});
});
after(() => rmSync(state.root, { recursive: true, force: true }));

/** Runs `run` and counts what it reads from disk. */
function measured<T>(run: () => T): { result: T; ms: number; read: number } {
  const original = fs.readSync;
  let read = 0;
  fs.readSync = ((...args: Parameters<typeof original>) => {
    const count = original(...args);
    read += count;
    return count;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    const started = performance.now();
    const result = run();
    return { result, ms: performance.now() - started, read };
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
}

function subscribe(id: string, worker = false) {
  const record = sessionRecord(state, OWNER, id);
  const journal = openConversation(
    state,
    record,
    worker ? LEASE : undefined,
    worker ? record.info.generation : undefined,
  );
  const subscription = new NativeConversationSubscription(journal, undefined, () => {});
  subscription.stop();
  assert.equal(subscription.initial.kind, 'reset');
  if (subscription.initial.kind !== 'reset') throw new Error('unreachable');
  return subscription.initial.snapshot;
}

const wholeScope = (id: string) =>
  eventsBetween(sessionRecord(state, OWNER, id), 0, LARGE_JOURNAL_EVENTS);

test('reopening a worker reads its first prompt, not its whole journal', (t) => {
  assert.ok(statSync(paths.get('worker')!).size > 45e6);
  const record = sessionRecord(state, OWNER, 'worker');
  record.conversations.clear();
  const { result, ms, read } = measured(() => subscribe('worker', true));
  t.diagnostic(`worker reopen: ${ms.toFixed(1)} ms, ${read} bytes read, ${bytes(result)} sent`);
  assert.ok(read < 1e6, `${read} bytes read`);
  assert.ok(ms < 500, `${ms} ms`);
  assert.equal(result.openingPrompt?.text, 'Prompt 0');
  assert.deepEqual(result.analytics, accumulateNativeSessionAnalytics(wholeScope('worker')));
});

test('analytics that are missing or behind are counted again from the journal', () => {
  const expected = accumulateNativeSessionAnalytics(wholeScope('standalone'));
  const record = sessionRecord(state, OWNER, 'standalone');
  const held = record.analytics!;
  const behind = accumulateNativeSessionAnalytics(
    eventsBetween(record, 0, LARGE_JOURNAL_EVENTS - 60),
  );
  try {
    for (const [name, analytics, whole] of [
      ['current', held, false],
      ['missing', undefined, true],
      ['behind', behind, true],
    ] as const) {
      record.analytics = analytics;
      record.conversations.clear();
      const { read } = measured(() => updateConversation(state, record));
      const journal = record.conversations.get('')!;
      assert.deepEqual(journal.sessionAnalytics, expected, name);
      const reset = journal.resume();
      assert.equal(reset.kind === 'reset' && reset.snapshot.openingPrompt?.text, 'Prompt 0', name);
      assert.equal(read > 40e6, whole, `${name}: ${read} bytes read`);
    }
  } finally {
    record.analytics = held;
  }
});

test('the first frame leaves out raw copies of tool fields and shows the same conversation', (t) => {
  const fresh = makeState();
  t.after(() => rmSync(fresh.root, { recursive: true, force: true }));
  const info = makeInfo('frame', { availableCommands: largeCommandCatalog });
  writeJournal(fresh, info, 600, (sequence) => largeJournalEvent('frame', sequence));
  loadPersistedSessions(fresh, () => {});
  const journal = openConversation(fresh, sessionRecord(fresh, OWNER, 'frame'));
  const reset = journal.resume();
  if (reset.kind !== 'reset') throw new Error('expected a reset');
  const { snapshot } = reset;
  const original = new Map<number, NativeSessionEvent>(
    eventsBetween(sessionRecord(fresh, OWNER, 'frame'), 0, 600).map((event) => [
      event.sequence,
      event,
    ]),
  );
  const raw = snapshot.events.map((event) => ({
    ...event,
    ...(original.get(event.sequence)!.data ? { data: original.get(event.sequence)!.data } : {}),
  }));
  t.diagnostic(`first frame: ${bytes({ ...snapshot, events: raw })} -> ${bytes(snapshot)} bytes`);
  assert.ok(bytes(snapshot.events) < bytes(raw) / 2, `${bytes(snapshot.events)} of ${bytes(raw)}`);
  const shown = (events: NativeSessionEvent[]) =>
    nativeTimeline(events).map(({ event: { data: _raw, ...event }, ...entry }) => ({
      ...entry,
      event,
    }));
  assert.deepEqual(shown(snapshot.events), shown(raw));
  const tool = snapshot.events.find((event) => event.type === 'tool.completed')!;
  assert.deepEqual(tool.data, { toolCallId: tool.nativeId, subagentId: null, status: 'completed' });
  // The slash command menu has no other source, and history reads keep the runner's message.
  assert.deepEqual(snapshot.session.availableCommands, largeCommandCatalog);
  // A reconnecting viewer's replay is trimmed too.
  const replay = journal.resume({ ...reset.cursor, sequence: reset.cursor.sequence - 40 });
  assert.equal(replay.kind, 'replay');
  if (replay.kind === 'replay')
    assert.ok(replay.page.events.every((event) => !event.data || !('rawInput' in event.data)));
});
