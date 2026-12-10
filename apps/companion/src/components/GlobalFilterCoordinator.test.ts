import assert from 'node:assert/strict';
import test from 'node:test';

import type { PendingDecision, RunListRow, SlotStatus } from '@farmslot/protocol';

import type { FilterSource } from '../store/filters';

import { startGlobalFilterSync } from './GlobalFilterCoordinator';

function makeSlot(slot: string, project: string, machine: string, progress = 0): SlotStatus {
  return {
    slot,
    project,
    machine,
    platform: 'ios',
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
    taskStepProgress: progress,
  };
}

function makeSubscribable<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: T) => {
      value = next;
      for (const listener of listeners) listener();
    },
    notifyOnly: () => {
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount: () => listeners.size,
  };
}

test('startGlobalFilterSync debounces store bursts, guards identical sources, and cleans up on dispose', async () => {
  const decisions = makeSubscribable<PendingDecision[]>([]);
  const slots = makeSubscribable<SlotStatus[]>([makeSlot('m1-app-1', 'app-a', 'm1', 0.1)]);
  const runs = makeSubscribable<RunListRow[]>([]);
  let initCalls = 0;
  const pushed: FilterSource[][] = [];

  const stop = startGlobalFilterSync({
    getDecisions: decisions.get,
    subscribeDecisions: decisions.subscribe,
    getSlots: slots.get,
    subscribeFleet: slots.subscribe,
    getRuns: runs.get,
    subscribeRuns: runs.subscribe,
    initFilters: () => {
      initCalls += 1;
    },
    setAvailable: (sources) => {
      pushed.push(sources);
    },
    debounceMs: 15,
    maxWaitMs: 60,
  });

  try {
    assert.equal(initCalls, 1);
    assert.equal(decisions.listenerCount(), 1);
    assert.equal(slots.listenerCount(), 1);
    assert.equal(runs.listenerCount(), 1);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pushed.length, 1);
    assert.deepEqual(pushed[0], [{ project: 'app-a', machine: 'm1' }]);

    // Notification without changing slice reference is ignored.
    slots.notifyOnly();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pushed.length, 1);

    // Heartbeat with new array but identical (project, machine) set does not push again.
    slots.set([makeSlot('m1-app-1', 'app-a', 'm1', 0.8)]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pushed.length, 1);

    // Adding a new project/machine pushes once after debounce.
    slots.set([makeSlot('m1-app-1', 'app-a', 'm1', 0.8), makeSlot('m2-app-2', 'app-b', 'm2', 0.2)]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(pushed.length, 2);
    assert.deepEqual(pushed[1], [
      { project: 'app-a', machine: 'm1' },
      { project: 'app-b', machine: 'm2' },
    ]);
  } finally {
    stop();
  }

  assert.equal(decisions.listenerCount(), 0);
  assert.equal(slots.listenerCount(), 0);
  assert.equal(runs.listenerCount(), 0);

  // Updates after dispose do nothing.
  slots.set([makeSlot('m3-app-3', 'app-c', 'm3', 0)]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(pushed.length, 2);
});
