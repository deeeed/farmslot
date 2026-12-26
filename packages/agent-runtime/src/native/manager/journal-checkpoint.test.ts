import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';

import { openDormantConversation } from './dormant-conversation.js';
import { appendSessionEvent } from './events.js';
import {
  archiveSessions,
  loadPersistedSessions,
  scanSettledJournalSummary,
  sessionRecord,
  summaryPath,
} from './journal.js';
import {
  CHECKPOINT_BYTES,
  checkpointPath,
  foldJournal,
  JournalFold,
  saveFold,
} from './journal-checkpoint.js';
import { largeCommandCatalog, largeJournalEvent } from './large-journal.test-support.js';
import { readSession } from './session-control.js';
import {
  makeInfo,
  makeState,
  OWNER,
  textEvent,
  writeJournal,
} from './session-state.test-support.js';
import { reserveSessionRecord } from './startup-record.js';
import type { JournalEntry, ManagerState } from './types.js';

const SETTLED = { state: 'closed', processStopped: true } as const;
/** About 20 MiB: more than two checkpoints. */
const LARGE = 6_000;

function stateFor(t: TestContext): ManagerState {
  // `liveUsage.observedAt` is the time of the scan.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-17T00:00:00Z') });
  // The archive is a sibling of the root.
  const home = mkdtempSync(join(tmpdir(), 'journal-checkpoint-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'sessions');
  mkdirSync(root, { mode: 0o700 });
  return makeState(root);
}

function largeJournal(state: ManagerState, id: string, extra: Partial<NativeSessionInfo> = {}) {
  const info = makeInfo(id, { ...SETTLED, availableCommands: largeCommandCatalog, ...extra });
  return { info, path: writeJournal(state, info, LARGE, (seq) => largeJournalEvent(id, seq)) };
}

/** What the scan saves, as the next host reads it. */
function scanned(state: ManagerState, path: string): unknown {
  rmSync(summaryPath(state, path), { force: true });
  assert.equal(scanSettledJournalSummary(state, path).status, 'settled');
  return JSON.parse(readFileSync(summaryPath(state, path), 'utf8'));
}

/** The same without any checkpoint to resume from. */
function fullScan(state: ManagerState, path: string): unknown {
  rmSync(checkpointPath(state, path), { force: true });
  return scanned(state, path);
}

/** Bytes `run` reads through `readSync`, as the journal readers do. */
function bytesRead(run: () => void): number {
  const original = fs.readSync;
  let read = 0;
  fs.readSync = ((...args: Parameters<typeof original>) => {
    const count = original(...args);
    read += count;
    return count;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
  }
  return read;
}

/** Everything a scan carries from one entry to the next, with multi-byte text throughout. */
function variedEntries(info: NativeSessionInfo): JournalEntry[] {
  const { id } = info;
  const entries: JournalEntry[] = [
    { info: { ...info, state: 'running', processStopped: false }, context: { a: 'é' } },
  ];
  let sequence = 0;
  const event = (fields: Partial<NativeSessionEvent>) =>
    ({ ...textEvent(id, ++sequence, '漢字 🚜'), ...fields }) as NativeSessionEvent;
  const receipt = (commandId: string, extra = {}) => ({
    commandId,
    generation: info.generation,
    text: `héllo ${commandId}`,
    state: 'completed' as const,
    submitted: true,
    accepted: true,
    ...extra,
  });
  entries.push({ event: event({ type: 'tool.started', nativeId: 'early', text: undefined }) });
  const queued = { state: 'pending', submitted: false, queued: true };
  // A steer that was refused puts its message back behind a later one.
  entries.push({ commands: [receipt('waiting', queued), receipt('later', queued)] });
  entries.push({ commands: [receipt('waiting', { ...queued, queued: false })] });
  entries.push({ commands: [receipt('waiting', queued)] });
  for (let turn = 0; turn < 110; turn++) {
    const commandId = `c${turn}`;
    entries.push({
      commands: [receipt(commandId, { state: 'pending' })],
      event: event({ type: 'command.submitted', commandId, text: `prompt ${turn} ✓` }),
    });
    entries.push({ event: event({ type: 'turn.started', commandId, turnId: `t${turn}` }) });
    entries.push({ event: event({ commandId }) });
    if (turn % 20 === 5) {
      const steer = `s${turn}`;
      const data = turn % 40 === 5 ? { directSteer: true } : undefined;
      entries.push({
        commands: [receipt(steer, { steered: true })],
        event: event({ type: 'command.submitted', commandId: steer, data }),
      });
      entries.push({ event: event({ type: 'command.accepted', commandId: steer }) });
    }
    if (turn === 30) {
      const asked = event({ type: 'approval.requested', request: { id: 'r', title: '?' } });
      entries.push({ pending: [asked], event: asked });
      entries.push({ pending: [] });
    }
    if (turn === 40) entries.push({ info: { ...info, state: 'idle' } });
    entries.push({
      event: event({
        type: 'turn.usage',
        commandId,
        usage: { inputTokens: 100 + turn, outputTokens: 7, costUsd: 0.1 },
      }),
    });
    entries.push({
      commands: [receipt(commandId)],
      event: event({ type: 'turn.completed', commandId, status: 'completed' }),
    });
  }
  const { availableCommands: _same, ...rest } = info;
  entries.push({ info: rest as NativeSessionInfo, sameAvailableCommands: true });
  return entries;
}

for (const worker of [false, true])
  test(`a ${worker ? 'worker' : 'standalone'} scan resumed after any line equals a full scan`, (t) => {
    const state = stateFor(t);
    const info = makeInfo('varied', {
      ...SETTLED,
      availableCommands: largeCommandCatalog!.slice(0, 2),
      ...(worker ? { workerManaged: true, workerLeaseId: 'lease' } : {}),
    });
    const lines = variedEntries(info).map((entry) => `${JSON.stringify(entry)}\n`);
    const path = join(state.root, 'varied.journal');
    writeFileSync(path, lines.join(''), { mode: 0o600 });
    const expected = fullScan(state, path);
    assert.equal(existsSync(checkpointPath(state, path)), false, 'too short to save one');
    // Every line of the first turns, then a sample of the repeated turns.
    for (let cut = 1; cut <= lines.length; cut += cut < 45 ? 1 : 13) {
      writeFileSync(path, lines.slice(0, cut).join(''));
      const fold = new JournalFold();
      foldJournal(path, fold);
      saveFold(state, path, fold, -CHECKPOINT_BYTES);
      appendFileSync(path, lines.slice(cut).join(''));
      assert.deepEqual(scanned(state, path), expected, `resumed after line ${cut}`);
    }
  });

test('a receipt that later marks an indexed prompt as steered re-indexes the whole journal', (t) => {
  const state = stateFor(t);
  const info = makeInfo('steer', SETTLED);
  const command = { commandId: 'b', generation: 'gen-1', text: '', state: 'completed' as const };
  const at = (sequence: number, fields: Partial<NativeSessionEvent>) => ({
    event: { ...textEvent('steer', sequence), ...fields },
  });
  const lines = [
    { info, context: {} },
    at(1, { type: 'command.submitted', commandId: 'a' }),
    at(2, { type: 'command.submitted', commandId: 'b' }),
    at(3, { commandId: 'a' }),
    { commands: [{ ...command, submitted: true, accepted: true, steered: true }] },
    at(4, { type: 'turn.completed', commandId: 'a' }),
  ].map((entry) => `${JSON.stringify(entry)}\n`);
  const path = join(state.root, 'steer.journal');
  writeFileSync(path, lines.join(''), { mode: 0o600 });
  const expected = fullScan(state, path);
  assert.deepEqual((expected as { window: { starts: number[] } }).window.starts, [1]);
  writeFileSync(path, lines.slice(0, 4).join(''));
  const fold = new JournalFold();
  foldJournal(path, fold);
  assert.deepEqual(fold.index.starts, [1, 2]);
  saveFold(state, path, fold, -CHECKPOINT_BYTES);
  appendFileSync(path, lines.slice(4).join(''));
  assert.deepEqual(scanned(state, path), expected);
});

test('a missing or outdated summary of a long journal reads only what follows the checkpoint', (t) => {
  const state = stateFor(t);
  const { info, path } = largeJournal(state, 'large');
  assert.ok(statSync(path).size > 2 * CHECKPOINT_BYTES);
  const expected = fullScan(state, path);
  assert.ok(existsSync(checkpointPath(state, path)));
  let resumed: unknown;
  assert.ok(bytesRead(() => (resumed = scanned(state, path))) < 1e6);
  assert.deepEqual(resumed, expected);

  // The supervisor's stop record outdates the summary; a torn write after it is dropped.
  const { availableCommands: _same, ...rest } = info;
  appendFileSync(path, `${JSON.stringify({ info: rest, sameAvailableCommands: true })}\n{"event`);
  const next = makeState(state.root);
  assert.ok(bytesRead(() => loadPersistedSessions(next, () => {})) < 1e6);
  assert.ok(readFileSync(path, 'utf8').endsWith('}\n'));
  const conversation = (from: ManagerState) => {
    const reset = openDormantConversation(from, OWNER, 'large')!.resume();
    assert.equal(reset.kind, 'reset');
    const page = readSession(from, OWNER, 'large', 0, -1);
    // As sent: a restored field that was undefined is absent.
    return JSON.parse(JSON.stringify({ page, reset })) as {
      page: typeof page;
      reset: typeof reset;
    };
  };
  const fast = conversation(next);
  assert.equal(fast.page.cursor, LARGE);
  assert.equal(fast.page.totalTurns, LARGE / 60);
  rmSync(checkpointPath(state, path));
  rmSync(summaryPath(state, path));
  const slow = makeState(state.root);
  assert.ok(bytesRead(() => loadPersistedSessions(slow, () => {})) > statSync(path).size);
  assert.deepEqual(conversation(slow), fast);

  // Another principal is refused before anything of the session is read.
  rmSync(summaryPath(state, path));
  const read = bytesRead(() => {
    for (const run of [
      () => readSession(next, 'someone-else', 'large', 0, -1),
      () => sessionRecord(next, 'someone-else', 'large'),
    ])
      assert.throws(run, { message: 'Native session not found for this principal' });
    assert.equal(openDormantConversation(next, 'someone-else', 'large'), undefined);
  });
  assert.equal(read, 0);
});

test('a checkpoint that does not match its journal is ignored', (t) => {
  const state = stateFor(t);
  const { info, path } = largeJournal(state, 'large');
  fullScan(state, path);
  const file = checkpointPath(state, path);
  const saved = readFileSync(file, 'utf8');
  const journal = readFileSync(path, 'utf8');
  const sealed = (change: object, version = JSON.parse(saved).version) => {
    const { state: kept } = JSON.parse(saved);
    const analytics = { ...kept.analytics, totalUserMessages: 1e6 };
    const next = { ...kept, analytics, ...change };
    const checksum = createHash('sha256').update(JSON.stringify(next)).digest('base64url');
    return { version, checksum, state: next };
  };
  const wrong = sealed({});
  const users = () =>
    (scanned(state, path) as { window: { analytics: { totalUserMessages: number } } }).window
      .analytics.totalUserMessages;
  const use = (content: object | string) =>
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  use(wrong);
  assert.equal(users(), 1e6, 'a valid checkpoint is what the scan resumes from');

  use(saved.slice(0, 1000));
  assert.equal(users(), LARGE / 60, 'torn');
  for (const content of ['null', '{}', JSON.stringify({ version: wrong.version, state: {} })]) {
    use(content);
    assert.equal(users(), LARGE / 60, content);
  }
  use({ ...wrong, checksum: JSON.parse(saved).checksum });
  assert.equal(users(), LARGE / 60, 'altered');
  use(wrong);
  chmodSync(file, 0o644);
  assert.equal(users(), LARGE / 60, 'readable by others');
  chmodSync(file, 0o600);
  use(sealed({}, 'older'));
  assert.equal(users(), LARGE / 60, 'another version');
  use(sealed({ info: { ...info, ownerPrincipalId: 'someone-else' } }));
  assert.equal(users(), LARGE / 60, 'another owner than the journal names');
  use(wrong);
  writeFileSync(`${path}.copy`, journal, { mode: 0o600 });
  renameSync(`${path}.copy`, path);
  assert.equal(users(), LARGE / 60, 'another file in its place');
  const { ino } = statSync(path);
  const same = sealed({ ino });
  use(same);
  assert.equal(users(), 1e6);
  // Cut back mid-way, then grown past the checkpoint again with other events.
  truncateSync(path, journal.indexOf('\n', journal.length / 2) + 1);
  const kept = readFileSync(path, 'utf8').split('\n').length - 2;
  assert.equal(users(), Math.ceil(kept / 60), 'shorter than the checkpoint');
  use(same);
  for (let sequence = kept + 1; sequence <= LARGE + 60; sequence++)
    appendFileSync(path, `${JSON.stringify({ event: textEvent('large', sequence, PAD) })}\n`);
  assert.ok(statSync(path).size > same.state.offset);
  assert.equal(users(), Math.ceil(kept / 60), 'other bytes than were folded');
});
const PAD = 'x'.repeat(4_000);

test('a running session keeps a checkpoint near its end for the host that follows', (t) => {
  const state = stateFor(t);
  const id = 'live';
  const record = reserveSessionRecord(state, makeInfo(id), {}, []);
  const path = join(state.root, `${id}.journal`);
  const text = '漢'.repeat(30_000);
  while (statSync(path).size < 1.3 * CHECKPOINT_BYTES)
    appendSessionEvent(state, record, { type: 'thinking.delta', text });
  const { offset } = JSON.parse(readFileSync(checkpointPath(state, path), 'utf8')).state;
  assert.ok(offset >= CHECKPOINT_BYTES);
  appendFileSync(path, `${JSON.stringify({ info: { ...record.info, ...SETTLED } })}\n`);
  let resumed: unknown;
  const read = bytesRead(() => (resumed = scanned(state, path)));
  assert.ok(read < statSync(path).size / 2, `${read} bytes read`);
  assert.deepEqual(resumed, fullScan(state, path));
});

test('a checkpoint that cannot be written does not fail the entry it follows', (t) => {
  const state = stateFor(t);
  writeFileSync(join(state.root, 'scans'), 'in the way');
  const record = reserveSessionRecord(state, makeInfo('live'), {}, []);
  const path = join(state.root, 'live.journal');
  const filler = JSON.stringify({ event: textEvent('live', 1, 'x'.repeat(CHECKPOINT_BYTES)) });
  appendFileSync(path, `${filler}\n`);
  appendSessionEvent(state, record, { type: 'text.delta', text: 'kept' });
  assert.ok(readFileSync(path, 'utf8').trimEnd().split('\n').at(-1)!.includes('kept'));
  assert.equal(readFileSync(join(state.root, 'scans'), 'utf8'), 'in the way');
});

test('cleanup does not follow a linked directory', (t) => {
  const state = stateFor(t);
  const other = join(state.root, '..', 'other');
  mkdirSync(other);
  for (const name of ['kept', 'small']) writeFileSync(join(other, `${name}.json`), '{}');
  writeJournal(state, makeInfo('small', SETTLED), 1);
  symlinkSync(other, join(state.root, 'scans'));
  loadPersistedSessions(state, () => {});
  assert.equal(archiveSessions(state, OWNER, ['small'])[0]?.outcome, 'archived');
  for (const name of ['kept', 'small']) assert.ok(existsSync(join(other, `${name}.json`)), name);
});

test('a checkpoint goes with its journal', (t) => {
  const state = stateFor(t);
  const { path } = largeJournal(state, 'large');
  loadPersistedSessions(state, () => {});
  assert.ok(existsSync(checkpointPath(state, path)));
  writeFileSync(checkpointPath(state, 'gone.journal'), '{}', { mode: 0o600 });
  loadPersistedSessions(makeState(state.root), () => {});
  assert.equal(existsSync(checkpointPath(state, 'gone.journal')), false);
  assert.equal(archiveSessions(state, OWNER, ['large'])[0]?.outcome, 'archived');
  assert.equal(existsSync(checkpointPath(state, path)), false);
});
