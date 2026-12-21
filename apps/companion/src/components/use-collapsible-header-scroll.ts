import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent, TextInputInstance } from 'react-native';
import {
  type SharedValue,
  useAnimatedScrollHandler,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import {
  computeSubBarHiddenProgress,
  computeSubBarOffsetDelta,
  isSubBarLockedOpen,
  LARGE_TITLE_ESTIMATED_HEIGHT,
  reconcileSubBarOffset,
  resolveSubBarSnapTarget,
  shouldScrollInterruptSnap,
  SUB_BAR_SNAP_DURATION_MS,
} from './collapsible-header-model';

export interface CollapsibleHeaderScrollOptions {
  subBarHeight?: number;
  /** The sub-bar's search text; while non-empty the sub-bar stays open. */
  searchQuery?: string;
}

/** Spread onto the sub-bar's search input so focus locks the sub-bar open. */
export interface CollapsibleSearchBinding {
  /** Callback ref: detaching the input also releases a focus lock it can no longer blur. */
  inputRef: (node: TextInputInstance | null) => void;
  onFocus: () => void;
  onBlur: () => void;
}

/** Drives the compact bar's search icon: shown once the sub-bar has slid away. */
export interface CollapsibleSearchTrigger {
  hiddenProgress: SharedValue<number>;
  onPress: () => void;
}

export interface CollapsibleHeaderScrollState {
  scrollY: SharedValue<number>;
  subBarOffset: SharedValue<number>;
  /** List-top to the large title's bottom edge: where the overlay sub-bar rests. */
  titleHeight: SharedValue<number>;
  contentHeight: SharedValue<number>;
  viewportHeight: SharedValue<number>;
  scrollHandler: ReturnType<typeof useAnimatedScrollHandler>;
  onContentSizeChange: (_width: number, height: number) => void;
  onLayout: (event: LayoutChangeEvent) => void;
  onTitleLayout: (event: LayoutChangeEvent) => void;
  subBarLocked: boolean;
  search: CollapsibleSearchBinding;
  searchTrigger: CollapsibleSearchTrigger;
  reset: () => void;
}

const SNAP_TIMING = { duration: SUB_BAR_SNAP_DURATION_MS };

function useSubBarSearchLock(
  searchQuery: string | undefined,
  subBarOffset: SharedValue<number>,
  settling: SharedValue<boolean>,
) {
  const inputNode = useRef<TextInputInstance | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const locked = useSharedValue(false);
  const subBarLocked = isSubBarLockedOpen({ searchQuery, searchFocused });

  const reveal = useCallback(() => {
    settling.value = true;
    subBarOffset.value = withTiming(0, SNAP_TIMING);
  }, [settling, subBarOffset]);

  useEffect(() => {
    locked.value = subBarLocked;
    if (subBarLocked) reveal();
  }, [locked, reveal, subBarLocked]);

  const inputRef = useCallback((node: TextInputInstance | null) => {
    inputNode.current = node;
    if (!node) setSearchFocused(false);
  }, []);
  const onFocus = useCallback(() => setSearchFocused(true), []);
  const onBlur = useCallback(() => setSearchFocused(false), []);
  const focusSearch = useCallback(() => {
    reveal();
    inputNode.current?.focus();
  }, [reveal]);
  const search = useMemo(() => ({ inputRef, onFocus, onBlur }), [inputRef, onBlur, onFocus]);
  return { focusSearch, locked, search, subBarLocked };
}

/** A new measured height never leaves the sub-bar resting part-visible. */
function useSubBarHeightReconcile(
  subBarHeight: number,
  subBarOffset: SharedValue<number>,
  locked: SharedValue<boolean>,
) {
  const previousHeight = useRef(subBarHeight);
  useEffect(() => {
    if (previousHeight.current === subBarHeight) return;
    subBarOffset.value = reconcileSubBarOffset({
      offset: subBarOffset.value,
      previousHeight: previousHeight.current,
      nextHeight: subBarHeight,
      locked: locked.value,
    });
    previousHeight.current = subBarHeight;
  }, [locked, subBarHeight, subBarOffset]);
}

/** Layout callbacks that feed the list's content, viewport and large-title sizes to the UI thread. */
function useScrollMeasures(
  contentHeight: SharedValue<number>,
  viewportHeight: SharedValue<number>,
  titleHeight: SharedValue<number>,
) {
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (Number.isFinite(height) && height >= 0) {
        contentHeight.value = height;
      }
    },
    [contentHeight],
  );

  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (Number.isFinite(height) && height >= 0) {
        viewportHeight.value = height;
      }
    },
    [viewportHeight],
  );

  // The title's bottom edge inside the list header, so any padding above it is covered too.
  const onTitleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      const bottom = y + height;
      if (Number.isFinite(bottom) && bottom >= 0) {
        titleHeight.value = bottom;
      }
    },
    [titleHeight],
  );

  return { onContentSizeChange, onLayout, onTitleLayout };
}

export function useCollapsibleHeaderScroll(
  options: CollapsibleHeaderScrollOptions = {},
): CollapsibleHeaderScrollState {
  const subBarHeight = options.subBarHeight ?? 0;
  const scrollY = useSharedValue(0);
  const subBarOffset = useSharedValue(0);
  const lastScrollY = useSharedValue(0);
  const titleHeight = useSharedValue(LARGE_TITLE_ESTIMATED_HEIGHT);
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  // True while a snap or reveal animation owns `subBarOffset`; a new drag or fling takes it back.
  const settling = useSharedValue(false);
  const { focusSearch, locked, search, subBarLocked } = useSubBarSearchLock(
    options.searchQuery,
    subBarOffset,
    settling,
  );
  useSubBarHeightReconcile(subBarHeight, subBarOffset, locked);

  const snapSubBar = () => {
    'worklet';
    settling.value = true;
    const target = resolveSubBarSnapTarget({
      offset: subBarOffset.value,
      subBarHeight,
      scrollY: scrollY.value,
      scrollOrigin: titleHeight.value,
      locked: locked.value,
    });
    if (target !== subBarOffset.value) subBarOffset.value = withTiming(target, SNAP_TIMING);
  };

  const scrollHandler = useAnimatedScrollHandler(
    {
      onScroll: (event) => {
        const y = event.contentOffset.y;
        scrollY.value = y;
        contentHeight.value = event.contentSize.height;
        viewportHeight.value = event.layoutMeasurement.height;
        const owned =
          settling.value &&
          !shouldScrollInterruptSnap({ nextScrollY: y, scrollOrigin: titleHeight.value });
        if (owned) {
          lastScrollY.value = y;
          return;
        }
        settling.value = false;
        subBarOffset.value = computeSubBarOffsetDelta({
          currentOffset: subBarOffset.value,
          prevScrollY: lastScrollY.value,
          nextScrollY: y,
          subBarHeight,
          scrollOrigin: titleHeight.value,
          locked: locked.value,
        });
        lastScrollY.value = y;
      },
      onBeginDrag: () => {
        settling.value = false;
      },
      onMomentumBegin: () => {
        settling.value = false;
      },
      // A drag or fling that stops mid-reveal settles the sub-bar fully open or fully hidden.
      onEndDrag: snapSubBar,
      onMomentumEnd: snapSubBar,
    },
    [subBarHeight],
  );

  const hiddenProgress = useDerivedValue(
    () => computeSubBarHiddenProgress(subBarOffset.value, subBarHeight),
    [subBarHeight],
  );

  const { onContentSizeChange, onLayout, onTitleLayout } = useScrollMeasures(
    contentHeight,
    viewportHeight,
    titleHeight,
  );

  const reset = useCallback(() => {
    scrollY.value = 0;
    subBarOffset.value = 0;
    lastScrollY.value = 0;
    settling.value = false;
  }, [lastScrollY, scrollY, settling, subBarOffset]);

  const searchTrigger = useMemo(
    () => ({ hiddenProgress, onPress: focusSearch }),
    [focusSearch, hiddenProgress],
  );

  return {
    scrollY,
    subBarOffset,
    titleHeight,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    onTitleLayout,
    subBarLocked,
    search,
    searchTrigger,
    reset,
  };
}
