import assert from 'node:assert/strict';
import test from 'node:test';

import type { SlotHealth, SlotStatus } from '../../src/contracts/slots.js';
import {
  isColdReadySlot,
  isSlotHealthValueFailed,
  slotHasFleetIssue,
  slotHealthHasFailure,
  slotHealthIsCold,
} from '../../src/fleet/slot-health.js';
import { BLIND_TRIAL_REPO_BLOCKER_PREFIX } from '../../src/slots/tracking-branch.js';

function health(overrides: Partial<SlotHealth> = {}): SlotHealth {
  return { ssh: 'OK', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: '-', ...overrides };
}

function makeSlot(overrides: Partial<SlotStatus>): SlotStatus {
  return {
    slot: 'slot-1',
    machine: 'node-a',
    platform: 'ios',
    project: 'p',
    health: health({ device: 'sim:OFF', devserver: 'OFF' }),
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: false,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

test('only FAIL probe values are failures; OFF and unprobed values are not', () => {
  for (const value of ['FAIL', 'sim:FAIL', 'emu:FAIL']) {
    assert.equal(isSlotHealthValueFailed(value), true, value);
  }
  for (const value of ['OK', 'LOCAL', 'OFF', 'sim:OFF', 'emu:OFF', '-', 'Wallet']) {
    assert.equal(isSlotHealthValueFailed(value), false, value);
  }
  assert.equal(slotHealthHasFailure(health({ device: 'sim:OFF', devserver: 'OFF' })), false);
  assert.equal(slotHealthHasFailure(health({ device: 'emu:FAIL' })), true);
  assert.equal(slotHealthHasFailure(health({ devserver: 'FAIL' })), true);
});

test('a slot is cold when its device or dev server is OFF', () => {
  assert.equal(slotHealthIsCold(health({ device: 'emu:OFF' })), true);
  assert.equal(slotHealthIsCold(health({ device: '-', devserver: 'OFF' })), true);
  assert.equal(slotHealthIsCold(health({ device: '-', devserver: '-' })), false);
  assert.equal(slotHealthIsCold(health()), false);
});

test('isColdReadySlot holds only for an idle, healthy, unblocked ready slot that is cold', () => {
  assert.equal(isColdReadySlot(makeSlot({})), true);
  assert.equal(
    isColdReadySlot(makeSlot({ health: health({ ssh: 'LOCAL', device: 'emu:OFF' }) })),
    true,
  );
  const notCold: Array<[string, Partial<SlotStatus>]> = [
    ['warm', { health: health() }],
    ['busy', { lifecycle: 'busy' }],
    ['disabled', { enabled: false }],
    ['ghost', { missingFromPool: true }],
    ['repo blocker', { repoBlocker: 'dirty' }],
    ['config error', { configError: 'bad json' }],
    ['workspace error', { workspaceError: 'missing' }],
    ['ssh down', { health: health({ ssh: 'FAIL', device: 'sim:OFF' }) }],
    ['ssh unknown', { health: health({ ssh: '-', device: 'sim:OFF' }) }],
    ['device failed', { health: health({ device: 'sim:FAIL', devserver: 'OFF' }) }],
    ['cdp failed', { health: health({ device: 'sim:OFF', cdp: 'FAIL' }) }],
    ['agent working', { agent: 'working' }],
    [
      'manual reservation',
      {
        manualReservation: {
          sessionId: 's',
          executionNodeId: 'node-a',
          claimedAt: '2026-12-21T00:00:00.000Z',
        },
      },
    ],
  ];
  for (const [label, overrides] of notCold) {
    assert.equal(isColdReadySlot(makeSlot(overrides)), false, label);
  }
});

test('slotHasFleetIssue skips cold and busy slots and flags undispatchable warm ready slots', () => {
  assert.equal(slotHasFleetIssue(makeSlot({})), false, 'cold ready');
  assert.equal(slotHasFleetIssue(makeSlot({ dispatchable: true, health: health() })), false);
  assert.equal(slotHasFleetIssue(makeSlot({ lifecycle: 'busy', health: health() })), false);
  assert.equal(slotHasFleetIssue(makeSlot({ enabled: false, health: health() })), false);
  assert.equal(slotHasFleetIssue(makeSlot({ health: health() })), true, 'warm, not dispatchable');
  assert.equal(slotHasFleetIssue(makeSlot({ lifecycle: 'busy', repoBlocker: 'dirty' })), true);
  assert.equal(slotHasFleetIssue(makeSlot({ lifecycle: 'busy', missingFromPool: true })), true);
  assert.equal(
    slotHasFleetIssue(makeSlot({ lifecycle: 'busy', health: health({ device: 'emu:FAIL' }) })),
    true,
  );
});

test('a disabled slot is never a Fleet issue unless it is a ghost', () => {
  const errors: Partial<SlotStatus> = {
    repoBlocker: 'Storage unavailable: /Volumes/ext is not mounted',
    configError: 'bad json',
    workspaceError: 'missing',
    health: health({ ssh: 'FAIL', device: 'sim:FAIL' }),
  };
  assert.equal(slotHasFleetIssue(makeSlot(errors)), true, 'enabled');
  for (const off of [{ lifecycle: 'disabled' as const }, { enabled: false }]) {
    const label = JSON.stringify(off);
    assert.equal(slotHasFleetIssue(makeSlot({ ...errors, ...off })), false, label);
    assert.equal(slotHasFleetIssue(makeSlot({ ...off, missingFromPool: true })), true, label);
  }
});

test('blind-trial isolation is healthy only while the slot is busy and otherwise sound', () => {
  const repoBlocker = `${BLIND_TRIAL_REPO_BLOCKER_PREFIX}run-1`;
  const trial = (over: Partial<SlotStatus>) =>
    slotHasFleetIssue(makeSlot({ lifecycle: 'busy', health: health(), repoBlocker, ...over }));
  assert.equal(trial({}), false, 'busy');
  assert.equal(trial({ lifecycle: 'held' }), true, 'held');
  assert.equal(trial({ lifecycle: 'ready', dispatchable: true }), true, 'ready');
  assert.equal(trial({ health: health({ cdp: 'FAIL' }) }), true, 'busy with a FAIL probe');
  assert.equal(trial({ configError: 'bad json' }), true, 'busy with a config error');
  assert.equal(trial({ workspaceError: 'missing' }), true, 'busy with a workspace error');
  assert.equal(trial({ repoBlocker: 'Dirty worktree' }), true, 'busy with a real blocker');
});
