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

import '../../testing/page-globals.js';

import { litText } from '../../testing/lit-text.js';

import { renderSessionCostDetail, renderSessionCostPill } from './native-session-cost-ui.js';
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
    refresh() {},
    toggleWorkspace() {},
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

test('renderSessionCostDetail shows priced cost, local-free, and tokens with cost unavailable', () => {
  const reported = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5' },
    events: [usageEvent(1, { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.42 })],
  });
  const reportedHtml = litText(
    renderSessionCostDetail({ session: makeSession(), analytics: reported }),
  );
  assert.match(reportedHtml, /data-testid="native-session-cost-detail"/);
  assert.match(reportedHtml, /data-cost-source=reported/);
  assert.match(reportedHtml, /Cost \$0\.42 · 12k tokens</);

  const estimated = deriveNativeSessionAnalytics({
    session: { runner: 'codex', model: 'gpt-5.3-codex' },
    events: [usageEvent(1, { inputTokens: 1_000_000, outputTokens: 100_000 })],
  });
  assert.match(
    litText(
      renderSessionCostDetail({
        session: makeSession({ runner: 'codex', model: 'gpt-5.3-codex' }),
        analytics: estimated,
      }),
    ),
    /~\$3\.15 est\./,
  );

  const local = deriveNativeSessionAnalytics({
    session: { runner: 'pi', model: 'local/local-coder-32b' },
    events: [usageEvent(1, { inputTokens: 8_000, outputTokens: 2_000, local: true })],
  });
  assert.match(
    litText(
      renderSessionCostDetail({
        session: makeSession({ runner: 'pi', model: 'local/local-coder-32b' }),
        analytics: local,
      }),
    ),
    /\$0\.00 local/,
  );

  // Unpriced model: tokens are known, cost is not invented.
  const unpriced = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'unpriced-model-x' },
    events: [usageEvent(1, { inputTokens: 3_000, outputTokens: 500 })],
  });
  const unpricedHtml = litText(
    renderSessionCostDetail({
      session: makeSession({ model: 'unpriced-model-x' }),
      analytics: unpriced,
    }),
  );
  assert.match(unpricedHtml, /data-cost-source=unavailable/);
  assert.match(unpricedHtml, /Cost unavailable · 3\.5k tokens/);
  assert.doesNotMatch(unpricedHtml, /\$/);

  // Live snapshot only: the producer's totalTokens wins over summing fields that overlap
  // (cached input is already inside inputTokens).
  const liveOnly = makeSession({
    model: 'unpriced-model-x',
    liveUsage: createLiveSessionUsage({
      runner: 'claude',
      runnerSessionId: 'acp-1',
      inputTokens: 1_500_000,
      cacheReadTokens: 1_470_208,
      outputTokens: 103_637,
      totalTokens: 1_603_637,
      costUsd: null,
      costSource: 'unavailable',
      observedAt: '2026-12-10T00:01:00.000Z',
    }),
  });
  assert.match(
    litText(renderSessionCostDetail({ session: liveOnly, analytics: null })),
    /· 1\.6M tokens</,
  );

  // No analytics and no live usage at all.
  assert.match(
    litText(renderSessionCostDetail({ session: makeSession(), analytics: null })),
    />Cost unavailable</,
  );
});

test('chat header renders the subagent count once, including in the context pill label', () => {
  const session = makeSession({ state: 'idle' });
  const subagentEvent = (sequence: number, id: string): NativeSessionEvent => ({
    sessionId: 'sess-cc-1',
    sequence,
    generation: 'gen-1',
    at: '2026-12-10T00:00:02.000Z',
    type: 'subagent.started',
    nativeId: id,
    subagent: { id, childSessionId: id, label: `Worker ${id}` },
  });
  const analytics = deriveNativeSessionAnalytics({
    session: { runner: 'claude', model: 'claude-sonnet-5', state: 'idle' },
    events: [
      usageEvent(1, { inputTokens: 40_000, outputTokens: 5_000, costUsd: 0.48 }),
      subagentEvent(2, 'child-1'),
      subagentEvent(3, 'child-2'),
    ],
  });
  assert.equal(analytics.compactSubagentLabel, '2 subagents');
  assert.match(analytics.compactSummaryLine ?? '', /2 subagents/);
  const html = litText(
    renderNativeSessionHeader({
      ...baseHeaderContext(session),
      sessionAnalytics: analytics,
      onToggleSubagentsPopover() {},
    }),
  );
  const contextPill = html.slice(html.indexOf('class="context-meter-pill"'));
  assert.match(html, /data-testid="native-subagents-pill"/);
  assert.match(contextPill, /context-meter-label/);
  assert.doesNotMatch(contextPill, /subagent/);

  // Only subagent telemetry: the context pill must not fall back to the subagent count.
  const onlySubagents = litText(
    renderNativeSessionHeader({
      ...baseHeaderContext(session),
      sessionAnalytics: {
        ...deriveNativeSessionAnalytics({ session: { runner: 'claude' }, events: [] }),
        hasData: true,
        subagentCount: 22,
        compactSubagentLabel: '22 subagents',
      },
      onToggleSubagentsPopover() {},
    }),
  );
  assert.equal(onlySubagents.match(/22 subagents/g)?.length, 3, 'label, aria-label, title');
  assert.doesNotMatch(onlySubagents, /context-meter-label">22 subagents/);
});
