import assert from 'node:assert/strict';
import test from 'node:test';

import { recognizePan, straightDrag } from './swipe-pan.fixtures';
import {
  createOpenSwipeRowTracker,
  isTapWithinSlop,
  shouldSettleOpen,
  swipeGestureOffsets,
  swipeRowOffset,
} from './swipe-to-archive-model';

const WIDTH = 84;
const closed = { wasOpen: false, startOffset: 0, velocityX: 0, actionWidth: WIDTH };
const opened = { wasOpen: true, startOffset: -WIDTH, velocityX: 0, actionWidth: WIDTH };

test('vertical travel fails the swipe within 12px, the same both ways, open or closed', () => {
  for (const open of [false, true]) {
    const [up, down] = swipeGestureOffsets(open).failOffsetY;
    assert.equal(up, -down);
    assert.ok(down > 0 && down <= 12);
  }
});

test('a closed row only follows a deliberate left drag', () => {
  const offsets = swipeGestureOffsets(false);
  assert.ok(offsets.activeOffsetX[0] <= -32);
  assert.equal(recognizePan(offsets, straightDrag(-30, 0)).state, 'waiting');
  assert.equal(recognizePan(offsets, straightDrag(-90, 6)).state, 'active');
  assert.equal(recognizePan(offsets, straightDrag(390, 0)).state, 'waiting');
});

test('an open row follows a right drag from 16px and ignores further left drags', () => {
  const offsets = swipeGestureOffsets(true);
  assert.equal(recognizePan(offsets, straightDrag(15, 0)).state, 'waiting');
  assert.equal(recognizePan(offsets, straightDrag(20, 0)).state, 'active');
  assert.equal(recognizePan(offsets, straightDrag(-390, 0)).state, 'waiting');
});

test('a scroll that drifts sideways stays with the list', () => {
  for (const open of [false, true]) {
    for (const y of [-300, 300]) {
      for (const x of [-120, 120]) {
        const pan = recognizePan(swipeGestureOffsets(open), straightDrag(x, y));
        assert.equal(pan.state, 'failed', `open=${open} x=${x} y=${y}`);
      }
    }
  }
});

test('small drags and flicks snap closed, deliberate swipes open', () => {
  const settle = (translationX: number, velocityX = 0) =>
    shouldSettleOpen({ ...closed, translationX, velocityX });
  assert.equal(settle(-20), false);
  assert.equal(settle(-49), false);
  assert.equal(settle(-20, -4000), false, 'a hard flick cannot replace travel');
  assert.equal(settle(-51), true);
  assert.equal(settle(-45, -400), true);
  assert.equal(settle(-55, 800), false, 'a finger already heading back closes');
});

test('a wide action opens at 56px', () => {
  const wide = { ...closed, actionWidth: 160 };
  assert.equal(shouldSettleOpen({ ...wide, translationX: -55 }), false);
  assert.equal(shouldSettleOpen({ ...wide, translationX: -56 }), true);
});

test('a right drag closes an open row unless the finger goes back', () => {
  assert.equal(shouldSettleOpen({ ...opened, translationX: 0 }), false);
  assert.equal(shouldSettleOpen({ ...opened, translationX: 30 }), false);
  assert.equal(shouldSettleOpen({ ...opened, translationX: -10 }), true);
});

test('the row never moves right of closed or past the action', () => {
  assert.equal(swipeRowOffset(0, 40, WIDTH), 0);
  assert.equal(swipeRowOffset(0, -40, WIDTH), -40);
  assert.equal(swipeRowOffset(0, -400, WIDTH), -WIDTH);
  assert.equal(swipeRowOffset(-WIDTH, 400, WIDTH), 0);
});

test('a dropped swipe is not a tap, a press without coordinates is', () => {
  assert.equal(isTapWithinSlop(200, 195), true);
  assert.equal(isTapWithinSlop(200, 170), false);
  assert.equal(isTapWithinSlop(undefined, 170), true);
  assert.equal(isTapWithinSlop(200, undefined), true);
});

test('opening a row closes the previous one, and scrolling closes the last', () => {
  const closes: string[] = [];
  const tracker = createOpenSwipeRowTracker();
  const first = { close: () => void closes.push('first') };
  const second = { close: () => void closes.push('second') };
  tracker.claim(first);
  tracker.claim(first);
  assert.deepEqual(closes, []);
  tracker.claim(second);
  assert.deepEqual(closes, ['first']);
  tracker.release(first);
  assert.equal(tracker.isCurrent(second), true);
  tracker.closeOpenRow();
  tracker.closeOpenRow();
  assert.deepEqual(closes, ['first', 'second']);
});
