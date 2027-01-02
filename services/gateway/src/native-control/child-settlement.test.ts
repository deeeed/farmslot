import assert from 'node:assert/strict';
import test from 'node:test';

import { emptyNativeSessionWorkLinks, type NativeSessionInfo } from '@farmslot/protocol';

import {
  type ChildReport,
  type ChildSettlement,
  ChildSettlementTracker,
  notifiesParent,
  settlementCommandId,
  UNREAD_TURN,
} from './child-settlement.js';
import { formatSettlementMessage } from './child-settlement-message.js';
import type { SessionLinksRecord } from './session-links-store.js';

const CHILD = '22222222-2222-4222-8222-222222222222';
const PARENT = '11111111-1111-4111-8111-111111111111';
const TURN = '2026-12-30T00:00:00.000Z';

test('one child turn has one command id, on every node and after every restart', () => {
  const ref = { executionNodeId: 'local', sessionId: CHILD };
  // A changed value would send an already delivered message again after an upgrade.
  assert.equal(settlementCommandId(ref, TURN), 'child-settled-396dff9b5287adc0b1001696');
  const ids = [
    settlementCommandId(ref, TURN),
    settlementCommandId(ref, '2026-12-30T00:00:00.001Z'),
    settlementCommandId({ ...ref, executionNodeId: 'mini' }, TURN),
    settlementCommandId({ ...ref, sessionId: PARENT }, TURN),
  ];
  assert.equal(new Set(ids).size, ids.length);
});

test('the message carries the outcome, last words, progress, PRs and link on one line', () => {
  const child = { id: CHILD, executionNodeId: 'mini', name: 'lane', state: 'failed' as const };
  const full = formatSettlementMessage(
    { ...child, error: 'boom\n at x', lastTurnText: 'Almost there' },
    'failed',
    ['u1', 'u2', 'u3', 'u4'],
  );
  assert.equal(
    full,
    `[from: lane | failed] lane (22222222 on mini) failed during its turn. Error: boom at x. ` +
      `Last message: "Almost there". PRs: u1 u2 u3. ` +
      `Open: farmslot://view/#native?sessionId=${CHILD}&executionNodeId=mini`,
  );
  assert.match(
    formatSettlementMessage({ ...child, state: 'idle' }, 'idle'),
    /^\[from: lane \| idle\]/,
  );
});

test('only a session with a parent of its own, and no opt-out, is reported', () => {
  const record = (hierarchy?: { parentSessionId: string; parentNotify?: false }) => ({
    version: 1 as const,
    sessionId: CHILD,
    executionNodeId: 'local',
    ownerPrincipalId: 'alice',
    ...(hierarchy ? { hierarchy } : {}),
    workLinks: { prs: [], tickets: [], runIds: [], dropIds: [] },
    autoOverflow: { prs: [], tickets: [], runIds: [], dropIds: [] },
    dismissedAutoLinks: [],
    updatedAt: TURN,
  });
  assert.equal(notifiesParent(record({ parentSessionId: PARENT })), true);
  assert.equal(notifiesParent(record({ parentSessionId: PARENT, parentNotify: false })), false);
  assert.equal(notifiesParent(record({ parentSessionId: CHILD })), false);
  assert.equal(notifiesParent(record()), false);
  assert.equal(notifiesParent(undefined), false);
});

/** The tracker over an in-memory record, with a child whose host state the test sets. */
function followed(settlement?: ChildSettlement, now?: () => number) {
  const child: NativeSessionInfo = {
    ...{ id: CHILD, generation: 'g', hostPid: 1, runner: 'scripted', nativeSessionId: 'n' },
    ...{ ownerPrincipalId: 'alice', executionNodeId: 'local', accountContextId: 'a' },
    ...{ cwd: '/w', executable: 'x', version: '1', mode: 'default', accountMode: 'native' },
    ...{ name: 'lane', state: 'idle', startedAt: TURN },
    capabilities: {
      ...{ modes: ['default'], streaming: true, tools: true, approvals: true, questions: true },
      ...{ interrupt: true, resume: true },
    },
  };
  let saved: SessionLinksRecord = {
    ...{ version: 1, sessionId: CHILD, executionNodeId: 'local', ownerPrincipalId: 'alice' },
    hierarchy: { parentSessionId: PARENT },
    ...{ workLinks: emptyNativeSessionWorkLinks(), autoOverflow: emptyNativeSessionWorkLinks() },
    ...{ dismissedAutoLinks: [], updatedAt: TURN },
    ...(settlement ? { settlement } : {}),
  };
  const sent: { commandId: string; text: string }[] = [];
  const withdrawn: string[] = [];
  const tracker = new ChildSettlementTracker({
    getRecords: () => [saved],
    getRecord: ({ sessionId }) => (sessionId === CHILD ? saved : undefined),
    putRecord: (record) => (saved = record),
    readSession: async (_owner, _node, id) => ({
      session: id === CHILD ? child : { ...child, id, state: 'running', queuedCount: sent.length },
    }),
    sendToSession: async (_owner, { commandId, text }) => sent.push({ commandId, text }),
    cancelQueued: async (_owner, { commandId }) => withdrawn.push(commandId),
    ...(now ? { now } : {}),
  });
  const ref = { executionNodeId: 'local', sessionId: CHILD };
  const sweep = () => tracker.settle('local', 'alice', [], () => true);
  return { child, ref, sent, sweep, tracker, withdrawn, settlement: () => saved.settlement };
}

test('a turn that ended before new input is told, although no sweep saw it idle', async () => {
  const { child, ref, sent, sweep, tracker } = followed({ settledTurn: '', openTurn: 'A' });
  child.lastTurnStartedAt = 'A';
  await tracker.noteInput(ref);
  child.lastTurnStartedAt = 'B';
  await sweep();
  assert.deepEqual(
    sent.map(({ commandId }) => commandId),
    ['A', 'B'].map((turn) => settlementCommandId(ref, turn)),
  );
});

test('a child first seen at its input has its old turn as baseline, and its next one told', async () => {
  const { child, ref, sent, sweep, tracker } = followed();
  child.lastTurnStartedAt = 'old';
  await tracker.noteInput(ref);
  await sweep();
  assert.deepEqual(sent, [], 'its old turn is no news');
  child.lastTurnStartedAt = 'new';
  await sweep();
  assert.deepEqual(
    sent.map(({ commandId }) => commandId),
    [settlementCommandId(ref, 'new')],
  );
});

const MINUTE = 60_000;
const running = { verifiedPass: false, updatedAt: 1, id: 'a'.repeat(32), title: 'Unit' };

/** A child whose work goes on, idle after turn `A`, at a time the test moves. */
function quietChild() {
  const clock = { now: Date.parse(TURN) };
  const all = followed({ settledTurn: '', openTurn: 'A' }, () => clock.now);
  all.child.observableWork = { ...running, state: 'running' };
  all.child.lastTurnStartedAt = 'A';
  return { ...all, clock };
}

test('the message of a parent is answered by its own turn, not by the one before', async () => {
  const { child, ref, sent, sweep, tracker } = quietChild();
  child.state = 'running';
  child.turnStartedAt = 'A';
  await tracker.noteInput(ref, { asked: true });
  child.state = 'idle';
  child.turnStartedAt = undefined;
  await sweep();
  assert.deepEqual(sent, [], 'the message is still on its way');
  child.lastTurnStartedAt = 'B';
  await sweep();
  assert.deepEqual(
    sent.map(({ commandId }) => commandId),
    [settlementCommandId(ref, 'B')],
  );
});

test('a refused message of a parent has no answer, and one a turn took in has', async () => {
  for (const fate of ['refused', 'steered', 'unknown']) {
    const { child, clock, ref, sent, sweep, tracker } = quietChild();
    const refuse = await tracker.noteInput(ref, { asked: true });
    if (fate === 'refused') {
      refuse();
      await tracker.noteInput(ref);
      child.lastTurnStartedAt = 'B';
    } else if (fate === 'steered') {
      const { runner, ownerPrincipalId, executionNodeId } = child;
      const wait = { id: CHILD, runner, ownerPrincipalId, executionNodeId, turnStartedAt: 'B' };
      child.state = 'running';
      child.turnStartedAt = 'B';
      await tracker.settle('local', 'alice', [wait], () => true);
      Object.assign(child, { state: 'idle', turnStartedAt: undefined, lastTurnStartedAt: 'B' });
    }
    await sweep();
    assert.equal(sent.length, fate === 'steered' ? 1 : 0, fate);
    clock.now += 3 * MINUTE;
    await sweep();
    assert.equal(sent.length, fate === 'refused' ? 0 : 1, `${fate}, later`);
  }
});

test('the 30 minutes of a silent child count from the end of its turn', async () => {
  const { child, clock, sent, sweep, tracker } = quietChild();
  // The gateway was away when the turn ended.
  tracker.restore();
  child.lastTurnEndedAt = TURN;
  clock.now += 31 * MINUTE;
  for (let reads = 0; reads < 6; reads += 1) await sweep();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /^\[from: lane \| stalled\]/);
});

test('a closed child takes back that it was idle, and nothing else', async () => {
  const { child, ref, sent, sweep, tracker, withdrawn, settlement } = followed({
    ...{ settledTurn: '', openTurn: 'A' },
    reports: [{ commandId: 'report', turn: 'before', text: 'DONE' }],
  });
  child.lastTurnStartedAt = 'A';
  await tracker.noteInput(ref);
  child.lastTurnStartedAt = 'B';
  child.lastTurnFailed = true;
  await sweep();
  const idle = settlementCommandId(ref, 'A');
  const failed = settlementCommandId(ref, 'B');
  assert.deepEqual(
    sent.map(({ commandId }) => commandId),
    ['report', idle, failed],
  );
  assert.deepEqual(withdrawn, [], 'not while it is open');
  child.state = 'closed';
  tracker.noteClosed(ref);
  await sweep();
  await sweep();
  assert.deepEqual(withdrawn, [idle]);
  assert.deepEqual([settlement()?.sent, settlement()?.closed], [undefined, undefined]);
});

test('a notice that did not go out yet is dropped when the child is closed', async () => {
  const wake = (commandId: string) => ({
    commandId,
    text: commandId,
    at: new Date().toISOString(),
  });
  const { ref, sent, sweep, tracker, withdrawn } = followed({
    settledTurn: 'A',
    wakes: [{ ...wake('idle'), idle: true }, wake('closed')],
  });
  tracker.restore();
  tracker.noteClosed(ref);
  await sweep();
  assert.deepEqual(
    sent.map(({ commandId }) => commandId),
    ['closed'],
  );
  assert.deepEqual(withdrawn, []);
});

test('a report keeps its turn silent, and goes out again only while unconfirmed', async () => {
  const cases: [ChildReport, string[]][] = [
    [{ commandId: 'r', turn: 'A' }, []],
    [{ commandId: 'r', turn: 'A', text: 'done' }, ['r']],
    [{ commandId: 'r', turn: UNREAD_TURN }, []],
  ];
  for (const [report, expected] of cases) {
    const { child, sent, sweep, tracker } = followed({ openTurn: 'A', reports: [report] });
    tracker.restore();
    child.lastTurnStartedAt = 'A';
    await sweep();
    await sweep();
    assert.deepEqual(
      sent.map(({ commandId }) => commandId),
      expected,
    );
  }
});

test('a child first seen at work is followed, and a launch names the turn before', async () => {
  const { child, ref, sent, sweep, tracker } = followed();
  Object.assign(child, { state: 'running', turnStartedAt: 'A', lastTurnStartedAt: 'A' });
  await tracker.noteInput(ref);
  Object.assign(child, { state: 'idle', turnStartedAt: undefined });
  await sweep();
  assert.equal(sent.length, 1);

  const fast = followed();
  fast.child.lastTurnStartedAt = 'first';
  await fast.tracker.noteInput(fast.ref, { launched: {} });
  await fast.sweep();
  assert.equal(fast.sent.length, 1, 'its first turn ended before the first look');
});
