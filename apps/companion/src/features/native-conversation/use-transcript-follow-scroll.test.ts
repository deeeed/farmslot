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
  follow: { following: boolean };
  onLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onScroll: (event: ScrollEvent) => void;
  scrollGestures: TranscriptScrollGestures;
  onContentSizeChange: (width: number, height: number) => void;
}
type ScrollEvent = Parameters<TranscriptScrollGestures['onScrollEndDrag']>[0];

function scrollAt(offset: number, height = 500): ScrollEvent {
  return {
    nativeEvent: { contentOffset: { x: 0, y: offset }, layoutMeasurement: { width: 400, height } },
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
  let pins = 0;
  scroll.listRef.current = { scrollToEnd: () => (pins += 1) };
  scroll.onLayout({ nativeEvent: { layout: { height: 500 } } });
  scroll.onContentSizeChange(0, 1000);
  scroll.onScroll(scrollAt(500));
  scroll = render(params);
  pins = 0;
  return {
    get scroll() {
      return scroll;
    },
    get pins() {
      return pins;
    },
    rerender: () => (scroll = render(params)),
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
  list.scroll.scrollGestures.onScrollEndDrag(scrollAt(470));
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
