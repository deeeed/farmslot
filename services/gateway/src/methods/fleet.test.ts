import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { FleetStatus, FleetStatusResult, Run, SlotStatus } from '@farmslot/protocol';

import { resolveSlot, SlotConfigError } from '../core/config.js';
import type { RawPoolJson } from '../core/index.js';
import { markGhostSlots } from '../fleet/state.js';
import { makeVars } from '../runners/test-fixtures.js';

import { activeRunOnSlotReason, isFreeSlot } from './dispatch/slot-scoring.js';
import { makeRun } from './run/test-fixtures.js';
import {
  buildFleetRefreshSnapshot,
  buildRefreshSlotRow,
  checkSSHPerMachine,
  fleetStaleThresholdMs,
  fleetStatus,
  type FleetStatusDeps,
  gitHeadProbeCommand,
  isFleetCheckedAtStale,
  loadAllPools,
  newestActiveRunForSlot,
  parseGitHeadProbe,
  preserveClaimedRowsUnknownToProbe,
  reconcileRefreshSlotRowWithActiveRun,
  setFleetWorkspacePublisher,
  slotHeadRefreshUpdate,
  withFollowUpRefresh,
} from './fleet.js';

test('late agent observations respect the current recovery fence', async (t) => {
  const cases = [
    {
      name: 'stale working cannot overwrite confirmed idle',
      phase: 'releasing',
      current: 'idle',
      observed: 'working',
      expected: 'idle',
    },
    {
      name: 'stale idle cannot overwrite working during teardown',
      phase: 'releasing',
      current: 'working',
      observed: 'idle',
      expected: 'working',
    },
    {
      name: 'unfenced working observations still apply',
      phase: null,
      current: 'idle',
      observed: 'working',
      expected: 'working',
    },
    {
      name: 'unfenced idle observations still apply',
      phase: null,
      current: 'working',
      observed: 'idle',
      expected: 'idle',
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const recovery = scenario.phase ? { id: 'recovery-46f923ba' } : undefined;
      const before = makeRefreshRow({
        lifecycle: scenario.phase ? 'busy' : 'ready',
        phase: scenario.phase,
        agent: scenario.current,
        current_run_id: null,
        slot_epoch: 70,
        ...(recovery ? { workspace_recovery: recovery } : {}),
      });
      const observed = makeRefreshRow({ agent: scenario.observed });
      const after = buildFleetRefreshSnapshot([before], [observed], [], 'now').slots[0]!;
      assert.equal(after.agent, scenario.expected);
      assert.equal(after.slot_epoch, 70);
      assert.equal(after.phase, scenario.phase);
      assert.equal(after.current_run_id, null);
      assert.deepEqual(after.workspace_recovery, recovery);
    });
  }
});

test('refresh preserves the owner and epoch of a running review through idle probes', () => {
  const run = makeRun({
    id: 'review-run',
    slotId: 'macwork-mm-4',
    status: 'reviewing',
    steps: [{ name: 'review', status: 'running' }],
  });
  const row = makeRefreshRow({ current_run_id: run.id, slot_epoch: 76 });
  const refreshed = buildFleetRefreshSnapshot(
    [row],
    [makeRefreshRow({ agent: 'idle' })],
    [run],
    'now',
  ).slots[0]!;
  assert.equal(refreshed.current_run_id, run.id);
  assert.equal(refreshed.slot_epoch, 76);
  assert.equal(refreshed.dispatchable, false);
});

test('fleet refresh preserves an unconfirmed cleanup stop with its owner and hold', () => {
  const held = makeRefreshRow({
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: 'cleanup-owner',
    cleanup_stop_unconfirmed: true,
    slot_epoch: 76,
    held_reason: 'Cleanup stop is unconfirmed',
  });
  const refreshed = buildFleetRefreshSnapshot([held], [makeRefreshRow()], [], 'now').slots[0]!;
  assert.equal(refreshed.cleanup_stop_unconfirmed, true);
  assert.equal(refreshed.cleanup_run_id, 'cleanup-owner');
  assert.equal(refreshed.current_run_id, null);
  assert.equal(refreshed.slot_epoch, 76);
  assert.equal(refreshed.lifecycle, 'held');
  assert.equal(refreshed.phase, 'occupied');
});

// The idle sweep times a run-less prepare scope on the slot row (15 min, or 2 h keep-warm);
// a refresh every few minutes would otherwise restart that window forever.
test('refresh keeps the idle prepare-scope window', () => {
  const window = { scope: '0123456789abcdef0123456789abcdef', epoch: 12, since: 1_000 };
  const idle = makeRefreshRow({
    lifecycle: 'ready',
    current_run_id: null,
    slot_epoch: 12,
    idle_prepare_scope: window,
  });
  const refreshed = buildFleetRefreshSnapshot([idle], [makeRefreshRow()], [], 'now').slots[0]!;
  assert.deepEqual(refreshed.idle_prepare_scope, window);
});

test('lost running leases quarantine only their slots and preserve healthy refresh rows', (t) => {
  t.mock.method(console, 'error', () => {});
  for (const name of ['prepare', 'dispatch', 'monitor', 'review', 'complete'] as const) {
    const run = makeRun({
      id: 'running-run',
      slotId: 'macwork-mm-4',
      status: 'reviewing',
      steps: [{ name, status: 'running' }],
    });
    for (const rows of [
      [],
      [makeRefreshRow({ slot_epoch: 76 })],
      [makeRefreshRow({ current_run_id: 'other', slot_epoch: 77 })],
    ]) {
      const snapshot = buildFleetRefreshSnapshot(
        rows,
        [makeRefreshRow(), makeRefreshRow({ slot: 'healthy' })],
        [run],
        'now',
      );
      const lost = snapshot.slots.find((row) => row.slot === run.slotId)!;
      assert.equal(lost.dispatchable, false);
      assert.equal(lost.lifecycle, 'held');
      assert.equal(lost.phase, 'occupied');
      assert.match(String(lost.held_reason), /refusing to rebuild ownership or epoch/);
      assert.notEqual(lost.current_run_id, run.id);
      if (rows[0]) {
        assert.equal(lost.slot_epoch, rows[0].slot_epoch);
        assert.equal(lost.current_run_id, rows[0].current_run_id);
      } else assert.equal('slot_epoch' in lost, false, 'bootstrap must not invent a lost epoch');
      assert.equal(snapshot.slots.find((row) => row.slot === 'healthy')!.dispatchable, true);
    }
    assert.doesNotThrow(() =>
      buildFleetRefreshSnapshot(
        [makeRefreshRow({ handoff_run_id: run.id })],
        [makeRefreshRow()],
        [run],
        'now',
      ),
    );
  }
  const request = makeRun({
    status: 'slot-finding',
    steps: [{ name: 'find-slot', status: 'running' }],
  });
  assert.doesNotThrow(() => buildFleetRefreshSnapshot([], [makeRefreshRow()], [request], 'now'));
});

test('a recorded completed release stays free during its running human gate', (t) => {
  t.mock.method(console, 'error', () => {});
  const run = makeRun({
    id: 'no-code',
    slotId: 'macwork-mm-4',
    flowType: 'fix-bug',
    status: 'human-gating',
    steps: [
      { name: 'complete', status: 'done', outputs: { slotDisposition: 'released' } },
      { name: 'human-gate', status: 'running' },
    ],
  });
  const row = makeRefreshRow({ slot_epoch: 76 });
  const free = buildFleetRefreshSnapshot([row], [makeRefreshRow()], [run], 'now').slots[0]!;
  assert.equal(free.current_run_id, null);
  assert.equal(free.slot_epoch, 76);
  assert.equal(free.lifecycle, 'ready');
  assert.equal(free.dispatchable, true);
  assert.equal(newestActiveRunForSlot([run], run.slotId!), null);
  for (const slotDisposition of ['release-deferred', 'kept-shared-slot']) {
    const pending = {
      ...run,
      steps: [
        { name: 'complete', status: 'done' as const, outputs: { slotDisposition } },
        run.steps[1]!,
      ],
    };
    assert.equal(
      buildFleetRefreshSnapshot([row], [makeRefreshRow()], [pending], 'now').slots[0]!.dispatchable,
      false,
    );
  }
});

function makeRefreshRow(overrides: Record<string, unknown> = {}) {
  return {
    slot_epoch: 0,
    handoff_run_id: null,
    slot: 'macwork-mm-4',
    machine: 'macwork',
    platform: 'ios',
    project: 'metamask-mobile-farm',
    ssh: 'LOCAL',
    dev: 'sim:OK',
    devserver: 'OK',
    device: 'mm-4',
    cdp: 'OFF',
    fixtures: '7/10',
    branch: 'TAT-3215-feat-debug-eth-position-banner',
    linked_worktree: false,
    agent: 'working',
    enabled: true,
    mode: 'dispatch',
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    task_id: null,
    task_file: null,
    current_run_id: null,
    current_flow_type: null,
    current_ticket_or_pr: null,
    current_mode: null,
    current_family_id: null,
    current_lane: null,
    current_variant: null,
    agent_contexts: undefined,
    dispatched_at: null,
    completed_at: null,
    runner: null,
    model: null,
    ...overrides,
  };
}

test('fleet refresh does not turn a requested slot into an acquired slot', () => {
  const row = makeRefreshRow();
  for (const status of ['created', 'slot-finding'] as const) {
    const requested = makeRun({ id: 'request', status, slotId: row.slot });
    assert.deepEqual(reconcileRefreshSlotRowWithActiveRun(row, requested), row);
    const claimed = reconcileRefreshSlotRowWithActiveRun(
      { ...row, current_run_id: requested.id },
      requested,
    );
    assert.equal(claimed.current_run_id, requested.id);
    assert.equal(claimed.lifecycle, 'busy');
  }
});

test('fleet refresh leaves a failed run off the slot it was released from', () => {
  const run = makeRun({ id: 'failed-run', status: 'failed' });
  const reason = 'Storage unavailable: /Volumes/disk is not mounted.';
  const released = makeRefreshRow();
  run.slotId = released.slot;
  const held = makeRefreshRow({
    lifecycle: 'held',
    phase: 'occupied',
    cleanup_run_id: run.id,
    held_reason: reason,
  });
  for (const [row, heldReason] of [
    [released, undefined],
    [held, reason],
  ] as const) {
    const refreshed: Record<string, unknown> = buildFleetRefreshSnapshot(
      [row],
      [makeRefreshRow()],
      [run],
      'now',
    ).slots[0]!;
    assert.equal(refreshed.current_run_id, null);
    assert.equal(refreshed.lifecycle, row.lifecycle);
    assert.equal(refreshed.phase, row.phase);
    assert.equal(refreshed.held_reason, heldReason);
  }
});

test('fleet refresh preserves the recorded successor over a higher-priority prior run', () => {
  const parent = makeRun({ id: 'parent', status: 'monitoring', slotId: 'fixture' });
  const successor = makeRun({ id: 'child', status: 'slot-finding', slotId: 'fixture' });
  assert.equal(
    newestActiveRunForSlot([parent, successor], 'fixture', successor.id)?.id,
    successor.id,
  );
  assert.equal(newestActiveRunForSlot([parent, successor], 'fixture', 'missing')?.id, parent.id);
});

test('fleet refresh reconciliation preserves active run ownership when status probe loses current_run_id', () => {
  const activeRun: Run = {
    ...makeRun({
      id: 'run-active',
      familyId: 'family-active',
      lane: 'comparison',
      variant: 'comparison-opus',
      flowType: 'dev',
      mode: 'autonomous',
      status: 'monitoring',
      slotId: 'macwork-mm-4',
      ticketOrPr: 'TAT-3215',
      taskFile:
        '/Users/deeeed/dev/farmslot/projects/metamask-mobile-farm/tasks/feat/tat-3215-0622-110508/TASK.md',
      metrics: {
        nudgeCount: 0,
        runner: 'claude',
        model: 'opus',
        runnerSessionId: 'session-1',
        runnerSessionPath: '/tmp/session.jsonl',
      },
      createdAt: '2026-06-22T09:05:00.569Z',
    }),
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'working',
        slotId: 'macwork-mm-4',
        runId: 'run-active',
        taskFile: '.task/feat/tat-3215-0622-110508/TASK.md',
        signalFile: '.task/feat/tat-3215-0622-110508/SIGNAL.json',
        runner: 'claude',
        model: 'opus',
        target: null,
      },
    ],
  };

  const reconciled = reconcileRefreshSlotRowWithActiveRun(makeRefreshRow(), activeRun);

  assert.equal(reconciled.current_run_id, 'run-active');
  assert.equal(reconciled.current_flow_type, 'dev');
  assert.equal(reconciled.current_ticket_or_pr, 'TAT-3215');
  assert.equal(reconciled.current_family_id, 'family-active');
  assert.equal(reconciled.current_lane, 'comparison');
  assert.equal(reconciled.current_variant, 'comparison-opus');
  assert.equal(reconciled.lifecycle, 'busy');
  assert.equal(reconciled.phase, 'working');
  assert.equal(reconciled.agent, 'working');
  assert.equal(reconciled.dispatchable, false);
  assert.equal(reconciled.runner, 'claude');
  assert.equal(reconciled.model, 'opus');
  assert.deepEqual(reconciled.agent_contexts, [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      status: 'working',
      runId: 'run-active',
      taskFile: '.task/feat/tat-3215-0622-110508/TASK.md',
      taskIdentity: 'tat-3215-0622-110508/TASK.md',
      signalFile: '.task/feat/tat-3215-0622-110508/SIGNAL.json',
      runner: 'claude',
      model: 'opus',
      target: null,
      nudgeCount: undefined,
      ctxPct: undefined,
      lastSignalAt: undefined,
      updatedAt: undefined,
    },
  ]);
  assert.equal(reconciled.task_file, 'feat/tat-3215-0622-110508/TASK.md');
});

test('fleet refresh reconciliation preserves linked_worktree from status probe', () => {
  const row = makeRefreshRow({
    linked_worktree: true,
    branch: 'wt/ff-2',
    agent: 'idle',
    lifecycle: 'ready',
  });

  assert.equal(row.linked_worktree, true);

  const reconciled = reconcileRefreshSlotRowWithActiveRun(row, null);

  assert.equal(reconciled.linked_worktree, true);
  assert.equal(reconciled.branch, 'wt/ff-2');
});

test('fleet refresh preserves gate-held publication slots as review-gate with working agent', () => {
  const gateHeldRun: Run = {
    ...makeRun({
      id: 'run-gate-held',
      flowType: 'dev',
      mode: 'autonomous',
      status: 'blocked',
      slotId: 'macwork-mm-4',
      ticketOrPr: 'TAT-3398',
    }),
    steps: [
      {
        name: 'complete',
        status: 'done',
        outputs: { slotDisposition: 'gate-held' },
      },
    ],
    decisions: [
      {
        id: 'decision-gate',
        type: 'engine_human_gate',
        title: 'Publication gate',
        description: 'Approve package',
        actions: [],
        createdAt: '2026-06-25T00:00:00Z',
      },
    ],
  };

  const reconciled = reconcileRefreshSlotRowWithActiveRun(
    makeRefreshRow({ agent: 'idle' }),
    gateHeldRun,
  );

  assert.equal(reconciled.lifecycle, 'busy');
  assert.equal(reconciled.phase, 'review-gate');
  assert.equal(reconciled.agent, 'working');
});

test('fleet refresh keeps post-approval gate-held runs on review-gate until FINALIZE completes', () => {
  const postApprovalRun: Run = {
    ...makeRun({
      id: 'run-gate-held-finalize',
      flowType: 'dev',
      mode: 'autonomous',
      status: 'completing',
      slotId: 'macwork-mm-4',
      ticketOrPr: 'TAT-3394',
    }),
    steps: [
      {
        name: 'complete',
        status: 'done',
        outputs: { slotDisposition: 'gate-held' },
      },
      { name: 'finalize', status: 'running' },
    ],
    decisions: [
      {
        id: 'decision-gate',
        type: 'engine_human_gate',
        title: 'Publication gate',
        description: 'Approve package',
        actions: [],
        createdAt: '2026-06-25T00:00:00Z',
        resolvedAt: '2026-06-25T00:05:00Z',
        resolvedAction: 'approve-publish',
      },
    ],
  };

  const reconciled = reconcileRefreshSlotRowWithActiveRun(
    makeRefreshRow({ agent: 'idle' }),
    postApprovalRun,
  );

  assert.equal(reconciled.lifecycle, 'busy');
  assert.equal(reconciled.phase, 'review-gate');
  assert.equal(reconciled.agent, 'working');
});

test('fleet refresh reconciliation does not show blocked runs as working because a stale runner process exists', () => {
  const blockedRun: Run = {
    ...makeRun({
      id: 'run-blocked',
      familyId: 'family-active',
      flowType: 'dev',
      mode: 'autonomous',
      status: 'blocked',
      slotId: 'macwork-mm-4',
      ticketOrPr: 'TAT-3215',
      taskFile:
        '/Users/deeeed/dev/farmslot/projects/metamask-mobile-farm/tasks/feat/tat-3215-0622-110508/TASK.md',
      metrics: {
        nudgeCount: 0,
        runner: 'codex',
        model: 'gpt-5.5',
        runnerSessionId: null,
        runnerSessionPath: null,
      },
      createdAt: '2026-06-22T09:05:00.569Z',
    }),
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'blocked',
        slotId: 'macwork-mm-4',
        runId: 'run-blocked',
        taskFile: '.task/feat/tat-3215-0622-110508/TASK.md',
        signalFile: '.task/feat/tat-3215-0622-110508/SIGNAL.json',
        runner: 'codex',
        model: 'gpt-5.5',
        target: null,
      },
    ],
  };

  const reconciled = reconcileRefreshSlotRowWithActiveRun(
    makeRefreshRow({ agent: 'working' }),
    blockedRun,
  );

  assert.equal(reconciled.lifecycle, 'held');
  assert.equal(reconciled.phase, 'pr-watch');
  assert.equal(reconciled.agent, 'idle');
  assert.equal(reconciled.current_run_id, 'run-blocked');
  assert.equal(reconciled.dispatchable, false);
  assert.equal(
    (reconciled.agent_contexts as unknown as Array<{ status: string }>)[0]?.status,
    'blocked',
  );
});

// ─── fleet.status honesty (staleness + ghost slots) ───

function slotStatusFixture(overrides: Partial<SlotStatus> & { slot: string }): SlotStatus {
  return {
    machine: 'macwork',
    platform: 'ios',
    project: 'farmslot-farm',
    health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: true,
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
  } as SlotStatus;
}

function fleetFixture(checkedAt: string, slots: SlotStatus[]): FleetStatus {
  return {
    checkedAt,
    slots,
    summary: {
      total: slots.length,
      ready: slots.length,
      busy: 0,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  };
}

function fleetStatusDepsFixture(fleet: FleetStatus, refreshedFleet?: FleetStatus) {
  const calls = { load: 0, refresh: 0, join: 0 };
  const refreshed = refreshedFleet ?? fleetFixture(new Date().toISOString(), fleet.slots);
  const deps: FleetStatusDeps = {
    async load() {
      calls.load += 1;
      return fleet;
    },
    async refresh() {
      calls.refresh += 1;
      return { fleet: refreshed };
    },
    async join() {
      calls.join += 1;
      return { fleet: refreshed };
    },
  };
  return { deps, calls, refreshed };
}

test('fleet staleness helpers honor the env-configured threshold', () => {
  const previous = process.env.FARMSLOT_FLEET_STALE_MS;
  try {
    delete process.env.FARMSLOT_FLEET_STALE_MS;
    assert.equal(fleetStaleThresholdMs(), 10 * 60_000);
    process.env.FARMSLOT_FLEET_STALE_MS = '1000';
    assert.equal(fleetStaleThresholdMs(), 1000);

    const now = Date.now();
    assert.equal(isFleetCheckedAtStale(new Date(now - 500).toISOString(), now), false);
    assert.equal(isFleetCheckedAtStale(new Date(now - 5_000).toISOString(), now), true);
    assert.equal(isFleetCheckedAtStale('not-a-timestamp', now), true);
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_FLEET_STALE_MS;
    else process.env.FARMSLOT_FLEET_STALE_MS = previous;
  }
});

test('fleet.status forceRefresh triggers a real re-probe, not a file re-read', async () => {
  const stale = fleetFixture(new Date(0).toISOString(), [
    slotStatusFixture({ slot: 'macwork-ff-1' }),
  ]);
  const { deps, calls, refreshed } = fleetStatusDepsFixture(stale);

  const result = await fleetStatus({ forceRefresh: true }, deps);

  assert.equal(calls.refresh, 1);
  assert.equal(calls.load, 0);
  assert.equal(result.fleet.checkedAt, refreshed.checkedAt);
});

test('a forced health generation returns while optional workspace inspection remains pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stale = fleetFixture(new Date(0).toISOString(), [slotStatusFixture({ slot: 'proof' })]);
  const fresh = { ...stale, checkedAt: new Date().toISOString() };
  let current = stale;
  let finishHealth: (result: FleetStatusResult) => void = () => assert.fail('Health gate missing');
  const health = new Promise<FleetStatusResult>((resolve) => {
    finishHealth = resolve;
  });
  let finishWorkspace: (fleet: FleetStatus) => void = () => assert.fail('Workspace gate missing');
  const workspace = new Promise<FleetStatus>((resolve) => {
    finishWorkspace = resolve;
  });
  let refreshes = 0;
  let workspaceReads = 0;
  const deps: FleetStatusDeps = {
    load: async () => current,
    refresh: () => {
      refreshes++;
      return health;
    },
    workspaces: {
      read: (fleet) => fleet,
      refresh: () => {
        workspaceReads++;
        return workspace;
      },
    },
  };
  const pending = fleetStatus({ forceRefresh: true }, deps);
  let completed = false;
  void pending.then(() => {
    completed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 1);
  assert.equal(completed, false, 'force must wait for a real health generation');
  current = fresh;
  finishHealth({ fleet: fresh });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const deadline = new Promise<'workspace blocked health'>((resolve) =>
    setTimeout(() => resolve('workspace blocked health'), 10),
  );
  t.mock.timers.tick(10);
  try {
    const result = await Promise.race([pending, deadline]);
    assert.ok(typeof result !== 'string', 'Optional workspace inspection blocked fresh health');
    assert.equal(result.fleet.checkedAt, fresh.checkedAt);
    await fleetStatus(undefined, deps);
    assert.equal(workspaceReads, 1, 'force and cached readers share the same workspace owner');
  } finally {
    finishWorkspace(fresh);
    await pending;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

test('forced health queues a workspace follow-up when the previous observation is still pending', async () => {
  let current = fleetFixture(new Date().toISOString(), [
    slotStatusFixture({ slot: 'proof', headSha: 'old' }),
  ]);
  const next = { ...current, slots: [slotStatusFixture({ slot: 'proof', headSha: 'new' })] };
  let release: () => void = () => assert.fail('Workspace gate missing');
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const observed: Array<string | undefined> = [];
  const deps: FleetStatusDeps = {
    load: async () => current,
    refresh: async () => {
      current = next;
      return { fleet: next };
    },
    workspaces: {
      read: (fleet) => fleet,
      refresh: async (fleet) => {
        observed.push(fleet.slots[0]?.headSha);
        if (observed.length === 1) await held;
        return fleet;
      },
    },
  };
  try {
    await fleetStatus(undefined, deps);
    await fleetStatus({ forceRefresh: true }, deps);
    assert.deepEqual(observed, ['old']);
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(observed, ['old', 'new']);
  } finally {
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

test('fresh fleet.status passes through without stale flag or background refresh', async () => {
  const fresh = fleetFixture(new Date().toISOString(), [
    slotStatusFixture({ slot: 'macwork-ff-1' }),
  ]);
  const { deps, calls } = fleetStatusDepsFixture(fresh);

  const result = await fleetStatus(undefined, deps);

  assert.equal(result.fleet.stale, undefined);
  assert.equal(result.fleet.slots[0].dispatchable, true);
  assert.equal(calls.refresh, 0);
});

test('monitor-owned observations publish current owners and coalesce without echoing cached events', async () => {
  let current = fleetFixture(new Date().toISOString(), [
    slotStatusFixture({ slot: 'observed', currentRunId: 'earlier-owner' }),
  ]);
  let resume: () => void = () => assert.fail('Observation gate missing');
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let reads = 0;
  const published: FleetStatus[] = [];
  const deps: FleetStatusDeps = {
    load: async () => current,
    refresh: async () => assert.fail('A fresh status must not re-probe the fleet'),
    workspaces: {
      read: (fleet) => fleet,
      refresh: async (fleet) => {
        reads++;
        await held;
        return fleet;
      },
    },
  };
  const publish = (fleet: FleetStatus) => published.push(fleet);
  setFleetWorkspacePublisher(publish);
  try {
    // The monitor has no per-request publisher. Server initialization registers
    // the completion broadcaster before either monitor or UI requests run.
    const first = await fleetStatus(undefined, deps);
    const second = await fleetStatus(undefined, deps, publish);
    assert.equal(first.fleet, current);
    assert.equal(second.fleet, current);
    assert.equal(reads, 1, 'Concurrent status reads must share their background observation');
    assert.equal(published.length, 0);
    current = fleetFixture(new Date(0).toISOString(), [
      slotStatusFixture({
        slot: 'observed',
        currentRunId: 'current-owner',
        workspaceError: 'Observation unavailable',
      }),
    ]);
  } finally {
    resume();
    await new Promise<void>((resolve) => setImmediate(resolve));
    setFleetWorkspacePublisher(undefined);
  }
  assert.equal(published.length, 1);
  assert.equal(published[0]?.slots[0]?.currentRunId, 'current-owner');
  assert.equal(published[0]?.stale, true);
  assert.equal(published[0]?.slots[0]?.dispatchable, false);
  // Use a fresh status again: the same completed cache must not broadcast an
  // identical event that would invalidate and request itself indefinitely.
  current = { ...current, checkedAt: new Date().toISOString() };
  await fleetStatus(undefined, deps, publish);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(published.length, 1);
});

test('stale fleet.status marks stale, disables dispatch, and kicks a background refresh', async () => {
  const stale = fleetFixture(new Date(0).toISOString(), [
    slotStatusFixture({ slot: 'macwork-ff-1' }),
    slotStatusFixture({ slot: 'macwork-ff-2' }),
  ]);
  const { deps, calls } = fleetStatusDepsFixture(stale);

  const result = await fleetStatus(undefined, deps);

  assert.equal(result.fleet.stale, true);
  assert.ok(result.fleet.slots.every((slot) => slot.dispatchable === false));
  // F306: the kick joins a running refresh; it never queues a follow-up probe.
  assert.equal(calls.join, 1);
  assert.equal(calls.refresh, 0);
});

test('slots absent from live pools are marked missingFromPool and never dispatchable', () => {
  const fleet = fleetFixture(new Date().toISOString(), [
    slotStatusFixture({ slot: 'macwork-ff-1' }),
    slotStatusFixture({ slot: 'ghost-slot-9' }),
  ]);

  const marked = markGhostSlots(fleet, new Set(['macwork-ff-1']));

  const live = marked.slots.find((slot) => slot.slot === 'macwork-ff-1');
  const ghost = marked.slots.find((slot) => slot.slot === 'ghost-slot-9');
  assert.equal(live?.missingFromPool, undefined);
  assert.equal(live?.dispatchable, true);
  assert.equal(ghost?.missingFromPool, true);
  assert.equal(ghost?.dispatchable, false);
  // No live pools at all (empty install) — nothing may be prepared/dispatched.
  const emptied = markGhostSlots(fleet, new Set());
  assert.ok(emptied.slots.every((slot) => slot.missingFromPool === true));
});

test('forceRefresh results that stay stale are still served honestly without re-kicking refresh', async () => {
  // Empty-pool installs: fleetRefresh returns the old snapshot unchanged.
  const oldSnapshot = markGhostSlots(
    fleetFixture(new Date(0).toISOString(), [slotStatusFixture({ slot: 'ghost-slot-9' })]),
    new Set(),
  );
  const { deps, calls } = fleetStatusDepsFixture(oldSnapshot, oldSnapshot);

  const result = await fleetStatus({ forceRefresh: true }, deps);

  assert.equal(calls.refresh, 1);
  assert.equal(result.fleet.stale, true);
  assert.ok(result.fleet.slots.every((slot) => slot.dispatchable === false));
  assert.equal(result.fleet.slots[0].missingFromPool, true);
});

test('stale all-ghost fleets do not spin background no-op refreshes', async () => {
  const allGhosts = markGhostSlots(
    fleetFixture(new Date(0).toISOString(), [slotStatusFixture({ slot: 'ghost-slot-9' })]),
    new Set(),
  );
  const { deps, calls } = fleetStatusDepsFixture(allGhosts, allGhosts);

  const result = await fleetStatus(undefined, deps);

  assert.equal(result.fleet.stale, true);
  assert.equal(calls.refresh + calls.join, 0);
});

test('dispatch slot selection never treats ghost slots as free', () => {
  const ghost = slotStatusFixture({ slot: 'ghost-slot-9', missingFromPool: true });
  const live = slotStatusFixture({ slot: 'macwork-ff-1' });
  assert.equal(isFreeSlot(ghost), false);
  assert.equal(isFreeSlot(live), true);
});

test('resolveSlot failures teach the escape with a structured userAction', async () => {
  await assert.rejects(
    () => resolveSlot('definitely-not-a-real-slot-xyz'),
    (err: unknown) => {
      assert.ok(err instanceof SlotConfigError);
      assert.ok(['SLOT_NOT_FOUND', 'POOL_DIR_NOT_FOUND'].includes(err.code));
      assert.ok(err.userAction && err.userAction.length > 0);
      assert.match(err.userAction, /farmslot doctor|farmslot fleet refresh|farmslot project add/u);
      return true;
    },
  );
});

test('reconcileRefreshSlotRowWithActiveRun preserves a releasing fence over the active run phase', () => {
  const row = makeRefreshRow({
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'teardown-owner',
  });
  const reconciled = reconcileRefreshSlotRowWithActiveRun(
    row,
    makeRun({
      id: 'active-run',
      status: 'monitoring',
      flowType: 'fix-bug',
    }),
  );
  assert.equal(reconciled.phase, 'releasing', 'fence preserved');
  assert.equal(reconciled.current_run_id, 'teardown-owner', 'owner untouched');
  assert.equal(reconciled.dispatchable, false);
});

test('reconcileRefreshSlotRowWithActiveRun does not resurrect a cleanly released row', () => {
  const row = makeRefreshRow({ lifecycle: 'ready', phase: null, current_run_id: null });
  const reconciled = reconcileRefreshSlotRowWithActiveRun(row, {
    id: 'ci-watcher',
    status: 'ci-watching',
    flowType: 'fix-bug',
    steps: [],
    decisions: [],
    metrics: {},
  } as never);
  assert.equal(reconciled.current_run_id, null, 'released slot stays free');
  assert.equal(reconciled.lifecycle, 'ready');
});

test('preserveClaimedRowsUnknownToProbe keeps live claims a stale refresh never probed', () => {
  const rows = [
    { slot: 'probed-slot', current_run_id: 'run-x', lifecycle: 'busy' },
    { slot: 'new-claimed', current_run_id: 'run-y', lifecycle: 'busy', slot_epoch: 1 },
    { slot: 'new-reserved', handoff_run_id: 'run-z' },
    { slot: 'pool-removed', lifecycle: 'ready', current_run_id: null },
    // Ownership markers are required: a busy row with neither owner nor
    // reservation is a ghost and must not be preserved forever.
    { slot: 'ownerless-busy', lifecycle: 'busy', current_run_id: null },
  ];
  const preserved = preserveClaimedRowsUnknownToProbe(rows, new Set(['probed-slot']));
  assert.deepEqual(
    preserved.map((r) => r.slot),
    ['new-claimed', 'new-reserved'],
    'claimed/reserved unknown rows survive; probed and pool-removed rows do not',
  );
});

test('buildRefreshSlotRow carries the handoff reservation and epoch through a refresh', () => {
  const probe = {
    slot: 'macwork-mm-4',
    machine: 'macwork',
    platform: 'ios',
    project: 'metamask-mobile-farm',
    ssh: 'LOCAL',
    dev: 'sim:OK',
    devserver: 'OK',
    device: 'mm-4',
    cdp: 'OFF',
    fixtures: '7/10',
    branch: 'feat-branch',
    agent: 'working',
    enabled: true,
    mode: 'dispatch',
    dispatchable: false,
  };
  const row = buildRefreshSlotRow(probe, {
    lifecycle: 'busy',
    phase: 'working',
    current_run_id: 'prior-owner',
    slot_epoch: 4,
    handoff_run_id: 'incoming-run',
    close_fence: { run_id: 'prior-owner', token: 'close-1' },
  });
  assert.deepEqual(row.close_fence, { run_id: 'prior-owner', token: 'close-1' });
  assert.equal(row.handoff_run_id, 'incoming-run', 'reservation survives refresh');
  assert.equal(row.slot_epoch, 4, 'epoch survives refresh');
  assert.equal(row.current_run_id, 'prior-owner', 'ownership survives refresh');
});

test('buildRefreshSlotRow records only the current probe repo blocker', () => {
  const probe = {
    slot: 'macpro-mm-pixel6',
    machine: 'macpro',
    platform: 'android',
    project: 'metamask-mobile-farm',
    ssh: 'OK',
    dev: 'emu:OK',
    devserver: 'OK',
    device: 'pixel6',
    cdp: 'OFF',
    fixtures: 'OK',
    branch: 'release/8.14.0',
    agent: 'idle',
    enabled: true,
    mode: 'dispatch',
    dispatchable: false,
    repoBlocker: "repo has no default branch 'main' (neither local nor origin/main); fetch origin",
  };
  assert.equal(buildRefreshSlotRow(probe, { lifecycle: 'ready' }).repo_blocker, probe.repoBlocker);
  const repaired = { ...probe, dispatchable: true, repoBlocker: undefined };
  assert.equal(
    'repo_blocker' in buildRefreshSlotRow(repaired, { lifecycle: 'ready' }),
    false,
    'a repaired repo clears the blocker on the next refresh',
  );
});

test('a fleet refresh that observed the slot before a restore re-probe keeps the newer verdict', () => {
  const probe = {
    slot: 'mini-core-3',
    machine: 'mini',
    platform: 'cli',
    project: 'metamask-core-farm',
    ssh: 'OK',
    dev: '-',
    devserver: '-',
    device: '-',
    cdp: '-',
    fixtures: 'OK',
    branch: 'eval/trial',
    agent: 'idle',
    enabled: true,
    mode: 'dispatch',
    dispatchable: false,
    repoBlocker: 'isolated for blind trial trial-1',
    // The refresh probed while the trial still held the slot ...
    repoObservedAt: '2026-11-14T09:58:30.000Z',
  };
  // ... and the restore re-probed it clean afterwards.
  const restored = { lifecycle: 'ready', repo_observed_at: '2026-11-14T09:58:35.000Z' };
  const row = buildRefreshSlotRow(probe, restored);
  assert.equal('repo_blocker' in row, false, 'the older isolated verdict is not published');
  assert.equal(row.repo_observed_at, restored.repo_observed_at);
  // A refresh that observed after the re-probe publishes its own verdict.
  const later = { ...probe, repoObservedAt: '2026-11-14T09:59:00.000Z' };
  assert.equal(buildRefreshSlotRow(later, restored).repo_blocker, probe.repoBlocker);
  // A refresh without a readable repo probe keeps the saved verdict.
  const unread = { ...probe, repoBlocker: undefined, repoObservedAt: undefined };
  const kept = buildRefreshSlotRow(unread, {
    lifecycle: 'ready',
    repo_blocker: 'saved',
    repo_observed_at: restored.repo_observed_at,
  });
  assert.equal(kept.repo_blocker, 'saved');
});

test('buildRefreshSlotRow carries the harness readiness record through a refresh', () => {
  const probe = {
    slot: 'macwork-mm-4',
    machine: 'macwork',
    platform: 'ios',
    project: 'metamask-mobile-farm',
    ssh: 'LOCAL',
    dev: 'sim:OK',
    devserver: 'OK',
    device: 'mm-4',
    cdp: 'OFF',
    fixtures: '7/10',
    branch: 'main',
    agent: 'idle',
    enabled: true,
    mode: 'dispatch',
    dispatchable: true,
  };
  const readiness = {
    schemaVersion: 1 as const,
    harness: {
      name: 'mm-harness',
      version: '0.51.4',
      source: 'pool env',
      executable: '/x/mm-harness',
    },
    platform: 'mobile',
    steps: [{ id: 'verify', command: 'mm-harness verify', status: 'pass' as const, exitCode: 0 }],
    ready: true,
    recordedAt: '2026-09-14T00:00:00Z',
  };
  assert.deepEqual(
    buildRefreshSlotRow(probe, { lifecycle: 'ready', readiness }).readiness,
    readiness,
    'a probe refresh keeps the record prepare wrote',
  );
  assert.equal(
    buildRefreshSlotRow(probe, { lifecycle: 'ready', readiness: null }).readiness,
    null,
    'an explicit null (harness wrote none) survives too',
  );
  assert.equal(
    'readiness' in buildRefreshSlotRow(probe, { lifecycle: 'ready' }),
    false,
    'a slot that never had a record does not grow the key',
  );
});

test('buildRefreshSlotRow carries teardown bookkeeping while its phase survives', () => {
  // Refresh rebuilds every row from probes plus a fixed list of carried
  // fields. The releasing stamp and cleanup token were missing from that list,
  // so a refresh during a teardown erased both: the teardown's finalize CAS
  // then refused (token mismatch) and the reconciler could not age the fence.
  // That left macpro-mm-4 and macpro-mm-6 fenced 'releasing' for good.
  const probe = {
    slot: 'macpro-mm-4',
    machine: 'macpro',
    platform: 'ios',
    project: 'metamask-mobile-farm',
    ssh: 'OK',
    dev: 'sim:OK',
    devserver: 'OK',
    device: 'mm-4',
    cdp: 'OFF',
    fixtures: '7/10',
    branch: 'main',
    agent: 'idle',
    enabled: true,
    mode: 'dispatch',
    dispatchable: false,
  };
  const since = '2026-10-03T21:00:00.000Z';
  const fenced = buildRefreshSlotRow(probe, {
    lifecycle: 'busy',
    phase: 'releasing',
    current_run_id: 'run-tearing-down',
    releasing_since: since,
    cleanup_release_token: 'token-1',
    release_gateway_instance: 'gateway-instance',
  });
  assert.equal(fenced.phase, 'releasing');
  assert.equal(fenced.releasing_since, since, 'stamp survives refresh');
  assert.equal(fenced.cleanup_release_token, 'token-1', 'finalize token survives refresh');
  assert.equal(
    fenced.release_gateway_instance,
    'gateway-instance',
    'restart identity survives refresh',
  );

  const disabled = buildRefreshSlotRow(
    { ...probe, mode: 'disabled' },
    { lifecycle: 'busy', phase: 'releasing', releasing_since: since, cleanup_release_token: 't' },
  );
  assert.equal(disabled.phase, null);
  assert.equal('releasing_since' in disabled, false, 'no fence, no stamp');
  assert.equal('cleanup_release_token' in disabled, false);

  const occupied = buildRefreshSlotRow(probe, {
    lifecycle: 'held',
    phase: 'occupied',
    held_reason: 'Tmux session x uses the slot repository',
    cleanup_run_id: 'settled-owner',
  });
  assert.equal(occupied.held_reason, 'Tmux session x uses the slot repository');
  assert.equal(occupied.cleanup_run_id, 'settled-owner');
  assert.equal(
    'held_reason' in buildRefreshSlotRow(probe, { lifecycle: 'ready', held_reason: 'stale' }),
    false,
    'a reason outlives nothing it no longer explains',
  );
});

test('fleet refresh leaves the slot free when a gate park released its ownership', () => {
  const gateParkedRun: Run = {
    ...makeRun({
      id: 'run-gate-parked',
      flowType: 'dev',
      mode: 'autonomous',
      status: 'human-gating',
      slotId: 'macwork-mm-4',
      ticketOrPr: 'TAT-3400',
    }),
    steps: [{ name: 'complete', status: 'done', outputs: { slotDisposition: 'gate-held' } }],
    park: {
      version: 1,
      operationId: 'park-1',
      previewId: 'preview-1',
      runId: 'run-gate-parked',
      generation: 1,
      machine: 'macwork',
      slotId: 'macwork-mm-4',
      mode: 'release',
      phase: 'parked',
      slotDisposition: 'freed',
      slotFreedAt: '2026-09-04T00:00:10.000Z',
      prePauseStatus: 'human-gating',
      prePauseCurrentStep: { index: 1, name: 'human-gate', status: 'running' },
      resourceManifest: {
        capturedAt: '2026-09-04T00:00:00.000Z',
        resources: [],
        capabilityLeases: [],
      },
      recoveryHandle: null,
      errors: [],
      residuals: { runner: 'stopped', resources: [] },
      createdAt: '2026-09-04T00:00:00.000Z',
      updatedAt: '2026-09-04T00:00:10.000Z',
    },
  };

  // A gate-parked run is still active and still satisfies
  // blocksGateHeldSlotRelease, but it no longer owns the slot.
  assert.equal(newestActiveRunForSlot([gateParkedRun], 'macwork-mm-4'), null);
  const stillHolding: Run = {
    ...gateParkedRun,
    park: { ...gateParkedRun.park!, slotFreedAt: undefined },
  };
  assert.equal(newestActiveRunForSlot([stillHolding], 'macwork-mm-4')?.id, 'run-gate-parked');

  const row = makeRefreshRow({
    agent: 'idle',
    lifecycle: 'ready',
    phase: null,
    current_run_id: null,
    dispatchable: true,
  });
  const reconciled = reconcileRefreshSlotRowWithActiveRun(
    row,
    newestActiveRunForSlot([gateParkedRun], 'macwork-mm-4'),
  );

  // The probe row wins untouched: no rebind to the parked run, no review-gate
  // republish, and the slot stays dispatchable for the next run.
  assert.equal(reconciled.lifecycle, 'ready');
  assert.equal(reconciled.phase, null);
  assert.equal(reconciled.agent, 'idle');
  assert.equal(reconciled.current_run_id, null);
  assert.equal(reconciled.dispatchable, true);
  assert.equal(isFreeSlot(fleetSlotFromRow(reconciled)), true);

  // Without the release the same run still holds the slot as review-gate.
  const held = reconcileRefreshSlotRowWithActiveRun(
    makeRefreshRow({ agent: 'idle', lifecycle: 'ready', phase: null, current_run_id: null }),
    newestActiveRunForSlot([stillHolding], 'macwork-mm-4'),
  );
  assert.equal(held.lifecycle, 'busy');
  assert.equal(held.phase, 'review-gate');
  assert.equal(held.current_run_id, 'run-gate-parked');
});

/** Minimal SlotStatus projection of a refresh row, for the dispatch gate. */
function fleetSlotFromRow(row: { lifecycle: string; agent: string }): SlotStatus {
  return {
    slot: 'macwork-mm-4',
    lifecycle: row.lifecycle,
    agent: row.agent,
  } as unknown as SlotStatus;
}

// ─── ADR-054 free-slot: the head probe must not confuse its two values ───

test('the git head probe labels its values so a missing one cannot shift the other', () => {
  assert.deepEqual(parseGitHeadProbe('sha=abc123\nref=wt/ff-1\n'), {
    branch: 'wt/ff-1',
    headSha: 'abc123',
  });

  // The failure the labels exist to prevent: positional parsing of two
  // concatenated rev-parse outputs turned the commit into the branch name when
  // the first command printed nothing.
  assert.deepEqual(parseGitHeadProbe('sha=\nref=wt/ff-1\n'), { branch: 'wt/ff-1' });
  assert.deepEqual(parseGitHeadProbe('sha=abc123\nref=\n'), { branch: '-', headSha: 'abc123' });
  assert.deepEqual(parseGitHeadProbe(''), { branch: '-' });

  // A detached checkout reports the literal HEAD, and the commit is what
  // distinguishes it from any other detached slot.
  assert.deepEqual(parseGitHeadProbe('sha=deadbeef\nref=HEAD\n'), {
    branch: 'HEAD',
    headSha: 'deadbeef',
  });

  // Order is not assumed either.
  assert.deepEqual(parseGitHeadProbe('ref=main\nsha=abc\n'), { branch: 'main', headSha: 'abc' });
});

test('the git head probe command asks for both values in one exec', () => {
  const cmd = gitHeadProbeCommand('/repo');
  assert.match(cmd, /rev-parse HEAD/);
  assert.match(cmd, /rev-parse --abbrev-ref HEAD/);
  // `printf 'sha=%s\n' "$(...)"`, not a bare `printf 'sha='` followed by the
  // command: the bare form emits no newline when rev-parse prints nothing, so
  // the next label lands on the same line and the two values merge.
  assert.match(cmd, /printf 'sha=%s\\n' "\$\(/);
  assert.match(cmd, /printf 'ref=%s\\n' "\$\(/);
  assert.doesNotMatch(cmd, /printf 'sha=';/);
});

test('a branch refresh writes the commit too, not just the branch name', () => {
  // A detached slot keeps reporting the same branch name forever, so a
  // branch-only comparison sees "no change" while the commit underneath moved.
  assert.deepEqual(
    slotHeadRefreshUpdate(
      { branch: 'HEAD', headSha: 'sha-parked' },
      { branch: 'HEAD', headSha: 'sha-successor' },
    ),
    { branch: 'HEAD', head_sha: 'sha-successor' },
  );
  // Genuinely unchanged writes nothing.
  assert.equal(
    slotHeadRefreshUpdate({ branch: 'main', headSha: 'abc' }, { branch: 'main', headSha: 'abc' }),
    null,
  );
  // A head the probe could not read clears the stale one rather than keeping it.
  assert.deepEqual(slotHeadRefreshUpdate({ branch: 'main', headSha: 'abc' }, { branch: 'main' }), {
    branch: 'main',
    head_sha: null,
  });
  // First refresh after deploy, when the cached row has no commit yet.
  assert.deepEqual(slotHeadRefreshUpdate({ branch: 'main' }, { branch: 'main', headSha: 'abc' }), {
    branch: 'main',
    head_sha: 'abc',
  });
});

// F306, macpro-audiolab-1: a pool edit landing while a refresh ran was absorbed by it, and the slot
// kept a stale row until something else refreshed.
test('a refresh asked for while one runs gets one more run after it, shared by every caller (F306)', async () => {
  const finish: Array<(fail?: boolean) => void> = [];
  const { refresh } = withFollowUpRefresh(
    () =>
      new Promise<number>((resolve, reject) =>
        finish.push((fail) => (fail ? reject(new Error('probe failed')) : resolve(finish.length))),
      ),
  );
  const settle = async (runs: number) => {
    for (let turn = 0; turn < 10 && finish.length < runs; turn++) await new Promise(setImmediate);
  };
  const first = refresh();
  const during = [refresh(), refresh()];
  assert.equal(finish.length, 1, 'the second and third calls wait for the running one');
  finish[0]!(true);
  await assert.rejects(first, /probe failed/, "the first caller gets its run's failure");
  await settle(2);
  assert.equal(finish.length, 2, 'one follow-up run starts after it, even after a failure');
  const duringFollowUp = refresh();
  finish[1]!();
  assert.deepEqual(await Promise.all(during), [2, 2], 'both callers shared it');
  await settle(3);
  assert.equal(finish.length, 3, 'a call during the follow-up gets one more run');
  finish[2]!();
  assert.equal(await duringFollowUp, 3);
});

test('a refresh joined while one runs shares that run and starts nothing more (F306)', async () => {
  const finish: Array<() => void> = [];
  const { join } = withFollowUpRefresh(
    () => new Promise<number>((resolve) => finish.push(() => resolve(finish.length))),
  );
  const running = join();
  const joined = join();
  finish[0]!();
  assert.deepEqual(await Promise.all([running, joined]), [1, 1]);
  for (let turn = 0; turn < 10; turn++) await new Promise(setImmediate);
  assert.equal(finish.length, 1, 'no follow-up run');
  const idle = join();
  assert.equal(finish.length, 2, 'with nothing running, a join starts one');
  finish[1]!();
  assert.equal(await idle, 2);
});

test("one slot's broken config doesn't fail its host's SSH check for every slot (F306)", async () => {
  const pool = (machine: string, ids: string[]): RawPoolJson => ({
    machine,
    project: 'audiolab',
    platform: 'ios',
    os: 'darwin',
    host: `${machine}.invalid`,
    ssh_user: 'operator',
    slots: ids.map((id) => ({ id, enabled: true, repo: `/repos/${id}`, session: id })),
  });
  const broken = new Set(['remote-1', 'dead-1', 'dead-2']);
  const reached: string[] = [];
  const status = await checkSSHPerMachine(
    [pool('remote', ['remote-1', 'remote-2']), pool('dead', ['dead-1', 'dead-2'])],
    async (slotId) => {
      if (broken.has(slotId)) throw new Error(`Duplicate resource field 'port' in slot ${slotId}`);
      return makeVars({ slotId });
    },
    async (vars) => {
      reached.push(vars.slotId);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  );
  assert.equal(status.get('remote.invalid'), 'ok', 'reached through the slot that loads');
  assert.deepEqual(reached, ['remote-2']);
  assert.equal(status.get('dead.invalid'), 'unloadable', 'no slot loads: no SSH verdict at all');
});

test('a host whose slots are all held is skipped even when they name a mode', async () => {
  const reached: string[] = [];
  const status = await checkSSHPerMachine(
    [
      {
        machine: 'held',
        project: 'audiolab',
        platform: 'ios',
        os: 'darwin',
        host: 'held.invalid',
        ssh_user: 'operator',
        slots: [
          {
            id: 'held-1',
            mode: 'dispatch',
            enabled: false,
            repo: '/repos/held-1',
            session: 'held-1',
          },
          {
            id: 'held-2',
            mode: 'custom',
            enabled: false,
            repo: '/repos/held-2',
            session: 'held-2',
          },
        ],
      },
    ],
    async (slotId) => makeVars({ slotId }),
    async (vars) => {
      reached.push(vars.slotId);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  );
  assert.equal(status.get('held.invalid'), 'skip');
  assert.deepEqual(reached, [], 'no held slot is probed');
});

test('a pool read mid-write is read again; one still unreadable is reported with its last good slots (F306)', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fleet-pools-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pool = JSON.stringify({
    machine: 'macpro',
    host: 'macpro.local',
    project: 'audiolab',
    slots: [{ id: 'macpro-audiolab-1', resources: { 'ios-sim': { simulator: 'audiolab-1' } } }],
  });
  await writeFile(path.join(directory, 'macpro.json'), pool);
  const pauses: number[] = [];
  const pause = async (ms: number) => void pauses.push(ms);
  let reads = 0;
  const midWrite = await loadAllPools(
    directory,
    async () => (++reads === 1 ? pool.slice(0, 40) : pool),
    pause,
  );
  assert.equal(midWrite.pools.length, 1, 'the second read parses');
  assert.deepEqual(midWrite.unread.errors, []);
  assert.equal(pauses.length, 1);

  const truncated = await loadAllPools(directory, async () => pool.slice(0, 40), pause);
  assert.equal(truncated.pools.length, 0);
  assert.equal(truncated.unread.errors[0]?.file, 'macpro.json');
  assert.match(truncated.unread.errors[0]?.error ?? '', /JSON/);
  assert.deepEqual([...truncated.unread.slots], ['macpro-audiolab-1']);
});

test('a refresh keeps the rows of slots whose pool could not be read, and names the pool (F306)', () => {
  const lastGood = {
    slot: 'macpro-audiolab-1',
    machine: 'macpro',
    lifecycle: 'ready',
    resources: { 'ios-sim': { simulator: 'audiolab-1' }, 'dev-server': { port: 7361 } },
  };
  const error = { file: 'macpro.json', error: 'Unterminated string in JSON at position 23768' };
  const snapshot = buildFleetRefreshSnapshot(
    [lastGood, { slot: 'retired', machine: 'x' }],
    [],
    [],
    'now',
    {
      errors: [error],
      slots: new Set(['macpro-audiolab-1']),
    },
  );
  assert.deepEqual(snapshot.slots, [lastGood], 'unchanged, resources included');
  assert.deepEqual(snapshot.pool_errors, [error]);
  assert.equal(buildFleetRefreshSnapshot([], [], [], 'now').pool_errors, undefined);
});

test('a slot whose config could not be loaded carries the error on its row (F306)', () => {
  const row = buildRefreshSlotRow(
    { ...makeRefreshRow(), configError: "Duplicate resource field 'port' in slot macwork-mm-4" },
    {},
  );
  assert.equal(row.config_error, "Duplicate resource field 'port' in slot macwork-mm-4");
  assert.equal(buildRefreshSlotRow(makeRefreshRow(), {}).config_error, undefined);
});

test('fleet refresh preserves the durable parked inventory independently of recovery', () => {
  const parked_work = {
    namespace: 'refs/farmslot/parked/proof/',
    repoKey: 'repository',
    count: 2,
    latestRef: 'refs/farmslot/parked/proof/run/snapshot',
    latestAt: '2026-11-13T00:00:00Z',
  };
  const before = makeRefreshRow({ parked_work });
  const refreshed = buildFleetRefreshSnapshot([before], [makeRefreshRow()], [], 'now').slots[0];
  assert.deepEqual(refreshed.parked_work, parked_work);
});

test("a fleet refresh leaves a warm child's parent row alone until the child claims it", (t) => {
  const lost = t.mock.method(console, 'error', () => {});
  const child: Run = {
    ...makeRun({
      id: 'warm-child',
      slotId: 'macwork-mm-4',
      status: 'dispatching',
      parentRunId: 'parent-run',
      steps: [{ name: 'dispatch', status: 'running' }],
    }),
    engineState: { generation: 0, flags: { warmSessionReuse: true } },
  };
  const hold = makeRefreshRow({
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: 'parent-run',
    held_reason: activeRunOnSlotReason(child.id),
    slot_epoch: 80,
  });
  const held = buildFleetRefreshSnapshot([hold], [makeRefreshRow()], [child], 'now').slots[0]!;
  assert.equal(held.held_reason, activeRunOnSlotReason(child.id), 'the child can still claim it');
  assert.equal(held.current_run_id, null);
  assert.equal(held.cleanup_run_id, 'parent-run');
  assert.equal(held.slot_epoch, 80);
  const owned = makeRefreshRow({ lifecycle: 'busy', current_run_id: 'parent-run', slot_epoch: 81 });
  const kept = buildFleetRefreshSnapshot([owned], [makeRefreshRow()], [child], 'now').slots[0]!;
  assert.equal(kept.current_run_id, 'parent-run', 'the refresh does not bind the child');
  assert.equal(kept.slot_epoch, 81);
  assert.equal(lost.mock.callCount(), 0, 'no lost lease is reported for the child');
  // A child past its dispatch that loses its lease to its parent's row is still quarantined.
  const monitoring: Run = {
    ...child,
    status: 'monitoring',
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'running' },
    ],
  };
  const quarantined = buildFleetRefreshSnapshot([owned], [makeRefreshRow()], [monitoring], 'now')
    .slots[0]!;
  assert.match(String(quarantined.held_reason), /lost its lease/);
});
