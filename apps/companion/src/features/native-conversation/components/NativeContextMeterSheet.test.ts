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
    Modal: ({ visible, children }: PrimitiveProps) =>
      visible ? React.createElement('div', { 'data-modal': 'true' }, children) : null,
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
    Text: primitive('span'),
    View: primitive('div'),
  },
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
    session: { runner: 'pi', model: 'localsparks/deepseek-v4.1-flash-s12' },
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
});
