import assert from 'node:assert/strict';
import test, { before, mock } from 'node:test';

let systemReduceMotion = true;
const listeners = new Set<(reduced: boolean) => void>();

mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => systemReduceMotion,
      addEventListener: (event: string, listener: (reduced: boolean) => void) => {
        assert.equal(event, 'reduceMotionChanged');
        listeners.add(listener);
        return { remove: () => listeners.delete(listener) };
      },
    },
    Animated: { View: () => null },
    Easing: { inOut: (fn: (t: number) => number) => fn, ease: (t: number) => t },
  },
});

let subscribeReduceMotion: typeof import('./LivePulseDot').subscribeReduceMotion;

before(async () => {
  ({ subscribeReduceMotion } = await import('./LivePulseDot'));
});

test('the pulse follows the system Reduce Motion setting until it unsubscribes', async () => {
  systemReduceMotion = true;
  const seen: boolean[] = [];
  const unsubscribe = subscribeReduceMotion((reduced) => seen.push(reduced));
  await Promise.resolve();
  assert.deepEqual(seen, [true], 'an enabled setting keeps the dot static');

  for (const listener of listeners) listener(false);
  assert.deepEqual(seen, [true, false], 'turning the setting off lets the dot pulse');

  unsubscribe();
  assert.equal(listeners.size, 0, 'unsubscribe removes the system listener');
});

test('a setting read that resolves after unsubscribe is dropped', async () => {
  systemReduceMotion = false;
  const seen: boolean[] = [];
  subscribeReduceMotion((reduced) => seen.push(reduced))();
  await Promise.resolve();
  assert.deepEqual(seen, []);
});
