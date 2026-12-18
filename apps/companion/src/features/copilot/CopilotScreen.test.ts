import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ComponentProps, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { CopilotRuntimeSession } from '@farmslot/protocol';

import type { CopilotScreen } from './CopilotScreen';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
}

function primitive(tag: string) {
  return ({ children, testID }: PrimitiveProps) =>
    React.createElement(tag, { 'data-testid': testID }, children);
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: primitive('input'),
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
});

mock.module('../native-conversation/NativeConversation', {
  namedExports: {
    NativeConversation: ({ params }: { params: { sessionId?: string } }) =>
      React.createElement('section', {
        'data-testid': 'embedded-native-conversation',
        'data-session-id': params.sessionId,
      }),
  },
});

type ScreenProps = ComponentProps<typeof CopilotScreen>;

const noAction = () => undefined;
const noAsyncAction = async () => undefined;

async function renderCopilot(runtime: CopilotRuntimeSession | null) {
  const { CopilotScreen } = await import('./CopilotScreen');
  const viewModel: ScreenProps['viewModel'] = {
    runtime,
    alwaysOn: {
      autostart: true,
      localSparksActive: true,
      presetLocked: false,
      safetyTier: 'sandboxed',
      unavailablePolicy: 'skip',
      fallbackTarget: { runner: 'codex', model: 'gpt-6-astra' },
    },
    statusPill: null,
    opsDock: null,
    opsDockOpen: false,
    draftRequest: undefined,
    pendingShareSummary: '',
    controlsOpen: false,
    saving: false,
    configError: '',
    canConfigure: true,
    loading: false,
    settled: true,
    error: '',
    connected: true,
    ready: true,
    saved: false,
    observedAt: undefined,
  };
  const actions: ScreenProps['actions'] = {
    refresh: noAsyncAction,
    toggleControls: noAction,
    toggleOpsDock: noAction,
    applyDraftRequest: noAction,
    dismissPendingShares: noAction,
    askAboutDecision: noAction,
    askAboutRun: noAction,
    prepareNativeHandoff: noAction,
    setAutostart: noAction,
    applyLocalSparksPreset: noAction,
    setSafetyTier: noAction,
    setUnavailablePolicy: noAction,
    savePersona: noAction,
  };
  return renderToStaticMarkup(
    React.createElement(CopilotScreen, {
      viewModel,
      actions,
      openNative: noAction,
    }),
  );
}

function makeRuntime(overrides: Partial<CopilotRuntimeSession>): CopilotRuntimeSession {
  return {
    runtimeId: 'copilot-1',
    status: 'running',
    runner: 'pi',
    model: 'localsparks/deepseek',
    autostart: true,
    safetyTier: 'sandboxed',
    nativeSession: { sessionId: 'copilot-native', executionNodeId: 'local' },
    updatedAt: '2026-12-03T00:00:00Z',
    ...overrides,
  } as CopilotRuntimeSession;
}

test('embedded CopilotScreen surfaces terminalReason banner for failed, ambiguous, and stopped states', async () => {
  const failedReason =
    'This Co-Pilot was resumed from another native view. Stop it before starting another.';
  const failedMarkup = await renderCopilot(
    makeRuntime({
      status: 'failed',
      terminalReason: failedReason,
    }),
  );
  assert.match(failedMarkup, /embedded-native-conversation/);
  assert.match(failedMarkup, /companion-copilot-terminal-banner/);
  assert.match(failedMarkup, /companion-copilot-terminal-title[^>]*>Co-Pilot failed/);
  assert.match(
    failedMarkup,
    /This Co-Pilot was resumed from another native view\. Stop it before starting another\./,
  );

  const ambiguousMarkup = await renderCopilot(
    makeRuntime({
      status: 'ambiguous',
      terminalReason: 'Multiple live Co-Pilot sessions detected',
    }),
  );
  assert.match(ambiguousMarkup, /companion-copilot-terminal-banner/);
  assert.match(ambiguousMarkup, /Co-Pilot state ambiguous/);
  assert.match(ambiguousMarkup, /Multiple live Co-Pilot sessions detected/);

  const stoppedMarkup = await renderCopilot(
    makeRuntime({
      status: 'stopped',
      terminalReason: 'operator-requested',
    }),
  );
  assert.match(stoppedMarkup, /companion-copilot-terminal-banner/);
  assert.match(stoppedMarkup, /Co-Pilot stopped/);
  assert.match(stoppedMarkup, /operator-requested/);
});

test('embedded CopilotScreen omits terminalReason banner when running or when terminalReason is empty', async () => {
  const runningMarkup = await renderCopilot(
    makeRuntime({
      status: 'running',
      terminalReason: 'stale reason',
    }),
  );
  assert.match(runningMarkup, /embedded-native-conversation/);
  assert.doesNotMatch(runningMarkup, /companion-copilot-terminal-banner/);

  const failedWithoutReason = await renderCopilot(
    makeRuntime({
      status: 'failed',
      terminalReason: undefined,
    }),
  );
  assert.match(failedWithoutReason, /embedded-native-conversation/);
  assert.doesNotMatch(failedWithoutReason, /companion-copilot-terminal-banner/);
});
