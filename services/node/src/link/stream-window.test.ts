import assert from 'node:assert/strict';
import { test } from 'node:test';

import { NODE_LINK_LIMITS } from '@farmslot/protocol';

import { NodeLinkStreamWindow } from './stream-window.js';

const FRAME = 32 * 1024;

/** Sends as much as the window admits, `rounds` times, over a link of this speed and delay. */
function saturate(
  window: NodeLinkStreamWindow,
  clock: { now: number },
  link: { bytesPerMs: number; delayMs: number },
  rounds: number,
  each: () => void = () => undefined,
): void {
  const flight: Array<{ offset: number; ackAt: number }> = [];
  let offset = 0;
  let free = clock.now;
  for (let i = 0; i < rounds; i++) {
    while (window.admits(FRAME)) {
      free = Math.max(free, clock.now) + FRAME / link.bytesPerMs;
      window.sent(++offset, FRAME);
      flight.push({ offset, ackAt: free + link.delayMs });
    }
    const next = flight.shift()!;
    clock.now = Math.max(clock.now, next.ackAt);
    window.acknowledged(next.offset);
    each();
  }
}

test('a stream window opens on a long fast link and closes when the bytes only queue', () => {
  const clock = { now: 0 };
  const { streamBytes, streamWindowMaxBytes, streamWindowMinBytes } = NODE_LINK_LIMITS;
  const window = new NodeLinkStreamWindow(streamWindowMaxBytes, () => clock.now);
  assert.equal(window.bytes, streamBytes);
  saturate(window, clock, { bytesPerMs: 100_000, delayMs: 30 }, 200);
  assert.equal(window.bytes, streamWindowMaxBytes);

  const slow = new NodeLinkStreamWindow(streamWindowMaxBytes, () => clock.now);
  saturate(slow, clock, { bytesPerMs: 1_000, delayMs: 5 }, 200);
  assert.ok(slow.bytes < streamBytes, `${slow.bytes} bytes`);
  assert.ok(slow.bytes >= streamWindowMinBytes);
});

test('a long link never holds more than 60 ms of queued output', () => {
  const clock = { now: 0 };
  const window = new NodeLinkStreamWindow(NODE_LINK_LIMITS.streamWindowMaxBytes, () => clock.now);
  const link = { bytesPerMs: 1_500, delayMs: 150 };
  // A full link for over a minute: its own queue must not pass for a longer route.
  let longestMs = 0;
  saturate(window, clock, link, 6_000, () => {
    if (clock.now > 5_000 && clock.now < 70_000)
      longestMs = Math.max(longestMs, window.bytes / link.bytesPerMs - link.delayMs);
    if (clock.now >= 70_000) link.delayMs = 300;
  });
  // Beside the queue: the frame that the round trip was measured with, and the one last gained.
  const frameMs = FRAME / link.bytesPerMs;
  assert.ok(longestMs > 0 && longestMs < 61 + 2 * frameMs, `${longestMs} ms`);
  assert.ok(clock.now > 100_000);
  assert.ok(window.bytes > 300 * link.bytesPerMs, 'the window follows a route that got longer');
});

test('a peer that did not negotiate a window never gets more than the fixed credit', () => {
  const clock = { now: 0 };
  const window = new NodeLinkStreamWindow(undefined, () => clock.now);
  saturate(window, clock, { bytesPerMs: 100_000, delayMs: 30 }, 200);
  assert.ok(window.bytes <= NODE_LINK_LIMITS.streamBytes);
});

test('a window counts only unacknowledged frames and always lets one frame through', () => {
  const window = new NodeLinkStreamWindow(100, () => 0);
  assert.ok(window.admits(5_000), 'an empty link takes any frame');
  window.sent(1, 5_000);
  assert.ok(!window.admits(1));
  window.acknowledged(1);
  window.sent(2, 60);
  assert.ok(window.admits(40));
  assert.ok(!window.admits(41));
  window.reset();
  assert.ok(window.admits(100), 'a snapshot replaces the frames before it');
});
