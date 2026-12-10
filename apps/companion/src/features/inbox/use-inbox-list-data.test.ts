import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import type { PendingDecision, SlotStatus } from '@farmslot/protocol';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import { filterDecisionsByQuery } from '../../lib/list-search-filter';
import { filterDecisions } from '../../store/filters';

import {
  buildSlotFilterContextMap,
  selectInboxSlotFilterSignatures,
  type UseInboxListDataInput,
} from './use-inbox-list-data';

function makeSlot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'node-1-slot-1',
    machine: 'node-1',
    platform: 'ios',
    project: 'example-app',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'working',
    enabled: true,
    dispatchable: false,
    lifecycle: 'busy',
    phase: 'working',
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: 0.2,
    ...overrides,
  };
}

function makeDecision(id: string, slotId: string): PendingDecision {
  return {
    id,
    type: 'review_posting',
    title: `Decision ${id}`,
    description: 'Ready to review',
    slotId,
    context: {},
    actions: [],
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

test('selectInboxSlotFilterSignatures ignores heartbeat fields and tracks only project/machine', () => {
  const first = selectInboxSlotFilterSignatures([makeSlot({ taskStepProgress: 0.1 })]);
  const heartbeat = selectInboxSlotFilterSignatures([
    makeSlot({ taskStepProgress: 0.9, lifecycle: 'ready', branch: 'feat/x' }),
  ]);
  assert.deepEqual(heartbeat, first);

  const changedMachine = selectInboxSlotFilterSignatures([makeSlot({ machine: 'node-2' })]);
  assert.notDeepEqual(changedMachine, first);

  const map = buildSlotFilterContextMap(first);
  assert.deepEqual(map.get('node-1-slot-1'), { project: 'example-app', machine: 'node-1' });
});

test('useInboxListData latches inputs while blurred and resets on focus or authorityEpoch change', () => {
  const hook = mountHook<[UseInboxListDataInput]>(
    new URL('./use-inbox-list-data.ts', import.meta.url),
    'useInboxListData',
    {
      '../../lib/list-search-filter': { filterDecisionsByQuery },
      '../../store/filters': { filterDecisions },
    },
  );

  const d1 = [makeDecision('dec-1', 'node-1-slot-1')];
  const d2 = [makeDecision('dec-1', 'node-1-slot-1'), makeDecision('dec-2', 'node-1-slot-1')];
  const d3 = [makeDecision('dec-3', 'node-2-slot-1')];
  const sigs = selectInboxSlotFilterSignatures([makeSlot()]);
  const filters = { projects: ['example-app'], machines: [] };

  const initial = hook.render({
    focused: true,
    authorityEpoch: 1,
    decisions: d1,
    filters,
    slotFilterSignatures: sigs,
    deferredSearchQuery: '',
  }) as { filteredDecisions: PendingDecision[] };
  assert.equal(initial.filteredDecisions.length, 1);

  const blurred = hook.render({
    focused: false,
    authorityEpoch: 1,
    decisions: d2,
    filters,
    slotFilterSignatures: sigs,
    deferredSearchQuery: '',
  }) as { filteredDecisions: PendingDecision[] };
  assert.equal(blurred.filteredDecisions, initial.filteredDecisions);

  const refocused = hook.render({
    focused: true,
    authorityEpoch: 1,
    decisions: d2,
    filters,
    slotFilterSignatures: sigs,
    deferredSearchQuery: '',
  }) as { filteredDecisions: PendingDecision[] };
  assert.equal(refocused.filteredDecisions.length, 2);

  const switched = hook.render({
    focused: false,
    authorityEpoch: 2,
    decisions: d3,
    filters: { projects: [], machines: [] },
    slotFilterSignatures: {},
    deferredSearchQuery: '',
  }) as { filteredDecisions: PendingDecision[] };
  assert.equal(switched.filteredDecisions.length, 1);
  assert.equal(switched.filteredDecisions[0]?.id, 'dec-3');
  hook.cleanup();
});
