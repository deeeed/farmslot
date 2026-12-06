import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveNativeSessionLivenessFromSummary,
  type NativeSessionInfo,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import { litBinding, litText } from '../../testing/lit-text.js';

import { renderNativeReadStatus } from './native-read-status-view.js';
import {
  isCopilotNativeSession,
  isLiveNativeSessionState,
  nativeSessionFilterPills,
  renderNativeSessionHeader,
} from './native-session-header.js';
import { renderSessionLivenessPill } from './native-session-liveness-ui.js';

test('a superseded history read shows Refreshing history rather than a source error', () => {
  const context = {
    sessions: [],
    selectedId: 'session',
    selectedNodeId: 'node',
    connected: true,
    caughtUp: false,
    refreshingHistory: true,
    busy: false,
    workspace: false,
    workspaceAllowed: false,
    taskHistory: true,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: () => 'session',
  };
  const row = litBinding(renderNativeSessionHeader(context), '.context=');
  assert(row && typeof row === 'object');
  assert.equal(Reflect.get(row, 'refreshingHistory'), true);
  const output = litText(renderNativeReadStatus({ ...context, selected: true }));
  assert.match(output, /Refreshing history/);
  assert.doesNotMatch(output, /source unavailable|Replaying history/);
  assert.match(
    litText(renderNativeReadStatus({ ...context, selected: true, connected: false })),
    /Reconnecting/,
  );
});

test('the fixed row retains saved-read proof wording and the failure cause', () => {
  const text = litText(
    renderNativeReadStatus(
      {
        connected: true,
        selected: true,
        caughtUp: false,
        taskHistory: true,
        saved: true,
        observedAt: 90_000,
        unavailableSince: 100_000,
        readError: 'Task history boundaries changed',
        refresh() {},
      },
      160_000,
    ),
  );
  assert.match(text, /Saved conversation history/);
  assert.match(text, /Actions wait for a current read/);
  assert.match(text, /title=Task history boundaries changed/);
  assert.match(text, /Unavailable/);
});

test('a continuously superseded read gains the canonical saved caption at the shared grace boundary', () => {
  const context = {
    connected: true,
    selected: true,
    caughtUp: false,
    taskHistory: true,
    refreshingHistory: true,
    observedAt: 100_000,
    historyObservation: {
      status: 'stale' as const,
      data: {},
      observedAt: 100_000,
      error: { code: 'RESOURCE_OBSERVATION_CHANGED', message: 'changed' },
    },
    refresh() {},
  };
  assert.doesNotMatch(
    litText(renderNativeReadStatus(context, 159_999)),
    /Saved conversation history/,
  );
  assert.match(litText(renderNativeReadStatus(context, 160_000)), /Saved conversation history/);
});

test('a connected native ownership refusal is visible and never presented as reconnecting', () => {
  const message =
    'arthur is a replacement identity at a reused id; native execution ownership stays with the original identity, so configure another native owner.';
  const context = {
    connected: true,
    selected: false,
    caughtUp: false,
    taskHistory: false,
    readError: message,
    readErrorCode: 'AUTH_FORBIDDEN',
    unavailableSince: 100_000,
    refresh() {},
  };
  const output = litText(renderNativeReadStatus(context, 100_001));
  assert.match(output, /Native access denied/);
  assert.match(output, /replacement identity at a reused id/);
  assert.doesNotMatch(output, /Reconnecting|>Retry</);
});

function makeNativeSession(
  id: string,
  overrides: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'local',
    runner: 'claude',
    model: 'sonnet',
    mode: 'default',
    cwd: '/Users/arthur/dev/farmslot',
    state: 'idle',
    generation: 'gen-1',
    version: 1,
    nativeSessionId: `native-${id}`,
    accountContextId: 'acct-1',
    ownerPrincipalId: 'principal-1',
    capabilities: { resume: true, steer: false, interrupt: true },
    ...overrides,
  } as NativeSessionInfo;
}

test('Switch native session modal labels and badges active Co-Pilot, defaults to Active filter, and keeps selected closed session visible', () => {
  const copilot = makeNativeSession('sess-copilot', {
    runner: 'codex',
    model: 'gpt-5',
    state: 'running',
  });
  const activeOther = makeNativeSession('sess-active', {
    executionNodeId: 'mini',
    runner: 'claude',
    model: 'opus',
    cwd: '/Users/arthur/dev/metamask',
    state: 'idle',
  });
  const closedSelected = makeNativeSession('sess-closed-selected', {
    state: 'closed',
  });
  const failedHidden = makeNativeSession('sess-failed-hidden', {
    state: 'failed',
  });
  const sessions = [activeOther, failedHidden, copilot, closedSelected];

  assert.equal(isLiveNativeSessionState('starting'), true);
  assert.equal(isLiveNativeSessionState('running'), true);
  assert.equal(isLiveNativeSessionState('idle'), true);
  assert.equal(isLiveNativeSessionState('waiting'), true);
  assert.equal(isLiveNativeSessionState('closed'), false);
  assert.equal(isLiveNativeSessionState('failed'), false);
  assert.equal(
    isCopilotNativeSession(copilot, { sessionId: 'sess-copilot', executionNodeId: 'local' }),
    true,
  );
  assert.equal(
    isCopilotNativeSession(activeOther, { sessionId: 'sess-copilot', executionNodeId: 'local' }),
    false,
  );
  assert.deepEqual(nativeSessionFilterPills(sessions), [
    { id: 'active', label: 'Active', count: 2 },
    { id: 'all', label: 'All', count: 4 },
  ]);

  const template = renderNativeSessionHeader({
    sessions,
    copilotTarget: { sessionId: 'sess-copilot', executionNodeId: 'local' },
    selectedId: 'sess-closed-selected',
    selectedNodeId: 'local',
    session: closedSelected,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: (item) => `${item.executionNodeId}:${item.id}`,
  });

  const pills = litBinding(template, '.filterPills=');
  assert.deepEqual(pills, [
    { id: 'active', label: 'Active', count: 2 },
    { id: 'all', label: 'All', count: 4 },
  ]);
  const output = litText(template);
  assert.match(output, /activeFilter="active"/);
  assert.match(output, /data-badge=Co-Pilot/);
  assert.match(output, /Co-Pilot · codex · gpt-5 · farmslot · local · sess-cop · running/);
  // Co-Pilot row is ordered before other sessions in the modal.
  assert.ok(
    output.indexOf('Co-Pilot · codex') < output.indexOf('claude · opus · metamask'),
    'Co-Pilot should appear before standalone sessions in the switcher modal',
  );
  // Selected closed session stays visible under Active; unselected failed session is filtered under closed.
  assert.match(output, /value=local:sess-closed-selected\s+data-filter=active/);
  assert.match(output, /value=local:sess-failed-hidden\s+data-filter=closed/);
  // Standalone native session header renders workspace-pin with its target and default label.
  assert.match(output, /<workspace-pin[\s\S]*data-testid="native-session-pin"/);
  assert.equal(litBinding(template, '.nativeSessionId='), 'sess-closed-selected');
  assert.equal(litBinding(template, '.executionNodeId='), 'local');
  assert.equal(litBinding(template, '.label='), 'claude · farmslot');
});

test('workspace-pin labels Co-Pilot cleanly and omits pin control for worker-managed sessions', () => {
  const session = makeNativeSession('sess-cp', { runner: 'claude', cwd: '/dev/farmslot' });
  const copilotTemplate = renderNativeSessionHeader({
    fixedTarget: true,
    sessions: [session],
    selectedId: session.id,
    selectedNodeId: session.executionNodeId,
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: (item) => item.id,
  });
  assert.equal(litBinding(copilotTemplate, '.nativeSessionId='), 'sess-cp');
  assert.equal(litBinding(copilotTemplate, '.label='), 'Co-Pilot');

  const workerTemplate = renderNativeSessionHeader({
    worker: {
      runId: 'run-1',
      label: 'Primary',
      binding: {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        generation: 'gen-1',
      },
    } as never,
    sessions: [],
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
    sessionChoice: (item) => item.id,
  });
  assert.doesNotMatch(litText(workerTemplate), /<workspace-pin/);

  // Native-only accounts without a farm sidebar hide workspace-pin.
  const nativeOnlyTemplate = renderNativeSessionHeader({
    pinAllowed: false,
    sessions: [session],
    selectedId: session.id,
    selectedNodeId: session.executionNodeId,
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: (item) => item.id,
  });
  assert.doesNotMatch(litText(nativeOnlyTemplate), /<workspace-pin/);
});

test('header renders context fill pill only when real context metrics are available', () => {
  const session = makeNativeSession('sess-ctx', { runner: 'claude', model: 'sonnet' });
  const withoutMetrics = litText(
    renderNativeSessionHeader({
      sessions: [session],
      selectedId: session.id,
      selectedNodeId: session.executionNodeId,
      session,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      toggleFullscreen() {},
      select() {},
      refresh() {},
      toggleWorkspace() {},
      sessionChoice: (item) => item.id,
      contextFill: null,
      contextPopoverOpen: false,
      onToggleContextPopover() {},
    }),
  );
  assert.doesNotMatch(withoutMetrics, /native-context-meter-toggle/);

  const metrics = buildContextFillMetrics({
    usedTokens: 150_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const withMetrics = litText(
    renderNativeSessionHeader({
      sessions: [session],
      selectedId: session.id,
      selectedNodeId: session.executionNodeId,
      session,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      toggleFullscreen() {},
      select() {},
      refresh() {},
      toggleWorkspace() {},
      sessionChoice: (item) => item.id,
      contextFill: metrics,
      contextPopoverOpen: false,
      onToggleContextPopover() {},
    }),
  );
  assert.match(withMetrics, /data-testid="native-context-meter-toggle"/);
  assert.match(withMetrics, /data-tone=warn/);
  assert.match(withMetrics, /75%/);
});

test('header mounts isolated liveness pill only when connected, caught up, and summary is present', () => {
  const session = makeNativeSession('sess-live', { state: 'running' });
  const baseContext = {
    sessions: [session],
    selectedId: session.id,
    selectedNodeId: session.executionNodeId,
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    select() {},
    refresh() {},
    toggleWorkspace() {},
    sessionChoice: (item: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) => item.id,
  };

  assert.doesNotMatch(
    litText(renderNativeSessionHeader({ ...baseContext, livenessSummary: null })),
    /<native-session-liveness-pill/,
  );

  const baseMs = Date.parse('2026-12-06T20:00:00.000Z');
  const summary = summarizeNativeSessionLiveness({
    events: [
      {
        sessionId: session.id,
        sequence: 1,
        generation: session.generation,
        at: new Date(baseMs).toISOString(),
        type: 'tool.started',
        nativeId: 'call-1',
        tool: { name: 'bash' },
      },
    ],
  });

  // Hidden while reconnecting / not yet caught up.
  assert.doesNotMatch(
    litText(
      renderNativeSessionHeader({ ...baseContext, caughtUp: false, livenessSummary: summary }),
    ),
    /<native-session-liveness-pill/,
  );
  assert.doesNotMatch(
    litText(
      renderNativeSessionHeader({ ...baseContext, connected: false, livenessSummary: summary }),
    ),
    /<native-session-liveness-pill/,
  );

  const headerTemplate = renderNativeSessionHeader({ ...baseContext, livenessSummary: summary });
  assert.match(litText(headerTemplate), /<native-session-liveness-pill/);
  assert.equal(litBinding(headerTemplate, '.sessionState='), 'running');
  assert.deepEqual(litBinding(headerTemplate, '.summary='), summary);
  assert.equal(litBinding(headerTemplate, '.active='), true);

  const pillMarkup = litText(
    renderSessionLivenessPill(
      deriveNativeSessionLivenessFromSummary({
        state: 'running',
        summary,
        nowMs: baseMs + 4 * 60_000,
      }),
    ),
  );
  assert.match(pillMarkup, /data-testid="native-session-liveness"/);
  assert.match(pillMarkup, /data-tone=tool/);
  assert.match(pillMarkup, /Running bash · 4m ago/);
  assert.match(pillMarkup, /title=Running bash · last event: tool\.started \(bash\) 4m ago/);
});
