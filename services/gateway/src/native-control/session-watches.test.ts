import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionWatchesChangedPayload,
  normalizeNativeSessionWatchCreate,
} from '@farmslot/protocol';

import type { WatchPrSnapshot, WatchRunSnapshot } from './session-watch-triggers.js';
import { SessionWatchEngine, type SessionWatchPorts } from './session-watches.js';
import { SessionWatchStore } from './session-watches-store.js';

const root = mkdtempSync(path.join(tmpdir(), 'session-watches-'));
after(() => rmSync(root, { recursive: true, force: true }));

const SESSION = '11111111-2222-4333-8444-555555555555';
const OTHER_SESSION = '99999999-2222-4333-8444-555555555555';
const ALICE = 'principal-alice';
const BOB = 'principal-bob';
let fileSeq = 0;

interface Sent {
  owner: string;
  sessionId: string;
  commandId: string;
  text: string;
}

/** A real store on disk, a settable clock, and in-memory run/PR/session state. */
function harness(file = path.join(root, `watches-${fileSeq++}.json`)) {
  const state = {
    now: Date.parse('2026-12-19T00:00:00.000Z'),
    runs: new Map<string, WatchRunSnapshot>(),
    prs: new Map<string, WatchPrSnapshot>(),
    sent: [] as Sent[],
    published: [] as NativeSessionWatchesChangedPayload[],
    sendError: undefined as (Error & { code?: string }) | undefined,
    runGate: undefined as Promise<void> | undefined,
  };
  const ports: SessionWatchPorts = {
    now: () => state.now,
    publish: (payload) => state.published.push(payload),
    sendWake: async (owner, params) => {
      if (state.sendError) throw state.sendError;
      state.sent.push({ owner, ...params });
      return { commandId: params.commandId, queued: true, submitted: false, state: 'pending' };
    },
    readRun: async (id) => {
      await state.runGate;
      return state.runs.get(id);
    },
    readPr: async (repo, n) => state.prs.get(`${repo}#${n}`),
  };
  const open = () => new SessionWatchEngine(new SessionWatchStore(file), ports);
  return { state, file, open, engine: open() };
}

function input(
  watch: unknown,
  extra: Record<string, unknown> = {},
  nowMs = Date.parse('2026-12-19T00:00:00.000Z'),
) {
  const parsed = normalizeNativeSessionWatchCreate({ sessionId: SESSION, watch, ...extra }, nowMs);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.value;
}

test('timer survives a restart and fires exactly once with a queued [watch:timer] wake', async () => {
  const h = harness();
  const { watch } = await h.engine.create(
    ALICE,
    input({ kind: 'timer', afterMs: 2_000 }, { label: 'check CI' }),
  );
  assert.equal(watch.state, 'active');
  assert.deepEqual(
    JSON.parse(readFileSync(h.file, 'utf8')).watches.map((w: { id: string }) => w.id),
    [watch.id],
  );

  // Restart: a fresh store and engine read the same file.
  const restarted = h.open();
  assert.equal(restarted.list(ALICE, 'local', SESSION).length, 1);
  h.state.now += 1_999;
  await restarted.runDue();
  assert.equal(h.state.sent.length, 0, 'not due yet');
  h.state.now += 1;
  await Promise.all([restarted.runDue(), restarted.runDue()]);
  await restarted.runDue();
  assert.equal(h.state.sent.length, 1, 'concurrent and repeated due checks fire once');
  assert.equal(h.state.sent[0]!.commandId, `watch-${watch.id}-1`);
  assert.match(h.state.sent[0]!.text, /^\[watch:timer\] check CI: timer elapsed/u);
  const [ended] = restarted.list(ALICE, 'local', SESSION, true);
  assert.equal(ended!.state, 'fired');
  assert.equal(restarted.list(ALICE, 'local', SESSION).length, 0);
});

test('a wake persisted before a crash is redelivered with the same command id, never refired', async () => {
  const h = harness();
  const { watch } = await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 1_000 }));
  h.state.now += 1_000;
  h.state.sendError = Object.assign(new Error('node offline'), {
    code: 'NATIVE_SOURCE_UNAVAILABLE',
  });
  await h.engine.runDue();
  h.engine.stop();
  const persisted = JSON.parse(readFileSync(h.file, 'utf8')).watches[0];
  assert.equal(persisted.state, 'fired', 'fired state is durable before delivery');
  assert.equal(persisted.pendingWake.commandId, `watch-${watch.id}-1`);

  h.state.sendError = undefined;
  const restarted = h.open();
  await restarted.recover();
  await restarted.runDue();
  assert.deepEqual(
    h.state.sent.map((s) => s.commandId),
    [`watch-${watch.id}-1`],
  );
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).watches[0].pendingWake, undefined);
});

test('principal fence: another owner cannot list or cancel, and duplicates dedupe', async () => {
  const h = harness();
  h.state.runs.set('run-1', { status: 'monitoring', archived: false });
  const first = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-1' }));
  const again = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-1' }));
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
  const cancelled = await h.engine.cancel(first.watch.id, () => ALICE);
  assert.equal(cancelled.state, 'cancelled');
  h.state.runs.set('run-1', { status: 'done', archived: false });
  h.engine.onRunChanged('run-1');
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0, 'a cancelled watch never wakes');
});

test('run watch fires once on the terminal transition, not before', async () => {
  const h = harness();
  h.state.runs.set('run-2', { status: 'monitoring', archived: false, title: 'Fix login' });
  await h.engine.create(
    ALICE,
    input({ kind: 'run', runId: 'run-2' }, { prompt: 'Review the result.' }),
  );
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
  h.state.runs.set('run-2', { status: 'done', archived: false, title: 'Fix login' });
  h.engine.onRunChanged('run-2');
  h.engine.onRunChanged('run-2');
  await h.engine.settled();
  assert.equal(h.state.sent.length, 1);
  assert.match(h.state.sent[0]!.text, /^\[watch:run\] run run-2 reached done \(Fix login\)/u);
  assert.match(h.state.sent[0]!.text, /Review the result\.$/u);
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

test('closing a session prunes only that owner and session, durably', async () => {
  const h = harness();
  await h.engine.create(ALICE, input({ kind: 'timer', afterMs: 60_000 }));
  await h.engine.create(ALICE, {
    ...input({ kind: 'timer', afterMs: 70_000 }),
    sessionId: OTHER_SESSION,
  });
  await h.engine.pruneSession('local', SESSION, ALICE);
  assert.deepEqual(h.engine.list(ALICE, 'local', SESSION, true), []);
  const restarted = h.open();
  assert.equal(restarted.list(ALICE, 'local', SESSION, true).length, 0);
  assert.equal(restarted.list(ALICE, 'local', OTHER_SESSION).length, 1);
  assert.deepEqual(h.state.published.at(-1), { executionNodeId: 'local', sessionId: SESSION });
});

test('PR watch fires on CI settled, and a gone session cancels the watch', async () => {
  const h = harness();
  h.state.prs.set('o/r#7', { state: 'OPEN', buckets: ['pass', 'pending'] });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'pr', pr: 'o/r#7' }));
  await h.engine.pollPrs();
  assert.equal(h.state.sent.length, 0);
  h.state.prs.set('o/r#7', { state: 'OPEN', buckets: ['pass', 'fail'] });
  h.state.sendError = Object.assign(new Error('gone'), { code: 'NATIVE_SESSION_NOT_FOUND' });
  h.engine.onPrChanged('O/R', 7);
  await h.engine.settled();
  const [ended] = h.engine.list(ALICE, 'local', SESSION, true);
  assert.equal(ended!.id, watch.id);
  assert.equal(ended!.state, 'cancelled');
  assert.equal(ended!.lastReason, 'session is gone');
});

test('a check already in flight when the watch is cancelled never wakes the session', async () => {
  const h = harness();
  h.state.runs.set('run-3', { status: 'monitoring', archived: false });
  const { watch } = await h.engine.create(ALICE, input({ kind: 'run', runId: 'run-3' }));
  await h.engine.settled();
  let release!: () => void;
  h.state.runGate = new Promise((resolve) => (release = resolve));
  h.state.runs.set('run-3', { status: 'done', archived: false });
  h.engine.onRunChanged('run-3');
  await h.engine.cancel(watch.id, () => ALICE);
  release();
  await h.engine.settled();
  assert.equal(h.state.sent.length, 0);
  assert.equal(h.engine.list(ALICE, 'local', SESSION, true)[0]!.state, 'cancelled');
});
