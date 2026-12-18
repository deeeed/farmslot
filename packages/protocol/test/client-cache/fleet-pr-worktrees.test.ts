import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatRepairWorktreeTtl,
  hasRepairWorktreeCountdown,
  projectFleetPRRepairWorktrees,
  repairWorktreeOnlyMachines,
} from '../../src/client-cache/fleet-pr-worktrees.js';
import type {
  PRMonitor,
  PRMonitorRepair,
  PRRepairWorkspaceSnapshot,
} from '../../src/contracts/pr-monitoring.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const MB = 1024 * 1024;

function workspace(overrides: Partial<PRRepairWorkspaceSnapshot>): PRRepairWorkspaceSnapshot {
  return {
    workspaceId: 'ws-1',
    machine: 'macwork',
    tier: 'tier-a',
    checkoutPath: '/farm/.pr-repair-workspaces/ws-1/source',
    headSha: 'abc123',
    headBranch: 'feat/x',
    state: 'idle',
    diskBytes: 10 * MB,
    createdAt: '2026-12-18T11:00:00.000Z',
    lastUsedAt: '2026-12-18T11:50:00.000Z',
    idleExpiresAt: '2026-12-18T12:12:00.000Z',
    ...overrides,
  };
}

function repair(overrides: Partial<PRMonitorRepair>): PRMonitorRepair {
  return {
    id: 'r-1',
    mode: 'automatic',
    state: 'running',
    project: 'farmslot',
    execution: {
      workspacePolicy: { kind: 'exact', machine: 'macwork' },
      models: [{ runner: 'claude', model: 'opus', effort: null, mode: 'cold' }],
    },
    tier: 'tier-a',
    headSha: 'abc123',
    incidentIds: [],
    createdAt: '2026-12-18T11:55:00.000Z',
    runId: 'run-repair-1',
    ...overrides,
  };
}

function monitor(
  id: string,
  pr: number,
  repairWorkspace?: PRRepairWorkspaceSnapshot,
  repairs?: PRMonitorRepair[],
): PRMonitor {
  return {
    id,
    revision: 3,
    ownerId: 'owner',
    config: {
      pr: { host: 'github.com', repo: 'deeeed/farmslot', number: pr },
      account: { host: 'github.com', login: 'deeeed' },
      policy: { mode: 'notify-only' },
      pollIntervalMs: 60_000,
      watchedChecks: [],
      automaticAttemptLimit: 1,
      cooldownMs: 0,
    },
    lifecycle: 'active',
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T11:00:00.000Z',
    originatingRunIds: [],
    incidents: [],
    ...(repairs ? { repairs } : {}),
    ...(repairWorkspace ? { repairWorkspace } : {}),
  };
}

test('groups materialized repair worktrees by host with totals and TTL state', () => {
  const hosts = projectFleetPRRepairWorktrees([
    monitor('m-idle', 12, workspace({ workspaceId: 'ws-idle' })),
    monitor(
      'm-active',
      7,
      workspace({ workspaceId: 'ws-active', state: 'active', tier: 'tier-b', diskBytes: 5 * MB }),
      [repair({ workspaceId: 'ws-active' })],
    ),
    monitor('m-mini', 30, workspace({ workspaceId: 'ws-mini', machine: 'mini', diskBytes: 2048 })),
    monitor('m-none', 40),
    monitor('m-pruned', 41, workspace({ workspaceId: 'ws-pruned', state: 'pruned' })),
  ]);
  assert.deepEqual([...hosts.keys()].sort(), ['macwork', 'mini']);
  const macwork = hosts.get('macwork');
  assert.ok(macwork);
  assert.equal(macwork.count, 2);
  assert.equal(macwork.activeCount, 1);
  assert.equal(macwork.idleCount, 1);
  assert.equal(macwork.diskBytes, 15 * MB);
  assert.deepEqual(
    macwork.entries.map((e) => [e.prRef, e.tierShortLabel, e.ttlState, e.canPrune]),
    [
      ['deeeed/farmslot#12', 'A', 'idle', true],
      ['deeeed/farmslot#7', 'B', 'active', false],
    ],
  );
  const [idle, active] = macwork.entries;
  assert.equal(idle?.pruneBlockedReason, undefined);
  assert.equal(idle?.prUrl, 'https://github.com/deeeed/farmslot/pull/12');
  assert.equal(
    idle?.prsRouteHash,
    '#prs?prScope=monitored&repo=deeeed%2Ffarmslot&pr=12&prPane=monitoring',
  );
  assert.equal(active?.activeRepairRunId, 'run-repair-1');
  assert.equal(active?.pruneBlockedReason, 'Repair run run-repair-1 (running) owns this worktree');
  assert.equal(hosts.get('mini')?.diskBytes, 2048);
});

test('guards prune while a queued repair without a run id owns an idle workspace', () => {
  const { runId: _runId, ...queued } = repair({ state: 'queued' });
  const entry = projectFleetPRRepairWorktrees([monitor('m', 5, workspace({}), [queued])]).get(
    'macwork',
  )?.entries[0];
  assert.equal(entry?.ttlState, 'idle');
  assert.equal(entry?.canPrune, false);
  assert.equal(entry?.pruneBlockedReason, 'Repair r-1 (queued) owns this worktree');
  // A queued repair bound to another workspace does not own this one.
  const other = projectFleetPRRepairWorktrees([
    monitor('m', 5, workspace({}), [{ ...queued, workspaceId: 'ws-other' }]),
  ]).get('macwork')?.entries[0];
  assert.equal(other?.canPrune, true);
});

test('pruning workspaces are neither idle nor prunable', () => {
  const group = projectFleetPRRepairWorktrees([
    monitor('m-idle', 1, workspace({ workspaceId: 'a' })),
    monitor('m-pruning', 2, workspace({ workspaceId: 'b', state: 'pruning' })),
  ]).get('macwork');
  assert.deepEqual(
    group?.entries.map((e) => [e.ttlState, e.canPrune, e.pruneBlockedReason]),
    [
      ['idle', true, undefined],
      ['pruning', false, 'Prune already in progress'],
    ],
  );
  assert.equal(group?.idleCount, 1);
  assert.equal(group?.activeCount, 0);
});

test('TTL label counts down against the caller clock', () => {
  const idle = { ttlState: 'idle' as const, idleExpiresAt: '2026-12-18T12:12:00.000Z' };
  assert.equal(formatRepairWorktreeTtl(idle, NOW), 'idle 12m left');
  assert.equal(formatRepairWorktreeTtl(idle, NOW + 11 * 60_000 + 1), 'idle 1m left');
  assert.equal(formatRepairWorktreeTtl(idle, NOW + 12 * 60_000), 'idle TTL expired');
  assert.equal(
    formatRepairWorktreeTtl({ ...idle, idleExpiresAt: '2026-12-18T13:30:00.000Z' }, NOW),
    'idle 1h 30m left',
  );
  assert.equal(formatRepairWorktreeTtl({ ttlState: 'idle' }, NOW), 'idle');
  assert.equal(formatRepairWorktreeTtl({ ttlState: 'active' }, NOW), 'active repair');
  assert.equal(hasRepairWorktreeCountdown([idle], NOW), true);
  assert.equal(hasRepairWorktreeCountdown([idle], NOW + 12 * 60_000), false);
  assert.equal(
    hasRepairWorktreeCountdown([{ ttlState: 'active' }, { ttlState: 'idle' }], NOW),
    false,
  );
});

test('slot-less hosts follow machine filters and hide under slot filters', () => {
  const hosts = projectFleetPRRepairWorktrees([
    monitor('a', 1, workspace({ workspaceId: 'a', machine: 'alpha' })),
    monitor('z', 2, workspace({ workspaceId: 'z', machine: 'zulu' })),
  ]);
  const unfiltered = { slotFiltered: false, machines: [] };
  assert.deepEqual(repairWorktreeOnlyMachines(hosts, ['alpha', 'mike'], unfiltered), ['zulu']);
  assert.deepEqual(
    repairWorktreeOnlyMachines(hosts, [], { slotFiltered: false, machines: ['zulu'] }),
    ['zulu'],
  );
  assert.deepEqual(repairWorktreeOnlyMachines(hosts, [], { slotFiltered: true, machines: [] }), []);
});
