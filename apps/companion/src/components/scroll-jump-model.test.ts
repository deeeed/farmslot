import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SCROLL_JUMP_BOTTOM_THRESHOLD,
  SCROLL_JUMP_MIN_SCROLLABLE_RANGE,
  SCROLL_JUMP_TOP_THRESHOLD,
  shouldShowScrollBottom,
  shouldShowScrollTop,
} from './scroll-jump-model';

test('shouldShowScrollTop respects default and custom thresholds and guards non-finite values', () => {
  assert.equal(shouldShowScrollTop(0), false);
  assert.equal(shouldShowScrollTop(-40), false);
  assert.equal(shouldShowScrollTop(SCROLL_JUMP_TOP_THRESHOLD), false);
  assert.equal(shouldShowScrollTop(SCROLL_JUMP_TOP_THRESHOLD + 1), true);
  assert.equal(shouldShowScrollTop(180, 160), true);
  assert.equal(shouldShowScrollTop(160, 160), false);
  assert.equal(shouldShowScrollTop(Number.NaN), false);
  assert.equal(shouldShowScrollTop(Number.POSITIVE_INFINITY), false);
});

test('shouldShowScrollBottom requires meaningful scrollable range and distance from bottom', () => {
  const viewport = 700;
  const shortContent = viewport + SCROLL_JUMP_MIN_SCROLLABLE_RANGE - 1;
  assert.equal(shouldShowScrollBottom(0, shortContent, viewport), false);

  const tallContent = viewport + SCROLL_JUMP_MIN_SCROLLABLE_RANGE;
  assert.equal(shouldShowScrollBottom(0, tallContent, viewport), true);

  // Within threshold of the bottom -> hidden
  const nearBottomOffset = tallContent - viewport - SCROLL_JUMP_BOTTOM_THRESHOLD;
  assert.equal(shouldShowScrollBottom(nearBottomOffset, tallContent, viewport), false);
  assert.equal(shouldShowScrollBottom(nearBottomOffset - 1, tallContent, viewport), true);

  // Overscroll / negative offset still evaluates cleanly
  assert.equal(shouldShowScrollBottom(-24, tallContent, viewport), true);
  assert.equal(shouldShowScrollBottom(tallContent, tallContent, viewport), false);

  // Invalid dimensions stay hidden
  assert.equal(shouldShowScrollBottom(0, 0, viewport), false);
  assert.equal(shouldShowScrollBottom(0, tallContent, 0), false);
  assert.equal(shouldShowScrollBottom(0, Number.NaN, viewport), false);
});
