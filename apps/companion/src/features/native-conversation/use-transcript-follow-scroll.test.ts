import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import * as clientCache from '@farmslot/protocol/client-cache';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import * as nativeConversation from '../../lib/native-conversation';
import {
  entriesAfter,
  NATIVE_DRAG_HOLD_MS,
  NATIVE_FLING_HOLD_MS,
} from '../../lib/native-conversation';

import type { TranscriptScrollGestures } from './use-transcript-follow-scroll';

interface FollowScroll {
  listRef: { current: unknown };
  follow: { following: boolean; unseen: number };
  disclose: () => void;
  handleJumpToLatest: () => void;
  onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onScroll: (event: ScrollEvent) => void;
  scrollGestures: TranscriptScrollGestures;
  onContentSizeChange: (width: number, height: number) => void;
}
type ScrollEvent = Parameters<TranscriptScrollGestures['onScrollEndDrag']>[0];

function scrollAt(offset: number, content = 1000): ScrollEvent {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y: offset },
      contentSize: { width: 400, height: content },
      layoutMeasurement: { width: 400, height: 500 },
    },
  };
}

const entriesFrom = (first: number, last: number): clientCache.NativeTimelineEntry[] =>
  Array.from({ length: last - first + 1 }, (_, index) => ({
    key: first + index,
    kind: 'user',
    text: '',
    event: {
      sessionId: 'session',
      generation: 'generation',
      sequence: first + index,
      at: '2026-12-01T00:00:00Z',
      type: 'command.submitted',
    },
  }));

test('only entries after the newest seen one are news to a reader who scrolled up', () => {
  assert.equal(entriesAfter(entriesFrom(1, 5), 5), 0);
  assert.equal(entriesAfter(entriesFrom(1, 7), 5), 2);
  assert.equal(entriesAfter(entriesFrom(-40, 5), 5), 0, 'older history is not');
});

/** A conversation 500px tall showing 1000px of content, with its reader at the end. */
function mountAtEnd(os = 'android') {
  let now = 10_000;
  const blurListeners = new Set<() => void>();
  const appState = {
    addEventListener: (type: string, listener: () => void) => {
      assert.equal(type, 'blur');
      blurListeners.add(listener);
      return { remove: () => blurListeners.delete(listener) };
    },
  };
  const params = {
    cardSessionScope: 'node:session',
    entries: entriesFrom(1, 3),
    reportFollow: () => {},
  };
  const hook = mountHook<[typeof params]>(
    new URL('./use-transcript-follow-scroll.ts', import.meta.url),
    'useTranscriptFollowScroll',
    {
      '@farmslot/protocol/client-cache': clientCache,
      '../../lib/native-conversation': nativeConversation,
      'react-native': { AppState: appState, Platform: { OS: os } },
    },
    { Date: { now: () => now } },
  );
  const render = (input: typeof params) => hook.render(input) as FollowScroll;
  let scroll = render(params);
  /** The offsets the hook scrolled to. */
  let pinnedTo: number[] = [];
  scroll.listRef.current = {
    // FlashList's own scrollToEnd moves frames later, on a reader who may have left by then.
    scrollToEnd: () => assert.fail('scrolls to the end at once'),
    scrollToOffset: ({ offset, animated }: { offset: number; animated: boolean }) => {
      assert.equal(animated, false);
      pinnedTo.push(offset);
    },
  };
  scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
  scroll.onContentSizeChange(0, 1000);
  scroll.onScroll(scrollAt(500));
  scroll = render(params);
  pinnedTo = [];
  return {
    get scroll() {
      return scroll;
    },
    get pins() {
      return pinnedTo.length;
    },
    get pinnedTo() {
      return pinnedTo.at(-1);
    },
    rerender: () => (scroll = render(params)),
    /** Adds an entry, as one new event of the session does. */
    receive: () => {
      params.entries = entriesFrom(1, params.entries.length + 1);
      scroll = render(params);
    },
    advance: (ms: number) => (now += ms),
    blur: () => blurListeners.forEach((listener) => listener()),
    blurListenerCount: () => blurListeners.size,
  };
}

test('a reader who starts scrolling up mid-stream is not pulled back to the end', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onScroll(scrollAt(470));
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 0);
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(300));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.onContentSizeChange(0, 1200);
  assert.equal(list.pins, 0);
});

test('a finger resting on the list mid-drag keeps holding its place until it lifts', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onScroll(scrollAt(470));
  list.advance(NATIVE_DRAG_HOLD_MS - 1);
  list.scroll.onContentSizeChange(0, 1050);
  assert.equal(list.pins, 0);
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(480, 1050));
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('a drag the system cancels with no end event stops holding when the app loses focus', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onContentSizeChange(0, 1050);
  assert.equal(list.pins, 0);
  list.blur();
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('a drag cancelled with no end event and no focus loss stops holding after the drag hold', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onScroll(scrollAt(495));
  list.scroll.onContentSizeChange(0, 1050);
  assert.equal(list.pins, 0);
  list.advance(NATIVE_DRAG_HOLD_MS);
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('iOS registers no blur listener, which it does not support', () => {
  const list = mountAtEnd('ios');
  assert.equal(list.blurListenerCount(), 0);
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(495));
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('a fling whose end is dropped stops holding once its scroll events stop', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(490));
  list.scroll.scrollGestures.onMomentumScrollBegin();
  list.scroll.onScroll(scrollAt(495));
  list.scroll.onContentSizeChange(0, 1050);
  assert.equal(list.pins, 0);
  list.advance(NATIVE_FLING_HOLD_MS);
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('a fling that stops at the end follows again', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(100));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.scrollGestures.onMomentumScrollBegin();
  list.scroll.scrollGestures.onMomentumScrollEnd(scrollAt(500));
  list.rerender();
  assert.equal(list.scroll.follow.following, true);
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);
});

test('the list keeps its end in view when the bars around it resize it', () => {
  const list = mountAtEnd();
  list.scroll.onLayout({ nativeEvent: { layout: { height: 468 } } });
  assert.equal(list.pins, 1);
  list.scroll.onLayout({ nativeEvent: { layout: { height: 468 } } });
  assert.equal(list.pins, 1);
});

/** The reader drags up to 300px and lets go, 200px above the end. */
function scrollUp(list: ReturnType<typeof mountAtEnd>) {
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(300));
}

test('output that arrives before the next render does not pin a reader who just let go', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 0);
});

test('new messages, streamed text and size changes never move a reader who scrolled up', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.rerender();
  for (let content = 1040; content <= 2000; content += 40) {
    if (content % 200 === 0) list.receive();
    list.scroll.onContentSizeChange(0, content);
    list.scroll.onScroll(scrollAt(300, content));
    list.rerender();
  }
  assert.equal(list.pins, 0);
  assert.equal(list.scroll.follow.following, false);
  assert.equal(list.scroll.follow.unseen, 5);
});

test('the list correcting its own offset does not make a reader follow', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.rerender();
  // Rows above were measured 400px taller: the offset moves before the new height is reported.
  list.scroll.onScroll(scrollAt(700, 1400));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.onContentSizeChange(0, 1400);
  assert.equal(list.pins, 0);
});

test('letting go during such a correction reads the height the scroll itself reports', () => {
  const list = mountAtEnd();
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onScroll(scrollAt(300));
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(700, 1400));
  list.scroll.onContentSizeChange(0, 1400);
  list.rerender();
  assert.equal(list.pins, 0);
  assert.equal(list.scroll.follow.following, false);
});

test('content that shrinks under a reader does not make them follow', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.rerender();
  list.scroll.disclose();
  list.scroll.onContentSizeChange(0, 820);
  list.scroll.onScroll(scrollAt(300, 820));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.onContentSizeChange(0, 1200);
  assert.equal(list.pins, 0);
});

test('scrolling back to the end or jumping to latest follows again', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(500));
  list.scroll.onContentSizeChange(0, 1100);
  assert.equal(list.pins, 1);

  scrollUp(list);
  list.scroll.handleJumpToLatest();
  assert.equal(list.pins, 2);
  list.scroll.onContentSizeChange(0, 1200);
  assert.equal(list.pins, 3);
  assert.equal(list.pinnedTo, 700);
});

test('a turn that folds under a reader at rest does not make them follow', () => {
  const list = mountAtEnd();
  scrollUp(list);
  // Android reports a fling after every drag, even one that ends still.
  list.scroll.scrollGestures.onMomentumScrollBegin();
  list.scroll.onContentSizeChange(0, 820);
  list.scroll.scrollGestures.onMomentumScrollEnd(scrollAt(300, 820));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.onContentSizeChange(0, 900);
  assert.equal(list.pins, 0);
});

test('a fold and an offset correction together do not make a resting reader follow', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.scroll.scrollGestures.onMomentumScrollBegin();
  // 180px fold away below the reader while a row above grows by 10px.
  list.scroll.onContentSizeChange(0, 830);
  list.scroll.onScroll(scrollAt(310, 830));
  list.scroll.scrollGestures.onMomentumScrollEnd(scrollAt(310, 830));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);
  list.scroll.onContentSizeChange(0, 900);
  assert.equal(list.pins, 0);
});

test('a reader who reaches the end before its new height is known here follows again', () => {
  const list = mountAtEnd();
  scrollUp(list);
  list.scroll.scrollGestures.onScrollBeginDrag();
  list.scroll.onScroll(scrollAt(200));
  list.scroll.onScroll(scrollAt(300));
  list.scroll.onScroll(scrollAt(400, 900));
  list.scroll.onContentSizeChange(0, 900);
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(400, 900));
  list.rerender();
  assert.equal(list.scroll.follow.following, true);
});

test('the end iOS reports for a scroll the list made is not the reader', () => {
  const list = mountAtEnd('ios');
  scrollUp(list);
  list.scroll.onContentSizeChange(0, 820);
  list.scroll.scrollGestures.onMomentumScrollEnd(scrollAt(310, 820));
  list.rerender();
  assert.equal(list.scroll.follow.following, false);

  const dragged = mountAtEnd('ios');
  dragged.scroll.scrollGestures.onScrollBeginDrag();
  dragged.scroll.scrollGestures.onMomentumScrollEnd(scrollAt(500));
  dragged.scroll.onContentSizeChange(0, 1100);
  assert.equal(dragged.pins, 0, 'the finger still holds the list');
});
