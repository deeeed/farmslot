import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { nativeOriginalPrompt } from '@farmslot/protocol';
import {
  type NativeHistoryWindowSummary,
  NativeSessionOutlineModel,
} from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

/** What is on screen, by test id, as of the last render. */
const pressable = new Map<string, () => void>();
const copied: string[] = [];
const box = ({ children }: PrimitiveProps) => React.createElement('div', {}, children);

function Pressable({ children, testID, onPress }: PrimitiveProps) {
  React.useEffect(() => {
    if (!testID || !onPress) return;
    pressable.set(testID, onPress);
    return () => void pressable.delete(testID);
  });
  return box({ children });
}

mock.module('react-native', {
  namedExports: {
    KeyboardAvoidingView: box,
    Modal: box,
    Platform: { OS: 'ios' },
    Pressable,
    ScrollView: box,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: box,
    View: box,
    useWindowDimensions: () => ({ width: 375, height: 812 }),
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });
mock.module('expo-clipboard', {
  namedExports: { setStringAsync: async (text: string) => Boolean(copied.push(text)) },
});
mock.module('../../../components/use-bottom-sheet-lifecycle', {
  namedExports: { useBottomSheetLifecycle: () => undefined },
});
mock.module('./NativeOutlineScrubber', { namedExports: { NativeOutlineScrubber: () => null } });
mock.module('./NativeSessionOutlineTabs', {
  namedExports: {
    NativeSessionOutlineTab: () => null,
    OutlineButton: ({ label, ...props }: PrimitiveProps & { label: string }) =>
      React.createElement(Pressable, props, label),
  },
});

const WINDOWED: NativeHistoryWindowSummary = {
  scopeStart: 0,
  earliestLoadedSequence: 7_049,
  totalEvents: 7_248,
  windowed: true,
  canLoadAll: true,
  loadingEarlier: false,
};
const LONG = `Fix the login page\n${'and every detail of it '.repeat(40)}END`;

async function mountNavigator(t: { after: (done: () => Promise<void>) => void }) {
  const { NativeSessionNavigatorOverlay } = await import('./NativeSessionNavigatorOverlay');
  type Props = Parameters<typeof NativeSessionNavigatorOverlay>[0];
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const calls: string[] = [];
  const outline: Partial<Props['outline']> = {
    sessionId: 'session',
    tab: 'bookmarks',
    setTab: () => undefined,
    titlesAvailable: false,
    model: new NativeSessionOutlineModel({
      request: () => Promise.reject(new Error('not used')),
      changed: () => undefined,
      whenIdle: () => () => undefined,
    }),
  };
  const props: Props = {
    outline: outline as Props['outline'],
    position: { subscribe: () => () => undefined, read: () => undefined, set: () => undefined },
    onJump: (sequence: number) => void calls.push(`jump ${sequence}`),
    onLoadAll: () => void calls.push('all'),
    onCancelLoad: () => void calls.push('cancel'),
    onRetry: () => void calls.push('retry'),
  };
  t.after(async () => {
    await act(async () => root.unmount());
    dom.restore();
  });
  return {
    calls,
    text: () => dom.container.textContent ?? '',
    press: (id: string) => act(async () => pressable.get(id)!()),
    show: (next: Pick<Props, 'history' | 'prompt'>) =>
      act(async () =>
        root.render(React.createElement(NativeSessionNavigatorOverlay, { ...props, ...next })),
      ),
  };
}

test('the original prompt is readable and copyable before any history loads', async (t) => {
  const view = await mountNavigator(t);
  await view.show({ history: WINDOWED, prompt: nativeOriginalPrompt(undefined, 'Fix the login') });
  assert.match(view.text(), /Original prompt.*Fix the login/);

  // The journal's own prompt takes the snippet's place once it is read.
  const prompt = nativeOriginalPrompt({ text: LONG }, 'Fix the login');
  await view.show({ history: WINDOWED, prompt });
  assert.doesNotMatch(view.text(), /END/);
  await view.press('companion-original-prompt-toggle');
  assert.match(view.text(), /END/);
  await view.press('companion-original-prompt-copy');
  assert.deepEqual(copied, [LONG]);
  assert.match(view.text(), /Copied/);

  // It stays, with the way to the start, when everything is loaded.
  await view.show({ history: { ...WINDOWED, windowed: false, canLoadAll: undefined }, prompt });
  assert.match(view.text(), /Original prompt/);
  assert.ok(!pressable.has('companion-outline-load-all'));
  await view.press('companion-outline-jump-start');
  assert.deepEqual(view.calls, ['jump 0']);
});

test('a full load shows how far it is and can be cancelled', async (t) => {
  const view = await mountNavigator(t);
  await view.show({ history: WINDOWED });
  await view.press('companion-outline-load-all');
  await view.show({
    history: {
      ...WINDOWED,
      loadingEarlier: true,
      loadingEarlierProgress: { loadedEvents: 1_500, totalEvents: 7_248 },
    },
  });
  assert.match(view.text(), /Loading 1,500 \/ 7,248…/);
  assert.ok(!pressable.has('companion-outline-load-all'));
  await view.press('companion-outline-cancel-load');
  assert.deepEqual(view.calls, ['all', 'cancel']);

  // What a cancelled load or a jump to the start left out can still be loaded.
  await view.show({
    history: { ...WINDOWED, windowed: false, gap: { after: 200, through: 7_048 } },
  });
  assert.ok(pressable.has('companion-outline-load-all'));
});

test('a failed load says why and offers a retry', async (t) => {
  const view = await mountNavigator(t);
  await view.show({ history: { ...WINDOWED, earlierError: 'node offline' } });
  assert.match(view.text(), /Earlier messages did not load: node offline/);
  await view.press('companion-outline-history-retry');
  assert.deepEqual(view.calls, ['retry']);
});
