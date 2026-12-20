import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { viewToggleMapField } from '@farmslot/protocol';

import { buildCompanionCopilotScreenContext } from '../../lib/copilot-screen-context';
import { useSafeFocusEffect, useSafeIsFocused } from '../../lib/safe-navigation-focus';

interface RecordedElement {
  kind: string;
  props: Record<string, unknown>;
}

const recorded: RecordedElement[] = [];

function createMockComponent(kind: string, tag: string) {
  return function MockPrimitive(props: Record<string, unknown>) {
    recorded.push({ kind, props });
    const attrs: Record<string, unknown> = {};
    if (typeof props.testID === 'string') attrs['data-testid'] = props.testID;
    if (typeof props.accessibilityLabel === 'string') {
      attrs['aria-label'] = props.accessibilityLabel;
    }
    if (typeof props.pointerEvents === 'string') {
      attrs['data-pointer-events'] = props.pointerEvents;
    }
    return React.createElement(tag, attrs, props.children as React.ReactNode);
  };
}

mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => {} }),
      isReduceMotionEnabled: async () => false,
    },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    Modal: ({ visible, children }: Record<string, unknown>) =>
      visible
        ? React.createElement('div', { 'data-modal': 'true' }, children as React.ReactNode)
        : null,
    Platform: { OS: 'android' },
    ActivityIndicator: createMockComponent('ActivityIndicator', 'div'),
    KeyboardAvoidingView: createMockComponent('KeyboardAvoidingView', 'div'),
    Pressable: createMockComponent('Pressable', 'button'),
    ScrollView: createMockComponent('ScrollView', 'div'),
    Text: createMockComponent('Text', 'span'),
    View: createMockComponent('View', 'div'),
    useWindowDimensions: () => ({ width: 400, height: 800 }),
    StyleSheet: {
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
      hairlineWidth: 1,
      create: <T>(styles: T): T => styles,
    },
  },
});
const mockGesture = new Proxy({}, { get: () => () => mockGesture });
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => mockGesture, Native: () => mockGesture },
    GestureDetector: ({ children }: { children?: React.ReactNode }) => children ?? null,
    GestureHandlerRootView: createMockComponent('GestureHandlerRootView', 'div'),
  },
});
mock.module('react-native-reanimated', {
  defaultExport: {
    View: createMockComponent('Animated.View', 'div'),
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
mock.module('../../components/ui/ScalePressable', {
  namedExports: { ScalePressable: createMockComponent('Pressable', 'button') },
});
mock.module('../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});
mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: createMockComponent('Ionicons', 'i'),
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: {
    useSafeAreaInsets: () => ({ top: 0, bottom: 16, left: 0, right: 0 }),
  },
});
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: { getItem: async () => null, setItem: async () => undefined },
});
mock.module('expo-router', {
  namedExports: {
    useIsFocused: () => {
      throw new Error("Couldn't find a focus context");
    },
    useFocusEffect: () => {
      throw new Error("Couldn't find a navigation object");
    },
    useNavigation: () => {
      throw new Error("Couldn't find a navigation object");
    },
    useLocalSearchParams: () => ({}),
    useSegments: () => [],
    useRouter: () => ({ push() {}, setParams() {} }),
  },
});

const copilotViewModel = {
  runtime: {
    status: 'running',
    nativeSession: { sessionId: 'sess-overlay-1', executionNodeId: 'local' },
  },
  connected: true,
  loading: false,
  error: '',
};

mock.module('../copilot/use-copilot-controller', {
  namedExports: {
    useCopilotController: () => ({
      viewModel: copilotViewModel,
      actions: { refresh: async () => undefined },
    }),
  },
});

const capturedNativeProps: Array<Record<string, unknown>> = [];
let readViewChoice: typeof import('../../components/view-state').useViewChoice | undefined;

mock.module('../native-conversation/NativeConversation', {
  namedExports: {
    NativeConversation: (props: Record<string, unknown>) => {
      capturedNativeProps.push(props);
      // Exercise the exact hooks that previously crashed inside root-level QuickActionsRoot:
      // safe focus hooks AND ViewStateProvider-backed useViewChoice (folds).
      const focused = useSafeIsFocused();
      useSafeFocusEffect(() => undefined);
      if (!readViewChoice) throw new Error('useViewChoice failed to load');
      const [folds] = readViewChoice(viewToggleMapField('folds'));
      return React.createElement(
        'section',
        { 'data-testid': 'mock-native-conversation' },
        `focused:${String(focused)} folds:${Object.keys(folds).length}`,
      );
    },
  },
});

async function loadModules() {
  const viewState = await import('../../components/view-state');
  readViewChoice = viewState.useViewChoice;
  const overlay = await import('./CopilotOverlaySheet');
  return {
    CopilotOverlaySheet: overlay.CopilotOverlaySheet,
    CopilotOverlayErrorBoundary: overlay.CopilotOverlayErrorBoundary,
  };
}

function buildProps() {
  return {
    access: 'farm' as const,
    screenContext: buildCompanionCopilotScreenContext({
      pathname: '/(tabs)/fleet',
      params: {},
      filters: { projects: [], machines: [] },
      runFilters: {},
    }),
    link: { status: 'available' as const, url: 'https://cc.example.test/#fleet', route: '#fleet' },
    feedback: '',
    autoStartVoice: false,
    hasScreenVoiceOverride: false,
    onClose: () => undefined,
    onExpandFullView: () => undefined,
    onCopyLink: () => undefined,
    onShareLink: () => undefined,
    onOpenSettings: () => undefined,
    onOpenQuickAsksSettings: () => undefined,
    onFallbackVoice: () => undefined,
  };
}

test('CopilotOverlaySheet renders cleanly with NO NavigationContext and NO ViewStateProvider', async () => {
  const { CopilotOverlaySheet } = await loadModules();
  recorded.length = 0;
  capturedNativeProps.length = 0;

  const html = renderToStaticMarkup(React.createElement(CopilotOverlaySheet, buildProps()));

  assert.match(html, /data-testid="companion-copilot-overlay-backdrop"/);
  assert.match(html, /aria-label="Close quick actions"/);
  assert.match(html, /data-testid="companion-copilot-overlay-sheet"/);
  assert.match(html, /data-testid="mock-native-conversation"/);
  assert.match(html, /focused:true folds:0/);

  // Backdrop must be a sibling Pressable, NOT wrapping the overlay sheet.
  const backdrop = recorded.find(
    (entry) =>
      entry.kind === 'Pressable' && entry.props.testID === 'companion-copilot-overlay-backdrop',
  );
  assert.ok(backdrop, 'expected sibling Pressable backdrop');
  assert.equal(backdrop.props.children, undefined, 'backdrop Pressable must not wrap the sheet');

  // The overlay sheet itself must be a View (never a Pressable that hijacks touches/scroll).
  const sheet = recorded.find((entry) => entry.props.testID === 'companion-copilot-overlay-sheet');
  assert.equal(sheet?.kind, 'View');

  // KeyboardAvoidingView uses pointerEvents="box-none" so outside taps reach the sibling backdrop.
  const kav = recorded.find((entry) => entry.kind === 'KeyboardAvoidingView');
  assert.equal(kav?.props.pointerEvents, 'box-none');

  // Embedded conversation renders with transparent background & delegates KAV to the overlay shell.
  const latestNativeProps = capturedNativeProps.at(-1);
  assert.equal(latestNativeProps?.transparentBackground, true);
  assert.equal(latestNativeProps?.disableKeyboardAvoiding, true);
  assert.equal(latestNativeProps?.hideQuickAsks, true);
  assert.match(html, /data-testid="companion-copilot-quick-asks-settings"/);
});

test('CopilotOverlayErrorBoundary renders interactive Retry, Full view, and Close fallback on error', async () => {
  const { CopilotOverlayErrorBoundary } = await loadModules();
  let retried = false;
  let expanded = false;
  let closed = false;

  const derived = CopilotOverlayErrorBoundary.getDerivedStateFromError(new Error('Render failure'));
  assert.deepEqual(derived, { errorMessage: 'Render failure' });

  const boundary = new CopilotOverlayErrorBoundary({
    children: React.createElement('div', null, 'child'),
    onExpandFullView: () => {
      expanded = true;
    },
    onClose: () => {
      closed = true;
    },
  });
  boundary.state = derived;
  const resetSpy: typeof boundary.setState = (updater) => {
    const next = typeof updater === 'function' ? updater(boundary.state, boundary.props) : updater;
    if (next && 'errorMessage' in next && next.errorMessage === null) {
      retried = true;
    }
  };
  boundary.setState = resetSpy;

  recorded.length = 0;
  const fallbackElement = boundary.render();
  assert.ok(React.isValidElement(fallbackElement));
  const html = renderToStaticMarkup(fallbackElement);

  assert.match(html, /data-testid="companion-copilot-overlay-error"/);
  assert.match(html, /Render failure/);
  assert.match(html, /Retry/);
  assert.match(html, /Full view ↗/);
  assert.match(html, /Close/);

  const retryBtn = recorded.find(
    (entry) => entry.props.testID === 'companion-copilot-overlay-error-retry',
  );
  const expandBtn = recorded.find(
    (entry) => entry.props.testID === 'companion-copilot-overlay-error-expand',
  );
  const closeBtn = recorded.find(
    (entry) => entry.props.testID === 'companion-copilot-overlay-error-close',
  );

  if (typeof retryBtn?.props.onPress === 'function') retryBtn.props.onPress();
  if (typeof expandBtn?.props.onPress === 'function') expandBtn.props.onPress();
  if (typeof closeBtn?.props.onPress === 'function') closeBtn.props.onPress();

  assert.equal(retried, true);
  assert.equal(expanded, true);
  assert.equal(closed, true);
});
