import assert from 'node:assert/strict';
import test from 'node:test';

import { createToastController, MAX_VISIBLE_TOASTS } from './toast';

function fakeTimers() {
  const pending = new Map<number, { run: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    timers: {
      schedule: (run: () => void, ms: number) => {
        pending.set(next, { run, ms });
        return next++;
      },
      cancel: (handle: number) => {
        pending.delete(handle);
      },
    },
    fire(handle: number) {
      const timer = pending.get(handle);
      assert(timer, `timer ${handle} is not pending`);
      pending.delete(handle);
      timer.run();
    },
  };
}

test('a toast hides itself after its tone duration', () => {
  const clock = fakeTimers();
  const toasts = createToastController(clock.timers);
  let changes = 0;
  toasts.subscribe(() => changes++);
  toasts.show({ title: 'Saved', tone: 'success' });
  toasts.show({ title: 'Save failed', message: 'disk full', tone: 'error' });
  assert.deepEqual(
    [...clock.pending.values()].map(({ ms }) => ms),
    [3000, 6000],
  );
  assert.deepEqual(
    toasts.getSnapshot().map(({ title, tone }) => [title, tone]),
    [
      ['Saved', 'success'],
      ['Save failed', 'error'],
    ],
  );
  clock.fire(1);
  assert.deepEqual(
    toasts.getSnapshot().map(({ title }) => title),
    ['Save failed'],
  );
  assert.equal(changes, 3);
});

test('a tapped or swiped toast goes at once and its timer is cancelled', () => {
  const clock = fakeTimers();
  const toasts = createToastController(clock.timers);
  const id = toasts.show({ title: 'Copied', durationMs: 1200 });
  assert.equal(clock.pending.get(1)?.ms, 1200);
  toasts.dismiss(id);
  assert.deepEqual(toasts.getSnapshot(), []);
  assert.equal(clock.pending.size, 0, 'no timer outlives its toast');
  toasts.dismiss(id);
  assert.deepEqual(toasts.getSnapshot(), []);
});

test('a burst keeps only the newest toasts and clear() drops every timer', () => {
  const clock = fakeTimers();
  const toasts = createToastController(clock.timers);
  for (let index = 0; index < MAX_VISIBLE_TOASTS + 2; index++) toasts.show({ title: `#${index}` });
  assert.deepEqual(
    toasts.getSnapshot().map(({ title }) => title),
    ['#2', '#3', '#4'],
  );
  assert.equal(clock.pending.size, MAX_VISIBLE_TOASTS, 'dropped toasts lose their timers');
  toasts.clear();
  assert.deepEqual(toasts.getSnapshot(), []);
  assert.equal(clock.pending.size, 0);
});
