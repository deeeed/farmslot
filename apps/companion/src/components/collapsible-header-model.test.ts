import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampValue,
  COMPACT_HEADER_HEIGHT,
  COMPACT_TITLE_REVEAL_END,
  COMPACT_TITLE_REVEAL_START,
  computeHeaderCollapseProgress,
  computeSubBarHiddenProgress,
  computeSubBarOffsetDelta,
  computeSubBarTranslateY,
  DEFAULT_COLLAPSE_DISTANCE,
  isSubBarLockedOpen,
  LARGE_TITLE_FADE_END,
  LARGE_TITLE_FADE_START,
  reconcileSubBarOffset,
  resolveFilterPillLabel,
  resolveSubBarSnapTarget,
  shouldScrollInterruptSnap,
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

test('the sub-bar only starts hiding once the large title above it has scrolled away', () => {
  const base = { currentOffset: 0, subBarHeight: 48, scrollOrigin: 40 };
  // Still within the title: the sub-bar rides along fully open.
  assert.equal(computeSubBarOffsetDelta({ ...base, prevScrollY: 0, nextScrollY: 30 }), 0);
  assert.equal(computeSubBarOffsetDelta({ ...base, prevScrollY: 30, nextScrollY: 44 }), 0);
  // Past the title: only the distance beyond it counts.
  assert.equal(computeSubBarOffsetDelta({ ...base, prevScrollY: 30, nextScrollY: 60 }), 20);
  assert.equal(
    computeSubBarOffsetDelta({ ...base, currentOffset: 20, prevScrollY: 60, nextScrollY: 200 }),
    48,
  );
  // Scrolling back into the title resets it open.
  assert.equal(
    computeSubBarOffsetDelta({ ...base, currentOffset: 48, prevScrollY: 60, nextScrollY: 40 }),
    0,
  );
});

test('a locked sub-bar (search focused or non-empty) never hides', () => {
  assert.equal(
    computeSubBarOffsetDelta({
      currentOffset: 30,
      prevScrollY: 100,
      nextScrollY: 400,
      subBarHeight: 48,
      locked: true,
    }),
    0,
  );
  assert.equal(
    resolveSubBarSnapTarget({
      offset: 40,
      subBarHeight: 48,
      scrollY: 400,
      scrollOrigin: 40,
      locked: true,
    }),
    0,
  );
  assert.equal(isSubBarLockedOpen({ searchQuery: '', searchFocused: false }), false);
  assert.equal(isSubBarLockedOpen({ searchQuery: '   ', searchFocused: false }), false);
  assert.equal(isSubBarLockedOpen({ searchQuery: 'pr:12', searchFocused: false }), true);
  assert.equal(isSubBarLockedOpen({ searchQuery: undefined, searchFocused: true }), true);
});

test('a drag that stops mid-reveal snaps the sub-bar fully open or fully hidden', () => {
  const at = (offset: number, scrollY = 400) =>
    resolveSubBarSnapTarget({ offset, subBarHeight: 48, scrollY, scrollOrigin: 40 });
  // Every resting offset maps to one of the two ends, never in between.
  for (let offset = 0; offset <= 48; offset += 1) {
    assert.ok([0, 48].includes(at(offset)), `offset ${offset} rests at an end`);
  }
  assert.equal(at(0), 0);
  assert.equal(at(24), 0);
  assert.equal(at(25), 48);
  assert.equal(at(48), 48);
  assert.equal(at(Number.NaN), 0);
  // Within its own resting slot, hiding would uncover the blank spacer: it opens instead.
  assert.equal(at(40, 70), 0);
  assert.equal(at(40, 88), 48);
  assert.equal(
    resolveSubBarSnapTarget({ offset: 30, subBarHeight: 0, scrollY: 400, scrollOrigin: 0 }),
    0,
  );
});

test('the overlay sub-bar sits below the large title, then pins and slides away by its offset', () => {
  const at = (scrollY: number, offset = 0) =>
    computeSubBarTranslateY({ scrollY, titleHeight: 40, offset, subBarHeight: 48 });
  assert.equal(at(0), 40);
  assert.equal(at(25), 15);
  assert.equal(at(40), 0);
  assert.equal(at(300), 0);
  assert.equal(at(300, 48), -48);
  assert.equal(at(300, 90), -48);
  // An iOS pull-down bounce carries it down with the title.
  assert.equal(at(-20), 60);
  assert.equal(computeSubBarHiddenProgress(0, 48), 0);
  assert.equal(computeSubBarHiddenProgress(24, 48), 0.5);
  assert.equal(computeSubBarHiddenProgress(60, 48), 1);
  assert.equal(computeSubBarHiddenProgress(20, 0), 0);
});

test('only a return to the top interrupts a running snap', () => {
  assert.equal(shouldScrollInterruptSnap({ nextScrollY: 400, scrollOrigin: 40 }), false);
  assert.equal(shouldScrollInterruptSnap({ nextScrollY: 45, scrollOrigin: 40 }), false);
  assert.equal(shouldScrollInterruptSnap({ nextScrollY: 44, scrollOrigin: 40 }), true);
  assert.equal(shouldScrollInterruptSnap({ nextScrollY: 0, scrollOrigin: 40 }), true);
  assert.equal(shouldScrollInterruptSnap({ nextScrollY: Number.NaN, scrollOrigin: 40 }), true);
});

test('a new measured height keeps the sub-bar fully hidden or fully open', () => {
  const at = (
    offset: number,
    nextHeight: number,
    extra: { scrollY?: number; locked?: boolean } = {},
  ) =>
    reconcileSubBarOffset({
      offset,
      previousHeight: 72,
      nextHeight,
      scrollY: extra.scrollY ?? 400,
      scrollOrigin: 40,
      locked: extra.locked,
    });
  assert.equal(at(72, 96), 96);
  assert.equal(at(72, 40), 40);
  assert.equal(at(50, 96), 96, 'mostly hidden ends hidden');
  assert.equal(at(20, 96), 0, 'mostly open ends open');
  assert.equal(at(0, 96), 0);
  assert.equal(at(72, 96, { locked: true }), 0, 'a locked bar opens');
  assert.equal(at(72, 96, { scrollY: 100 }), 0, 'never hides over its own visible slot');
  assert.equal(at(72, 0), 0);
  assert.equal(
    reconcileSubBarOffset({
      offset: 30,
      previousHeight: 0,
      nextHeight: 96,
      scrollY: 400,
      scrollOrigin: 40,
    }),
    0,
  );
});

test('a height change keeps the direction of a snap still in flight', () => {
  const at = (offset: number, pendingTarget: number, scrollY = 400) =>
    reconcileSubBarOffset({
      offset,
      previousHeight: 48,
      nextHeight: 72,
      scrollY,
      scrollOrigin: 40,
      pendingTarget,
    });
  // Opening at 36 of 48 (past halfway) stays opening.
  assert.equal(at(36, 0, 76), 0);
  assert.equal(at(36, 0), 0);
  // Closing at 10 of 48 (under halfway) retargets to the new height once past the slot.
  assert.equal(at(10, 48), 72);
  assert.equal(at(10, 48, 100), 0, 'opens if the new slot is still on screen');
});
