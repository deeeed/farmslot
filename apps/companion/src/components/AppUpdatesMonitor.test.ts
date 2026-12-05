import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { AppStateStatus } from 'react-native';

import {
  type AppUpdateStatus,
  FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
  PERIODIC_UPDATE_POLL_INTERVAL_MS,
} from '../store/app-updates-model';

mock.module('react-native', {
  namedExports: {
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => undefined }),
    },
  },
});
mock.module('../hooks/useAppUpdates', {
  namedExports: {
    useAppUpdates: () => ({
      status: 'idle',
      checkUpdates: async () => undefined,
      resetDismissal: () => undefined,
    }),
  },
});

interface FakeAppState {
  currentState: AppStateStatus;
  listeners: Set<(state: AppStateStatus) => void>;
  addEventListener: (
    type: 'change',
    listener: (state: AppStateStatus) => void,
  ) => { remove: () => void };
  emit: (next: AppStateStatus) => void;
}

function createFakeAppState(initial: AppStateStatus = 'active'): FakeAppState {
  const listeners = new Set<(state: AppStateStatus) => void>();
  return {
    currentState: initial,
    listeners,
    addEventListener(_type, listener) {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit(next) {
      this.currentState = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
}

test('attachAppUpdatesPolling checks on foreground resume with 3-minute throttle and skips polling when downloaded', async () => {
  const { attachAppUpdatesPolling } = await import('./AppUpdatesMonitor');
  const appState = createFakeAppState('active');
  let nowMs = 1_700_000_000_000;
  let lastCheckedAt: number | null = nowMs;
  let status: AppUpdateStatus = 'idle';
  let resetCalls = 0;
  const checkCalls: Array<{ silent?: boolean; reloadWhenDownloaded?: boolean } | undefined> = [];
  let clearedInterval = false;

  const dispose = attachAppUpdatesPolling({
    appState,
    getStatus: () => status,
    getLastCheckedAt: () => lastCheckedAt,
    isCheckInFlight: () => false,
    checkUpdates: async (options) => {
      lastCheckedAt = nowMs;
      checkCalls.push(options);
    },
    resetDismissal: () => {
      resetCalls += 1;
    },
    now: () => nowMs,
    setIntervalFn: () => 42,
    clearIntervalFn: () => {
      clearedInterval = true;
    },
  });

  // Transition background -> active before 3 min throttle: no check
  appState.emit('background');
  nowMs += FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS - 1_000;
  appState.emit('active');
  assert.equal(checkCalls.length, 0);
  assert.equal(resetCalls, 0);

  // Transition inactive -> active after 3 min throttle: polls with reloadWhenDownloaded: false
  appState.emit('inactive');
  nowMs += 1_000;
  appState.emit('active');
  assert.deepEqual(checkCalls, [{ silent: true, reloadWhenDownloaded: false }]);

  // Returning to foreground with a downloaded update clears dismissal, and NEVER polls even well past throttle
  status = 'downloaded';
  appState.emit('background');
  nowMs += PERIODIC_UPDATE_POLL_INTERVAL_MS * 2;
  appState.emit('active');
  assert.equal(resetCalls, 1);
  assert.equal(checkCalls.length, 1);

  dispose();
  assert.equal(appState.listeners.size, 0);
  assert.equal(clearedInterval, true);
});

test('attachAppUpdatesPolling runs 15-minute periodic poll only while active, skips downloaded, and keeps 15m cadence after slow check', async () => {
  const { attachAppUpdatesPolling } = await import('./AppUpdatesMonitor');
  const appState = createFakeAppState('active');
  let nowMs = 1_700_000_000_000;
  let lastCheckedAt: number | null = nowMs;
  let status: AppUpdateStatus = 'idle';
  let inFlight = false;
  const checkCalls: Array<{ silent?: boolean; reloadWhenDownloaded?: boolean } | undefined> = [];
  const intervalCallbacks: Array<() => void> = [];
  let registeredIntervalMs = 0;

  const dispose = attachAppUpdatesPolling({
    appState,
    getStatus: () => status,
    getLastCheckedAt: () => lastCheckedAt,
    isCheckInFlight: () => inFlight,
    checkUpdates: async (options) => {
      // Mirrors useAppUpdates recording lastCheckedAt at check start before slow network finishes
      lastCheckedAt = nowMs;
      checkCalls.push(options);
      nowMs += 200;
    },
    resetDismissal: () => undefined,
    now: () => nowMs,
    setIntervalFn: (cb, ms) => {
      intervalCallbacks.push(cb);
      registeredIntervalMs = ms;
      return 99;
    },
    clearIntervalFn: () => undefined,
  });

  assert.equal(registeredIntervalMs, PERIODIC_UPDATE_POLL_INTERVAL_MS);
  const runPeriodicPoll = intervalCallbacks[0];
  assert.ok(runPeriodicPoll);

  // Backgrounded -> skipped even past interval
  appState.currentState = 'background';
  nowMs += PERIODIC_UPDATE_POLL_INTERVAL_MS;
  runPeriodicPoll();
  assert.equal(checkCalls.length, 0);

  // Active & in-flight -> skipped
  appState.currentState = 'active';
  inFlight = true;
  runPeriodicPoll();
  assert.equal(checkCalls.length, 0);

  // Active & disabled -> skipped
  inFlight = false;
  status = 'disabled';
  runPeriodicPoll();
  assert.equal(checkCalls.length, 0);

  // Active & downloaded -> skipped (never clobbers ready update)
  status = 'downloaded';
  runPeriodicPoll();
  assert.equal(checkCalls.length, 0);

  // Active & idle past 15-min interval -> polls without auto-reload (takes 200ms)
  status = 'idle';
  const tick1Start = nowMs;
  runPeriodicPoll();
  assert.deepEqual(checkCalls, [{ silent: true, reloadWhenDownloaded: false }]);

  // Next exact 15-min timer tick fires cleanly despite 200ms check duration
  nowMs = tick1Start + PERIODIC_UPDATE_POLL_INTERVAL_MS;
  runPeriodicPoll();
  assert.equal(checkCalls.length, 2);

  dispose();
});

test('resolveColdLaunchUpdateCheck waits until access settles from none -> farm before enabling auto-reload', async () => {
  const { resolveColdLaunchUpdateCheck } = await import('./AppUpdatesMonitor');

  // Cold start before init() finishes: access is still 'none' and initializing is true -> wait.
  assert.equal(
    resolveColdLaunchUpdateCheck({
      hasChecked: false,
      coldLaunchReady: false,
      status: 'idle',
      allowColdLaunchAutoReload: false,
    }),
    null,
  );

  // Once access resolves to 'farm' (or 'native'), cold-launch check runs with reloadWhenDownloaded: true.
  assert.deepEqual(
    resolveColdLaunchUpdateCheck({
      hasChecked: false,
      coldLaunchReady: true,
      status: 'idle',
      allowColdLaunchAutoReload: true,
    }),
    { silent: true, reloadWhenDownloaded: true },
  );

  // If initializing settles signed-out (access='none'), cold-launch checks silently without auto-reload.
  assert.deepEqual(
    resolveColdLaunchUpdateCheck({
      hasChecked: false,
      coldLaunchReady: true,
      status: 'idle',
      allowColdLaunchAutoReload: false,
    }),
    { silent: true, reloadWhenDownloaded: false },
  );

  // Subsequent renders after checking once do not re-fire.
  assert.equal(
    resolveColdLaunchUpdateCheck({
      hasChecked: true,
      coldLaunchReady: true,
      status: 'idle',
      allowColdLaunchAutoReload: true,
    }),
    null,
  );
});
