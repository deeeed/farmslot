import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent, TextInputInstance } from 'react-native';
import {
  runOnUI,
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
  NO_PENDING_SNAP,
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

/** The animation that owns the sub-bar offset: whether one runs, and where it is heading. */
interface SubBarSnapOwner {
  settling: SharedValue<boolean>;
  pendingTarget: SharedValue<number>;
}

function useSubBarSearchLock(
  searchQuery: string | undefined,
  subBarOffset: SharedValue<number>,
  { settling, pendingTarget }: SubBarSnapOwner,
) {
  const inputNode = useRef<TextInputInstance | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const locked = useSharedValue(false);
  const subBarLocked = isSubBarLockedOpen({ searchQuery, searchFocused });

  const reveal = useCallback(() => {
    settling.value = true;
    pendingTarget.value = 0;
    subBarOffset.value = withTiming(0, SNAP_TIMING);
  }, [pendingTarget, settling, subBarOffset]);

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

/**
 * A new measured height never leaves the sub-bar resting part-visible. Runs on the UI thread so it
 * reads and retargets the snap in flight instead of racing it.
 */
function useSubBarHeightReconcile(params: {
  subBarHeight: number;
  subBarOffset: SharedValue<number>;
  locked: SharedValue<boolean>;
  scrollY: SharedValue<number>;
  titleHeight: SharedValue<number>;
  owner: SubBarSnapOwner;
}) {
  const { subBarHeight, subBarOffset, locked, scrollY, titleHeight, owner } = params;
  const { settling, pendingTarget } = owner;
  const previousHeight = useRef(subBarHeight);
  useEffect(() => {
    const previous = previousHeight.current;
    previousHeight.current = subBarHeight;
    if (previous === subBarHeight) return;
    runOnUI(() => {
      'worklet';
      const target = reconcileSubBarOffset({
        offset: subBarOffset.value,
        previousHeight: previous,
        nextHeight: subBarHeight,
        scrollY: scrollY.value,
        scrollOrigin: titleHeight.value,
        pendingTarget: settling.value ? pendingTarget.value : NO_PENDING_SNAP,
        locked: locked.value,
      });
      if (settling.value) {
        pendingTarget.value = target;
        subBarOffset.value = withTiming(target, SNAP_TIMING);
      } else {
        subBarOffset.value = target;
      }
    })();
  }, [locked, pendingTarget, scrollY, settling, subBarHeight, subBarOffset, titleHeight]);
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
  const pendingTarget = useSharedValue(NO_PENDING_SNAP);
  const owner = useMemo(() => ({ settling, pendingTarget }), [pendingTarget, settling]);
  const { focusSearch, locked, search, subBarLocked } = useSubBarSearchLock(
    options.searchQuery,
    subBarOffset,
    owner,
  );
  useSubBarHeightReconcile({ subBarHeight, subBarOffset, locked, scrollY, titleHeight, owner });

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
    pendingTarget.value = target;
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
        pendingTarget.value = NO_PENDING_SNAP;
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
        pendingTarget.value = NO_PENDING_SNAP;
      },
      onMomentumBegin: () => {
        settling.value = false;
        pendingTarget.value = NO_PENDING_SNAP;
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
    pendingTarget.value = NO_PENDING_SNAP;
  }, [lastScrollY, pendingTarget, scrollY, settling, subBarOffset]);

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
