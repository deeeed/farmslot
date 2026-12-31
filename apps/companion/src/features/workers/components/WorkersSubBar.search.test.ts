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
  ref?: (node: { focus: () => void } | null) => void;
}

interface ScrollHandlers {
  onScroll: (event: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  }) => void;
  onBeginDrag: () => void;
  onEndDrag: () => void;
  onMomentumBegin: () => void;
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
/** Targets handed to `withTiming`: a snap must animate, not jump. */
const timings: number[] = [];
/** Writes per shared value: a scroll write during a snap would cancel it mid-fade. */
const writeCounts = new WeakMap<object, number>();
const writesTo = (shared: object) => writeCounts.get(shared) ?? 0;
/** Stands in for the native input: the hook focuses it through the ref the sub-bar hands down. */
function TextInputStub(props: PrimitiveProps) {
  const { ref } = props;
  useLayoutEffect(() => {
    ref?.({ focus: () => (focusCalls += 1) });
    return () => ref?.(null);
  }, [ref]);
  return React.createElement(Primitive, props);
}
/**
 * Animations in flight, by shared value: like Reanimated, `withTiming` leaves the value where it is
 * until the animation finishes, and any later write cancels it.
 */
const inFlight = new Map<object, () => void>();
interface TimingStub {
  timingTarget: number;
}
const isTiming = (value: unknown): value is TimingStub =>
  typeof value === 'object' && value !== null && 'timingTarget' in value;
/** Runs every animation in flight to its end. */
const finishAnimations = () => {
  for (const finish of [...inFlight.values()]) finish();
  inFlight.clear();
};
function useSharedValueStub<T>(initial: T) {
  return useState(() => {
    let current: unknown = initial;
    const shared = {
      get value() {
        return current;
      },
      set value(next: unknown) {
        writeCounts.set(shared, writesTo(shared) + 1);
        inFlight.delete(shared);
        if (isTiming(next)) {
          inFlight.set(shared, () => {
            current = next.timingTarget;
          });
          return;
        }
        current = next;
      },
    };
    return shared;
  })[0];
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
    useSharedValue: useSharedValueStub,
    withTiming: (value: number): TimingStub => {
      timings.push(value);
      return { timingTarget: value };
    },
    runOnUI:
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) =>
        fn(...args),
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
mock.module('../../gateway-switcher/components/GatewaySwitcherPill', {
  namedExports: { GatewaySwitcherPill: () => null },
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
  let setSearchShown: (value: boolean) => void = () => undefined;
  let setBarHeight: (value: number) => void = () => undefined;
  function Harness() {
    const [query, setQueryState] = useState('');
    const [searchShown, setSearchShownState] = useState(true);
    const [barHeight, setBarHeightState] = useState(SUB_BAR_HEIGHT);
    setQuery = setQueryState;
    setSearchShown = setSearchShownState;
    setBarHeight = setBarHeightState;
    const scroll = useCollapsibleHeaderScroll({
      subBarHeight: barHeight,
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
        maxHeight: barHeight,
        children:
          searchShown &&
          React.createElement(WorkersSubBar, {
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
    beginDrag: () => act(async () => handlers().onBeginDrag()),
    endDrag: () => act(async () => handlers().onEndDrag()),
    momentumBegin: () => act(async () => handlers().onMomentumBegin()),
    momentumEnd: () => act(async () => handlers().onMomentumEnd()),
    rerender: () => act(async () => root.render(React.createElement(Harness))),
    setQuery: (value: string) => act(async () => setQuery(value)),
    setSearchShown: (value: boolean) => act(async () => setSearchShown(value)),
    setBarHeight: (value: number) => act(async () => setBarHeight(value)),
    finishAnimations: () => act(async () => finishAnimations()),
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
    await chrome.beginDrag();
    await chrome.scrollTo(30);
    await chrome.rerender();
    assert.equal(offset(), 0);
    assert.equal(translateY(), TITLE_HEIGHT - 30);
    // Past the title and its own slot, a drag stopping past halfway animates fully hidden.
    await chrome.scrollTo(200);
    await chrome.scrollTo(185);
    assert.equal(offset(), 33);
    timings.length = 0;
    await chrome.endDrag();
    assert.deepEqual(timings, [SUB_BAR_HEIGHT], 'the snap animates rather than jumps');
    await chrome.finishAnimations();
    assert.equal(offset(), SUB_BAR_HEIGHT);
    await chrome.rerender();
    assert.equal(subBar().opacity, 0, 'fully faded, not frozen mid-fade');
    assert.equal(translateY(), -SUB_BAR_HEIGHT);
    // A fling that settles under halfway animates back open.
    await chrome.momentumBegin();
    await chrome.scrollTo(160);
    assert.equal(offset(), 23);
    timings.length = 0;
    await chrome.momentumEnd();
    assert.deepEqual(timings, [0]);
    await chrome.finishAnimations();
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
    await chrome.finishAnimations();
    await chrome.beginDrag();
    await chrome.scrollTo(400);
    await chrome.scrollTo(600);
    await chrome.endDrag();
    await chrome.finishAnimations();
    assert.equal(offset(), 0, 'focused search never hides');

    await act(async () => shown.get('companion-sessions-search')?.onBlur?.());
    await chrome.setQuery('repo:farm');
    assert.equal(chrome.state().subBarLocked, true);
    await chrome.beginDrag();
    await chrome.scrollTo(900);
    assert.equal(offset(), 0, 'a non-empty query never hides');

    await chrome.setQuery('');
    assert.equal(chrome.state().subBarLocked, false);
    await chrome.beginDrag();
    await chrome.scrollTo(1000);
    assert.equal(offset(), SUB_BAR_HEIGHT, 'cleared and blurred, it hides again');

    // An input that unmounts while focused can no longer blur: the lock goes with it.
    await act(async () => shown.get('companion-sessions-search')?.onFocus?.());
    assert.equal(chrome.state().subBarLocked, true);
    await chrome.setSearchShown(false);
    assert.equal(chrome.state().subBarLocked, false);
  } finally {
    await chrome.unmount();
  }
});

test('the collapsed header search icon reopens the sub-bar and focuses search in one tap', async () => {
  shown.clear();
  focusCalls = 0;
  const chrome = await mountSessionsChrome();
  try {
    await chrome.beginDrag();
    await chrome.scrollTo(100);
    await chrome.scrollTo(400);
    await chrome.endDrag();
    assert.equal(chrome.state().searchTrigger.hiddenProgress.value, 1);
    await chrome.rerender();
    const trigger = shown.get('companion-header-search-trigger');
    assert.ok(trigger?.onPress, 'the search icon is in the compact bar');
    timings.length = 0;
    await act(async () => trigger.onPress?.());
    assert.ok(timings.includes(0), 'the sub-bar animates open');
    assert.equal(focusCalls, 1, 'the search input took focus');
    await chrome.finishAnimations();
    assert.equal(chrome.state().subBarOffset.value, 0, 'the sub-bar is open again');
  } finally {
    await chrome.unmount();
  }
});

test('a trailing scroll event never cancels a running snap', async () => {
  shown.clear();
  const chrome = await mountSessionsChrome();
  try {
    const offsetValue = chrome.state().subBarOffset;
    await chrome.beginDrag();
    await chrome.scrollTo(200);
    await chrome.scrollTo(185);
    await chrome.endDrag();
    // The snap toward hidden is still running at 33 when more events arrive.
    assert.equal(offsetValue.value, 33);
    const writes = writesTo(offsetValue);
    await chrome.scrollTo(185);
    await chrome.scrollTo(187);
    assert.equal(writesTo(offsetValue), writes, 'no write cancels the snap');
    await chrome.finishAnimations();
    assert.equal(offsetValue.value, SUB_BAR_HEIGHT, 'the snap ran to its end');
    // A fling takes the offset back.
    await chrome.momentumBegin();
    await chrome.scrollTo(170);
    // 17px up from the last position seen (187), not from where the snap began.
    assert.equal(offsetValue.value, 31);
    await chrome.momentumEnd();
    await chrome.finishAnimations();
    assert.equal(offsetValue.value, SUB_BAR_HEIGHT);
    // Scrolling back to the top (a tap on the title) always opens it, snap or not.
    await chrome.scrollTo(2);
    assert.equal(offsetValue.value, 0);
  } finally {
    await chrome.unmount();
  }
});

test('a new measured bar height keeps a hidden sub-bar fully hidden', async () => {
  shown.clear();
  const chrome = await mountSessionsChrome();
  try {
    await chrome.beginDrag();
    await chrome.scrollTo(100);
    await chrome.scrollTo(400);
    await chrome.endDrag();
    assert.equal(chrome.state().subBarOffset.value, SUB_BAR_HEIGHT);
    await chrome.setBarHeight(72);
    await chrome.finishAnimations();
    assert.equal(chrome.state().subBarOffset.value, 72);
    assert.equal(chrome.state().searchTrigger.hiddenProgress.value, 1);
    await chrome.setBarHeight(40);
    await chrome.finishAnimations();
    assert.equal(chrome.state().subBarOffset.value, 40);
  } finally {
    await chrome.unmount();
  }
});

test('a height change mid-snap keeps the snap direction and never uncovers the spacer', async () => {
  shown.clear();
  const chrome = await mountSessionsChrome();
  try {
    const offset = () => chrome.state().subBarOffset.value;
    // Opening: the drag ends 36px past the title, inside the bar's own slot, so it opens.
    await chrome.beginDrag();
    await chrome.scrollTo(76);
    assert.equal(offset(), 36);
    await chrome.endDrag();
    assert.equal(offset(), 36, 'the opening snap is still running');
    await chrome.setBarHeight(72);
    await chrome.finishAnimations();
    assert.equal(offset(), 0, 'still opens at the new height');

    // Closing: past the slot, the snap toward hidden retargets to the new height.
    await chrome.beginDrag();
    await chrome.scrollTo(300);
    assert.equal(offset(), 72);
    await chrome.scrollTo(260);
    assert.equal(offset(), 32);
    await chrome.momentumBegin();
    await chrome.scrollTo(265);
    assert.equal(offset(), 37);
    await chrome.momentumEnd();
    assert.equal(offset(), 37, 'the closing snap is still running');
    await chrome.setBarHeight(96);
    await chrome.finishAnimations();
    assert.equal(offset(), 96, 'still hides, at the new height');

    // Revealing from fully hidden (the header search icon): a resize keeps it opening.
    await chrome.rerender();
    await act(async () => shown.get('companion-header-search-trigger')?.onPress?.());
    assert.equal(offset(), 96, 'the reveal is still running');
    await chrome.setBarHeight(80);
    await chrome.finishAnimations();
    assert.equal(offset(), 0, 'still opens at the new height');
  } finally {
    await chrome.unmount();
  }
});
