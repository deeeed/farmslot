import type { FlashListRef } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent, NativeScrollEvent } from 'react-native';

import {
  NATIVE_FOLLOW_LATEST,
  type NativeFollow,
  nativeFollowGrew,
  nativeFollowScrolled,
} from '@farmslot/protocol/client-cache';

import {
  nativeAwayFromEnd,
  nativeFollowAction,
  type NativeTranscriptItem,
} from '../../lib/native-conversation';

/** The part of a scroll event the follow reads. */
interface ScrollEvent {
  nativeEvent: Pick<NativeScrollEvent, 'contentOffset' | 'layoutMeasurement'>;
}

/**
 * How long a fling holds the reader's place after its last scroll event: Android can drop its end.
 */
export const NATIVE_FLING_HOLD_MS = 400;
/**
 * A drag holds until the finger lifts. Android sends no end for a drag the system cancels (a
 * pulled-down notification shade), and nothing tells it from a finger resting on the list, so a
 * drag still after this long stops holding.
 */
export const NATIVE_DRAG_HOLD_MS = 5_000;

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
function useReaderScrollHold(onScroll: (event: ScrollEvent) => void, onDragStart: () => void) {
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
  const gestures = useMemo<TranscriptScrollGestures>(
    () => ({
      onScrollBeginDrag: () => {
        onDragStart();
        hold(NATIVE_DRAG_HOLD_MS);
      },
      onScrollEndDrag: (event) => {
        release();
        onScroll(event);
      },
      onMomentumScrollBegin: () => hold(NATIVE_FLING_HOLD_MS),
      // Android can drop the last scroll event of a fling (scrollEventThrottle).
      onMomentumScrollEnd: (event) => {
        release();
        onScroll(event);
      },
    }),
    [hold, onDragStart, onScroll, release],
  );
  // Each scroll event of a drag or fling is a sign of motion: the hold lasts while it moves.
  const onReaderScroll = useCallback(
    (event: ScrollEvent) => {
      if (holding()) hold();
      onScroll(event);
    },
    [hold, holding, onScroll],
  );
  return { gestures, onReaderScroll, holding, release };
}

/** Following again on a new conversation; counting the entries a reader away from the end missed. */
function useFollowState(cardSessionScope: string, entriesLength: number) {
  const [follow, setFollow] = useState(NATIVE_FOLLOW_LATEST);
  const followRef = useRef(follow);
  followRef.current = follow;
  const entryCount = useRef(entriesLength);
  useEffect(() => {
    entryCount.current = entriesLength;
    setFollow(NATIVE_FOLLOW_LATEST);
  }, [cardSessionScope]);
  useEffect(() => {
    const added = entriesLength - entryCount.current;
    entryCount.current = entriesLength;
    setFollow((current) => nativeFollowGrew(current, added));
  }, [entriesLength]);
  return { follow, setFollow, followRef };
}

/** FlashList follow/auto-scroll tracking: new output keeps a reader at the end in view. */
export function useTranscriptFollowScroll(params: {
  cardSessionScope: string;
  entriesLength: number;
  reportFollow: (state: NativeFollow & { distanceFromEnd: number }) => void;
}) {
  const { cardSessionScope, entriesLength } = params;
  const listRef = useRef<FlashListRef<NativeTranscriptItem>>(null);
  const { follow, setFollow, followRef } = useFollowState(cardSessionScope, entriesLength);
  const viewport = useRef({ offset: 0, height: 0, content: 0 });
  const layoutHeight = useRef(0);
  const disclosedRef = useRef(false);
  const autoScrolling = useRef(false);
  const reportRef = useRef(params.reportFollow);
  reportRef.current = params.reportFollow;

  const distanceFromEnd = useCallback(
    (contentHeight: number) => contentHeight - viewport.current.offset - viewport.current.height,
    [],
  );
  const disclose = useCallback(() => {
    disclosedRef.current = true;
  }, []);
  const scrollToLatest = useCallback((contentHeight: number) => {
    autoScrolling.current = nativeAwayFromEnd(
      contentHeight - viewport.current.offset - viewport.current.height,
    );
    void listRef.current?.scrollToEnd({ animated: false });
  }, []);

  const reportFollow = useCallback(
    (state: NativeFollow) =>
      reportRef.current({ ...state, distanceFromEnd: distanceFromEnd(viewport.current.content) }),
    [distanceFromEnd],
  );
  useEffect(() => reportFollow(follow), [follow, reportFollow]);

  const onScroll = useCallback(
    (event: ScrollEvent) => {
      const { contentOffset, layoutMeasurement } = event.nativeEvent;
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
      const next = nativeFollowScrolled(followRef.current, distance);
      reportFollow(next);
      setFollow((current) => nativeFollowScrolled(current, distance));
    },
    [distanceFromEnd, reportFollow],
  );
  const onDragStart = useCallback(() => {
    autoScrolling.current = false;
  }, []);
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
    setFollow(NATIVE_FOLLOW_LATEST);
    // Instant, like Command Center: an animated scroll reports positions short of the end.
    scrollToLatest(viewport.current.content);
  }, [release, scrollToLatest]);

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
        const distance = distanceFromEnd(height);
        setFollow((current) => nativeFollowScrolled(current, distance));
      } else if (action === 'pin') {
        scrollToLatest(height);
      }
    },
    [distanceFromEnd, pins, reportFollow, scrollToLatest],
  );

  return {
    listRef,
    follow,
    disclosedRef,
    disclose,
    handleJumpToLatest,
    onLayout,
    onScroll: onReaderScroll,
    scrollGestures: gestures,
    onContentSizeChange,
  };
}
