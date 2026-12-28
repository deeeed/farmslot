import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveNativeSessionLivenessFromSummary,
  type NativeSessionInfo,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import '../../testing/page-globals.js';

import { litBinding, litBindings, litText } from '../../testing/lit-text.js';
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';

import { renderNativeReadStatus } from './native-read-status-view.js';
import { formatShortCwd } from './native-session-cwd-chip.js';
import {
  isCopilotNativeSession,
  isNativeSessionHostUpdatePending,
  NATIVE_HOST_UPDATE_PENDING_NOTICE,
  renderNativeSessionHeader,
} from './native-session-header.js';
import { renderSessionLivenessPill } from './native-session-liveness-ui.js';
import { headerSessionSwitcher, isLiveNativeSessionState } from './native-session-switcher.js';
import {
  renderActiveSubagentsStripContent,
  renderSubagentsPopoverContent,
} from './native-subagents-ui.js';
import type { NativeWorkerViewTarget } from './native-worker-target.js';

test('a superseded history read shows Refreshing history rather than a source error', () => {
  const context = {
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
    refresh() {},
    toggleWorkspace() {},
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
  assert.match(output, /Chat access denied/);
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

test('standalone chat header has no session switcher or New session button and keeps the pin', () => {
  const copilot = makeNativeSession('sess-copilot', { state: 'running' });
  const closedSelected = makeNativeSession('sess-closed-selected', { state: 'closed' });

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
    isCopilotNativeSession(closedSelected, {
      sessionId: 'sess-copilot',
      executionNodeId: 'local',
    }),
    false,
  );

  const template = renderNativeSessionHeader({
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
    refresh() {},
    toggleWorkspace() {},
  });

  const output = litText(template);
  // Switching/starting sessions lives in the Sessions screen, Quick Actions and Co-Pilot.
  assert.doesNotMatch(output, /native-session-select/);
  assert.doesNotMatch(output, /<sleek-select/);
  assert.doesNotMatch(output, /data-testid="native-new"/);
  assert.doesNotMatch(output, /New session/);
  // Standalone native session header renders workspace-pin with its target and default label.
  assert.match(output, /<workspace-pin[\s\S]*data-testid="native-session-pin"/);
  assert.equal(litBinding(template, '.nativeSessionId='), 'sess-closed-selected');
  assert.equal(litBinding(template, '.executionNodeId='), 'local');
  assert.equal(litBinding(template, '.label='), 'claude · farmslot');
});

test('native-only shell keeps the session switcher and New session in the header', () => {
  const active = makeNativeSession('sess-active', { state: 'idle' });
  const remote = makeNativeSession('sess-remote', { executionNodeId: 'node-b', state: 'running' });
  const closed = makeNativeSession('sess-closed', { state: 'closed' });
  const selections: Array<[string, string | undefined]> = [];
  const template = renderNativeSessionHeader({
    sessionSwitcher: {
      sessions: [active, remote, closed],
      select: (id, node) => selections.push([id, node]),
    },
    selectedId: 'sess-active',
    selectedNodeId: 'local',
    session: active,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
  });
  const output = litText(template);
  assert.match(output, /data-testid="native-session-select"/);
  assert.match(output, /data-testid="native-new"/);
  assert.match(output, /value=\["node-b","sess-remote"\]\s+data-filter=active/);
  assert.match(output, /value=sess-closed\s+data-filter=closed/);
  assert.deepEqual(litBinding(template, '.filterPills='), [
    { id: 'active', label: 'Active', count: 2 },
    { id: 'all', label: 'All', count: 3 },
  ]);
  const change = litBindings(template, '@change=')[0];
  assert(typeof change === 'function');
  const event = new Event('change');
  Object.defineProperty(event, 'target', { value: { value: '["node-b","sess-remote"]' } });
  change(event);
  assert.deepEqual(selections[0], ['sess-remote', 'node-b']);
});

test('workspace-pin labels Co-Pilot cleanly and omits pin control for worker-managed sessions', () => {
  const session = makeNativeSession('sess-cp', { runner: 'claude', cwd: '/dev/farmslot' });
  const copilotTemplate = renderNativeSessionHeader({
    fixedTarget: true,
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
    refresh() {},
    toggleWorkspace() {},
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
  });
  assert.doesNotMatch(litText(workerTemplate), /<workspace-pin/);

  // Native-only accounts without a farm sidebar hide workspace-pin.
  const nativeOnlyTemplate = renderNativeSessionHeader({
    pinAllowed: false,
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
    refresh() {},
    toggleWorkspace() {},
  });
  assert.doesNotMatch(litText(nativeOnlyTemplate), /<workspace-pin/);
});

test('header renders context fill pill only when real context metrics are available', () => {
  const session = makeNativeSession('sess-ctx', { runner: 'claude', model: 'sonnet' });
  const withoutMetrics = litText(
    renderNativeSessionHeader({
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
      refresh() {},
      toggleWorkspace() {},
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
      refresh() {},
      toggleWorkspace() {},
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
    refresh() {},
    toggleWorkspace() {},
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

function makeWorkerTarget(session: NativeSessionInfo, label = 'Bugfix'): NativeWorkerViewTarget {
  return {
    runId: 'run-compact-1',
    contextId: 'ctx-compact-1',
    label,
    readOnly: false,
    binding: {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      ownerPrincipalId: session.ownerPrincipalId,
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      generation: session.generation,
      acceptedAt: '2026-12-07T00:00:00Z',
    },
  };
}

test('compact embedded worker header collapses into a single toolbar with inline working status, full output button, and details popover', () => {
  const runningSession = makeNativeSession('sess-worker-compact', {
    runner: 'pi',
    model: 'deepseek-v4',
    state: 'running',
  });
  let loadOmittedCalls = 0;
  const compactRunning = renderNativeSessionHeader({
    compact: true,
    worker: makeWorkerTarget(runningSession),
    selectedId: runningSession.id,
    selectedNodeId: runningSession.executionNodeId,
    session: runningSession,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    work: { since: 1000, tool: 'Run yarn test' },
    omissionNotice: 'A long message is cut short here.',
    onLoadOmitted: () => {
      loadOmittedCalls += 1;
    },
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
  });

  const runningText = litText(compactRunning);
  assert.match(runningText, /data-testid="native-compact-worker-bar"/);
  assert.match(runningText, /data-testid="native-worker-label"/);
  assert.match(runningText, /Bugfix/);
  assert.match(runningText, /<native-read-status class="inline-status"/);
  assert.match(runningText, /data-testid="native-load-omitted"/);
  assert.match(runningText, /Load full output/);
  assert.match(runningText, /Task controls/);
  assert.match(runningText, /data-testid="native-workspace-toggle"/);
  assert.doesNotMatch(runningText, /drawer-shortcut-kbd/);

  const omittedClick = litBinding(compactRunning, '@click=');
  assert.equal(typeof omittedClick, 'function');
  (omittedClick as () => void)();
  assert.equal(loadOmittedCalls, 1);

  // Idle healthy compact worker omits inline native-read-status to avoid redundant status chrome.
  const idleSession = makeNativeSession('sess-worker-idle', { state: 'idle' });
  const compactIdle = litText(
    renderNativeSessionHeader({
      compact: true,
      worker: makeWorkerTarget(idleSession),
      selectedId: idleSession.id,
      selectedNodeId: idleSession.executionNodeId,
      session: idleSession,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      toggleFullscreen() {},
      refresh() {},
      toggleWorkspace() {},
    }),
  );
  assert.match(compactIdle, /data-testid="native-compact-worker-bar"/);
  assert.doesNotMatch(compactIdle, /<native-read-status/);
  assert.doesNotMatch(compactIdle, /data-testid="native-load-omitted"/);

  // Non-compact header renders Load full output inline inside .bar when omissions exist.
  const fullHeader = litText(
    renderNativeSessionHeader({
      selectedId: idleSession.id,
      selectedNodeId: idleSession.executionNodeId,
      session: idleSession,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      omissionNotice: 'A long message is cut short here.',
      onLoadOmitted() {},
      toggleFullscreen() {},
      refresh() {},
      toggleWorkspace() {},
    }),
  );
  assert.match(fullHeader, /data-testid="native-load-omitted"/);
  assert.match(fullHeader, /Load full output/);
});

test('renders live subagents pill, active strip, and popover details for running and completed subagents', () => {
  const runningSession = makeNativeSession('sess-sub', { state: 'running' });
  const nowMs = Date.parse('2026-12-07T00:01:00.000Z');
  const subagents = [
    {
      id: 'g1:s1',
      label: 'Image Generator',
      status: 'running' as const,
      startedAt: '2026-12-07T00:00:42.000Z',
      model: 'flash',
      description: 'Render monochrome brand mark.',
    },
    {
      id: 'g1:s2',
      label: 'Codebase Researcher',
      status: 'running' as const,
      startedAt: '2026-12-07T00:00:18.000Z',
    },
    {
      id: 'g1:s3',
      label: 'Audit Runner',
      status: 'completed' as const,
      elapsedMs: 72_000,
      tokens: 14_000,
      costUsd: 0.03,
    },
  ];
  const headerRunning = litText(
    renderNativeSessionHeader({
      selectedId: runningSession.id,
      selectedNodeId: runningSession.executionNodeId,
      session: runningSession,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      sessionAnalytics: {
        hasData: true,
        turnsWithUsage: 1,
        totalTurns: 1,
        totalUserMessages: 1,
        totalAssistantMessages: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        compactionCount: 0,
        compactionTokensReclaimed: 0,
        totalTokensReclaimed: 0,
        costSource: 'unavailable',
        activeSubagentCount: 2,
        subagentCount: 3,
        subagents,
        hasSubagentUsage: true,
      },
      subagentsPopoverOpen: false,
      onToggleSubagentsPopover() {},
      toggleFullscreen() {},
      refresh() {},
      toggleWorkspace() {},
    }),
  );
  assert.match(headerRunning, /data-testid="native-subagents-pill"/);
  assert.match(headerRunning, /data-state=running/);
  assert.match(headerRunning, /2 subagents running/);

  const stripText = litText(
    renderActiveSubagentsStripContent({
      running: subagents.slice(0, 2),
      nowMs,
      onInspect() {},
    }),
  );
  assert.match(stripText, /data-testid="native-active-subagents-strip"/);
  assert.match(stripText, /Image Generator/);
  assert.match(stripText, /18s/);
  assert.match(stripText, /Codebase Researcher/);
  assert.match(stripText, /42s/);

  const popoverText = litText(
    renderSubagentsPopoverContent({
      subagents,
      sessionState: 'running',
      nowMs,
      onClose() {},
    }),
  );
  assert.match(popoverText, /data-testid="native-subagents-popover"/);
  assert.match(popoverText, /Subagents \(3\)/);
  assert.match(popoverText, /Running · 18s/);
  assert.match(popoverText, /Done · 1m 12s/);
  assert.match(popoverText, /flash/);
  assert.match(popoverText, /Render monochrome brand mark\./);
  assert.match(popoverText, /14k tok/);
  assert.match(popoverText, /\$0\.03/);

  // An idle session with an orphaned running subagent never pulses or renders an active strip.
  const idleSession = makeNativeSession('sess-idle-orphan', { state: 'idle' });
  const orphanedRunning = [subagents[0]!];
  const headerIdle = litText(
    renderNativeSessionHeader({
      selectedId: idleSession.id,
      selectedNodeId: idleSession.executionNodeId,
      session: idleSession,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace: false,
      workspaceAllowed: true,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      sessionAnalytics: {
        hasData: true,
        turnsWithUsage: 1,
        totalTurns: 1,
        totalUserMessages: 1,
        totalAssistantMessages: 1,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        compactionCount: 0,
        compactionTokensReclaimed: 0,
        totalTokensReclaimed: 0,
        costSource: 'unavailable',
        activeSubagentCount: 0,
        subagentCount: 1,
        subagents: orphanedRunning,
        hasSubagentUsage: false,
      },
      subagentsPopoverOpen: false,
      onToggleSubagentsPopover() {},
      toggleFullscreen() {},
      refresh() {},
      toggleWorkspace() {},
    }),
  );
  assert.match(headerIdle, /data-state=idle/);
  assert.match(headerIdle, /1 subagent/);
  assert.doesNotMatch(headerIdle, /running/);

  // Explicit async running subagents stay active even on an idle parent session and render
  // model, currentActivity, elapsed, and overflow (+N more running).
  const asyncSubagents = [
    {
      id: 'g1:bg-1',
      label: 'Cross-Runner Subagent Tracking',
      agentType: 'self',
      status: 'running' as const,
      startedAt: '2026-12-07T00:00:10.000Z',
      model: 'gemini-4-neon-high',
      modelInherited: true,
      currentActivity: 'Reading file',
      async: true,
    },
    {
      id: 'g1:bg-2',
      label: 'Test Runner',
      agentType: 'research',
      status: 'running' as const,
      startedAt: '2026-12-07T00:00:40.000Z',
      model: 'gemini-4-neon-high',
      currentActivity: 'Generating',
      async: true,
    },
  ];
  const asyncStripText = litText(
    renderActiveSubagentsStripContent({
      running: asyncSubagents,
      nowMs,
      onInspect() {},
    }),
  );
  assert.match(asyncStripText, /self: Cross-Runner Subagent Tracking/);
  assert.match(asyncStripText, /gemini-4-neon-high/);
  assert.match(asyncStripText, /Reading file/);
  assert.match(asyncStripText, /50s/);
  assert.match(asyncStripText, /research: Test Runner/);
  assert.match(asyncStripText, /Generating/);

  const asyncPopoverText = litText(
    renderSubagentsPopoverContent({
      subagents: asyncSubagents,
      sessionState: 'idle',
      nowMs,
      onClose() {},
    }),
  );
  assert.match(asyncPopoverText, /2 running/);
  assert.match(asyncPopoverText, /gemini-4-neon-high \(inherited\)/);
  assert.match(asyncPopoverText, /Reading file · 50s/);
});

test('renders inline session rename button, edit input, and validation error in standalone header', () => {
  const unnamed = makeNativeSession('sess-rename', { state: 'idle' });
  const baseCtx = {
    selectedId: unnamed.id,
    selectedNodeId: unnamed.executionNodeId,
    session: unnamed,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: true,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    canRename: true,
    onStartRename() {},
    onRenameInput() {},
    onSaveRename() {},
    onCancelRename() {},
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
  };

  const idleUnnamed = litText(renderNativeSessionHeader({ ...baseCtx, renameOpen: false }));
  assert.match(idleUnnamed, /data-testid="native-session-rename-btn"/);
  assert.match(idleUnnamed, /Name session/);

  const idleNamed = litText(
    renderNativeSessionHeader({
      ...baseCtx,
      session: { ...unnamed, name: 'release-qa' },
      renameOpen: false,
    }),
  );
  assert.match(idleNamed, /release-qa/);

  const editing = litText(
    renderNativeSessionHeader({
      ...baseCtx,
      renameOpen: true,
      renameDraft: 'sparks',
      renameError: 'Session name "sparks" is already in use',
    }),
  );
  assert.match(editing, /data-testid="native-session-rename-input"/);
  assert.match(editing, /data-testid="native-session-rename-save"/);
  assert.match(editing, /data-testid="native-session-rename-error"/);
  assert.match(editing, /already in use/);
});

test('native session header renders a subtle notice when hostUpdatePending is set and omits it otherwise', () => {
  const base = {
    selectedId: 'session-1',
    selectedNodeId: 'node-a',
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
  };

  const withoutNotice = litText(renderNativeSessionHeader({ ...base, hostUpdatePending: false }));
  assert.doesNotMatch(withoutNotice, /native-host-update-pending/);
  assert.doesNotMatch(withoutNotice, new RegExp(NATIVE_HOST_UPDATE_PENDING_NOTICE));

  const withNotice = litText(renderNativeSessionHeader({ ...base, hostUpdatePending: true }));
  assert.match(withNotice, /data-testid="native-host-update-pending"/);
  assert.match(withNotice, new RegExp(NATIVE_HOST_UPDATE_PENDING_NOTICE));

  const worker = makeWorkerTarget(
    makeNativeSession('session-1', { executionNodeId: 'node-a', state: 'running' }),
    'Reviewer',
  );
  const compactWithNotice = litText(
    renderNativeSessionHeader({ ...base, compact: true, worker, hostUpdatePending: true }),
  );
  assert.match(compactWithNotice, /data-testid="native-host-update-pending"/);
  assert.match(compactWithNotice, new RegExp(NATIVE_HOST_UPDATE_PENDING_NOTICE));

  assert.equal(
    isNativeSessionHostUpdatePending({
      state: 'running',
      executionNodeId: 'node-a',
      hostUpdatePending: true,
    }),
    true,
  );
  assert.equal(
    isNativeSessionHostUpdatePending({ state: 'running', executionNodeId: 'node-a' }, [
      { executionNodeId: 'node-a', hostUpdatePending: true },
    ]),
    true,
  );
  assert.equal(
    isNativeSessionHostUpdatePending({ state: 'running', executionNodeId: 'node-b' }, [
      { executionNodeId: 'node-a', hostUpdatePending: true },
    ]),
    false,
  );
  assert.equal(
    isNativeSessionHostUpdatePending({
      state: 'closed',
      executionNodeId: 'node-a',
      hostUpdatePending: true,
    }),
    false,
  );
  assert.equal(
    isNativeSessionHostUpdatePending({
      state: 'idle',
      processStopped: true,
      executionNodeId: 'node-a',
      hostUpdatePending: true,
    }),
    false,
  );
});

test('header surfaces a clickable shortened cwd chip with full path title and Copied feedback', () => {
  assert.equal(formatShortCwd('/Users/alex/dev/farmslot'), '~/dev/farmslot');
  assert.equal(formatShortCwd('/Users/alex', '/Users/alex'), '~');
  assert.equal(
    formatShortCwd('/Users/alex/dev/org/worktrees/my-repo', '/Users/alex'),
    '~/…/worktrees/my-repo',
  );
  assert.equal(formatShortCwd('/srv/farm/team/apps/web'), '…/apps/web');

  let copied = 0;
  const session = makeNativeSession('sess-cwd', {
    cwd: '/Users/alex/dev/farmslot',
    state: 'idle',
  });
  const baseCtx = {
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
    cwdHomeDirectory: '/Users/alex',
    onCopyCwd: () => {
      copied += 1;
    },
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
  };

  const idleTpl = renderNativeSessionHeader({ ...baseCtx, cwdCopied: false });
  const idleText = litText(idleTpl);
  assert.match(idleText, /data-testid=native-session-cwd-chip/);
  assert.match(idleText, /title=\/Users\/alex\/dev\/farmslot/);
  assert.match(idleText, /~\/dev\/farmslot/);
  assert.doesNotMatch(idleText, /native-session-cwd-copied/);
  // The Workspace key hint: Cmd+D on a Mac, the Ctrl+Shift+D chord elsewhere.
  assert.match(idleText, APPLE_PLATFORM ? /⌘D/ : /Ctrl\+Shift\+D/);

  const copiedText = litText(renderNativeSessionHeader({ ...baseCtx, cwdCopied: true }));
  assert.match(copiedText, /data-testid="native-session-cwd-copied"/);
  assert.match(copiedText, /Copied/);
  assert.equal(copied, 0);
});

test('only the native-only shell gets the session switcher', () => {
  const selected: string[][] = [];
  const host = (overrides: {
    hasFarmWorkspaceAccess?: boolean;
    worker?: object;
    fixedTarget?: boolean;
  }) => ({
    hasFarmWorkspaceAccess: false,
    sessions: [],
    selectRouted: (id: string, node?: string) => selected.push([id, node ?? '']),
    ...overrides,
  });
  const switcher = headerSessionSwitcher(host({}));
  switcher?.select('s1', 'node-b');
  switcher?.select('');
  assert.deepEqual(selected, [
    ['s1', 'node-b'],
    ['', 'local'],
  ]);
  assert.equal(headerSessionSwitcher(host({ hasFarmWorkspaceAccess: true })), undefined);
  assert.equal(headerSessionSwitcher(host({ worker: {} })), undefined);
  assert.equal(headerSessionSwitcher(host({ fixedTarget: true })), undefined);
});

test('header shows the execution node badge apart from the CWD chip and follows session switches', () => {
  const header = (session: NativeSessionInfo, compact = false) =>
    litText(
      renderNativeSessionHeader({
        compact,
        worker: compact ? makeWorkerTarget(session) : undefined,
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
        refresh() {},
        toggleWorkspace() {},
      }),
    );
  const nodeBadge = (text: string) =>
    /data-testid="native-session-node-badge"[\s\S]*?node<\/span>([^<]*)<\/span/.exec(text)?.[1];

  const macwork = header(makeNativeSession('sess-a', { executionNodeId: 'macwork' }));
  assert.equal(nodeBadge(macwork), 'macwork');
  assert.match(
    macwork,
    /bar-group--identity[\s\S]*native-session-node-badge[\s\S]*bar-group--actions/,
  );
  assert.ok(
    macwork.indexOf('native-session-node-badge') < macwork.indexOf('native-session-cwd-chip'),
  );
  assert.equal(
    nodeBadge(header(makeNativeSession('sess-b', { executionNodeId: 'biggy' }))),
    'biggy',
  );
  assert.equal(
    nodeBadge(header(makeNativeSession('sess-w', { executionNodeId: 'mini' }), true)),
    'mini',
  );
});

test('Interface & Toolbar choices hide optional header controls but keep an open Workspace closable', () => {
  const session = makeNativeSession('sess-density', { runner: 'claude', model: 'sonnet' });
  const metrics = buildContextFillMetrics({
    usedTokens: 150_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const render = (
    toolbar: Parameters<typeof renderNativeSessionHeader>[0]['toolbar'],
    workspace = false,
    externalWorkspace = false,
  ) =>
    renderNativeSessionHeader({
      selectedId: session.id,
      selectedNodeId: session.executionNodeId,
      session,
      connected: true,
      caughtUp: true,
      busy: false,
      workspace,
      workspaceAllowed: true,
      externalWorkspace,
      taskHistory: false,
      fullscreen: false,
      requestCount: 0,
      toggleFullscreen() {},
      refresh() {},
      toggleWorkspace() {},
      contextFill: metrics,
      contextPopoverOpen: false,
      onToggleContextPopover() {},
      toolbar,
    });
  const all = {
    workspace: true,
    contextMeter: true,
    linkedWork: true,
    livePlan: true,
    skills: true,
  };
  const none = {
    workspace: false,
    contextMeter: false,
    linkedWork: false,
    livePlan: false,
    skills: false,
  };

  const direct = litText(render(all));
  assert.match(direct, /data-testid="native-workspace-toggle"/);
  assert.match(direct, /data-testid="native-context-meter-toggle"/);
  assert.match(direct, /data-testid="native-linked-work-bar"/);

  const minimalTemplate = render(none);
  const minimal = litText(minimalTemplate);
  assert.doesNotMatch(minimal, /data-testid="native-workspace-toggle"/);
  assert.doesNotMatch(minimal, /data-testid="native-context-meter-toggle"/);
  assert.doesNotMatch(minimal, /data-testid="native-linked-work-bar"/);
  assert.deepEqual(litBinding(minimalTemplate, '.toolbar='), none, 'chips get Live Plan / Skills');

  assert.match(litText(render(none, true)), /data-testid="native-workspace-toggle"/);
  assert.doesNotMatch(
    litText(render(all, false, true)),
    /data-testid="native-workspace-toggle"/,
    'a chat inside an IDE has no Files of its own',
  );
});
