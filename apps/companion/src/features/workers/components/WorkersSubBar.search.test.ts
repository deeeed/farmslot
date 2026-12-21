import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';
import type { CollapsibleHeaderScrollState } from '../../../components/use-collapsible-header-scroll';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  style?: unknown;
  placeholderTextColor?: string;
  color?: string;
  name?: string;
  ref?: { current: unknown };
}

interface ScrollHandlers {
  onScroll: (event: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  }) => void;
  onEndDrag: () => void;
  onMomentumEnd: () => void;
}

/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
const icons: PrimitiveProps[] = [];
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
let focusCalls = 0;
let scrollHandlers: ScrollHandlers | undefined;
/** Stands in for the native input: the hook focuses it through the ref the sub-bar hands down. */
function TextInputStub(props: PrimitiveProps) {
  const { ref } = props;
  useLayoutEffect(() => {
    if (ref) ref.current = { focus: () => (focusCalls += 1) };
  });
  return React.createElement(Primitive, props);
}

mock.module('react-native', {
  namedExports: {
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
    Text: Primitive,
    TextInput: TextInputStub,
    View: Primitive,
  },
});
mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: (props: PrimitiveProps) => {
      icons.push(props);
      return null;
    },
  },
});
mock.module('../../../components/ui/SegmentedControl', {
  namedExports: { SegmentedControl: () => null },
});
mock.module('react-native-reanimated', {
  defaultExport: { View: Primitive, Text: Primitive, createAnimatedComponent: () => Primitive },
  namedExports: {
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (value: number, input: number[], output: number[]) => {
      const [i0 = 0, i1 = 1] = input;
      const [o0 = 0, o1 = 0] = output;
      const t = Math.min(1, Math.max(0, (value - i0) / (i1 - i0)));
      return o0 + (o1 - o0) * t;
    },
    useAnimatedProps: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    // The worklet handlers are kept so the test can drive scroll, drag and fling ends.
    useAnimatedScrollHandler: (handlers: ScrollHandlers) => {
      scrollHandlers = handlers;
      return handlers;
    },
    useDerivedValue: <T>(fn: () => T) => ({
      get value() {
        return fn();
      },
    }),
    useSharedValue: <T>(initial: T) => useState(() => ({ value: initial }))[0],
    withTiming: <T>(value: T) => value,
  },
});
mock.module('@shopify/flash-list', { namedExports: { FlashList: Primitive } });
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
});
mock.module('../../../lib/haptics', { namedExports: { triggerSelectionHaptic: () => undefined } });
mock.module('../../../store/filters', {
  namedExports: {
    useFilterStore: (select: (state: { lastPersistenceError: null }) => unknown) =>
      select({ lastPersistenceError: null }),
  },
});
mock.module('../../../components/ConnectionBanner', {
  namedExports: { ConnectionBanner: () => null },
});

const SUB_BAR_HEIGHT = 48;
const TITLE_HEIGHT = 40;

const theme = () => import('../../../lib/theme');

async function mountSessionsChrome() {
  const { WorkersSubBar } = await import('./WorkersSubBar');
  const { CollapsibleHeaderBar, CollapsibleSubBar } =
    await import('../../../components/CollapsibleHeader');
  const { useCollapsibleHeaderScroll } =
    await import('../../../components/use-collapsible-header-scroll');
  let latest: CollapsibleHeaderScrollState | undefined;
  let setQuery: (value: string) => void = () => undefined;
  function Harness() {
    const [query, setQueryState] = useState('');
    setQuery = setQueryState;
    const scroll = useCollapsibleHeaderScroll({
      subBarHeight: SUB_BAR_HEIGHT,
      searchQuery: query,
    });
    latest = scroll;
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(CollapsibleHeaderBar, {
        title: 'Sessions',
        scrollY: scroll.scrollY,
        searchTrigger: scroll.searchTrigger,
      }),
      React.createElement(CollapsibleSubBar, {
        scroll,
        maxHeight: SUB_BAR_HEIGHT,
        children: React.createElement(WorkersSubBar, {
          facet: 'all',
          facetCounts: {},
          kind: 'all',
          showsPanes: false,
          workerFilter: 'adhoc',
          workerFilterOptions: [],
          sessionGroup: 'hierarchy',
          sessionQuery: query,
          searchError: '',
          search: scroll.search,
          onOpenFilters: () => undefined,
          onChangeWorkerFilter: () => undefined,
          onChangeSessionGroup: () => undefined,
          onChangeSessionQuery: setQueryState,
        }),
      }),
    );
  }
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  await act(async () => root.render(React.createElement(Harness)));
  const state = () => {
    assert.ok(latest, 'the harness rendered');
    return latest;
  };
  const handlers = () => {
    assert.ok(scrollHandlers, 'the list scroll handler is wired');
    return scrollHandlers;
  };
  // The large title measured this tall above the sub-bar.
  state().titleHeight.value = TITLE_HEIGHT;
  const scrollTo = (y: number) =>
    act(async () =>
      handlers().onScroll({
        contentOffset: { y },
        contentSize: { height: 4000 },
        layoutMeasurement: { height: 700 },
      }),
    );
  return {
    state,
    scrollTo,
    endDrag: () => act(async () => handlers().onEndDrag()),
    momentumEnd: () => act(async () => handlers().onMomentumEnd()),
    rerender: () => act(async () => root.render(React.createElement(Harness))),
    setQuery: (value: string) => act(async () => setQuery(value)),
    unmount: async () => {
      await act(async () => root.unmount());
      restore();
    },
  };
}

const flatStyle = (style: unknown): Record<string, unknown> =>
  Array.isArray(style)
    ? Object.assign({}, ...style.filter(Boolean).map(flatStyle))
    : typeof style === 'object' && style !== null
      ? { ...style }
      : {};

test('the Sessions search is an inset well with readable text and an accent ring on focus', async () => {
  shown.clear();
  icons.length = 0;
  const { colors } = await theme();
  const chrome = await mountSessionsChrome();
  try {
    const well = () => flatStyle(shown.get('companion-sessions-search-well')?.style);
    const input = shown.get('companion-sessions-search');
    assert.ok(input, 'the search input is on screen');
    assert.equal(well().minHeight, 38);
    assert.equal(well().borderColor, colors.borderStrong);
    assert.equal(well().backgroundColor, colors.bgBase);
    const text = flatStyle(input.style);
    assert.ok(Number(text.fontSize) >= 13 && Number(text.fontSize) <= 14, 'text is 13-14px');
    assert.equal(input.placeholderTextColor, colors.textSecondary);
    assert.equal(icons.find((icon) => icon.name === 'search-outline')?.color, colors.textSecondary);

    await act(async () => shown.get('companion-sessions-search')?.onFocus?.());
    assert.equal(well().borderColor, colors.accent);
    await act(async () => shown.get('companion-sessions-search')?.onBlur?.());
    assert.equal(well().borderColor, colors.borderStrong);
  } finally {
    await chrome.unmount();
  }
});

test('the sub-bar rides below the large title, snaps open or hidden, and never stops mid-fade', async () => {
  shown.clear();
  const chrome = await mountSessionsChrome();
  try {
    const offset = () => chrome.state().subBarOffset.value;
    const subBar = () => flatStyle(shown.get('companion-collapsible-subbar')?.style);
    const translateY = () => {
      const transform = subBar().transform;
      return Array.isArray(transform) ? Number(transform[0]?.translateY) : Number.NaN;
    };
    // At rest the overlay sits under the large title, not above or over it.
    await chrome.rerender();
    assert.equal(translateY(), TITLE_HEIGHT);
    assert.equal(subBar().opacity, 1);
    // Within the title, scrolling keeps the sub-bar open and riding below it.
    await chrome.scrollTo(30);
    await chrome.rerender();
    assert.equal(offset(), 0);
    assert.equal(translateY(), TITLE_HEIGHT - 30);
    // Past the title and its own slot, a drag stopping past halfway snaps hidden.
    await chrome.scrollTo(200);
    await chrome.scrollTo(185);
    assert.equal(offset(), 33);
    await chrome.endDrag();
    assert.equal(offset(), SUB_BAR_HEIGHT);
    await chrome.rerender();
    assert.equal(subBar().opacity, 0, 'fully faded, not frozen mid-fade');
    assert.equal(translateY(), -SUB_BAR_HEIGHT);
    // A fling that settles under halfway snaps back open.
    await chrome.scrollTo(160);
    assert.equal(offset(), 23);
    await chrome.momentumEnd();
    assert.equal(offset(), 0);
    await chrome.rerender();
    assert.equal(subBar().opacity, 1);
  } finally {
    await chrome.unmount();
  }
});

test('focus or a non-empty query locks the sub-bar open', async () => {
  shown.clear();
  const chrome = await mountSessionsChrome();
  try {
    const offset = () => chrome.state().subBarOffset.value;
    await act(async () => shown.get('companion-sessions-search')?.onFocus?.());
    assert.equal(chrome.state().subBarLocked, true);
    await chrome.scrollTo(400);
    await chrome.scrollTo(600);
    await chrome.endDrag();
    assert.equal(offset(), 0, 'focused search never hides');

    await act(async () => shown.get('companion-sessions-search')?.onBlur?.());
    await chrome.setQuery('repo:farm');
    assert.equal(chrome.state().subBarLocked, true);
    await chrome.scrollTo(900);
    assert.equal(offset(), 0, 'a non-empty query never hides');

    await chrome.setQuery('');
    assert.equal(chrome.state().subBarLocked, false);
    await chrome.scrollTo(1000);
    assert.equal(offset(), SUB_BAR_HEIGHT, 'cleared and blurred, it hides again');
  } finally {
    await chrome.unmount();
  }
});

test('the collapsed header search icon reopens the sub-bar and focuses search in one tap', async () => {
  shown.clear();
  focusCalls = 0;
  const chrome = await mountSessionsChrome();
  try {
    await chrome.scrollTo(100);
    await chrome.scrollTo(400);
    await chrome.endDrag();
    assert.equal(chrome.state().searchTrigger.hiddenProgress.value, 1);
    await chrome.rerender();
    const trigger = shown.get('companion-header-search-trigger');
    assert.ok(trigger?.onPress, 'the search icon is in the compact bar');
    await act(async () => trigger.onPress?.());
    assert.equal(chrome.state().subBarOffset.value, 0, 'the sub-bar is open again');
    assert.equal(focusCalls, 1, 'the search input took focus');
  } finally {
    await chrome.unmount();
  }
});
