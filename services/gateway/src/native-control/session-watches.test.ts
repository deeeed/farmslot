import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { NATIVE_SESSION_WATCH_LIMITS, normalizeNativeSessionWatchCreate } from '@farmslot/protocol';

import { notifySessionViewers } from '../resources/native-session-viewer-notice.js';
import { notifyRunRemoved, observeRun } from '../runs/store/run-observers.js';

import type { SessionWatchPorts, WatchTarget } from './session-watch-ports.js';
import {
  settlePrSnapshot,
  type WatchPrSnapshot,
  type WatchRunSnapshot,
} from './session-watch-triggers.js';
import { SessionWatchEngine } from './session-watches.js';
import { sessionWatchesFileFor, SessionWatchStore } from './session-watches-store.js';

const root = mkdtempSync(path.join(tmpdir(), 'session-watches-'));
after(() => rmSync(root, { recursive: true, force: true }));
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

const SESSION = '11111111-2222-4333-8444-555555555555';
const OTHER_SESSION = '99999999-2222-4333-8444-555555555555';
const ALICE = 'principal-alice';
const BOB = 'principal-bob';
const T0 = Date.parse('2026-12-19T00:00:00.000Z');
const ADMIN = { principalId: ALICE, generation: 0 };
let dirSeq = 0;

interface Sent {
  owner: string;
  sessionId: string;
  commandId: string;
  text: string;
}

/** A real store on disk, a settable clock, and in-memory run/PR/session state. */
function harness() {
  const dir = path.join(root, `case-${dirSeq++}`);
  const file = path.join(dir, 'watches.json');
  const state = {
    now: T0,
    runs: new Map<string, WatchRunSnapshot>(),
    prs: new Map<string, WatchPrSnapshot>(),
    sent: [] as Sent[],
    published: [] as WatchTarget[],
    sendError: undefined as (Error & { code?: string }) | undefined,
    sendGate: undefined as Promise<void> | undefined,
    sending: undefined as (() => void) | undefined,
    readable: true,
    nowCalls: 0,
    onNow: undefined as ((calls: number) => void) | undefined,
    prGate: undefined as Promise<void> | undefined,
    runReads: 0,
    closed: new Set<string>(),
    runObservers: new Map<string, Set<(t: WatchRunSnapshot) => void>>(),
  };
  const ports: SessionWatchPorts = {
    now: () => {
      state.nowCalls += 1;
      state.onNow?.(state.nowCalls);
      return state.now;
    },
    publish: (target) => state.published.push(target),
    sendWake: async (owner, params) => {
      state.sending?.();
      await state.sendGate;
      if (state.sendError) throw state.sendError;
      state.sent.push({ owner, ...params });
      return { commandId: params.commandId, queued: true, submitted: false, state: 'pending' };
    },
    readRun: async (id) => {
      state.runReads += 1;
      return state.runs.get(id);
    },
    readPr: async (repo, n) => {
      await state.prGate;
      const pr = state.prs.get(`${repo}#${n}`);
      if (!pr) throw new Error(`PR ${repo}#${n} unreadable`);
      return pr;
    },
    canRead: () => state.readable,
    sessionClosed: (target) => state.closed.has(target.sessionId),
  };
  /** Same contract as runs/store/run-observers: each committed transition, in order. */
  const hooks = {
    observeRun: (runId: string, observer: (t: WatchRunSnapshot) => void) => {
      const set = state.runObservers.get(runId) ?? new Set();
      set.add(observer);
      state.runObservers.set(runId, set);
      return () => set.delete(observer);
    },
  };
  const transition = (runId: string, snapshot: WatchRunSnapshot) => {
    state.runs.set(runId, snapshot);
    for (const observer of state.runObservers.get(runId) ?? []) observer(snapshot);
  };
  const open = () => new SessionWatchEngine(new SessionWatchStore(file), ports, hooks);
  return { state, file, dir, open, transition, engine: open() };
}

function input(watch: unknown, extra: Record<string, unknown> = {}, nowMs = T0) {
  const parsed = normalizeNativeSessionWatchCreate({ sessionId: SESSION, watch, ...extra }, nowMs);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.value;
}
const onDisk = (file: string) => JSON.parse(readFileSync(file, 'utf8')).watches;

test('timer survives a restart and fires exactly once with a queued [watch:timer] wake', async () => {
  const h = harness();
  const { watch } = await h.engine.create(
    ALICE,
    input({ kind: 'timer', afterMs: 2_000 }, { label: 'check CI' }),
  );
  assert.deepEqual(
    onDisk(h.file).map((w: { id: string }) => w.id),
    [watch.id],
  );
  const restarted = h.open();
  assert.equal(restarted.list(ALICE, 'local', SESSION).length, 1);
  h.state.now += 1_999;
  await restarted.runDue();
  assert.equal(h.state.sent.length, 0, 'not due yet');
  h.state.now += 1;
  await Promise.all([restarted.runDue(), restarted.runDue(), restarted.runDue()]);
  await restarted.settled();
  assert.equal(h.state.sent.length, 1, 'concurrent and repeated due checks fire once');
  assert.equal(h.state.sent[0]!.commandId, `watch-${watch.id}-1`);
  assert.match(h.state.sent[0]!.text, /^\[watch:timer\] check CI: timer elapsed/u);
  assert.equal(restarted.list(ALICE, 'local', SESSION, true)[0]!.state, 'fired');
});

test('a wake persisted before a crash is redelivered with the same command id, never refired', async () => {
  const h = harness();
  const { watch } = await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  h.state.now += 1_000;
  h.state.sendError = Object.assign(new Error('node offline'), {
    code: 'NATIVE_SOURCE_UNAVAILABLE',
  });
  await h.engine.runDue();
  const persisted = onDisk(h.file)[0];
  assert.equal(persisted.state, 'fired', 'fired state is durable before delivery');
  assert.deepEqual(
    persisted.pendingWakes.map((w: { commandId: string }) => w.commandId),
    [`watch-${watch.id}-1`],
  );
  h.state.sendError = undefined;
  const restarted = h.open();
  await restarted.recover();
  assert.deepEqual(
    h.state.sent.map((s) => s.commandId),
    [`watch-${watch.id}-1`],
  );
  assert.equal(onDisk(h.file)[0].pendingWakes.length, 0);
});

test('principal fence: another owner cannot list or cancel, and duplicates dedupe', async () => {
  const h = harness();
  h.state.runs.set('run-1', { status: 'monitoring', archived: false });
  const first = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-1' }), ADMIN);
  const again = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-1' }), ADMIN);
  assert.equal(again.created, false);
  assert.equal(again.watch.id, first.watch.id);
  const keyed = await h.engine.create(
    ALICE,
    input({ kind: 'timer', afterMs: 60_000 }, { idempotencyKey: 'k1' }),
  );
  const keyedAgain = await h.engine.create(
    ALICE,
    input({ kind: 'timer', afterMs: 90_000 }, { idempotencyKey: 'k1' }),
  );
  assert.equal(keyedAgain.watch.id, keyed.watch.id);
  assert.deepEqual(h.engine.list(BOB, 'local', SESSION), []);
  await assert.rejects(
    h.engine.cancel(first.watch.id, () => BOB),
    (error: { code?: string }) => error.code === 'NOT_FOUND',
  );
  assert.equal((await h.engine.cancel(first.watch.id, () => ALICE)).state, 'cancelled');
  h.transition('run-1', { status: 'done', archived: false });
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0, 'a cancelled watch never wakes');
  assert.ok(
    h.state.published.every((target) => target.ownerPrincipalId === ALICE),
    'change notices name the owning principal, never a broadcast',
  );
});

test('every committed run transition is checked, so a passing intermediate state fires', async () => {
  const h = harness();
  h.state.runs.set('run-2', { status: 'monitoring', archived: false, title: 'Fix login' });
  await h.engine.create(
    ALICE,
    input({ kind: 'run', runId: 'run-2', states: ['reviewing'] }, { prompt: 'Review it.' }),
    ADMIN,
  );
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
  h.transition('run-2', { status: 'reviewing', archived: false, title: 'Fix login' });
  h.transition('run-2', { status: 'done', archived: false, title: 'Fix login' });
  await h.engine.settled();
  assert.equal(h.state.sent.length, 1);
  assert.match(h.state.sent[0]!.text, /^\[watch:run\] run run-2 reached reviewing \(Fix login\)/u);
  assert.match(h.state.sent[0]!.text, /Review it\.$/u);
});

test('a creator who lost read access gets no wake; the watch ends instead', async () => {
  const h = harness();
  h.state.runs.set('run-3', { status: 'monitoring', archived: false });
  await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-3' }), ADMIN);
  await h.engine.settled();
  h.state.readable = false;
  h.transition('run-3', { status: 'done', archived: false });
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
  const [ended] = h.engine.list(ALICE, 'local', SESSION, true);
  assert.deepEqual([ended!.state, ended!.lastReason], ['cancelled', 'creator lost read access']);
});

test('interval stops at maxTicks and the per-session active cap holds', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'interval', intervalMs: 30_000, maxTicks: 3 }));
  for (let tick = 0; tick < 6; tick += 1) {
    h.state.now += 30_000;
    await h.engine.runDue();
  }
  assert.deepEqual(
    h.state.sent.map((s) => s.text.split(' (watch')[0]),
    ['[watch:interval] tick 1/3', '[watch:interval] tick 2/3', '[watch:interval] tick 3/3'],
  );
  assert.equal(h.engine.list(ALICE, 'local', SESSION, true)[0]!.state, 'expired');
  const over = normalizeNativeSessionWatchCreate(
    {
      sessionId: SESSION,
      watch: {
        kind: 'interval',
        intervalMs: 30_000,
        maxTicks: NATIVE_SESSION_WATCH_LIMITS.maxTicks + 1,
      },
    },
    h.state.now,
  );
  assert.equal(over.ok, false);
  for (let i = 0; i < NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession; i += 1)
    await h.engine.create(
      ALICE,
      input({ kind: 'timer', afterMs: 60_000 + i * 1_000 }, {}, h.state.now),
    );
  await assert.rejects(
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 3_600_000 }, {}, h.state.now)),
    (error: { code?: string }) => error.code === 'NATIVE_SESSION_WATCH_LIMIT',
  );
});

test('overlapping due passes consume one interval deadline once', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'interval', intervalMs: 30_000, maxTicks: 5 }));
  let release!: () => void;
  h.state.sendGate = new Promise((resolve) => (release = resolve));
  h.state.now += 30_000;
  const passes = [h.engine.runDue(), h.engine.runDue()];
  await new Promise((resolve) => setImmediate(resolve));
  passes.push(h.engine.runDue());
  release();
  await Promise.all(passes);
  await h.engine.settled();
  assert.deepEqual(
    h.state.sent.map((s) => s.text.split(' (watch')[0]),
    ['[watch:interval] tick 1/5'],
  );
});

test('an undelivered interval tick is kept when the next tick fires; both arrive in order', async () => {
  const h = harness();
  const { watch } = await h.engine.create(
    ALICE,
    input({ kind: 'interval', intervalMs: 30_000, maxTicks: 5 }),
  );
  h.state.sendError = Object.assign(new Error('host restarting'), {
    code: 'NATIVE_SOURCE_UNAVAILABLE',
  });
  h.state.now += 30_000;
  await h.engine.runDue();
  h.state.now += 30_000;
  await h.engine.runDue();
  assert.deepEqual(
    onDisk(h.file)[0].pendingWakes.map((w: { commandId: string }) => w.commandId),
    [`watch-${watch.id}-1`, `watch-${watch.id}-2`],
  );
  h.state.sendError = undefined;
  await h.engine.recover();
  assert.deepEqual(
    h.state.sent.map((s) => s.commandId),
    [`watch-${watch.id}-1`, `watch-${watch.id}-2`],
  );
});

test('cancelling drops undelivered wakes, so a later retry never wakes the session', async () => {
  const h = harness();
  const { watch } = await h.engine.create(
    ALICE,
    input({ kind: 'interval', intervalMs: 30_000, maxTicks: 5 }),
  );
  h.state.sendError = Object.assign(new Error('host restarting'), {
    code: 'NATIVE_SOURCE_UNAVAILABLE',
  });
  h.state.now += 30_000;
  await h.engine.runDue();
  await h.engine.cancel(watch.id, () => ALICE);
  h.state.sendError = undefined;
  await h.engine.recover();
  assert.equal(h.state.sent.length, 0);
  assert.equal(onDisk(h.file)[0].pendingWakes, undefined);
});

test('a prune that lands while a wake is in flight is never undone by that delivery', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'interval', intervalMs: 30_000, maxTicks: 5 }));
  let release!: () => void;
  h.state.sendGate = new Promise((resolve) => (release = resolve));
  const inFlight = new Promise<void>((resolve) => (h.state.sending = resolve));
  h.state.now += 30_000;
  const firing = h.engine.runDue();
  await inFlight;
  const pruning = h.engine.pruneSession('local', SESSION, ALICE);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([firing, pruning]);
  await h.engine.settled();
  assert.deepEqual(h.engine.list(ALICE, 'local', SESSION, true), []);
  assert.deepEqual(onDisk(h.file), []);
});

test('closing a session prunes only that owner and session, also when closed before startup', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  await h.engine.create(ALICE, {
    ...input({ kind: 'timer', afterMs: 70_000 }),
    sessionId: OTHER_SESSION,
  });
  await h.engine.pruneSession('local', SESSION, ALICE);
  assert.deepEqual(h.engine.list(ALICE, 'local', SESSION, true), []);
  assert.equal(h.engine.list(ALICE, 'local', OTHER_SESSION).length, 1, 'other session kept');
  // OTHER_SESSION closed while the gateway was down: startup reconciles it.
  h.state.closed.add(OTHER_SESSION);
  const restarted = h.open();
  await restarted.recover();
  assert.deepEqual(restarted.list(ALICE, 'local', OTHER_SESSION, true), []);
  assert.deepEqual(onDisk(h.file), []);
});

test('a failed write rolls the watch back and leaves no unhandled rejection', async () => {
  const h = harness();
  const { watch } = await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  rmSync(h.dir, { recursive: true, force: true });
  writeFileSync(h.dir, 'not a directory');
  h.state.now += 1_000;
  await h.engine.runDue();
  await assert.rejects(
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 5_000 }, {}, h.state.now)),
  );
  const listed = h.engine.list(ALICE, 'local', SESSION, true);
  assert.deepEqual(
    listed.map((w) => [w.id, w.state, w.ticks]),
    [[watch.id, 'active', 0]],
    'the failed fire rolled back and the failed create left nothing',
  );
  assert.equal(h.state.sent.length, 0);
  rmSync(h.dir, { force: true });
  mkdirSync(h.dir);
  await h.engine.runDue();
  assert.equal(h.state.sent.length, 1, 'fires once the store is writable again');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test('PR watch: merged settles even when checks are unreadable; a gone session cancels', async () => {
  const merged = settlePrSnapshot(
    { status: 'fulfilled', value: { state: 'MERGED' } },
    { status: 'rejected', reason: new Error('no checks reported') },
  );
  assert.deepEqual(merged, { state: 'MERGED' });
  const h = harness();
  h.state.prs.set('o/r#8', merged);
  await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#8', on: ['merged'] }), ADMIN);
  await h.engine.settled();
  assert.match(h.state.sent[0]?.text ?? '', /^\[watch:pr\] PR o\/r#8 merged/u);

  h.state.prs.set('o/r#7', { state: 'OPEN', buckets: ['pass', 'pending'] });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#7' }), ADMIN);
  await h.engine.settled();
  await h.engine.sweep();
  assert.equal(h.state.sent.length, 1);
  h.state.prs.set('o/r#7', { state: 'OPEN', buckets: ['pass', 'fail'] });
  h.state.sendError = Object.assign(new Error('gone'), { code: 'NATIVE_SESSION_NOT_FOUND' });
  h.engine.onPrChanged('O/R', 7);
  await h.engine.settled();
  const ended = h.engine.list(ALICE, 'local', SESSION, true).find((w) => w.id === watch.id);
  assert.deepEqual([ended!.state, ended!.lastReason], ['cancelled', 'session is gone']);
});

test('a check already in flight when the watch is cancelled never wakes the session', async () => {
  const h = harness();
  h.state.prs.set('o/r#9', { state: 'OPEN', buckets: ['pending'] });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#9' }), ADMIN);
  await h.engine.settled();
  h.state.prs.set('o/r#9', { state: 'OPEN', buckets: ['pass'] });
  const checking = h.engine.sweep();
  await h.engine.cancel(watch.id, () => ALICE);
  await checking;
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
});

test('watch change notices reach only admitted viewers of that owner and session', () => {
  const heard: string[] = [];
  const viewer = (name: string, sessionId: string, owner = ALICE, closed = false) => ({
    closed,
    source: { nodeId: 'local', owner, sessionId },
    emit: (event: string) => {
      heard.push(`${name}:${event}`);
    },
  });
  const clients = new Map([
    [
      'c1',
      new Map([
        ['a', viewer('mine', SESSION)],
        ['b', viewer('other-session', OTHER_SESSION)],
      ]),
    ],
    [
      'c2',
      new Map([
        ['c', viewer('other-owner', SESSION, BOB)],
        ['d', viewer('closed', SESSION, ALICE, true)],
      ]),
    ],
  ]);
  notifySessionViewers(
    clients,
    { nodeId: 'local', owner: ALICE, sessionId: SESSION },
    'native.session.watches.changed',
  );
  assert.deepEqual(heard, ['mine:native.session.watches.changed']);
});

test('run observers are indexed by run id and see the archive transition', async () => {
  const seen: string[] = [];
  const stop = observeRun('run-a', (t) => seen.push(`${t.status}:${t.archived}`));
  notifyRunRemoved('run-b');
  notifyRunRemoved('run-a');
  await new Promise((resolve) => setImmediate(resolve));
  stop();
  notifyRunRemoved('run-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['archived:true']);
});

test('the watch file lives under the gateway home even when native state is redirected', () => {
  const home = path.join(root, 'farm-home');
  const file = sessionWatchesFileFor({
    FARMSLOT_HOME: home,
    FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'elsewhere'),
  });
  assert.equal(file, path.join(home, 'state', 'native-session-watches.json'));
});

const offline = () =>
  Object.assign(new Error('host restarting'), { code: 'NATIVE_SOURCE_UNAVAILABLE' });

test('M1: lost access stops redelivery and evaluation, and drops the pending wake', async () => {
  const h = harness();
  h.state.runs.set('run-r', { status: 'monitoring', archived: false });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-r' }), ADMIN);
  await h.engine.settled();
  h.state.sendError = offline();
  h.transition('run-r', { status: 'done', archived: false });
  await h.engine.settled();
  assert.equal(onDisk(h.file)[0].pendingWakes.length, 1, 'fired while allowed, delivery pending');
  h.state.sendError = undefined;
  h.state.readable = false;
  await h.open().recover();
  assert.equal(h.state.sent.length, 0, 'redelivery rechecks access');
  const [ended] = onDisk(h.file);
  assert.deepEqual([ended.id, ended.state, ended.pendingWakes], [watch.id, 'cancelled', undefined]);

  const g = harness();
  g.state.runs.set('run-s', { status: 'monitoring', archived: false });
  await g.engine.create(ALICE, input({ kind: 'run', runId: 'run-s' }), ADMIN);
  await g.engine.settled();
  const reads = g.state.runReads;
  g.state.readable = false;
  await g.engine.sweep();
  assert.equal(g.state.runReads, reads, 'no read of a run the creator may no longer see');
  assert.equal(g.engine.list(ALICE, 'local', SESSION, true)[0]!.state, 'cancelled');
});

test('M2: cancelling an expired watch with an undelivered wake drops it', async () => {
  const h = harness();
  const { watch } = await h.engine.create(
    ALICE,
    input({ kind: 'interval', intervalMs: 30_000, maxTicks: 1 }),
  );
  h.state.sendError = offline();
  h.state.now += 30_000;
  await h.engine.runDue();
  assert.equal(h.engine.list(ALICE, 'local', SESSION, true)[0]!.state, 'expired');
  const cancelled = await h.engine.cancel(watch.id, () => ALICE);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(onDisk(h.file)[0].pendingWakes, undefined, 'dropped durably before reporting');
  h.state.sendError = undefined;
  await h.engine.recover();
  assert.equal(h.state.sent.length, 0);
});

test('M3: a failed write never rides along in a concurrent successful one', async () => {
  const h = harness();
  const { watch } = await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  const stored = h.engine.store.get(watch.id)!;
  const poisoned = { ...stored, id: 'w_poisoned' };
  Object.defineProperty(poisoned, 'label', {
    enumerable: true,
    get() {
      throw new Error('unserializable');
    },
  });
  const good = { ...stored, id: 'w_good', label: 'good' };
  const results = await Promise.allSettled([
    h.engine.store.commit(poisoned.id, poisoned),
    h.engine.store.commit(good.id, good),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['rejected', 'fulfilled'],
  );
  assert.deepEqual(
    onDisk(h.file)
      .map((w: { id: string }) => w.id)
      .sort(),
    [watch.id, 'w_good'],
  );
  assert.equal(h.engine.store.get('w_poisoned'), undefined, 'rolled back in memory too');
});

test('M4: one unreadable PR keeps its watch armed and the sweep reaches the others', async () => {
  const h = harness();
  h.state.prs.set('o/r#1', { state: 'OPEN', buckets: ['pending'] });
  h.state.prs.set('o/r#2', { state: 'OPEN', buckets: ['pending'] });
  const first = await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#1' }), ADMIN);
  await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#2' }), ADMIN);
  await h.engine.settled();
  h.state.prs.delete('o/r#1');
  h.state.prs.set('o/r#2', { state: 'MERGED' });
  await h.engine.sweep();
  await h.engine.settled();
  assert.deepEqual(
    h.state.sent.map((s) => s.text.split(' (watch')[0]),
    ['[watch:pr] PR o/r#2 merged'],
  );
  const armed = h.engine.list(ALICE, 'local', SESSION).map((w) => w.id);
  assert.deepEqual(armed, [first.watch.id]);
});

test('M5: a failed startup prune keeps other timers running and the closed session silent', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  await h.engine.create(ALICE, {
    ...input({ kind: 'timer', afterMs: 1_000 }),
    sessionId: OTHER_SESSION,
  });
  h.state.closed.add(SESSION);
  h.state.now += 1_000;
  const restarted = h.open();
  rmSync(h.dir, { recursive: true, force: true });
  writeFileSync(h.dir, 'not a directory');
  await restarted.recover();
  rmSync(h.dir, { force: true });
  mkdirSync(h.dir);
  await restarted.runDue();
  await restarted.settled();
  assert.deepEqual(
    h.state.sent.map((s) => s.sessionId),
    [OTHER_SESSION],
    'the unaffected timer fires; the closed session gets nothing',
  );
  await restarted.reconcileClosed();
  assert.deepEqual(restarted.list(ALICE, 'local', SESSION, true), []);
});

test('M6: work queued before stop() never sends or writes afterwards', async () => {
  const h = harness();
  h.state.runs.set('run-q', { status: 'monitoring', archived: false });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-q' }), ADMIN);
  await h.engine.settled();
  const before = readFileSync(h.file, 'utf8');
  h.transition('run-q', { status: 'done', archived: false });
  h.engine.stop();
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
  assert.equal(readFileSync(h.file, 'utf8'), before, 'the stopped engine wrote nothing');
  assert.equal(h.engine.list(ALICE, 'local', SESSION)[0]!.id, watch.id);
  assert.deepEqual(unhandled, []);
});

test('N1: concurrent creates cannot pass dedup or the active cap twice', async () => {
  const h = harness();
  const keyed = await Promise.all([
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }, { idempotencyKey: 'same' })),
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 90_000 }, { idempotencyKey: 'same' })),
  ]);
  assert.deepEqual(
    keyed.map((r) => r.created),
    [true, false],
  );
  assert.equal(keyed[0].watch.id, keyed[1].watch.id);
  const room = NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession - 2;
  for (let i = 0; i < room; i += 1)
    await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 100_000 + i * 1_000 }));
  const racing = await Promise.allSettled([
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 500_000 })),
    h.engine.create(ALICE, input({ kind: 'timer', afterMs: 600_000 })),
  ]);
  assert.deepEqual(
    racing.map((r) => r.status),
    ['fulfilled', 'rejected'],
  );
  assert.equal(
    h.engine.list(ALICE, 'local', SESSION).length,
    NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession,
  );
});

test('N2: a create queued behind a write cannot land after its session closed', async () => {
  const h = harness();
  const creating = h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  h.state.closed.add(SESSION);
  await h.engine.pruneSession('local', SESSION, ALICE);
  await assert.rejects(creating, /Session is closed/u);
  assert.deepEqual(h.engine.list(ALICE, 'local', SESSION, true), []);
});

test('N3: a session whose prune keeps failing never spins the due timer', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  h.state.closed.add(SESSION);
  h.state.now += 5_000;
  const started = h.open();
  rmSync(h.dir, { recursive: true, force: true });
  writeFileSync(h.dir, 'not a directory');
  started.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const calls = h.state.nowCalls;
  await new Promise((resolve) => setTimeout(resolve, 100));
  started.stop();
  assert.ok(
    h.state.nowCalls - calls < 5,
    `idle while the prune waits (${h.state.nowCalls - calls})`,
  );
  assert.equal(h.state.sent.length, 0);
  rmSync(h.dir, { force: true });
  mkdirSync(h.dir);
});

test('N4: a failed revocation write during recovery still lets due timers fire', async () => {
  const h = harness();
  h.state.runs.set('run-v', { status: 'monitoring', archived: false });
  await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-v' }), ADMIN);
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  await h.engine.settled();
  h.state.sendError = offline();
  h.transition('run-v', { status: 'done', archived: false });
  await h.engine.settled();
  h.state.sendError = undefined;
  h.state.readable = false;
  h.state.now += 1_000;
  const restarted = h.open();
  // The store is unwritable while recovery revokes; it heals before the due pass reads the clock.
  rmSync(h.dir, { recursive: true, force: true });
  writeFileSync(h.dir, 'not a directory');
  const armed = h.state.nowCalls;
  h.state.onNow = (calls) => {
    if (calls !== armed + 2) return;
    rmSync(h.dir, { force: true });
    mkdirSync(h.dir);
  };
  await restarted.recover();
  assert.deepEqual(
    h.state.sent.map((s) => s.text.split(':')[0]),
    ['[watch'],
    'the unrelated timer fired',
  );
  assert.match(h.state.sent[0]!.text, /^\[watch:timer\]/u);
  h.state.onNow = undefined;
});

test('M6: stop() ends a running sweep and refuses a write already queued behind the lock', async () => {
  const h = harness();
  h.state.prs.set('o/r#3', { state: 'OPEN', buckets: ['pending'] });
  h.state.prs.set('o/r#4', { state: 'OPEN', buckets: ['pending'] });
  await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#3' }), ADMIN);
  await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#4' }), ADMIN);
  const timer = await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  await h.engine.settled();
  h.state.prs.set('o/r#4', { state: 'MERGED' });
  let release!: () => void;
  h.state.prGate = new Promise((resolve) => (release = resolve));
  const sweeping = h.engine.sweep();
  const busy = h.engine.store.commit('w_busy', undefined);
  const cancelling = h.engine.cancel(timer.watch.id, () => ALICE);
  await new Promise((resolve) => setImmediate(resolve));
  h.engine.stop();
  release();
  await Promise.allSettled([sweeping, busy, cancelling]);
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0, 'the stopped sweep fired nothing');
  await assert.rejects(cancelling, /stopped/u);
  const onFile = onDisk(h.file).find((w: { id: string }) => w.id === timer.watch.id);
  assert.equal(onFile.state, 'active', 'the queued cancel never reached the file');
});

test('M6: a live close prune refused after stop() never restarts reconciliation', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  await h.engine.create(ALICE, {
    ...input({ kind: 'timer', afterMs: 70_000 }),
    sessionId: OTHER_SESSION,
  });
  h.state.closed.add(SESSION);
  h.state.closed.add(OTHER_SESSION);
  const before = readFileSync(h.file, 'utf8');
  const busy = h.engine.store.commit('w_busy', undefined);
  h.engine.sessionClosed('local', SESSION, ALICE);
  await new Promise((resolve) => setImmediate(resolve));
  h.engine.stop();
  await busy;
  await h.engine.settled();
  assert.equal(readFileSync(h.file, 'utf8'), before, 'the stopped engine pruned nothing');
  assert.equal(h.engine.list(ALICE, 'local', OTHER_SESSION).length, 1);
  assert.deepEqual(unhandled, []);
});
