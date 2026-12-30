/**
 * iOS takes a see-through view of exactly the screen's size for a dimming view and caches that on the
 * native view React Native recycles, which then hides open sheets from VoiceOver. The real sheet and
 * What's New modal render here, with the platform modules mocked, and their dims are measured.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

type Style = Record<string, unknown>;
interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  style?: unknown;
}

const SCREEN = { width: 393, height: 852 };
const absoluteFill = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 };
const styles = new Map<string, Style>();
const flatten = (style: unknown): Style =>
  Array.isArray(style)
    ? Object.assign({}, ...style.map(flatten))
    : style && typeof style === 'object'
      ? { ...style }
      : {};
function Primitive({ children, testID, style }: PrimitiveProps) {
  if (testID) styles.set(testID, flatten(style));
  return React.createElement(React.Fragment, null, children);
}

const chain: object = new Proxy({}, { get: () => () => chain });
mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {},
    BackHandler: {},
    KeyboardAvoidingView: Primitive,
    Modal: Primitive,
    Platform: { OS: 'ios' },
    Pressable: Primitive,
    ScrollView: Primitive,
    StyleSheet: { absoluteFill, create: (value: unknown) => value, hairlineWidth: 1 },
    Text: Primitive,
    View: Primitive,
    useWindowDimensions: () => SCREEN,
  },
});
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => chain, Native: () => chain, Simultaneous: () => chain },
    GestureDetector: Primitive,
    GestureHandlerRootView: Primitive,
  },
});
mock.module('react-native-reanimated', {
  defaultExport: { View: Primitive, ScrollView: Primitive },
  namedExports: {
    cancelAnimation: () => undefined,
    runOnJS: (run: unknown) => run,
    useAnimatedScrollHandler: () => undefined,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 59, right: 0, bottom: 34, left: 0 }) },
});
mock.module('../lib/feedback', { namedExports: { withConfirmBack: (run: unknown) => run } });
mock.module('../lib/haptics', {
  namedExports: { triggerImpactLight: () => undefined, triggerSelectionHaptic: () => undefined },
});
mock.module('./BottomSheetHeader', { namedExports: { BottomSheetHeader: Primitive } });
mock.module('../features/quick-actions/QuickActionsModal', {
  namedExports: { QuickActionsModal: Primitive },
});

/** Height of a view that fills its full-screen parent by `flex` or by its insets. */
function heightOnScreen(testID: string): number {
  const style = styles.get(testID);
  assert.ok(style, `${testID} is on screen`);
  if (style.position !== 'absolute') return SCREEN.height;
  return SCREEN.height - Number(style.top) - Number(style.bottom);
}

test('the sheet backdrop covers the screen without matching its size', async () => {
  const { BottomSheet } = await import('./BottomSheet');
  for (const backdropStyle of [undefined, { backgroundColor: 'rgba(4, 6, 12, 0.30)' }]) {
    styles.clear();
    renderToStaticMarkup(
      React.createElement(BottomSheet, {
        visible: true,
        onClose: () => undefined,
        backdropTestID: 'sheet-backdrop',
        backdropStyle,
        children: null,
      }),
    );
    assert.ok(heightOnScreen('sheet-backdrop') > SCREEN.height);
  }
});

test("the What's New dim covers the screen without matching its size", async () => {
  const { WhatsNewModal } = await import('./WhatsNewModal');
  renderToStaticMarkup(
    React.createElement(WhatsNewModal, {
      visible: true,
      notes: {
        kind: 'native',
        kicker: 'New',
        version: '1.0.0',
        date: null,
        updateId: null,
        otaItemIds: [],
        items: ['One'],
      },
      onDismiss: () => undefined,
    }),
  );
  assert.ok(heightOnScreen('whats-new-modal') > SCREEN.height);
});
