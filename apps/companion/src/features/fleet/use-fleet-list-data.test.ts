import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import {
  type FleetPRRepairWorktreeHost,
  type FleetStatus,
  repairWorktreeOnlyMachines,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import { buildFleetMachineSections } from '../../lib/copilot-handoff';
import { filterSlots } from '../../store/filters';

import { filterFleetSlots, summarizeFleetCounts } from './fleet-filter-model';
import type { UseFleetListDataInput } from './use-fleet-list-data';

function makeSlot(slot: string, lifecycle: SlotStatus['lifecycle']): SlotStatus {
  return {
    slot,
    machine: 'node-1',
    platform: 'ios',
    project: 'example-app',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: lifecycle === 'busy' ? 'working' : 'idle',
    enabled: lifecycle !== 'disabled',
    dispatchable: lifecycle === 'ready',
    lifecycle,
    phase: lifecycle === 'busy' ? 'working' : null,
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

function makeFleet(slots: SlotStatus[]): FleetStatus {
  return {
    checkedAt: '2026-12-01T00:00:00.000Z',
    slots,
    machines: [],
    summary: {
      total: slots.length,
      ready: slots.filter((s) => s.lifecycle === 'ready').length,
      busy: slots.filter((s) => s.lifecycle === 'busy').length,
      held: 0,
      manual: 0,
      disabled: 0,
      blocked: 0,
      warmCount: 0,
    },
  };
}

test('useFleetListData latches inputs while blurred and refreshes on focus or authorityEpoch change', () => {
  const hook = mountHook<[UseFleetListDataInput]>(
    new URL('./use-fleet-list-data.ts', import.meta.url),
    'useFleetListData',
    {
      '../../lib/copilot-handoff': { buildFleetMachineSections },
      '../../store/filters': { filterSlots },
      './fleet-filter-model': { filterFleetSlots, summarizeFleetCounts },
      '@farmslot/protocol': { repairWorktreeOnlyMachines },
    },
  );

  const emptyFilters = { projects: [], machines: [] };
  const emptyRuns: RunListRow[] = [];
  const noHosts = new Map<string, FleetPRRepairWorktreeHost>();
  const fleet1 = makeFleet([makeSlot('node-1-slot-1', 'ready')]);
  const fleet2 = makeFleet([makeSlot('node-1-slot-1', 'busy'), makeSlot('node-1-slot-2', 'ready')]);
  const fleet3 = makeFleet([makeSlot('node-2-slot-1', 'ready')]);

  const initial = hook.render({
    focused: true,
    authorityEpoch: 1,
    fleet: fleet1,
    runs: emptyRuns,
    filters: emptyFilters,
    hasGlobalFilters: false,
    deferredQuery: '',
    statusFilter: 'all',
    showDisabled: false,
    repairWorktreeHosts: noHosts,
  }) as { listItems: unknown[]; scopedSlots: SlotStatus[] };
  assert.equal(initial.scopedSlots.length, 1);

  // While blurred with same authorityEpoch, new fleet snapshot does not rebuild listItems.
  const blurred = hook.render({
    focused: false,
    authorityEpoch: 1,
    fleet: fleet2,
    runs: emptyRuns,
    filters: emptyFilters,
    hasGlobalFilters: false,
    deferredQuery: '',
    statusFilter: 'all',
    showDisabled: false,
    repairWorktreeHosts: noHosts,
  }) as { listItems: unknown[]; scopedSlots: SlotStatus[] };
  assert.equal(blurred.listItems, initial.listItems);
  assert.equal(blurred.scopedSlots.length, 1);

  // Focusing flushes the latest snapshot.
  const refocused = hook.render({
    focused: true,
    authorityEpoch: 1,
    fleet: fleet2,
    runs: emptyRuns,
    filters: emptyFilters,
    hasGlobalFilters: false,
    deferredQuery: '',
    statusFilter: 'all',
    showDisabled: false,
    repairWorktreeHosts: noHosts,
  }) as { listItems: unknown[]; scopedSlots: SlotStatus[] };
  assert.notEqual(refocused.listItems, initial.listItems);
  assert.equal(refocused.scopedSlots.length, 2);

  // Changing authorityEpoch while blurred resets immediately so stale profile slots never linger.
  const switchedAccount = hook.render({
    focused: false,
    authorityEpoch: 2,
    fleet: fleet3,
    runs: emptyRuns,
    filters: emptyFilters,
    hasGlobalFilters: false,
    deferredQuery: '',
    statusFilter: 'all',
    showDisabled: false,
    repairWorktreeHosts: noHosts,
  }) as { scopedSlots: SlotStatus[] };
  assert.equal(switchedAccount.scopedSlots.length, 1);
  assert.equal(switchedAccount.scopedSlots[0]?.slot, 'node-2-slot-1');
  hook.cleanup();
});

test('repair worktree rows follow their machine header and list slot-less hosts when unfiltered', () => {
  const hook = mountHook<[UseFleetListDataInput]>(
    new URL('./use-fleet-list-data.ts', import.meta.url),
    'useFleetListData',
    {
      '../../lib/copilot-handoff': { buildFleetMachineSections },
      '../../store/filters': { filterSlots },
      './fleet-filter-model': { filterFleetSlots, summarizeFleetCounts },
      '@farmslot/protocol': { repairWorktreeOnlyMachines },
    },
  );
  const host = (machine: string): FleetPRRepairWorktreeHost => ({
    machine,
    count: 1,
    activeCount: 0,
    idleCount: 1,
    diskBytes: 1024,
    entries: [],
  });
  const input: UseFleetListDataInput = {
    focused: true,
    authorityEpoch: 1,
    fleet: makeFleet([makeSlot('node-1-slot-1', 'ready')]),
    runs: [],
    filters: { projects: [], machines: [] },
    hasGlobalFilters: false,
    deferredQuery: '',
    statusFilter: 'all',
    showDisabled: false,
    repairWorktreeHosts: new Map([
      ['node-1', host('node-1')],
      ['node-9', host('node-9')],
    ]),
  };
  const shape = (items: unknown[]) =>
    (items as Array<{ type: string; title?: string; host?: { machine: string } }>).map(
      (item) => `${item.type}:${item.title ?? item.host?.machine ?? ''}`,
    );
  const result = hook.render(input) as { listItems: unknown[]; stickyHeaderIndices: number[] };
  assert.deepEqual(shape(result.listItems), [
    'header:node-1',
    'repair-worktrees:node-1',
    'sources:',
    'slot:',
    'header:node-9',
    'repair-worktrees:node-9',
  ]);
  // Repair rows scroll with the list; only machine headers stay pinned.
  assert.deepEqual(result.stickyHeaderIndices, [0, 4]);
  const filtered = hook.render({ ...input, statusFilter: 'busy' }) as { listItems: unknown[] };
  assert.equal(shape(filtered.listItems).includes('header:node-9'), false);
  // A machine filter that selects the slot-less host keeps it listed.
  const machineFiltered = hook.render({
    ...input,
    filters: { projects: [], machines: ['node-9'] },
    hasGlobalFilters: true,
  }) as { listItems: unknown[] };
  assert.deepEqual(shape(machineFiltered.listItems), ['header:node-9', 'repair-worktrees:node-9']);
  hook.cleanup();
});
