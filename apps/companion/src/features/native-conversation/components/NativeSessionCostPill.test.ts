import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  deriveNativeSessionAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
}

function primitive(tag: string) {
  return ({ children, testID, accessibilityLabel }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID, 'aria-label': accessibilityLabel }, children);
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => {} }),
      isReduceMotionEnabled: async () => false,
    },
    Animated: { Value: class {}, View: primitive('div'), loop: () => ({ start() {}, stop() {} }) },
    Easing: { inOut: (fn: (t: number) => number) => fn, ease: (t: number) => t },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    KeyboardAvoidingView: primitive('div'),
    Modal: () => null,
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
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => mockGesture, Native: () => mockGesture },
    GestureDetector: ({ children }: { children?: ReactNode }) => children ?? null,
    GestureHandlerRootView: primitive('div'),
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
});

mock.module('react-native-reanimated', {
  defaultExport: {
    View: primitive('div'),
    createAnimatedComponent: (Component: React.ComponentType<PrimitiveProps>) => Component,
  },
  namedExports: {
    Easing: { inOut: (fn: unknown) => fn, ease: (v: number) => v },
    cancelAnimation: () => undefined,
    interpolate: (_value: number, _input: number[], output: number[]) => output[0] ?? 0,
    runOnJS: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: <T>(initial: T) => ({ value: initial }),
    withRepeat: <T>(value: T) => value,
    withSpring: <T>(value: T) => value,
    withTiming: <T>(value: T) => value,
  },
});

mock.module('../../../components/view-state', {
  namedExports: { useViewChoice: () => ['closed', () => {}] },
});
mock.module('./native-provider-icon-sources', {
  namedExports: {
    PROVIDER_ICON_SOURCES: { claude: 1, cursor: 2, deepseek: 3, gemini: 4, openai: 5, pi: 6 },
  },
});
mock.module('./NativeSessionModelSheet', {
  namedExports: { NativeSessionModelButton: () => null },
});
mock.module('expo-clipboard', {
  namedExports: { setStringAsync: async () => true },
});
mock.module('../../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-chat-1',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: 'ns-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    model: 'claude-sonnet-5',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

function usageEvent(
  sequence: number,
  usage: NonNullable<NativeSessionEvent['usage']>,
  model?: string,
): NativeSessionEvent {
  return {
    sessionId: 'sess-chat-1',
    sequence,
    generation: 'gen-1',
    at: '2026-12-10T00:00:01.000Z',
    type: 'turn.usage',
    commandId: `cmd-${sequence}`,
    usage,
    ...(model ? { data: { model } } : {}),
  };
}

test('NativeSessionCostPill renders exact costUsd, token-estimated fallback, and hides local-free or unavailable', async () => {
  const { NativeSessionCostPill } = await import('./NativeSessionCostPill');

  const exactAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 })],
  });
  const exactMarkup = renderToStaticMarkup(
    React.createElement(NativeSessionCostPill, { analytics: exactAnalytics, onPress: () => {} }),
  );
  assert.match(exactMarkup, /data-testid="companion-native-session-cost"/);
  assert.match(exactMarkup, />\$0\.42</);
  assert.doesNotMatch(exactMarkup, /~\$0\.42/);

  const estimatedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'codex', model: 'gpt-5.3-codex' },
    events: [usageEvent(1, { inputTokens: 1_000_000, outputTokens: 100_000 })],
  });
  const estimatedMarkup = renderToStaticMarkup(
    React.createElement(NativeSessionCostPill, {
      analytics: estimatedAnalytics,
      onPress: () => {},
    }),
  );
  assert.match(estimatedMarkup, /data-testid="companion-native-session-cost"/);
  assert.match(estimatedMarkup, />~\$3\.15</);

  // LiveSessionUsage fallback when events haven't loaded yet.
  const liveOnlyMarkup = renderToStaticMarkup(
    React.createElement(NativeSessionCostPill, {
      analytics: null,
      liveUsage: createLiveSessionUsage({
        runner: 'pi',
        runnerSessionId: 'pi-1',
        costUsd: 0.17,
        costSource: 'reported',
        observedAt: '2026-12-10T00:01:00.000Z',
      }),
      onPress: () => {},
    }),
  );
  assert.match(liveOnlyMarkup, />\$0\.17</);

  // Local-free and unavailable hide cleanly.
  const localAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: true })],
  });
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NativeSessionCostPill, { analytics: localAnalytics, onPress: () => {} }),
    ),
    '',
  );

  const unavailableLive = createUnavailableLiveSessionUsage({
    runner: 'cursor',
    runnerSessionId: 'cursor-1',
    observedAt: '2026-12-10T00:01:00.000Z',
  });
  assert.equal(
    renderToStaticMarkup(
      React.createElement(NativeSessionCostPill, {
        analytics: null,
        liveUsage: unavailableLive,
        onPress: () => {},
      }),
    ),
    '',
  );
});

test('NativeConversationHeader renders inline live session cost alongside context meter without duplicating cost', async () => {
  const { NativeConversationHeader } = await import('./NativeConversationHeader');
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 40_000, outputTokens: 5_000, costUsd: 0.42 })],
  });
  const contextFill = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

  const markup = renderToStaticMarkup(
    React.createElement(NativeConversationHeader, {
      selected: true,
      transparentBackground: false,
      inlineIdentity: false,
      connected: true,
      session: makeSession(),
      workerLabel: undefined,
      work: undefined,
      error: '',
      historyNotice: '',
      hasRefreshError: false,
      hasInventoryError: false,
      hasRunError: false,
      displayMode: 'standard',
      artifactCount: 0,
      contextFill,
      sessionAnalytics: analytics,
      watched: false,
      onCycleDisplayMode: () => {},
      onOpenArtifacts: () => {},
      onOpenContextMeter: () => {},
      loadingOmitted: false,
      onLoadOmitted: () => {},
      onOpenOutline: () => {},
      onRefresh: () => {},
      onRetryRun: () => {},
    }),
  );

  assert.match(markup, /data-testid="companion-native-session-cost"[^>]*><span>\$0\.42<\/span>/);
  assert.match(
    markup,
    /data-testid="companion-native-context-meter-toggle"[^>]*>.*<span>42% · 45k tok<\/span>/,
  );

  // Local-free session omits the inline cost pill in the header.
  const localAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: true })],
  });
  const localMarkup = renderToStaticMarkup(
    React.createElement(NativeConversationHeader, {
      selected: true,
      transparentBackground: false,
      inlineIdentity: false,
      connected: true,
      session: makeSession({ runner: 'pi', model: 'local/local-coder-32b' }),
      workerLabel: undefined,
      work: undefined,
      error: '',
      historyNotice: '',
      hasRefreshError: false,
      hasInventoryError: false,
      hasRunError: false,
      displayMode: 'standard',
      artifactCount: 0,
      contextFill,
      sessionAnalytics: localAnalytics,
      watched: false,
      onCycleDisplayMode: () => {},
      onOpenArtifacts: () => {},
      onOpenContextMeter: () => {},
      loadingOmitted: false,
      onLoadOmitted: () => {},
      onOpenOutline: () => {},
      onRefresh: () => {},
      onRetryRun: () => {},
    }),
  );
  assert.doesNotMatch(localMarkup, /companion-native-session-cost/);
  assert.match(localMarkup, /<span>42% · 10k tok<\/span>/);
  assert.doesNotMatch(localMarkup, />[^<]*\$0\.00[^<]*</);
});
