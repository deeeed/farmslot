import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatSettlementMessage,
  notifiesParent,
  settlementCommandId,
} from './child-settlement.js';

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
