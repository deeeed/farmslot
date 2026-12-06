import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { AppStateStatus } from 'react-native';

mock.module('react-native', {
  namedExports: {
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => {} }),
    },
  },
});

// Loaded after the mocks; this package compiles to CJS, so no top-level await.
const load = () => import('./useSharedClock');

interface FakeTimer {
  id: number;
  ms: number;
  callback: () => void;
  cleared: boolean;
}

async function createFakeEnv(initialAppState: AppStateStatus = 'active') {
  const { createSharedClockRegistry } = await load();
  let now = 1_000_000;
  let nextId = 1;
  let appState: AppStateStatus = initialAppState;
  const timers = new Map<number, FakeTimer>();
  const appListeners = new Set<(state: AppStateStatus) => void>();

  const registry = createSharedClockRegistry({
    now: () => now,
    setIntervalFn: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { id, ms, callback, cleared: false });
      return id;
    },
    clearIntervalFn: (handle) => {
      if (typeof handle !== 'number') return;
      const timer = timers.get(handle);
      if (timer) {
        timer.cleared = true;
        timers.delete(handle);
      }
    },
    getAppState: () => appState,
    subscribeAppState: (listener) => {
      appListeners.add(listener);
      return () => {
        appListeners.delete(listener);
      };
    },
  });

  return {
    registry,
    timers,
    appListeners,
    advance(ms: number) {
      now += ms;
    },
    fireInterval(ms: number) {
      for (const timer of [...timers.values()]) {
        if (timer.ms === ms && !timer.cleared) {
          timer.callback();
        }
      }
    },
    setAppState(next: AppStateStatus) {
      appState = next;
      for (const listener of [...appListeners]) listener(next);
    },
  };
}

test('multiple subscribers at the same cadence share one interval timer and clean up when empty', async () => {
  const env = await createFakeEnv();
  const hitsA: number[] = [];
  const hitsB: number[] = [];

  const stopA = env.registry.subscribe(1000, () => hitsA.push(env.registry.getSnapshot(1000, 0)));
  const stopB = env.registry.subscribe(1000, () => hitsB.push(env.registry.getSnapshot(1000, 0)));

  assert.equal(env.registry.activeTimerCount(), 1);
  assert.equal(env.registry.subscriberCount(1000), 2);
  assert.equal(env.timers.size, 1);
  assert.equal(env.appListeners.size, 1);

  env.advance(1000);
  env.fireInterval(1000);
  assert.deepEqual(hitsA, [1_001_000]);
  assert.deepEqual(hitsB, [1_001_000]);

  stopA();
  assert.equal(env.registry.activeTimerCount(), 1);
  assert.equal(env.registry.subscriberCount(1000), 1);

  env.advance(1000);
  env.fireInterval(1000);
  assert.deepEqual(hitsA, [1_001_000]);
  assert.deepEqual(hitsB, [1_001_000, 1_002_000]);

  stopB();
  assert.equal(env.registry.activeTimerCount(), 0);
  assert.equal(env.registry.subscriberCount(), 0);
  assert.equal(env.timers.size, 0);
  assert.equal(env.appListeners.size, 0);
});

test('distinct cadences maintain separate buckets and pause/resume on AppState transitions', async () => {
  const env = await createFakeEnv('active');
  let ticks1s = 0;
  let ticks60s = 0;

  const stop1 = env.registry.subscribe(1000, () => {
    ticks1s += 1;
  });
  const stop60 = env.registry.subscribe(60_000, () => {
    ticks60s += 1;
  });

  assert.equal(env.registry.activeTimerCount(), 2);

  // Backgrounding pauses all timers immediately.
  env.setAppState('background');
  assert.equal(env.registry.activeTimerCount(), 0);
  assert.equal(env.timers.size, 0);

  // Time passes in background; returning to active updates snapshots and restarts timers.
  env.advance(15_000);
  env.setAppState('active');
  assert.equal(env.registry.activeTimerCount(), 2);
  assert.equal(ticks1s, 1);
  assert.equal(ticks60s, 1);
  assert.equal(env.registry.getSnapshot(1000, 0), 1_015_000);
  assert.equal(env.registry.getSnapshot(60_000, 0), 1_015_000);

  stop1();
  stop60();
  assert.equal(env.registry.activeTimerCount(), 0);
  assert.equal(env.appListeners.size, 0);
});

test('subscribing while backgrounded does not start a timer until AppState becomes active', async () => {
  const env = await createFakeEnv('background');
  let ticks = 0;

  const stop = env.registry.subscribe(1000, () => {
    ticks += 1;
  });

  assert.equal(env.registry.activeTimerCount(), 0);
  assert.equal(env.timers.size, 0);

  env.advance(5_000);
  env.setAppState('active');
  assert.equal(env.registry.activeTimerCount(), 1);
  assert.equal(ticks, 1);
  assert.equal(env.registry.getSnapshot(1000, 0), 1_005_000);

  stop();
  assert.equal(env.registry.activeTimerCount(), 0);
});
