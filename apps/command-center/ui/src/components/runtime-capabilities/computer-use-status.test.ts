import assert from 'node:assert/strict';
import test from 'node:test';

import type { NodeComputerUseHealth } from '@farmslot/protocol';

import { computerUseView } from './computer-use-status-model.js';

const health: NodeComputerUseHealth = {
  status: 'ready',
  policy: 'dedicated',
  version: '0.82.1',
  lockedScreenRefusalVerified: true,
  blockers: [],
  checkedAt: '2026-12-31T00:00:00.000Z',
};
const lease = {
  leaseId: 'l1',
  runId: 'run-1',
  slotId: 'slot-1',
  expiresAt: '2026-12-31T00:15:00.000Z',
};

test('a held Mac names its holder', () => {
  const view = computerUseView({ ...health, lease });
  assert.equal(view.label, 'In use');
  assert.match(view.facts[0]?.[1] ?? '', /^run run-1 on slot-1, until /);
});

test('a blocked Mac shows every blocker, and an unclean stop says so', () => {
  const view = computerUseView({
    ...health,
    status: 'blocked',
    blockers: ['one', 'two'],
    lastStop: { leaseId: 'l1', reason: 'focus-moved', clean: false, at: health.checkedAt },
  });
  assert.equal(view.label, 'Blocked');
  assert.deepEqual(view.blockers, ['one', 'two']);
  assert.deepEqual(view.facts[1], [
    'Last stop',
    'another app came to the front; something is still running',
  ]);
});

test('only an attended Mac that nobody holds asks for approval', () => {
  assert.equal(computerUseView(health).needsApproval, false);
  assert.equal(computerUseView({ ...health, policy: 'attended' }).needsApproval, true);
  assert.equal(computerUseView({ ...health, policy: 'attended', lease }).needsApproval, false);
});

test('a Mac that has not reported is not called ready', () => {
  assert.equal(computerUseView(undefined).label, 'Not reported');
});
