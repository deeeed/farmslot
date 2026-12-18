import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clearIdrThrottle, createIdrThrottle, requestCoalescedIdr } from './screen-sinks.js';
import type { IdrClock } from './screen-types.js';

/** Manually advanced clock: no real timers, so the test is deterministic. */
function manualClock() {
  let nowMs = 0;
  const timers = new Set<{ at: number; fn: () => void }>();
  const clock: IdrClock = {
    now: () => nowMs,
    schedule: (fn, ms) => {
      const timer = { at: nowMs + ms, fn };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  };
  const advance = (ms: number) => {
    nowMs += ms;
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at > nowMs) continue;
      timers.delete(timer);
      timer.fn();
    }
  };
  return { clock, advance, pending: () => timers.size };
}

test('IDR coalescing merges requests inside their window into one trailing request', (t) => {
  const { clock, advance, pending } = manualClock();
  const throttle = createIdrThrottle(clock);
  t.after(() => clearIdrThrottle(throttle));
  let sent = 0;
  const send = () => {
    sent += 1;
  };
  requestCoalescedIdr(throttle, 'congestion', send);
  assert.equal(sent, 1);

  // Congestion inside the 1000 ms window is deferred, never dropped.
  advance(50);
  requestCoalescedIdr(throttle, 'congestion', send);
  requestCoalescedIdr(throttle, 'congestion', send);
  assert.equal(sent, 1);
  assert.equal(pending(), 1);
  assert.equal(throttle.trailingDueAtMs, 1_000);

  // An explicit (late-join) request pulls the merged trailing request into its 100 ms window.
  requestCoalescedIdr(throttle, 'explicit', send);
  assert.equal(throttle.trailingDueAtMs, 100);
  assert.equal(pending(), 1);
  advance(49);
  assert.equal(sent, 1);
  advance(1);
  assert.equal(sent, 2);
  assert.equal(throttle.trailing, null);

  // The merged send counted as the congestion IDR: the next one waits a full second.
  requestCoalescedIdr(throttle, 'congestion', send);
  assert.equal(throttle.trailingDueAtMs, 1_100);
  advance(1_000);
  assert.equal(sent, 3);
});
