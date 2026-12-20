import { useEffect, useMemo, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { createScrollPill } from './native-scroll-pill';
import type { NativeConversationTranscriptModel } from './use-native-conversation-transcript';

type TranscriptScroll = Pick<NativeConversationTranscriptModel, 'onScroll' | 'scrollGestures'>;

/** Tells the pill about the reader's scrolling on the way to the transcript's own handlers. */
export function useScrollPill({ onScroll, scrollGestures }: TranscriptScroll) {
  const [pill] = useState(createScrollPill);
  useEffect(() => () => pill.dispose(), [pill]);
  // Android sends no drag end when the system takes the touch; the transcript follow ends its hold
  // the same way (iOS has no `blur` event).
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const subscription = AppState.addEventListener('blur', () => pill.send('release'));
    return () => subscription.remove();
  }, [pill]);
  const handlers = useMemo<TranscriptScroll>(
    () => ({
      onScroll: (event) => {
        pill.send('scroll');
        onScroll(event);
      },
      scrollGestures: {
        onScrollBeginDrag: () => {
          pill.send('drag');
          scrollGestures.onScrollBeginDrag();
        },
        onScrollEndDrag: (event) => {
          pill.send('release');
          scrollGestures.onScrollEndDrag(event);
        },
        onMomentumScrollBegin: () => {
          pill.send('fling');
          scrollGestures.onMomentumScrollBegin();
        },
        onMomentumScrollEnd: (event) => {
          pill.send('release');
          scrollGestures.onMomentumScrollEnd(event);
        },
      },
    }),
    [onScroll, pill, scrollGestures],
  );
  return { pill, ...handlers };
}
