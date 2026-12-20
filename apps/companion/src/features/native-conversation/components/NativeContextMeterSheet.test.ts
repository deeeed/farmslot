import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { deriveNativeSessionAnalytics, type NativeSessionEvent } from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  visible?: boolean;
}

function primitive(tag: string) {
  return ({ children, testID, disabled }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID, disabled }, children);
}

mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => {} }),
      isReduceMotionEnabled: async () => false,
    },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    KeyboardAvoidingView: primitive('div'),
    Modal: ({ visible, children }: PrimitiveProps) =>
      visible ? React.createElement('div', { 'data-modal': 'true' }, children) : null,
    Platform: { OS: 'ios' },
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: {
      absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
      create: (styles: unknown) => styles,
      hairlineWidth: 0.5,
    },
    Text: primitive('span'),
    View: primitive('div'),
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  },
});
const mockGesture = new Proxy({}, { get: () => () => mockGesture });
mock.module('../../../components/ui/ScalePressable', {
  namedExports: { ScalePressable: primitive('button') },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => mockGesture, Native: () => mockGesture },
    GestureDetector: ({ children }: { children?: ReactNode }) => children ?? null,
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
mock.module('../../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});

mock.module('expo-router/build/react-navigation/core/NavigationContext', {
  namedExports: { NavigationContext: React.createContext(undefined) },
});

mock.module('expo-router/build/react-navigation/core/useIsFocused', {
  namedExports: { IsFocusedContext: React.createContext(true) },
});

test('NativeContextFillPill and NativeContextMeterSheet render breakdown, Compact, and New session here', async () => {
  const { NativeContextFillPill, NativeContextMeterSheet } =
    await import('./NativeContextMeterSheet');
  const metrics = buildContextFillMetrics({
    usedTokens: 170_000,
    contextWindowTokens: 200_000,
    source: 'reported',
    breakdown: {
      inputTokens: 150_000,
      cacheReadTokens: 15_000,
      outputTokens: 5_000,
      costUsd: 0.35,
    },
  });
  assert.ok(metrics);

  const pillMarkup = renderToStaticMarkup(
    React.createElement(NativeContextFillPill, { metrics, onPress: () => {} }),
  );
  assert.match(pillMarkup, /companion-native-context-meter-toggle/);
  assert.match(pillMarkup, /85%/);

  const sheetMarkup = renderToStaticMarkup(
    React.createElement(NativeContextMeterSheet, {
      visible: true,
      metrics,
      canCompact: true,
      onClose: () => {},
      onCompact: () => {},
      onNewSessionHere: () => {},
    }),
  );
  assert.match(sheetMarkup, /companion-native-context-meter-sheet/);
  assert.match(sheetMarkup, /170k \/ 200k · 85%/);
  assert.match(sheetMarkup, /In 150k · Cached 15k · Out 5k · \$0\.35/);
  assert.match(sheetMarkup, /Context is nearly full/);
  assert.match(sheetMarkup, /companion-native-context-compact/);
  assert.match(sheetMarkup, /Compact summary/);
  assert.match(sheetMarkup, /companion-native-context-new-session/);
  assert.match(sheetMarkup, /New session here/);

  const hiddenNewSession = renderToStaticMarkup(
    React.createElement(NativeContextMeterSheet, {
      visible: true,
      metrics,
      canCompact: false,
      onClose: () => {},
      onCompact: () => {},
    }),
  );
  assert.match(hiddenNewSession, /data-testid="companion-native-context-compact"[^>]*disabled/);
  assert.doesNotMatch(hiddenNewSession, /companion-native-context-new-session/);

  const events: NativeSessionEvent[] = [
    {
      sessionId: 's1',
      sequence: 1,
      generation: 'g1',
      at: '2026-12-07T00:00:01.000Z',
      type: 'turn.usage',
      commandId: 'c1',
      usage: {
        inputTokens: 12_000,
        outputTokens: 3_000,
        cacheReadTokens: 88_000,
        local: true,
      },
    },
    {
      sessionId: 's1',
      sequence: 2,
      generation: 'g1',
      at: '2026-12-07T00:00:02.000Z',
      type: 'tool.started',
      nativeId: 'sa-1',
      tool: { name: 'Subagent', title: 'Check mobile tests' },
    },
    {
      sessionId: 's1',
      sequence: 3,
      generation: 'g1',
      at: '2026-12-07T00:00:06.000Z',
      type: 'tool.completed',
      nativeId: 'sa-1',
      tool: { name: 'Subagent', status: 'completed' },
    },
  ];
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events,
  });

  const analyticsOnlyPill = renderToStaticMarkup(
    React.createElement(NativeContextFillPill, { metrics: null, analytics, onPress: () => {} }),
  );
  assert.match(analyticsOnlyPill, /103k · \$0\.00 local/);

  const analyticsSheet = renderToStaticMarkup(
    React.createElement(NativeContextMeterSheet, {
      visible: true,
      metrics: null,
      analytics,
      canCompact: true,
      onClose: () => {},
      onCompact: () => {},
    }),
  );
  assert.match(analyticsSheet, /companion-native-analytics-cost/);
  assert.match(analyticsSheet, /\$0\.00 local/);
  assert.match(analyticsSheet, /companion-native-analytics-cache/);
  assert.match(analyticsSheet, /88% cache/);
  assert.match(analyticsSheet, /companion-native-analytics-tokens/);
  assert.match(analyticsSheet, /companion-native-analytics-subagents/);
  assert.match(analyticsSheet, /Check mobile tests/);
  assert.match(analyticsSheet, /local\/local-coder-32b \(inherited\)/);
});

test('NativeActiveSubagentsBadge and NativeActiveSubagentsStrip render active count, live activity rows, model, elapsed, and overflow', async () => {
  const { NativeActiveSubagentsBadge, NativeActiveSubagentsStrip } =
    await import('./NativeActiveSubagentsStrip');
  const nowMs = Date.parse('2026-12-07T00:01:00.000Z');
  const events: NativeSessionEvent[] = [
    {
      sessionId: 's-bg',
      sequence: 1,
      generation: 'g1',
      at: '2026-12-07T00:00:10.000Z',
      type: 'subagent.started',
      nativeId: 'sa-1',
      subagent: {
        id: 'sa-1',
        label: 'Cross-Runner Subagent Tracker',
        agentType: 'self',
        model: 'inherit',
        modelInherited: true,
        currentActivity: 'Reading file',
        async: true,
      },
    },
    {
      sessionId: 's-bg',
      sequence: 2,
      generation: 'g1',
      at: '2026-12-07T00:00:30.000Z',
      type: 'subagent.started',
      nativeId: 'sa-2',
      subagent: {
        id: 'sa-2',
        label: 'Test Runner',
        agentType: 'research',
        model: 'gemini-4-neon-high',
        currentActivity: 'Generating',
        async: true,
      },
    },
  ];
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'antigravity', model: 'gemini-4-neon-high', state: 'idle' },
    events,
  });

  // Async subagents stay visible in badge and strip even while parent session is idle.
  const badgeMarkup = renderToStaticMarkup(
    React.createElement(NativeActiveSubagentsBadge, {
      analytics,
      sessionState: 'idle',
      onPress: () => {},
    }),
  );
  assert.match(badgeMarkup, /companion-native-active-subagents-badge/);
  assert.match(badgeMarkup, /2 subagents/);

  const stripMarkup = renderToStaticMarkup(
    React.createElement(NativeActiveSubagentsStrip, {
      subagents: analytics.subagents,
      sessionState: 'idle',
      nowMs,
      onPress: () => {},
    }),
  );
  assert.match(stripMarkup, /companion-native-active-subagents-strip/);
  assert.match(stripMarkup, /self: Cross-Runner Subagent Tracker/);
  assert.match(stripMarkup, /gemini-4-neon-high/);
  assert.match(stripMarkup, /Reading file · 50s/);
  assert.match(stripMarkup, /research: Test Runner/);
  assert.match(stripMarkup, /Generating · 30s/);

  // Closed session hides both badge and strip.
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NativeActiveSubagentsBadge, {
        analytics,
        sessionState: 'closed',
        onPress: () => {},
      }),
    ),
    '',
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NativeActiveSubagentsStrip, {
        subagents: analytics.subagents,
        sessionState: 'closed',
        nowMs,
        onPress: () => {},
      }),
    ),
    '',
  );
});
