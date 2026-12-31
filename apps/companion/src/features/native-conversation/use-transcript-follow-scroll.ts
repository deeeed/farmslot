import type { FlashListRef } from '@shopify/flash-list';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type LayoutChangeEvent, type NativeScrollEvent, Platform } from 'react-native';

import {
  NATIVE_FOLLOW_LATEST,
  type NativeFollow,
  nativeFollowGrew,
  nativeFollowScrolled,
  type NativeTimelineEntry,
} from '@farmslot/protocol/client-cache';

import {
  entriesAfter,
  NATIVE_DRAG_HOLD_MS,
  NATIVE_FLING_HOLD_MS,
  nativeAwayFromEnd,
  nativeFollowAction,
  type NativeTranscriptItem,
} from '../../lib/native-conversation';

/** The part of a scroll event the follow reads. */
interface ScrollEvent {
  nativeEvent: Pick<NativeScrollEvent, 'contentOffset' | 'contentSize' | 'layoutMeasurement'>;
}

export interface TranscriptScrollGestures {
  onScrollBeginDrag: () => void;
  onScrollEndDrag: (event: ScrollEvent) => void;
  onMomentumScrollBegin: () => void;
  onMomentumScrollEnd: (event: ScrollEvent) => void;
}

/**
 * The reader's drag or fling owns the list's place: new output does not pull it back to the end.
 * Where the reader lets go, or the fling stops, decides the follow through `onScroll`.
 */
function useReaderScrollHold(
  onScroll: (event: ScrollEvent, byReader: boolean) => void,
  onDragStart: () => void,
) {
  const heldUntil = useRef(0);
  const holdMs = useRef(NATIVE_FLING_HOLD_MS);
  const hold = useCallback((ms = holdMs.current) => {
    holdMs.current = ms;
    heldUntil.current = Date.now() + ms;
  }, []);
  const holding = useCallback(() => Date.now() < heldUntil.current, []);
  const release = useCallback(() => {
    heldUntil.current = 0;
  }, []);
  // A drag holds until the finger lifts. Android sends no drag end when the system cancels it: the
  // app's `blur` ends it when the system takes focus (shade, dialog, call), NATIVE_DRAG_HOLD_MS otherwise.
  useEffect(() => {
    // iOS has no `blur` event (it logs an error), and its scroll view always ends a drag.
    if (Platform.OS !== 'android') return undefined;
    const subscription = AppState.addEventListener('blur', release);
    return () => subscription.remove();
  }, [release]);
  const gestures = useMemo<TranscriptScrollGestures>(
    () => ({
      onScrollBeginDrag: () => {
        onDragStart();
        hold(NATIVE_DRAG_HOLD_MS);
      },
      onScrollEndDrag: (event) => {
        release();
        onScroll(event, true);
      },
      onMomentumScrollBegin: () => hold(NATIVE_FLING_HOLD_MS),
      // Android can drop the last scroll event of a fling (scrollEventThrottle).
      onMomentumScrollEnd: (event) => {
        // iOS also sends one when the list scrolls itself: that is no reader, and ends no drag.
        const byReader = holding();
        if (!byReader || holdMs.current !== NATIVE_DRAG_HOLD_MS) release();
        onScroll(event, byReader);
      },
    }),
    [hold, holding, onDragStart, onScroll, release],
  );
  // Each scroll event of a drag or fling is a sign of motion: the hold lasts while it moves.
  const onReaderScroll = useCallback(
    (event: ScrollEvent) => {
      const byReader = holding();
      if (byReader) hold();
      onScroll(event, byReader);
    },
    [hold, holding, onScroll],
  );
  return { gestures, onReaderScroll, holding, release };
}

/** Following again on a new conversation; counting the entries a reader away from the end missed. */
function useFollowState(cardSessionScope: string, entries: readonly NativeTimelineEntry[]) {
  const [follow, setFollow] = useState(NATIVE_FOLLOW_LATEST);
  // Changed at once, ahead of the render: the list can grow in between, and must not pin to the
  // end for a reader who just left it.
  const followRef = useRef(follow);
  const changeFollow = useCallback((change: (current: NativeFollow) => NativeFollow) => {
    followRef.current = change(followRef.current);
    setFollow(followRef.current);
  }, []);
  const newest = useRef(entries.at(-1)?.key);
  useEffect(() => {
    newest.current = entries.at(-1)?.key;
    changeFollow(() => NATIVE_FOLLOW_LATEST);
  }, [cardSessionScope]);
  useEffect(() => {
    const added = entriesAfter(entries, newest.current);
    newest.current = entries.at(-1)?.key;
    if (added) changeFollow((current) => nativeFollowGrew(current, added));
  }, [entries]);
  const stopFollowing = useCallback(
    () => changeFollow((current) => ({ ...current, following: false })),
    [changeFollow],
  );
  return { follow, changeFollow, followRef, stopFollowing };
}

/** Taking over from a scroll to the end, leaving the end on purpose, and how near the reader is to the oldest loaded row. */
function useReaderPlace(
  viewport: RefObject<{ offset: number; height: number }>,
  autoScrolling: RefObject<boolean>,
  stopFollowing: () => void,
) {
  const onDragStart = useCallback(() => {
    autoScrolling.current = false;
  }, [autoScrolling]);
  /** The reader went somewhere else on purpose; new output no longer moves the list. */
  const leaveEnd = useCallback(() => {
    autoScrolling.current = false;
    stopFollowing();
  }, [autoScrolling, stopFollowing]);
  const isNearTop = useCallback(
    (screens: number) =>
      viewport.current.height > 0 && viewport.current.offset < viewport.current.height * screens,
    [viewport],
  );
  return { onDragStart, leaveEnd, isNearTop };
}

/** The list's place and size as last reported, and how far its end is. */
function useViewport() {
  const viewport = useRef({ offset: 0, height: 0, content: 0 });
  const distanceFromEnd = useCallback(
    (contentHeight: number) => contentHeight - viewport.current.offset - viewport.current.height,
    [],
  );
  return { viewport, distanceFromEnd };
}

/** Two scroll events of one movement come at most this far apart. */
const MOTION_MS = 100;

/**
 * Whether the reader brought the list back to its end. The list also moves on its own as rows above
 * are measured, and a folding turn brings the end up to a reader who rests. So a movement counts
 * when it reaches the end at an unchanged content height, or carries on one already going there.
 * It keeps counting while they stay there: the height known here can lag behind the scroll's.
 */
function useReturnToEnd() {
  const last = useRef({ offset: 0, content: 0, headedAt: 0 });
  const returned = useRef(false);
  return useCallback((event: ScrollEvent, byReader: boolean) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const before = last.current;
    const awayFrom = (offset: number) =>
      nativeAwayFromEnd(contentSize.height - offset - layoutMeasurement.height);
    const now = Date.now();
    const toward = byReader && contentOffset.y > before.offset;
    const steady = contentSize.height === before.content;
    const going = now - before.headedAt < MOTION_MS;
    const arrived = awayFrom(before.offset) ? steady || going : steady && going;
    if (awayFrom(contentOffset.y)) returned.current = false;
    else if (toward && arrived) returned.current = true;
    last.current = {
      offset: contentOffset.y,
      content: contentSize.height,
      headedAt: toward && (steady || going) ? now : 0,
    };
    return byReader && returned.current;
  }, []);
}

/** Scrolling to the end, and whether that scroll is still on its way. */
function useScrollToLatest(
  listRef: RefObject<FlashListRef<NativeTranscriptItem> | null>,
  viewport: RefObject<{ offset: number; height: number }>,
) {
  const autoScrolling = useRef(false);
  const scrollToLatest = useCallback((contentHeight: number) => {
    const { offset, height } = viewport.current;
    autoScrolling.current = nativeAwayFromEnd(contentHeight - offset - height);
    // Not the list's own scrollToEnd: that one works for several frames before it moves, and lands
    // on a reader who began to scroll away meanwhile. Rows measured after this pin again.
    listRef.current?.scrollToOffset({
      offset: Math.max(0, contentHeight - height),
      animated: false,
    });
  }, []);
  return { autoScrolling, scrollToLatest };
}

/** Whether the reader just opened or closed a cell, so the next height change is their doing. */
function useDisclosed() {
  const disclosedRef = useRef(false);
  const disclose = useCallback(() => {
    disclosedRef.current = true;
  }, []);
  return { disclosedRef, disclose };
}

/** FlashList follow/auto-scroll tracking: new output keeps a reader at the end in view. */
export function useTranscriptFollowScroll(params: {
  cardSessionScope: string;
  entries: readonly NativeTimelineEntry[];
  reportFollow: (state: NativeFollow & { distanceFromEnd: number }) => void;
}) {
  const { cardSessionScope, entries } = params;
  const listRef = useRef<FlashListRef<NativeTranscriptItem>>(null);
  const { follow, changeFollow, followRef, stopFollowing } = useFollowState(
    cardSessionScope,
    entries,
  );
  const { viewport, distanceFromEnd } = useViewport();
  const layoutHeight = useRef(0);
  const { disclosedRef, disclose } = useDisclosed();
  const returnedToEnd = useReturnToEnd();
  const { autoScrolling, scrollToLatest } = useScrollToLatest(listRef, viewport);
  const reportRef = useRef(params.reportFollow);
  reportRef.current = params.reportFollow;

  const reportFollow = useCallback(
    (state: NativeFollow) =>
      reportRef.current({ ...state, distanceFromEnd: distanceFromEnd(viewport.current.content) }),
    [distanceFromEnd],
  );
  useEffect(() => reportFollow(follow), [follow, reportFollow]);

  const onScroll = useCallback(
    (event: ScrollEvent, byReader: boolean) => {
      const { contentOffset, layoutMeasurement } = event.nativeEvent;
      const returned = returnedToEnd(event, byReader);
      // Content height comes only from onContentSizeChange; Android can deliver older scroll sizes late.
      viewport.current = {
        ...viewport.current,
        offset: contentOffset.y,
        height: layoutMeasurement.height,
      };
      const distance = distanceFromEnd(viewport.current.content);
      if (autoScrolling.current) {
        if (!nativeAwayFromEnd(distance)) autoScrolling.current = false;
        reportFollow(followRef.current);
        return;
      }
      if (nativeAwayFromEnd(distance) || returned)
        changeFollow((current) => nativeFollowScrolled(current, distance));
      reportFollow(followRef.current);
    },
    [changeFollow, distanceFromEnd, reportFollow, returnedToEnd],
  );
  const { onDragStart, leaveEnd, isNearTop } = useReaderPlace(
    viewport,
    autoScrolling,
    stopFollowing,
  );
  const { gestures, onReaderScroll, holding, release } = useReaderScrollHold(onScroll, onDragStart);
  const pins = useCallback(
    (disclosed: boolean) =>
      nativeFollowAction({
        following: followRef.current.following,
        userScrolling: holding(),
        disclosed,
      }),
    [holding],
  );

  const handleJumpToLatest = useCallback(() => {
    release();
    changeFollow(() => NATIVE_FOLLOW_LATEST);
    // Instant, like Command Center: an animated scroll reports positions short of the end.
    scrollToLatest(viewport.current.content);
  }, [changeFollow, release, scrollToLatest]);

  // The bars around the list (live activity, read status, subagents) change its height: a reader
  // at the end stays there instead of the newest lines sliding under the composer.
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      const resized = layoutHeight.current !== 0 && layoutHeight.current !== height;
      layoutHeight.current = height;
      viewport.current.height = height;
      if (resized && pins(false) === 'pin') scrollToLatest(viewport.current.content);
    },
    [pins, scrollToLatest],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      viewport.current.content = height;
      reportFollow(followRef.current);
      if (!nativeAwayFromEnd(distanceFromEnd(height))) autoScrolling.current = false;
      const action = pins(disclosedRef.current);
      if (action === 'recheck') {
        disclosedRef.current = false;
        // Opening a cell can take the end away from the reader; closing one never brings it back.
        if (nativeAwayFromEnd(distanceFromEnd(height)))
          changeFollow((current) => nativeFollowScrolled(current, distanceFromEnd(height)));
      } else if (action === 'pin') {
        scrollToLatest(height);
      }
    },
    [changeFollow, distanceFromEnd, pins, reportFollow, scrollToLatest],
  );

  return {
    listRef,
    follow,
    disclosedRef,
    disclose,
    handleJumpToLatest,
    leaveEnd,
    isNearTop,
    onLayout,
    onScroll: onReaderScroll,
    scrollGestures: gestures,
    onContentSizeChange,
  };
}
