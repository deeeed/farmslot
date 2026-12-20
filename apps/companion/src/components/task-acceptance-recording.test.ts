/**
 * The Companion AC panel, actually rendered: each row names the recording its verdict comes
 * from (the shared evidence model's `recording`). Same harness as run-gate-park-render.test.ts:
 * `react-native` primitives as DOM tags, rendered with `react-dom/server`; no layout claim.
 */
import assert from 'node:assert/strict';
import test, { before, mock } from 'node:test';

import React from 'react';

import type { AcceptanceStatusLedger } from '@farmslot/protocol';

function primitive(tag: string) {
  return function Primitive(props: Record<string, unknown>) {
    const { children, style, testID, ...rest } = props;
    void style;
    return React.createElement(
      tag,
      {
        ...Object.fromEntries(
          Object.entries(rest).filter(([, value]) => typeof value !== 'function'),
        ),
        ...(testID ? { 'data-testid': String(testID) } : {}),
      },
      children as React.ReactNode,
    );
  };
}

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: { getItem: async () => null, setItem: async () => undefined },
});
mock.module('expo-router', {
  namedExports: {
    useNavigation: () => ({ setParams() {} }),
    useIsFocused: () => true,
    useLocalSearchParams: () => ({}),
    useSegments: () => ['workspace', 'run', '[runId]', 'evidence'],
    useRouter: () => ({ setParams() {}, push() {} }),
  },
});
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'android' },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    KeyboardAvoidingView: primitive('div'),
    Modal: ({ visible, children }: Record<string, unknown>) =>
      visible ? React.createElement('div', null, children as React.ReactNode) : null,
    ScrollView: primitive('div'),
    View: primitive('div'),
    Text: primitive('span'),
    Pressable: primitive('button'),
    TextInput: primitive('input'),
    ActivityIndicator: primitive('span'),
    StyleSheet: {
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
      create: (sheet: unknown) => sheet,
      hairlineWidth: 1,
    },
    Alert: { alert: () => {} },
    Linking: { openURL: async () => {} },
    AccessibilityInfo: { isReduceMotionEnabled: async () => true },
    Animated: {
      Value: class {
        constructor(readonly value: number) {}
      },
      timing: () => ({ start: () => {} }),
      Text: primitive('span'),
    },
    useColorScheme: () => 'dark',
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  },
});
const mockGesture = new Proxy({}, { get: () => () => mockGesture });
mock.module('./ui/ScalePressable', { namedExports: { ScalePressable: primitive('button') } });
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => mockGesture, Native: () => mockGesture },
    GestureDetector: ({ children }: { children?: React.ReactNode }) => children ?? null,
    GestureHandlerRootView: primitive('div'),
  },
});
mock.module('react-native-reanimated', {
  defaultExport: {
    View: primitive('div'),
  },
  namedExports: {
    cancelAnimation: () => undefined,
    runOnJS: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: <T>(initial: T) => ({ value: initial }),
    withSpring: <T>(value: T) => value,
    withTiming: <T>(value: T) => value,
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
});
mock.module('../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});

// Imported after the module mock is registered; this package compiles to CJS, so no top-level await.
let harness: {
  renderToStaticMarkup: (element: React.ReactElement) => string;
  TaskAcceptancePanel: typeof import('./TaskAcceptancePanel').TaskAcceptancePanel;
};
before(async () => {
  const server = await import('react-dom/server');
  const { TaskAcceptancePanel } = await import('./TaskAcceptancePanel');
  const { ViewStateProvider } = await import('./view-state');
  harness = {
    renderToStaticMarkup: (element) =>
      server.renderToStaticMarkup(React.createElement(ViewStateProvider, null, element)),
    TaskAcceptancePanel,
  };
});

test('each Companion AC row names the recording its verdict comes from', () => {
  const { renderToStaticMarkup, TaskAcceptancePanel } = harness;
  const ledger: AcceptanceStatusLedger = {
    schemaVersion: 1,
    criteria: [
      {
        id: 'AC-1',
        text: 'The panel lists every criterion',
        verdict: 'awaiting-review',
        proofMode: 'mixed',
        evidence: ['artifacts/recipe-runs/20261101072653297-84101/trace.json'],
        recipeNodes: [],
        updatedAt: '2026-11-01T07:26:53.297Z',
      },
    ],
  };
  const markup = renderToStaticMarkup(
    React.createElement(TaskAcceptancePanel, { acceptanceStatus: ledger, initiallyExpanded: true }),
  );
  // The run directory stamp is UTC; the row shows the viewer's local time.
  const time = new Date('2026-11-01T07:26:00Z');
  const pad = (value: number) => String(value).padStart(2, '0');
  assert.ok(markup.includes(`Recording ${pad(time.getHours())}:${pad(time.getMinutes())}`));
});
