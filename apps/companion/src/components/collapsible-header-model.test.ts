import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampValue,
  COMPACT_HEADER_HEIGHT,
  COMPACT_TITLE_REVEAL_END,
  COMPACT_TITLE_REVEAL_START,
  computeHeaderCollapseProgress,
  computeSubBarOffsetDelta,
  DEFAULT_COLLAPSE_DISTANCE,
  LARGE_TITLE_FADE_END,
  LARGE_TITLE_FADE_START,
  resolveFilterPillLabel,
  SUB_BAR_TOP_RESET_THRESHOLD,
} from './collapsible-header-model';

test('collapsible header constants expose expected compact geometry and thresholds', () => {
  assert.equal(COMPACT_HEADER_HEIGHT, 44);
  assert.equal(DEFAULT_COLLAPSE_DISTANCE, 48);
  assert.equal(COMPACT_TITLE_REVEAL_START, 20);
  assert.equal(COMPACT_TITLE_REVEAL_END, 48);
  assert.equal(LARGE_TITLE_FADE_START, 0);
  assert.equal(LARGE_TITLE_FADE_END, 36);
  assert.equal(SUB_BAR_TOP_RESET_THRESHOLD, 4);
});

test('clampValue clamps finite values and falls back to min for non-finite or inverted ranges', () => {
  assert.equal(clampValue(5, 0, 10), 5);
  assert.equal(clampValue(-3, 0, 10), 0);
  assert.equal(clampValue(25, 0, 10), 10);
  assert.equal(clampValue(Number.NaN, 2, 10), 2);
  assert.equal(clampValue(Number.POSITIVE_INFINITY, 2, 10), 2);
  assert.equal(clampValue(5, 10, 4), 10);
});

test('computeHeaderCollapseProgress maps scroll offsets cleanly into [0, 1]', () => {
  assert.equal(computeHeaderCollapseProgress(-12), 0);
  assert.equal(computeHeaderCollapseProgress(0), 0);
  assert.equal(computeHeaderCollapseProgress(24), 0.5);
  assert.equal(computeHeaderCollapseProgress(48), 1);
  assert.equal(computeHeaderCollapseProgress(120), 1);
  assert.equal(computeHeaderCollapseProgress(Number.NaN), 0);

  assert.equal(
    computeHeaderCollapseProgress(20, COMPACT_TITLE_REVEAL_START, COMPACT_TITLE_REVEAL_END),
    0,
  );
  assert.equal(
    computeHeaderCollapseProgress(34, COMPACT_TITLE_REVEAL_START, COMPACT_TITLE_REVEAL_END),
    0.5,
  );
  assert.equal(
    computeHeaderCollapseProgress(48, COMPACT_TITLE_REVEAL_START, COMPACT_TITLE_REVEAL_END),
    1,
  );
  assert.equal(computeHeaderCollapseProgress(10, 20, 20), 0);
  assert.equal(computeHeaderCollapseProgress(25, 20, 20), 1);
});

test('computeSubBarOffsetDelta hides on downward scroll, reveals on upward scroll, and resets near top', () => {
  // Zero height stays collapsed at 0.
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 10,
      prevScrollY: 20,
      nextScrollY: 50,
      subBarHeight: 0,
    }),
    0,
  );

  // Near top (<= 4) or overscroll bounce resets immediately to 0.
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 30,
      prevScrollY: 20,
      nextScrollY: 4,
      subBarHeight: 48,
    }),
    0,
  );
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 30,
      prevScrollY: 10,
      nextScrollY: -12,
      subBarHeight: 48,
    }),
    0,
  );

  // Scrolling down accumulates offset up to subBarHeight.
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 0,
      prevScrollY: 10,
      nextScrollY: 32,
      subBarHeight: 48,
    }),
    22,
  );
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 30,
      prevScrollY: 40,
      nextScrollY: 95,
      subBarHeight: 48,
    }),
    48,
  );

  // Scrolling up reveals smoothly down to 0.
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 48,
      prevScrollY: 200,
      nextScrollY: 182,
      subBarHeight: 48,
    }),
    30,
  );
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 15,
      prevScrollY: 180,
      nextScrollY: 120,
      subBarHeight: 48,
    }),
    0,
  );
});

test('resolveFilterPillLabel formats inactive, standard active, and compact active labels', () => {
  assert.equal(resolveFilterPillLabel(0), 'Edit filters');
  assert.equal(resolveFilterPillLabel(-2), 'Edit filters');
  assert.equal(resolveFilterPillLabel(Number.NaN), 'Edit filters');
  assert.equal(resolveFilterPillLabel(1), '1 active');
  assert.equal(resolveFilterPillLabel(3), '3 active');
  assert.equal(resolveFilterPillLabel(3, { compact: true }), '3');
  assert.equal(resolveFilterPillLabel(0, { compact: true }), 'Edit filters');
});
