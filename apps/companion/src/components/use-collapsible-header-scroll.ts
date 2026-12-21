import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  resolveSubBarSnapTarget,
  SUB_BAR_SNAP_DURATION_MS,
} from './collapsible-header-model';

export interface CollapsibleHeaderScrollOptions {
  subBarHeight?: number;
  /** The sub-bar's search text; while non-empty the sub-bar stays open. */
  searchQuery?: string;
}

/** Spread onto the sub-bar's search input so focus locks the sub-bar open. */
export interface CollapsibleSearchBinding {
  inputRef: RefObject<TextInputInstance | null>;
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

function useSubBarSearchLock(searchQuery: string | undefined, subBarOffset: SharedValue<number>) {
  const inputRef = useRef<TextInputInstance | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const locked = useSharedValue(false);
  const subBarLocked = isSubBarLockedOpen({ searchQuery, searchFocused });

  useEffect(() => {
    locked.value = subBarLocked;
    if (subBarLocked) subBarOffset.value = withTiming(0, SNAP_TIMING);
  }, [locked, subBarLocked, subBarOffset]);

  const onFocus = useCallback(() => setSearchFocused(true), []);
  const onBlur = useCallback(() => setSearchFocused(false), []);
  const focusSearch = useCallback(() => {
    subBarOffset.value = withTiming(0, SNAP_TIMING);
    inputRef.current?.focus();
  }, [subBarOffset]);
  const search = useMemo(() => ({ inputRef, onFocus, onBlur }), [onBlur, onFocus]);
  return { focusSearch, locked, search, subBarLocked };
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
  const { focusSearch, locked, search, subBarLocked } = useSubBarSearchLock(
    options.searchQuery,
    subBarOffset,
  );

  const snapSubBar = () => {
    'worklet';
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

  const onTitleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (Number.isFinite(height) && height >= 0) {
        titleHeight.value = height;
      }
    },
    [titleHeight],
  );

  const reset = useCallback(() => {
    scrollY.value = 0;
    subBarOffset.value = 0;
    lastScrollY.value = 0;
  }, [lastScrollY, scrollY, subBarOffset]);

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
