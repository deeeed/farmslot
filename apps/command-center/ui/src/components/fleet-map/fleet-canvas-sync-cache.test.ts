import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineHealth, PendingDecision, RunListRow, SlotStatus } from '@farmslot/protocol';

import { FleetCanvasSyncCache, type FleetSyncInputs } from './fleet-canvas-sync-cache.js';

function makeSlot(slot = 'slot-1'): SlotStatus {
  return {
    slot,
    machine: 'mini',
    project: 'farmslot',
    platform: 'browser',
    health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'working',
    enabled: true,
    dispatchable: true,
    lifecycle: 'busy',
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
  };
}

function makeMachineHealth(machine = 'mini'): MachineHealth {
  return {
    machine,
    online: true,
    headroom: 'green',
  };
}

function makeRun(id = 'run-1', slotId: string | null = 'slot-1'): RunListRow {
  return {
    id,
    familyId: 'family-1',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'created',
    project: 'farmslot',
    ticketOrPr: 'PR-1',
    slotId,
    branch: 'main',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
    createdAt: '2026-05-14T00:00:00.000Z',
    updatedAt: '2026-05-14T00:00:00.000Z',
  };
}

function makeDecision(id: string, slotId: string | null = 'slot-1'): PendingDecision {
  return {
    id,
    type: 'plan_confirmation',
    slotId,
    title: 'Approve',
    description: 'Check',
    context: {},
    actions: [],
    createdAt: '2026-05-14T00:00:00.000Z',
  };
}

function makeInputs(overrides: Partial<FleetSyncInputs> = {}): FleetSyncInputs {
  const slot = makeSlot('slot-1');
  const machine = makeMachineHealth('mini');
  const run = makeRun('run-1', 'slot-1');
  const decision = makeDecision('dec-1', 'slot-1');

  return {
    slots: [slot],
    machines: [machine],
    runs: [run],
    decisions: [decision],
    queueItems: [],
    backlogItems: [],
    workGraphs: [],
    resolveSlotRun: (slotId) => (slotId === 'slot-1' ? run : null),
    ...overrides,
  };
}

test('FleetCanvasSyncCache preserves derived Map references when inputs are unchanged', () => {
  const cache = new FleetCanvasSyncCache();
  let resolveCalls = 0;
  const matchedRun = makeRun('run-1', 'slot-1');
  const inputs = makeInputs({
    resolveSlotRun: (slotId) => {
      resolveCalls += 1;
      return slotId === 'slot-1' ? matchedRun : null;
    },
  });

  const first = cache.derive(inputs);
  const second = cache.derive({ ...inputs });

  assert.equal(second.machineHealthMap, first.machineHealthMap);
  assert.equal(second.slotRuns, first.slotRuns);
  assert.equal(second.slotDecisions, first.slotDecisions);
  assert.equal(second.slotPendingWork, first.slotPendingWork);
  assert.equal(resolveCalls, 1);
  assert.equal(first.slotDecisions.get('slot-1'), 1);
  assert.equal(first.machineHealthMap.get('mini')?.machine, 'mini');
});

test('FleetCanvasSyncCache recomputes only the slice whose input reference changed', () => {
  const cache = new FleetCanvasSyncCache();
  const base = makeInputs();
  const first = cache.derive(base);

  const nextDecisions = [...base.decisions, makeDecision('dec-2', 'slot-1')];
  const afterDecision = cache.derive({ ...base, decisions: nextDecisions });

  assert.notEqual(afterDecision.slotDecisions, first.slotDecisions);
  assert.equal(afterDecision.slotDecisions.get('slot-1'), 2);
  assert.equal(afterDecision.machineHealthMap, first.machineHealthMap);
  assert.equal(afterDecision.slotRuns, first.slotRuns);
  assert.equal(afterDecision.slotPendingWork, first.slotPendingWork);
});
