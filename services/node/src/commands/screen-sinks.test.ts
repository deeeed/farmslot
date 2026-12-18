import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clearIdrThrottle, createIdrThrottle, requestCoalescedIdr } from './screen-sinks.js';

test('IDR coalescing merges requests inside their window into one trailing request', async () => {
  const throttle = createIdrThrottle();
  let sent = 0;
  const send = () => {
    sent += 1;
  };
  requestCoalescedIdr(throttle, 'congestion', send);
  assert.equal(sent, 1);

  // Congestion inside the 1000 ms window is deferred, never dropped.
  requestCoalescedIdr(throttle, 'congestion', send);
  requestCoalescedIdr(throttle, 'congestion', send);
  assert.equal(sent, 1);
  assert.ok(throttle.trailing);
  assert.ok(throttle.trailingDueAtMs - Date.now() > 800);

  // An explicit (late-join) request pulls the merged trailing request into its 100 ms window.
  requestCoalescedIdr(throttle, 'explicit', send);
  assert.ok(throttle.trailingDueAtMs - Date.now() <= 100);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(sent, 2);
  assert.equal(throttle.trailing, null);
  clearIdrThrottle(throttle);
});
