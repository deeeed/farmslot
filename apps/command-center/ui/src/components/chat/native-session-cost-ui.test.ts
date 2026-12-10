import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createLiveSessionUsage,
  createUnavailableLiveSessionUsage,
  deriveNativeSessionAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import { renderSessionCostPill } from './native-session-cost-ui.js';
import { renderNativeSessionHeader } from './native-session-header.js';

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'sess-cc-1',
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
    sessionId: 'sess-cc-1',
    sequence,
    generation: 'gen-1',
    at: '2026-12-10T00:00:01.000Z',
    type: 'turn.usage',
    commandId: `cmd-${sequence}`,
    usage,
    ...(model ? { data: { model } } : {}),
  };
}

function baseHeaderContext(session: NativeSessionInfo) {
  return {
    sessions: [session],
    selectedId: session.id,
    selectedNodeId: session.executionNodeId,
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: false,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: (item: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) =>
      `${item.executionNodeId}:${item.id}`,
    onToggleContextPopover() {},
  };
}

test('renderSessionCostPill renders exact costUsd, token-estimated fallback, and omits local-free/unavailable', () => {
  const exactAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 })],
  });
  const exactHtml = litText(
    renderSessionCostPill({
      session: makeSession(),
      analytics: exactAnalytics,
      onToggle: () => {},
    }),
  );
  assert.match(exactHtml, /data-testid="native-session-cost"/);
  assert.match(exactHtml, /data-cost-source=reported/);
  assert.match(exactHtml, /\$0\.42/);
  assert.doesNotMatch(exactHtml, /~\$0\.42/);

  const estimatedAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'codex', model: 'gpt-5.3-codex' },
    events: [usageEvent(1, { inputTokens: 1_000_000, outputTokens: 100_000 })],
  });
  const estimatedHtml = litText(
    renderSessionCostPill({
      session: makeSession({ runner: 'codex', model: 'gpt-5.3-codex' }),
      analytics: estimatedAnalytics,
      onToggle: () => {},
    }),
  );
  assert.match(estimatedHtml, /data-testid="native-session-cost"/);
  assert.match(estimatedHtml, /data-cost-source=estimated/);
  assert.match(estimatedHtml, /~\$3\.15/);

  // Local-free and unavailable return empty markup.
  const localAnalytics = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: true })],
  });
  assert.equal(
    litText(
      renderSessionCostPill({
        session: makeSession({ runner: 'pi', model: 'local/local-coder-32b' }),
        analytics: localAnalytics,
        onToggle: () => {},
      }),
    ),
    '',
  );

  const unavailableSession = makeSession({
    runner: 'cursor',
    liveUsage: createUnavailableLiveSessionUsage({
      runner: 'cursor',
      runnerSessionId: 'cursor-1',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  assert.equal(
    litText(renderSessionCostPill({ session: unavailableSession, analytics: null })),
    '',
  );
});

test('renderNativeSessionHeader displays inline live session cost without duplicating it in context meter', () => {
  const session = makeSession();
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 40_000, outputTokens: 5_000, costUsd: 0.48 })],
  });
  const contextFill = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });

  const html = litText(
    renderNativeSessionHeader({
      ...baseHeaderContext(session),
      contextFill,
      sessionAnalytics: analytics,
    }),
  );
  assert.match(html, /data-testid="native-session-cost"/);
  assert.match(html, /data-testid="native-context-meter-toggle"/);
  assert.match(html, /data-testid="native-session-cost"[\s\S]*?>\s*\$0\.48\s*<\/button>/);
  assert.match(html, /<span class="context-meter-label">42% · 45k tok<\/span>/);

  // Also falls back to session.liveUsage before conversation analytics have arrived.
  const liveSession = makeSession({
    runner: 'codex',
    model: 'gpt-5.3-codex',
    liveUsage: createLiveSessionUsage({
      runner: 'codex',
      runnerSessionId: 'codex-1',
      model: 'gpt-5.3-codex',
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      totalTokens: 1_100_000,
      costUsd: null,
      costSource: 'unavailable',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  const liveOnlyHtml = litText(
    renderNativeSessionHeader({
      ...baseHeaderContext(liveSession),
      sessionAnalytics: null,
    }),
  );
  assert.match(liveOnlyHtml, /data-testid="native-session-cost"/);
  assert.match(liveOnlyHtml, /~\$3\.15/);

  // Local-free session omits inline cost from the header.
  const localSession = makeSession({
    runner: 'pi',
    model: 'local/local-coder-32b',
    liveUsage: createLiveSessionUsage({
      runner: 'pi',
      runnerSessionId: 'pi-local',
      model: 'local/local-coder-32b',
      inputTokens: 10_000,
      outputTokens: 2_000,
      costUsd: 0,
      costSource: 'local-free',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  const localHtml = litText(
    renderNativeSessionHeader({
      ...baseHeaderContext(localSession),
      sessionAnalytics: null,
    }),
  );
  assert.doesNotMatch(localHtml, /data-testid="native-session-cost"/);
  assert.doesNotMatch(localHtml, /\$0\.00/);
});
