import assert from 'node:assert/strict';
import test from 'node:test';

import { NATIVE_DRAG_HOLD_MS, NATIVE_FLING_HOLD_MS } from '../../lib/native-conversation';

import {
  createScrollPill,
  nextScrollPill,
  SCROLL_PILL_HIDDEN,
  SCROLL_PILL_IDLE_MS,
  type ScrollPillEvent,
} from './native-scroll-pill';

const run = (...steps: [ScrollPillEvent, number][]) =>
  steps.reduce((state, [event, at]) => nextScrollPill(state, event, at), SCROLL_PILL_HIDDEN);

test('a scroll the reader did not make never shows the pill', () => {
  // A streamed answer keeps the list at its end with scrolls of its own.
  assert.equal(run(['scroll', 10], ['scroll', 20]), SCROLL_PILL_HIDDEN);
  assert.equal(run(['drag', 10], ['release', 20], ['scroll', 30]).visible, false);
});

test('a drag shows the pill once the list moves, and a resting finger does not', () => {
  assert.equal(run(['drag', 10]).visible, false);
  assert.equal(run(['drag', 10], ['scroll', 20]).visible, true);
});

test('a finger that rested brings the pill back when it moves on', () => {
  const rested = run(['drag', 0], ['scroll', 10], ['idle', 1_310]);
  assert.equal(rested.visible, false);
  assert.equal(nextScrollPill(rested, 'scroll', 5_000).visible, true);
});

test('a fling keeps counting as the reader until it stops or its end is lost', () => {
  const flung = run(['drag', 0], ['release', 50], ['fling', 60], ['scroll', 160], ['scroll', 260]);
  assert.equal(flung.visible, true);
  assert.equal(flung.readerUntil, 260 + NATIVE_FLING_HOLD_MS);
  const late = nextScrollPill({ ...flung, visible: false }, 'scroll', flung.readerUntil);
  assert.equal(late.visible, false);
});

test('a drag whose end never came stops counting as the reader', () => {
  const lost = run(['drag', 0], ['scroll', 10], ['idle', 1_310]);
  assert.equal(nextScrollPill(lost, 'scroll', 10 + NATIVE_DRAG_HOLD_MS).visible, false);
});

test('the pill leaves once, after the list has been still for the idle time', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const pill = createScrollPill();
  const seen: boolean[] = [];
  const stop = pill.subscribe(() => seen.push(pill.read()));
  pill.send('drag');
  for (let moves = 0; moves < 5; moves += 1) {
    pill.send('scroll');
    t.mock.timers.tick(SCROLL_PILL_IDLE_MS - 1);
  }
  assert.deepEqual(seen, [true], 'each movement starts the wait again');
  pill.send('release');
  // Output arriving now is not the reader's, so it does not hold the pill on screen.
  pill.send('scroll');
  t.mock.timers.tick(1);
  assert.deepEqual(seen, [true, false]);
  stop();
  pill.dispose();
});

test('a jump during a fling does not count its own scroll as the reader', () => {
  const jumped = run(['fling', 0], ['scroll', 100], ['leave', 150], ['scroll', 160]);
  assert.equal(jumped, SCROLL_PILL_HIDDEN);
});

test('opening the navigator takes the pill away at once, and disposing drops its timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const pill = createScrollPill();
  const seen: boolean[] = [];
  pill.subscribe(() => seen.push(pill.read()));
  pill.send('drag');
  pill.send('scroll');
  pill.send('leave');
  assert.deepEqual(seen, [true, false]);
  pill.send('drag');
  pill.send('scroll');
  pill.dispose();
  t.mock.timers.tick(SCROLL_PILL_IDLE_MS * 2);
  assert.deepEqual(seen, [true, false, true]);
});
