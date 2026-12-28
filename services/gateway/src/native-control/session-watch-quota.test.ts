import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  NATIVE_SESSION_COMMAND_SUPERSEDED,
  type NativeSessionQuotaReading,
  type NativeSessionQuotaState,
} from '@farmslot/protocol';

import { SessionWatchEngine } from './session-watches.js';
import { SessionWatchStore, type StoredSessionWatch } from './session-watches-store.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-29T10:00:00.000Z');
const RESET = START + 30 * MINUTE;
const TARGET = { owner: 'owner', node: 'local', sessionId: '11111111-1111-4111-8111-111111111111' };

/** One Codex chat on a fake clock and a fake host that applies the real send guard. */
function chat(t: TestContext, options: { jitterMs?: number; autoResume?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'quota-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'watches.json');
  let now = START;
  const host = {
    state: {
      sessionId: TARGET.sessionId,
      runner: 'codex',
      model: 'gpt',
      accountContextId: 'ctx-1',
      state: 'idle',
      pending: false,
      lastCommand: { commandId: 'user-1', state: 'completed', outcome: 'failed' },
      lastTurnStartedAt: new Date(START - MINUTE).toISOString(),
    } as NativeSessionQuotaState,
    allowed: false as boolean | null | undefined,
    resetsAt: RESET,
    reads: 0,
    sent: [] as string[],
    stopped: [] as StoredSessionWatch[],
    offline: false,
    /** The provider read failed: no windows, no permission. */
    unreadable: false,
    /** Runs after the states were read, before they are used. */
    afterStates: undefined as (() => Promise<void>) | undefined,
    /** Runs between the last quota read and the send. */
    beforeSend: undefined as (() => void) | undefined,
  };
  const end = (commandId: string, outcome: 'completed' | 'failed') => {
    host.state.lastCommand = { commandId, state: 'completed', outcome };
    if (outcome === 'completed') host.state.lastCompletedCommandId = commandId;
  };
  const reading = (): NativeSessionQuotaReading => ({
    state: structuredClone(host.state),
    windows: [
      {
        kind: 'primary',
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: new Date(host.resetsAt).toISOString(),
        windowMinutes: 300,
      },
    ],
    ...(host.allowed === undefined ? {} : { ordinaryUsageAllowed: host.allowed }),
  });
  const open = () => {
    const engine = new SessionWatchEngine(new SessionWatchStore(file), {
      now: () => now,
      publish: () => {},
      readRun: async () => undefined,
      readPr: async () => undefined,
      sendWake: async (_owner, params) => {
        host.beforeSend?.();
        if (host.offline) throw new Error('node offline');
        const { commandId, expectedLastCommandId } = params;
        const known = host.state.lastCommand?.commandId;
        if (known !== commandId && known !== expectedLastCommandId)
          throw Object.assign(new Error('newer'), { code: NATIVE_SESSION_COMMAND_SUPERSEDED });
        host.sent.push(commandId);
        host.state.lastCommand = { commandId, state: 'accepted' };
        return { commandId, state: 'accepted', submitted: true, accepted: true };
      },
      quota: {
        jitterMs: () => options.jitterMs ?? 0,
        states: async () => {
          const states = [structuredClone(host.state)];
          await host.afterStates?.();
          return states;
        },
        read: async () => {
          host.reads += 1;
          if (host.offline) throw new Error('node offline');
          if (host.unreadable)
            return { state: reading().state, windows: [], ordinaryUsageAllowed: null };
          return reading();
        },
        autoResume: async () => options.autoResume ?? false,
        accountRef: () => 'acct_1',
        modelGroup: () => undefined,
        notifyStopped: (watch) => host.stopped.push(watch),
      },
    });
    t.after(() => engine.stop());
    return engine;
  };
  let engine = open();
  return {
    host,
    end,
    at: () => now,
    engine: () => engine,
    arm: () => engine.quota.arm(TARGET, host.state.lastCommand!.commandId),
    all: () => engine.store.all(),
    only: () => engine.store.all().at(-1)!,
    /** A new gateway process on the same file. */
    restart: async () => {
      engine.stop();
      engine = open();
      await engine.recover();
      await engine.settled();
    },
    to: async (ms: number) => {
      now = ms;
      await engine.runDue();
      await engine.settled();
    },
    look: async () => {
      await engine.quota['look'](TARGET.node, TARGET.owner);
      await engine.settled();
    },
    sample: async () => {
      await engine.quota.accountSampled((node) => node === 'local');
      await engine.settled();
    },
  };
}

test('one wake goes out at the latest reset plus jitter, and a completed turn ends the watch', async (t) => {
  const c = chat(t, { jitterMs: 40_000 });
  await c.arm();
  assert.deepEqual(c.only().spec, {
    kind: 'quota',
    accountRef: 'acct_1',
    failedCommandId: 'user-1',
    resetsAt: new Date(RESET).toISOString(),
    attempt: 0,
  });
  c.host.allowed = true;
  await c.to(RESET + 39_000);
  assert.equal(c.host.sent.length, 0);
  await c.to(RESET + 40_000);
  assert.equal(c.host.sent.length, 1);
  await c.to(RESET + 10 * MINUTE);
  assert.equal(c.host.sent.length, 1);
  c.end(c.host.sent[0]!, 'completed');
  await c.look();
  assert.equal(c.only().state, 'fired');
});

test('three refused retries wait 2, 5 and 15 minutes, then stop and notify; a new reset refills nothing', async (t) => {
  const c = chat(t);
  await c.arm();
  let at = RESET;
  c.host.allowed = true;
  for (const [index, minutes] of [2, 5, 15].entries()) {
    await c.to(at);
    assert.equal(c.host.sent.length, index + 1);
    // The turn meets the limit again, under a new provider reset each time.
    c.end(c.host.sent.at(-1)!, 'failed');
    c.host.allowed = false;
    c.host.resetsAt = at + (index + 1) * 60 * MINUTE;
    await c.look();
    const watch = c.only();
    assert.equal(watch.spec.kind === 'quota' && watch.spec.attempt, index + 1);
    assert.equal(watch.nextFireAt, new Date(at + minutes * MINUTE).toISOString());
    c.host.allowed = true;
    at += minutes * MINUTE;
    await c.to(at - 1);
    assert.equal(c.host.sent.length, index + 1);
  }
  await c.to(at);
  c.end(c.host.sent.at(-1)!, 'failed');
  c.host.allowed = false;
  await c.look();
  assert.equal(c.host.sent.length, 4);
  assert.equal(c.only().state, 'expired');
  assert.equal(c.host.stopped.length, 1);

  // A manual reply that also fails, even after another reset, gets no new automatic tries.
  c.end('user-2', 'failed');
  c.host.resetsAt = at + 600 * MINUTE;
  assert.equal((await c.engine().quota.stopOf(TARGET))?.retriesExhausted, true);
  await assert.rejects(async () => c.arm(), /used its 3 retries/u);

  c.end('user-3', 'completed');
  c.end('user-4', 'failed');
  await c.arm();
  const refilled = c.only().spec;
  assert.equal(refilled.kind === 'quota' && refilled.attempt, 0);
});

test('a Codex account without its own permission is never resumed, whatever the reset says', async (t) => {
  for (const allowed of [false, null]) {
    const c = chat(t);
    await c.arm();
    c.host.allowed = allowed;
    await c.to(RESET + MINUTE);
    assert.equal(c.host.sent.length, 0);
    const { spec } = c.only();
    assert.equal(spec.kind === 'quota' && spec.attempt, 1);
  }
});

test('a runner without a permission flag resumes on its reported reset time', async (t) => {
  const c = chat(t);
  c.host.allowed = undefined;
  await c.arm();
  await c.to(RESET - 1);
  assert.equal(c.host.sent.length, 0);
  await c.to(RESET + 1);
  assert.equal(c.host.sent.length, 1);
});

test('a reply that arrives between the last read and the send wins', async (t) => {
  const c = chat(t);
  await c.arm();
  c.host.allowed = true;
  c.host.beforeSend = () => c.end('user-2', 'completed');
  await c.to(RESET);
  assert.equal(c.host.sent.length, 0);
  assert.equal(c.only().state, 'cancelled');
  assert.equal(c.only().pendingWakes, undefined);
});

test('a newer message, an account or model switch and a close each end the watch', async (t) => {
  const changes: Array<[RegExp, (state: NativeSessionQuotaState) => void]> = [
    [/newer message/u, (s) => (s.lastCommand = { commandId: 'user-2', state: 'accepted' })],
    [/account switched/u, (s) => (s.accountContextId = 'ctx-2')],
    [/model changed/u, (s) => (s.model = 'other')],
    [/closed/u, (s) => (s.state = 'closed')],
  ];
  for (const [reason, change] of changes) {
    const c = chat(t);
    await c.arm();
    change(c.host.state);
    await c.look();
    assert.equal(c.only().state, 'cancelled');
    assert.match(c.only().lastReason!, reason);
  }
});

test('a restart keeps the watch, and a wake already taken is not sent twice', async (t) => {
  const c = chat(t);
  await c.arm();
  await c.restart();
  assert.equal(c.only().state, 'active');
  c.host.allowed = true;
  c.host.offline = true;
  await c.to(RESET);
  assert.equal(c.only().pendingWakes?.length, 1);
  // The host took the wake, but the gateway went away before it recorded that.
  c.host.offline = false;
  c.host.state.lastCommand = {
    commandId: c.only().pendingWakes![0]!.commandId,
    state: 'accepted',
  };
  await c.restart();
  assert.equal(c.only().quota?.sentCommandId, c.host.state.lastCommand.commandId);
  assert.equal(c.only().pendingWakes?.length, 0);
});

test('nothing is sent once the reset is more than 24 hours old', async (t) => {
  const c = chat(t);
  await c.arm();
  c.host.allowed = true;
  await c.to(RESET + 24 * 60 * MINUTE + 1);
  assert.equal(c.host.sent.length, 0);
  assert.equal(c.only().state, 'expired');
});

test('a fresh account sample wakes the chat early only when quota really recovered', async (t) => {
  const c = chat(t);
  await c.arm();
  await c.sample();
  assert.equal(c.only().nextFireAt, new Date(RESET).toISOString());
  c.host.allowed = true;
  await c.sample();
  await c.to(START + 1);
  assert.equal(c.host.sent.length, 1);
});

test('the setting arms each failure once, leaves a cancelled one alone, and is off by default', async (t) => {
  const off = chat(t);
  await off.look();
  assert.equal(off.all().length, 0);
  assert.equal(off.host.reads, 0);

  const on = chat(t, { autoResume: true });
  await on.look();
  await on.look();
  assert.equal(on.all().length, 1);
  await on.engine().cancel(on.only().id, () => TARGET.owner);
  await on.restart();
  await on.look();
  assert.deepEqual(
    on.all().map(({ state }) => state),
    ['cancelled'],
  );

  // A turn that failed before the spent window opened did not fail on it.
  const old = chat(t, { autoResume: true });
  old.host.state.lastTurnStartedAt = new Date(RESET - 301 * MINUTE).toISOString();
  await old.look();
  assert.equal(old.all().length, 0);
});

test('a delivery during a look is not mistaken for a newer message', async (t) => {
  const c = chat(t);
  await c.arm();
  c.host.allowed = true;
  c.host.afterStates = async () => {
    c.host.afterStates = undefined;
    await c.to(RESET);
  };
  await c.look();
  assert.equal(c.host.sent.length, 1);
  assert.equal(c.only().state, 'active');
  c.end(c.host.sent[0]!, 'failed');
  c.host.allowed = false;
  c.host.resetsAt = RESET + 60 * MINUTE;
  await c.look();
  const { spec } = c.only();
  assert.equal(spec.kind === 'quota' && spec.attempt, 1);
});

test('the setting skips a turn the runner says failed on something else, and retries a failed read', async (t) => {
  const other = chat(t, { autoResume: true });
  other.host.state.lastCommand!.usageLimited = false;
  await other.look();
  assert.equal(other.all().length, 0);

  const c = chat(t, { autoResume: true });
  c.host.unreadable = true;
  await c.look();
  assert.equal(c.all().length, 0);
  c.host.unreadable = false;
  await c.look();
  assert.equal(c.all().length, 1);

  const never = chat(t, { autoResume: true });
  never.host.unreadable = true;
  for (let look = 0; look < 8; look += 1) await never.look();
  assert.equal(never.host.reads, 5);
});

test('the retry count outlives the kept history of ended watches', async (t) => {
  const c = chat(t);
  await c.arm();
  const { id } = c.only();
  const { store } = c.engine();
  const stopped = { ...c.only(), state: 'expired' as const, nextFireAt: undefined };
  await store.commit(id, { ...stopped, quota: { ...stopped.quota!, stopped: true } });
  for (let index = 0; index < 25; index += 1)
    await store.commit(`w_${index}`, {
      ...stopped,
      id: `w_${index}`,
      spec: { kind: 'timer', fireAt: stopped.createdAt },
      quota: undefined,
      updatedAt: new Date(RESET + index).toISOString(),
    });
  assert.equal(store.all().length, 21);
  await assert.rejects(c.arm(), /used its 3 retries/);
});
