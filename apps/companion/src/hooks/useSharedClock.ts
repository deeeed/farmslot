import { useCallback, useRef, useSyncExternalStore } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { useSafeIsFocused } from '../lib/safe-navigation-focus';

export type SharedClockTimerHandle = ReturnType<typeof setInterval> | number;

export interface SharedClockRegistryOptions {
  now?: () => number;
  setIntervalFn?: (callback: () => void, ms: number) => SharedClockTimerHandle;
  clearIntervalFn?: (handle: SharedClockTimerHandle) => void;
  getAppState?: () => AppStateStatus | undefined;
  subscribeAppState?: (listener: (state: AppStateStatus) => void) => () => void;
}

interface ClockBucket {
  readonly intervalMs: number;
  now: number;
  readonly listeners: Set<() => void>;
  timer: SharedClockTimerHandle | null;
}

export interface SharedClockRegistry {
  now(): number;
  getSnapshot(intervalMs: number, fallback: number): number;
  subscribe(intervalMs: number, listener: () => void): () => void;
  activeTimerCount(): number;
  subscriberCount(intervalMs?: number): number;
}

function defaultGetAppState(): AppStateStatus | undefined {
  const current = AppState?.currentState;
  if (
    current === 'active' ||
    current === 'background' ||
    current === 'inactive' ||
    current === 'unknown' ||
    current === 'extension'
  ) {
    return current;
  }
  return undefined;
}

function defaultSubscribeAppState(listener: (state: AppStateStatus) => void): () => void {
  if (typeof AppState?.addEventListener !== 'function') return () => {};
  const subscription = AppState.addEventListener('change', listener);
  return () => subscription.remove();
}

export function createSharedClockRegistry(
  options: SharedClockRegistryOptions = {},
): SharedClockRegistry {
  const clockNow = options.now ?? (() => Date.now());
  const setIntervalFn =
    options.setIntervalFn ?? ((callback: () => void, ms: number) => setInterval(callback, ms));
  const clearIntervalFn =
    options.clearIntervalFn ?? ((handle: SharedClockTimerHandle) => clearInterval(handle));
  const getAppState = options.getAppState ?? defaultGetAppState;
  const subscribeAppState = options.subscribeAppState ?? defaultSubscribeAppState;

  const buckets = new Map<number, ClockBucket>();
  let appActive = (getAppState() ?? 'active') === 'active';
  let unsubscribeAppState: (() => void) | null = null;

  const stopBucketTimer = (bucket: ClockBucket) => {
    if (bucket.timer !== null) {
      clearIntervalFn(bucket.timer);
      bucket.timer = null;
    }
  };

  const startBucketTimer = (bucket: ClockBucket) => {
    if (!appActive || bucket.timer !== null || bucket.listeners.size === 0) return;
    bucket.timer = setIntervalFn(() => {
      bucket.now = clockNow();
      for (const listener of bucket.listeners) listener();
    }, bucket.intervalMs);
  };

  const handleAppStateChange = (nextState: AppStateStatus) => {
    const nextActive = nextState === 'active';
    if (nextActive === appActive) return;
    appActive = nextActive;
    if (!appActive) {
      for (const bucket of buckets.values()) stopBucketTimer(bucket);
      return;
    }
    const current = clockNow();
    for (const bucket of buckets.values()) {
      bucket.now = current;
      for (const listener of bucket.listeners) listener();
      startBucketTimer(bucket);
    }
  };

  const ensureAppStateSubscription = () => {
    if (unsubscribeAppState !== null) return;
    appActive = (getAppState() ?? 'active') === 'active';
    unsubscribeAppState = subscribeAppState(handleAppStateChange);
  };

  const releaseAppStateIfIdle = () => {
    if (buckets.size > 0 || unsubscribeAppState === null) return;
    const stop = unsubscribeAppState;
    unsubscribeAppState = null;
    stop();
  };

  return {
    now: clockNow,
    getSnapshot(intervalMs: number, fallback: number): number {
      return buckets.get(intervalMs)?.now ?? fallback;
    },
    subscribe(intervalMs: number, listener: () => void): () => void {
      const cadence = Math.max(50, Math.floor(intervalMs));
      ensureAppStateSubscription();
      let bucket = buckets.get(cadence);
      if (!bucket) {
        bucket = {
          intervalMs: cadence,
          now: clockNow(),
          listeners: new Set(),
          timer: null,
        };
        buckets.set(cadence, bucket);
      }
      bucket.listeners.add(listener);
      startBucketTimer(bucket);
      return () => {
        const currentBucket = buckets.get(cadence);
        if (!currentBucket) return;
        currentBucket.listeners.delete(listener);
        if (currentBucket.listeners.size === 0) {
          stopBucketTimer(currentBucket);
          buckets.delete(cadence);
          releaseAppStateIfIdle();
        }
      };
    },
    activeTimerCount(): number {
      let count = 0;
      for (const bucket of buckets.values()) {
        if (bucket.timer !== null) count += 1;
      }
      return count;
    },
    subscriberCount(intervalMs?: number): number {
      if (intervalMs !== undefined) {
        return buckets.get(Math.max(50, Math.floor(intervalMs)))?.listeners.size ?? 0;
      }
      let total = 0;
      for (const bucket of buckets.values()) total += bucket.listeners.size;
      return total;
    },
  };
}

const defaultRegistry = createSharedClockRegistry();
const NOOP_UNSUBSCRIBE = () => {};

/**
 * Shared wall-clock tick hook backed by one interval per cadence across the entire app.
 * Automatically pauses when `enabled` is false, the screen blurs, or the app leaves the foreground.
 */
export function useSharedClock(intervalMs = 1000, enabled = true): number {
  const focused = useSafeIsFocused();
  const active = enabled && focused;
  const cadence = Math.max(50, Math.floor(intervalMs));
  const frozenRef = useRef<number | null>(null);
  const prevActiveRef = useRef(active);
  if (frozenRef.current === null || (!prevActiveRef.current && active)) {
    frozenRef.current = defaultRegistry.now();
  }
  prevActiveRef.current = active;

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      active ? defaultRegistry.subscribe(cadence, onStoreChange) : NOOP_UNSUBSCRIBE,
    [active, cadence],
  );

  const getSnapshot = useCallback(() => {
    if (!active) return frozenRef.current!;
    const value = defaultRegistry.getSnapshot(cadence, frozenRef.current!);
    frozenRef.current = value;
    return value;
  }, [active, cadence]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
