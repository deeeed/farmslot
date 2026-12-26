import assert from 'node:assert/strict';
import fs, { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { NativeConversationUpdate, NativeSessionEvent } from '@farmslot/protocol';

import { type NativeConversationJournal, NativeConversationSubscription } from '../conversation.js';

import { openConversation } from './conversation-view.js';
import { openDormantConversation } from './dormant-conversation.js';
import { appendSessionEvent } from './events.js';
import { loadPersistedSessions, persistRecord, sessionRecord, summaryPath } from './journal.js';
import { listSessions, readSession } from './session-control.js';
import {
  makeInfo,
  makeState,
  OWNER,
  textEvent,
  writeJournal,
} from './session-state.test-support.js';
import { reserveSessionRecord } from './startup-record.js';
import { EAGER_SCAN_BYTES, windowUpgrades } from './window-upgrade.js';

const TURN = 50;
const TOTAL = 6_000;
const PADDING = 'x'.repeat(900);

/** Turns of a prompt, streamed text, a tool call and its usage. */
function turnEvent(id: string, sequence: number): NativeSessionEvent {
  const commandId = `cmd-${Math.floor((sequence - 1) / TURN)}`;
  const base = { ...textEvent(id, sequence), commandId, text: undefined };
  const tool = { name: 'bash', kind: 'command' as const, command: 'ls' };
  switch ((sequence - 1) % TURN) {
    case 0:
      return { ...base, type: 'command.submitted', text: `prompt of ${commandId}` };
    case 1:
      return { ...base, type: 'command.accepted' };
    case 40:
      return { ...base, type: 'tool.started', nativeId: commandId, tool };
    case 41:
      return { ...base, type: 'tool.completed', nativeId: commandId, tool };
    case TURN - 2:
      return {
        ...base,
        type: 'turn.usage',
        usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.01 },
      };
    case TURN - 1:
      return { ...base, type: 'turn.completed', status: 'completed' };
    default:
      return { ...base, type: 'text.delta', text: `${sequence} ${PADDING}` };
  }
}

function dormantState(t: TestContext, ids: string[], count = TOTAL) {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  for (const id of ids)
    writeJournal(
      state,
      makeInfo(id, { state: 'closed', processStopped: true }),
      count,
      (sequence) => turnEvent(id, sequence),
    );
  loadPersistedSessions(state, () => {});
  return state;
}

function snapshotOf(journal: NativeConversationJournal | undefined) {
  const update = journal?.resume();
  assert.ok(update?.kind === 'reset');
  return update;
}

/** Counts the bytes the journal readers read. */
function countReads(t: TestContext) {
  const read = { bytes: 0 };
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof readSync>) => {
    const bytes = readSync(...args);
    read.bytes += bytes;
    return bytes;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return read;
}

test('a dormant conversation matches a replayed one and reads only the journal tail', (t) => {
  const state = dormantState(t, ['long']);
  const record = state.sessions.get('long')!;
  const journalBytes = fs.statSync(join(state.root, 'long.journal')).size;

  const read = countReads(t);
  const dormant = snapshotOf(openDormantConversation(state, OWNER, 'long'));
  // The tail is up to 1,000 events; nothing before it is read, not even for the opening prompt.
  assert.ok(read.bytes <= journalBytes / 4, `read ${read.bytes} bytes of ${journalBytes}`);
  assert.equal(state.dormant.has(record), true, 'opening it never replays the session');

  const before = dormant.snapshot.historyBefore;
  assert.ok(before > 0 && dormant.snapshot.truncated);
  assert.equal(dormant.snapshot.openingPrompt?.text, 'prompt of cmd-0');
  read.bytes = 0;
  const page = readSession(state, OWNER, 'long', before - 100, 100);
  assert.ok(read.bytes <= journalBytes / 4, `paging read ${read.bytes} bytes of ${journalBytes}`);
  assert.deepEqual(
    page.events.map((event) => event.sequence),
    Array.from({ length: 100 }, (_, index) => before - 99 + index),
    'older history continues exactly where the snapshot starts',
  );

  read.bytes = 0;
  const start = readSession(state, OWNER, 'long', 0, 200);
  assert.deepEqual([start.events[0]?.sequence, start.cursor, start.hasMore], [1, 200, true]);
  assert.ok(read.bytes <= journalBytes / 4, `the first page read ${read.bytes} bytes`);
  assert.equal(state.dormant.has(record), true, 'paging never replays it either');
  assert.equal(start.session.journalBytes, journalBytes);
  assert.ok(start.session.startedAt);

  const replayed = snapshotOf(openConversation(state, sessionRecord(state, OWNER, 'long')));
  assert.equal(state.dormant.has(record), false);
  assert.deepEqual(dormant.cursor, replayed.cursor);
  // A replay trims its memory window in batches, so it can start a little later than the tail.
  assert.ok(before <= replayed.snapshot.historyBefore);
  const shared = Math.ceil(replayed.snapshot.historyBefore / TURN) * TURN;
  const fromShared = ({ historyBefore: _start, events, ...rest }: typeof dormant.snapshot) => ({
    ...rest,
    events: events.filter((event) => event.sequence > shared),
  });
  assert.ok(fromShared(dormant.snapshot).events.length > 50);
  assert.deepEqual(fromShared(dormant.snapshot), fromShared(replayed.snapshot));
});

test('a short dormant conversation is whole', (t) => {
  const state = dormantState(t, ['short'], TURN * 2);
  const dormant = snapshotOf(openDormantConversation(state, OWNER, 'short'));
  assert.equal(dormant.snapshot.historyBefore, 0);
  assert.equal(dormant.snapshot.truncated, false);
  const replayed = snapshotOf(openConversation(state, sessionRecord(state, OWNER, 'short')));
  assert.deepEqual(dormant.snapshot, replayed.snapshot);
});

test('a viewer of a dormant conversation gets the events written after it is replayed', (t) => {
  const state = dormantState(t, ['resumed'], TURN * 2);
  const journal = openDormantConversation(state, OWNER, 'resumed')!;
  const seen: number[] = [];
  t.after(
    journal.listen((page) => {
      seen.push(...page.events.map((event) => event.sequence));
    }),
  );
  const record = sessionRecord(state, OWNER, 'resumed');
  appendSessionEvent(state, record, { type: 'error', text: 'later' });
  assert.deepEqual(seen, [TURN * 2 + 1]);
});

test('a page is found among lines of any size and past long stretches without events', (t) => {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const info = makeInfo('sparse', { state: 'closed', processStopped: true });
  const path = writeJournal(state, info, 900, (sequence) =>
    textEvent('sparse', sequence, sequence % 90 ? `e${sequence}` : 'y'.repeat(200_000)),
  );
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  const quiet = Array.from({ length: 600 }, () => JSON.stringify({ info, note: PADDING }));
  lines.splice(301, 0, ...quiet);
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  for (const after of [899, 0, 299, 300, 301, 600, 150, 88, 90, 700]) {
    // A state per cursor starts without anything learned about the journal.
    const cold = makeState(state.root);
    loadPersistedSessions(cold, () => {});
    const copy = join(state.root, 'sparse.journal');
    writeFileSync(`${copy}.new`, readFileSync(copy), { mode: 0o600 });
    renameSync(`${copy}.new`, copy);
    const page = readSession(cold, OWNER, 'sparse', after, 5);
    assert.deepEqual(
      page.events.map((event) => event.sequence),
      [1, 2, 3, 4, 5].map((step) => after + step).filter((sequence) => sequence <= 900),
    );
  }
});

test('looking for a page past a huge line reads less than the journal', (t) => {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const info = makeInfo('huge', { state: 'closed', processStopped: true });
  // Of 9 MB, one line takes the bytes from 2 to 8 MB.
  const path = writeJournal(state, info, 1_000, (sequence) =>
    textEvent('huge', sequence, 'z'.repeat(sequence === 667 ? 6_000_000 : 3_000)),
  );
  loadPersistedSessions(state, () => {});
  const read = countReads(t);
  const page = readSession(state, OWNER, 'huge', 100, 5);
  assert.deepEqual(
    page.events.map((event) => event.sequence),
    [101, 102, 103, 104, 105],
  );
  const size = fs.statSync(path).size;
  assert.ok(read.bytes < size, `read ${read.bytes} bytes of ${size}`);
});

test('a conversation that starts without text opens from the tail alone', (t) => {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  writeJournal(
    state,
    makeInfo('files', { state: 'closed', processStopped: true }),
    TOTAL,
    (seq) => {
      const event = turnEvent('files', seq);
      return event.type === 'command.submitted' && seq < TOTAL - TURN
        ? { ...event, text: undefined }
        : event;
    },
  );
  loadPersistedSessions(state, () => {});
  const { snapshot } = snapshotOf(openDormantConversation(state, OWNER, 'files'));
  const replayed = snapshotOf(openConversation(state, sessionRecord(state, OWNER, 'files')));
  assert.equal(snapshot.openingPrompt?.text, `prompt of cmd-${TOTAL / TURN - 1}`);
  assert.deepEqual(snapshot.openingPrompt, replayed.snapshot.openingPrompt);
});

test('a resumed session keeps its totals once it is closed and opened again', (t) => {
  const state = dormantState(t, ['again'], TURN * 2);
  const previous = sessionRecord(state, OWNER, 'again');
  const generation = 'second';
  const info = { ...previous.info, generation, state: 'idle' as const, processStopped: false };
  const record = reserveSessionRecord(state, info, previous.context, [], previous);
  const usage = { inputTokens: 5, outputTokens: 5, costUsd: 0.01 };
  appendSessionEvent(state, record, { type: 'turn.usage', usage });
  record.info = { ...record.info, state: 'closed', processStopped: true };
  persistRecord(state, record);

  // The summary an older host left: usage of the last generation, and no opening prompt.
  const file = summaryPath(state, join(state.root, 'again.journal'));
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const total = saved.info.liveUsage.costUsd;
  saved.info.liveUsage.costUsd = 0.01;
  saved.window.version = 2;
  delete saved.window.openingPrompt;
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });

  const restarted = makeState(state.root);
  loadPersistedSessions(restarted, () => {});
  const revision = () => readFileSync(join(state.root, 'metadata.json'), 'utf8');
  const listedRevision = revision();
  const listedCost = () => listSessions(restarted, OWNER)[0]?.liveUsage?.costUsd;
  assert.equal(listedCost(), 0.01);
  const { snapshot } = snapshotOf(openDormantConversation(restarted, OWNER, 'again'));
  assert.equal(listedCost(), total, 'the list follows the upgraded summary');
  assert.notEqual(revision(), listedRevision, 'and clients watching it are told');
  const replayed = snapshotOf(
    openConversation(restarted, sessionRecord(restarted, OWNER, 'again')),
  );
  assert.ok(snapshot.analytics);
  // Compared as sent, without unset fields.
  const sent = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(sent(snapshot.analytics), sent(replayed.snapshot.analytics));
});

test('a closed session with queued input is replayed, so its row lists the count', (t) => {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  for (const id of ['read', 'opened']) {
    const info = makeInfo(id, { state: 'closed', processStopped: true });
    const path = writeJournal(state, info, TURN);
    const queued = { commandId: 'q', generation: info.generation, text: 'later', queued: true };
    const command = { ...queued, state: 'pending', submitted: false, accepted: false };
    appendFileSync(path, `${JSON.stringify({ commands: [command] })}\n`);
  }
  loadPersistedSessions(state, () => {});
  const listedCount = (id: string) => listSessions(state, OWNER, id)[0]?.queuedCount;
  assert.equal(listedCount('read'), undefined);
  readSession(state, OWNER, 'read');
  assert.equal(listedCount('read'), 1);
  assert.equal(openDormantConversation(state, OWNER, 'opened'), undefined);
});

test('dormant conversations are bounded, belong to their owner and exclude workers', (t) => {
  const ids = Array.from({ length: 12 }, (_, index) => `s${index}`);
  const state = dormantState(t, ids, TURN);
  const viewed = openDormantConversation(state, OWNER, 's0')!;
  t.after(viewed.listen(() => {}));
  for (const id of ids) openDormantConversation(state, OWNER, id);
  const kept = ids.filter((id) => state.sessions.get(id)!.conversations.size);
  assert.deepEqual(kept, ['s0', ...ids.slice(-7)]);
  assert.equal(openDormantConversation(state, OWNER, 's0'), viewed);
  // Conversations past the bound go as soon as their viewers leave.
  const leave = ids.map((id) => openDormantConversation(state, OWNER, id)!.listen(() => {}));
  const keptCount = () => ids.filter((id) => state.sessions.get(id)!.conversations.size).length;
  assert.equal(keptCount(), 12);
  for (const stop of leave) stop();
  assert.equal(keptCount(), 8);
  assert.equal(openDormantConversation(state, 'someone-else', 's1'), undefined);
  state.sessions.get('s1')!.info.workerManaged = true;
  assert.equal(openDormantConversation(state, OWNER, 's1'), undefined);
});

const LARGE = 10_000;
/** Compared as sent, without unset fields. */
const sent = (value: unknown) => JSON.parse(JSON.stringify(value));

/** A large settled session as an earlier host left it: `edit` changes its saved summary. */
function outdatedState(
  t: TestContext,
  edit: (summary: { window?: Record<string, unknown> }) => void,
  append = '',
) {
  const written = makeState();
  t.after(() => rmSync(written.root, { recursive: true, force: true }));
  const info = makeInfo('large', { state: 'closed', processStopped: true });
  const journal = writeJournal(written, info, LARGE, (sequence) => turnEvent('large', sequence));
  if (append) appendFileSync(journal, append);
  assert.ok(fs.statSync(journal).size > EAGER_SCAN_BYTES);
  loadPersistedSessions(written, () => {});
  const file = summaryPath(written, journal);
  const summary = JSON.parse(readFileSync(file, 'utf8'));
  const exact = summary.window;
  edit(summary);
  writeFileSync(file, JSON.stringify(summary), { mode: 0o600 });
  const state = makeState(written.root);
  loadPersistedSessions(state, () => {});
  return { state, file, exact, journal, record: state.sessions.get('large')! };
}

const withoutWindow = (summary: { window?: unknown }) => {
  delete summary.window;
};
/** The older format: no opening prompt, and usage of the session's last generation only. */
const olderWindow = (summary: { window?: Record<string, unknown> }) => {
  summary.window = {
    ...summary.window,
    version: 2,
    openingPrompt: undefined,
    analytics: { ...(summary.window!.analytics as object), totalTokens: 1 },
  };
};

for (const [name, edit] of [
  ['no window', withoutWindow],
  ['an older window', olderWindow],
] as const)
  test(`a large session with ${name} opens from its tail, then exactly`, async (t) => {
    const { state, file, exact, journal, record } = outdatedState(t, edit);
    const { size } = fs.statSync(journal);
    const read = countReads(t);
    const first = snapshotOf(openDormantConversation(state, OWNER, 'large'));
    readSession(state, OWNER, 'large', 0, 1);
    const page = readSession(state, OWNER, 'large', first.snapshot.historyBefore - 50, 50);
    assert.ok(read.bytes <= size / 2, `read ${read.bytes} bytes of ${size}`);
    assert.equal(page.events.at(-1)?.sequence, first.snapshot.historyBefore);
    assert.equal(first.snapshot.openingPrompt?.text, 'prompt of cmd-0');
    assert.equal(
      JSON.parse(readFileSync(file, 'utf8')).window?.version,
      name === 'no window' ? undefined : 2,
    );

    const updates: NativeConversationUpdate[] = [];
    const viewer = new NativeConversationSubscription(
      openDormantConversation(state, OWNER, 'large')!,
      undefined,
      (update) => updates.push(update),
    );
    viewer.start();
    read.bytes = 0;
    await windowUpgrades(state);
    assert.ok(read.bytes < size / 10, 'the full scan never reads synchronously');
    assert.deepEqual(updates, [{ kind: 'terminal', reason: 'resync-required' }]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).window, exact);

    const again = snapshotOf(openDormantConversation(state, OWNER, 'large'));
    assert.equal(state.dormant.has(record), true);
    assert.deepEqual(again.cursor, first.cursor);
    assert.deepEqual(sent(again.snapshot.analytics), exact.analytics);
    assert.deepEqual(again.snapshot.events, first.snapshot.events);
  });

test('viewers keep a conversation whose first window was exact', async (t) => {
  const { state } = outdatedState(t, (summary) => {
    summary.window = { ...summary.window, version: 2 };
  });
  const journal = openDormantConversation(state, OWNER, 'large')!;
  let expired = 0;
  t.after(
    journal.listen(
      () => {},
      () => expired++,
    ),
  );
  await windowUpgrades(state);
  assert.equal(expired, 0);
  assert.equal(openDormantConversation(state, OWNER, 'large'), journal);
});

test('recent turns of a large session without a window are exact at once', (t) => {
  const { state, exact } = outdatedState(t, withoutWindow);
  openDormantConversation(state, OWNER, 'large');
  const page = readSession(state, OWNER, 'large', 0, -3);
  assert.equal(page.totalTurns, LARGE / TURN);
  assert.equal(page.events[0]?.sequence, exact.starts.at(-3));
});

test('queued input found by the background scan makes the next open replay the session', async (t) => {
  const command = { commandId: 'q', generation: 'gen-1', text: 'later', queued: true };
  const queued = { ...command, state: 'pending', submitted: false, accepted: false };
  // Out of the tail's reach: an entry before 5 MB of others that hold no event.
  const quiet = `${JSON.stringify({ note: 'n'.repeat(1_000_000) })}\n`.repeat(5);
  const late = textEvent('large', LARGE + 1);
  const { state } = outdatedState(
    t,
    withoutWindow,
    `${JSON.stringify({ commands: [queued] })}\n${quiet}${JSON.stringify({ event: late })}\n`,
  );
  assert.ok(openDormantConversation(state, OWNER, 'large'));
  await windowUpgrades(state);
  assert.equal(openDormantConversation(state, OWNER, 'large'), undefined);
});

test('a session replayed during its background scan is left to its replay', async (t) => {
  const { state, record, file } = outdatedState(t, withoutWindow);
  const viewed = openDormantConversation(state, OWNER, 'large')!;
  let expired = 0;
  t.after(
    viewed.listen(
      () => {},
      () => expired++,
    ),
  );
  sessionRecord(state, OWNER, 'large');
  appendSessionEvent(state, record, { type: 'error', text: 'later' });
  await windowUpgrades(state);
  assert.equal(expired, 0);
  assert.equal(state.dormant.has(record), false);
  assert.equal(viewed.sequence, LARGE + 1);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).window.length, LARGE + 1);
});

test('a torn last line is left out of a large session opened from its tail', async (t) => {
  const { state, journal } = outdatedState(t, withoutWindow);
  appendFileSync(journal, '{"event":{"sequence":10');
  const { cursor } = snapshotOf(openDormantConversation(state, OWNER, 'large'));
  assert.equal(cursor.sequence, LARGE);
  await windowUpgrades(state);
  assert.equal(snapshotOf(openDormantConversation(state, OWNER, 'large')).cursor.sequence, LARGE);
});

test('a corrupt line found by the background scan fails the next read, not the host', async (t) => {
  const { state, journal } = outdatedState(t, withoutWindow);
  const lines = readFileSync(journal, 'utf8').split('\n');
  // Same length, far from both ends: only a full scan meets it.
  lines[LARGE / 2] = `x${lines[LARGE / 2]!.slice(1)}`;
  writeFileSync(journal, lines.join('\n'), { mode: 0o600 });
  assert.equal(readSession(state, OWNER, 'large', 0, 1).events.length, 1);
  await windowUpgrades(state);
  assert.throws(() => readSession(state, OWNER, 'large', 0, 1), SyntaxError);
});
