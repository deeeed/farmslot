import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  Run,
  RunStatus,
  SlotStatus,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  decodeNativePaneUrlEntry,
  encodeNativePaneKey,
  encodeNativePaneUrlEntry,
  encodeWorkerRouteParam,
  encodeWorkerTerminalRef,
  ensureLayoutFitsPanes,
  filterSlotsByGlobalFilters,
  filterStandaloneNativeSessions,
  isActiveRunTerminalSlot,
  isCopilotSessionActive,
  isFarmslotWatchEntry,
  isFarmslotWorker,
  isLiveNativeSession,
  isNativeSessionPaneRef,
  isSessionsRoute,
  isSessionTransportFilter,
  isWorkerPaneFilter,
  layoutCapacity,
  meaningfulPaneTitle,
  NATIVE_PANES_FIELD,
  nativeSessionHref,
  type NativeSessionPaneRef,
  nativeSessionSearchText,
  nativeSessionTitle,
  parseNativeSessionPanes,
  parseWatchItems,
  parseWorkerRefs,
  parseWorkerRouteParam,
  partitionStandaloneNativeSessions,
  reconcileNativePanesFromUrl,
  reconcileTerminalWatchlist,
  removeNativeSessionPane,
  resolveLocalGatewayMachine,
  resolveNativePaneHeaderInfo,
  sameNativeSessionPane,
  selectActiveRunSlotIds,
  selectPinnedNativeSessionPanes,
  selectPinnedSlotIds,
  selectWatchlistTerminalRefs,
  selectWorkspaceRuns,
  sessionsEmptyMessage,
  shouldRenderWorkerTerminal,
  SHOW_CLOSED_NATIVE_FIELD,
  slotHasActiveRunTerminal,
  tmuxRefTitle,
  toggleNativeSessionPane,
  watchEntryDescription,
  workerDescription,
} from './split-view-model.js';

function makeSlot(slot: string, overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot,
    machine: 'macwork',
    platform: 'ios',
    project: 'metamask-mobile-farm',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'OK', fixtures: 'OK' },
    branch: 'main',
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    phase: null,
    warm: false,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: 'claude',
    model: 'sonnet',
    deviceName: 'mm-1',
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

function makeRun(
  id: string,
  overrides: Partial<Run> & { status?: RunStatus; slotId?: string | null } = {},
): Run {
  return {
    id,
    project: 'metamask-mobile-farm',
    slotId: 'macwork-mm-3',
    status: 'monitoring',
    flowType: 'dev',
    mode: 'dispatch',
    lane: 'primary',
    ticketOrPr: 'TAT-1',
    branch: 'feature/x',
    createdAt: '2026-06-24T12:00:00.000Z',
    updatedAt: '2026-06-24T12:00:00.000Z',
    steps: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'sonnet' },
    ...overrides,
  } as Run;
}

const ref = { nodeId: 'node-a', session: 'work', target: '%3', window: '2', pane: '1' };

test('worker terminal keeps its mount during a stale refresh on the same connection', () => {
  const stale = {
    ready: false,
    status: 'stale',
    targetPresent: true,
  } as const;

  assert.equal(shouldRenderWorkerTerminal({ ...stale, mountedOnCurrentConnection: true }), true);
  assert.equal(shouldRenderWorkerTerminal({ ...stale, mountedOnCurrentConnection: false }), false);

  const ready = {
    ready: true,
    status: 'ready',
    mountedOnCurrentConnection: true,
  } as const;
  assert.equal(shouldRenderWorkerTerminal({ ...ready, targetPresent: true }), true);
  assert.equal(shouldRenderWorkerTerminal({ ...ready, targetPresent: false }), false);
  assert.equal(
    shouldRenderWorkerTerminal({
      ...ready,
      targetPresent: true,
      mountedOnCurrentConnection: false,
    }),
    true,
  );
  assert.equal(
    shouldRenderWorkerTerminal({
      ...stale,
      targetPresent: false,
      mountedOnCurrentConnection: true,
    }),
    false,
  );

  for (const status of ['loading', 'error', 'unsupported'] as const) {
    assert.equal(
      shouldRenderWorkerTerminal({ ...stale, status, mountedOnCurrentConnection: true }),
      false,
    );
  }
});

test('a linked alias cannot replace a watched session that shares its pane', () => {
  const worker: TmuxWorkerSummary = {
    ref,
    status: { label: 'running', source: 'tmux', confidence: 'medium' },
  };
  const alias = { ...worker, ref: { ...ref, session: 'alias' } };
  const item = { id: 'legacy-node-a:%3', ref, nodeId: ref.nodeId, target: ref.target, pinnedAt: 1 };
  assert.equal(reconcileTerminalWatchlist([item], [worker, alias])[0]?.worker, worker);
  const [missing] = reconcileTerminalWatchlist([item], [alias]);
  assert.equal(missing?.worker, undefined);
  assert.equal(missing?.ref.session, 'work');
});

test('the Watchlist opens one current session per pane before applying its cap', () => {
  const alias = { ...ref, session: 'linked' };
  const other = ['%4', '%5', '%6', '%7'].map((target) => ({ ...ref, target }));
  const pins = [ref, alias, ...other].map((ref) => ({
    id: encodeWorkerTerminalRef(ref),
    ref,
    nodeId: ref.nodeId,
    target: ref.target,
    pinnedAt: 1,
  }));
  const entries = reconcileTerminalWatchlist(pins, []);
  assert.deepEqual(
    selectWatchlistTerminalRefs(entries, (candidate) => candidate !== ref),
    [alias, ...other.slice(0, 3)],
  );
});

test('a worker window rename keeps the same terminal target', () => {
  const target = encodeWorkerTerminalRef({ ...ref, windowName: 'old name' });
  assert.equal(encodeWorkerTerminalRef({ ...ref, windowName: 'new name' }), target);
  assert.notEqual(encodeWorkerTerminalRef({ ...ref, target: '%4' }), target);
});

test('split view model parses persisted worker refs and watch items defensively', () => {
  assert.deepEqual(parseWorkerRefs(null), []);
  assert.deepEqual(parseWorkerRefs(JSON.stringify([{ ...ref }, { nodeId: 'bad' }])), [ref]);
  assert.deepEqual(parseWorkerRouteParam(encodeWorkerRouteParam(ref)), ref);
  assert.equal(parseWorkerRouteParam('{bad-json'), null);

  const item = { id: 'watch-1', nodeId: 'node-a', target: '%3', ref, title: 'api', cwd: '/repo' };
  assert.deepEqual(parseWatchItems(JSON.stringify([item, { id: 'bad' }])), [item]);
});

test('split view model labels panes without repeating low-signal titles', () => {
  assert.equal(tmuxRefTitle(ref), 'work · 2:1');
  assert.equal(
    meaningfulPaneTitle('repo', { cwd: '/Users/me/repo', nodeId: 'node-a', session: 'work' }),
    null,
  );
  assert.equal(
    meaningfulPaneTitle('API server', { cwd: '/repo', nodeId: 'node-a', session: 'work' }),
    'API server',
  );

  const worker = {
    ref,
    title: 'API server',
    cwd: '/repo',
    branch: 'feature/x',
    command: 'yarn dev',
    status: { label: 'running' },
  } as TmuxWorkerSummary;
  assert.equal(
    workerDescription(worker),
    'API server · running · feature/x · /repo · cmd:yarn dev · node-a %3',
  );
});

test('split view model classifies filters and Farmslot-linked workers', () => {
  assert.equal(isWorkerPaneFilter('adhoc'), true);
  assert.equal(isWorkerPaneFilter('all'), true);
  assert.equal(isWorkerPaneFilter('farmslot'), true);
  assert.equal(isWorkerPaneFilter('other'), false);

  const linked = { ref, linkedSlotId: 'slot-1', status: { label: 'running' } } as TmuxWorkerSummary;
  const adhoc = { ref, status: { label: 'running' } } as TmuxWorkerSummary;
  assert.equal(isFarmslotWorker(linked), true);
  assert.equal(isFarmslotWorker(adhoc), false);

  const entry = {
    id: 'watch-1',
    ref,
    live: false,
    item: {
      id: 'watch-1',
      ref,
      pinnedAt: 1,
      ...ref,
      title: 'api',
      statusLabel: 'stale',
      linkedRunId: 'run-1',
    },
  } as TmuxWorkerWatchEntry;
  assert.equal(isFarmslotWatchEntry(entry), true);
  assert.match(watchEntryDescription(entry), /stale · api/);
});

test('selectActiveRunSlotIds ignores stale manual task files without live workers', () => {
  const slots = [
    makeSlot('macwork-mm-1', {
      lifecycle: 'manual',
      agent: 'idle',
      taskFile: 'feat/tat-3215-0621-203724',
      project: 'metamask-mobile-farm',
    }),
    makeSlot('macwork-core-6', {
      lifecycle: 'manual',
      agent: 'no-tmux',
      taskFile: 'fix/9082-0611-100218',
      project: 'metamask-core-farm',
      platform: 'cli',
    }),
    makeSlot('macwork-mm-3', {
      lifecycle: 'busy',
      phase: 'working',
      agent: 'idle',
      taskFile: 'feat/tat-3393-0624-173830',
      currentRunId: 'run-mm-3',
      deviceName: 'mm-3',
    }),
    makeSlot('macwork-mme-1', {
      project: 'metamask-extension-farm',
      platform: 'chrome-extension',
      lifecycle: 'busy',
      phase: 'working',
      agent: 'idle',
      currentRunId: 'run-mme-1',
      deviceName: 'mme-1',
    }),
    makeSlot('macwork-mme-2', {
      project: 'metamask-extension-farm',
      platform: 'chrome-extension',
      lifecycle: 'busy',
      phase: 'working',
      agent: 'idle',
      currentRunId: 'run-mme-2',
      deviceName: 'mme-2',
    }),
  ];
  const runs = [
    makeRun('run-mm-3', {
      slotId: 'macwork-mm-3',
      status: 'reviewing',
      ticketOrPr: 'TAT-3393',
      updatedAt: '2026-06-24T18:00:00.000Z',
    }),
    makeRun('run-mme-1', {
      slotId: 'macwork-mme-1',
      project: 'metamask-extension-farm',
      status: 'reviewing',
      ticketOrPr: 'TAT-3394',
      updatedAt: '2026-06-24T17:00:00.000Z',
    }),
    makeRun('run-mme-2', {
      slotId: 'macwork-mme-2',
      project: 'metamask-extension-farm',
      status: 'reviewing',
      ticketOrPr: 'TAT-3407',
      updatedAt: '2026-06-24T19:00:00.000Z',
    }),
  ];
  const filters = {
    projects: ['metamask-mobile-farm', 'metamask-extension-farm', 'metamask-core-farm'],
    machines: ['macwork'],
  };

  assert.deepEqual(selectActiveRunSlotIds(slots, runs, filters), [
    'macwork-mme-2',
    'macwork-mm-3',
    'macwork-mme-1',
  ]);
});

test('selectActiveRunSlotIds keeps active manual slots only when the worker is live', () => {
  const manualWorking = makeSlot('macwork-mm-9', {
    lifecycle: 'manual',
    agent: 'working',
    taskFile: 'adhoc/task',
  });
  const manualIdle = makeSlot('macwork-mm-8', {
    lifecycle: 'manual',
    agent: 'idle',
    taskFile: 'adhoc/old',
  });

  assert.equal(isActiveRunTerminalSlot(manualWorking, []), true);
  assert.equal(isActiveRunTerminalSlot(manualIdle, []), false);
});

test('selectActiveRunSlotIds includes monitoring and completing runs and sorts monitoring first', () => {
  const slots = [
    makeSlot('macwork-mm-4', {
      lifecycle: 'busy',
      phase: 'working',
      currentRunId: 'run-mm-4',
    }),
    makeSlot('macwork-mm-5', {
      lifecycle: 'busy',
      phase: 'working',
      currentRunId: 'run-mm-5',
    }),
  ];
  const runs = [
    makeRun('run-mm-4', {
      slotId: 'macwork-mm-4',
      status: 'completing',
      updatedAt: '2026-06-24T20:00:00.000Z',
    }),
    makeRun('run-mm-5', {
      slotId: 'macwork-mm-5',
      status: 'monitoring',
      updatedAt: '2026-06-24T12:00:00.000Z',
    }),
  ];

  assert.deepEqual(selectActiveRunSlotIds(slots, runs, { projects: [], machines: [] }), [
    'macwork-mm-5',
    'macwork-mm-4',
  ]);
});

test('slotHasActiveRunTerminal falls back to fleet phase when run list lags', () => {
  const slot = makeSlot('macwork-mm-3', {
    lifecycle: 'busy',
    phase: 'working',
    currentRunId: 'run-mm-3',
  });

  assert.equal(slotHasActiveRunTerminal(slot, new Map()), true);
  assert.equal(isActiveRunTerminalSlot(slot, [], new Map()), true);
});

test('selectActiveRunSlotIds includes held blocked runs and respects global filters', () => {
  const slots = [
    makeSlot('macwork-mm-2', {
      lifecycle: 'held',
      phase: 'pr-watch',
      currentRunId: 'run-mm-2',
      taskFile: 'feat/tat-3398-0623-201431',
    }),
    makeSlot('mini-mm-1', {
      machine: 'mini',
      lifecycle: 'busy',
      phase: 'working',
      currentRunId: 'run-mini',
    }),
  ];
  const runs = [
    makeRun('run-mm-2', { slotId: 'macwork-mm-2', status: 'blocked', ticketOrPr: 'TAT-3398' }),
    makeRun('run-mini', {
      slotId: 'mini-mm-1',
      status: 'monitoring',
      project: 'metamask-mobile-farm',
    }),
  ];

  assert.deepEqual(selectActiveRunSlotIds(slots, runs, { projects: [], machines: ['macwork'] }), [
    'macwork-mm-2',
  ]);
  assert.deepEqual(
    filterSlotsByGlobalFilters(slots, {
      projects: ['metamask-mobile-farm'],
      machines: ['macwork'],
    }).map((slot) => slot.slot),
    ['macwork-mm-2'],
  );
});

test('selectActiveRunSlotIds resolves active runs from agentContexts when currentRunId is null', () => {
  const slots = [
    makeSlot('macwork-core-2', {
      lifecycle: 'ready',
      agent: 'idle',
      currentRunId: null,
      platform: 'cli',
      project: 'metamask-core-farm',
      agentContexts: [
        {
          id: 'primary',
          role: 'primary',
          label: 'Primary',
          status: 'blocked',
          runId: 'run-core-2',
          taskFile: 'temp/tasks/fix/9311/TASK.md',
          signalFile: 'temp/tasks/fix/9311/SIGNAL.json',
          runner: 'claude',
          model: 'opus',
          target: { session: 'core-2', window: 'zsh', pane: '1', target: 'core-2:zsh' },
          nudgeCount: 0,
        },
      ],
    }),
  ];
  const runs = [
    makeRun('run-core-2', {
      slotId: 'macwork-core-2',
      project: 'metamask-core-farm',
      status: 'blocked',
      updatedAt: '2026-06-30T12:19:07.998Z',
    }),
  ];

  assert.deepEqual(selectActiveRunSlotIds(slots, runs, { projects: [], machines: ['macwork'] }), [
    'macwork-core-2',
  ]);
});

test('selectActiveRunSlotIds follows the Runs active tab for failed runs', () => {
  const slots = [
    makeSlot('macwork-mm-7', { lifecycle: 'ready', currentRunId: 'run-held' }),
    makeSlot('macwork-mm-8', { lifecycle: 'ready', currentRunId: 'run-failed' }),
  ];
  const runs = [
    makeRun('run-held', {
      slotId: 'macwork-mm-7',
      status: 'failed',
      steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
      updatedAt: '2026-06-30T12:00:00.000Z',
    }),
    makeRun('run-failed', {
      slotId: 'macwork-mm-8',
      status: 'failed',
      updatedAt: '2026-06-30T12:00:00.000Z',
    }),
  ];

  assert.deepEqual(selectActiveRunSlotIds(slots, runs, { projects: [], machines: [] }), [
    'macwork-mm-7',
  ]);
});

test('selectPinnedSlotIds preserves pin order and respects global filters', () => {
  const slots = [
    makeSlot('macwork-mm-1'),
    makeSlot('macwork-mm-2'),
    makeSlot('mini-mm-1', { machine: 'mini' }),
  ];

  assert.deepEqual(
    selectPinnedSlotIds(slots, ['macwork-mm-2', 'mini-mm-1', 'macwork-mm-1'], {
      projects: [],
      machines: ['macwork'],
    }),
    ['macwork-mm-2', 'macwork-mm-1'],
  );
});

test('active terminal selection includes held worktrees and excludes cleaned worktrees', () => {
  const workspace = {
    workspaceId: 'ws',
    machine: 'macwork',
    executionNodeId: 'local',
    checkoutPath: '/review/source',
    taskPath: '/review/task',
    artifactPath: '/review/task/artifacts',
  };
  const reviewing = makeRun('reviewing', {
    slotId: null,
    flowType: 'review-pr',
    reviewWorkspace: workspace,
  });
  const held = makeRun('held', {
    slotId: null,
    flowType: 'review-pr',
    status: 'blocked',
    reviewWorkspace: workspace,
  });
  const cleaned = makeRun('cleaned', {
    slotId: null,
    flowType: 'review-pr',
    reviewWorkspace: { ...workspace, cleanedAt: '2026-09-16T00:00:00Z' },
  });
  const complete = makeRun('complete', {
    slotId: null,
    flowType: 'review-pr',
    status: 'done',
    reviewWorkspace: workspace,
  });
  assert.deepEqual(
    selectWorkspaceRuns([reviewing, held, cleaned, complete, makeRun('slot')], {
      projects: [],
      machines: [],
    }).map((run) => run.id),
    ['held', 'reviewing'],
  );
  assert.deepEqual(selectWorkspaceRuns([reviewing], { projects: ['other'], machines: [] }), []);
  assert.deepEqual(selectWorkspaceRuns([reviewing], { projects: [], machines: ['other'] }), []);
});

test('unified Sessions helpers filter standalone native sessions, deduplicate active Co-Pilot, and format links', () => {
  assert.equal(isSessionTransportFilter('all'), true);
  assert.equal(isSessionTransportFilter('native'), true);
  assert.equal(isSessionTransportFilter('tmux'), true);
  assert.equal(isSessionTransportFilter('other'), false);

  const copilotActive = {
    status: 'running',
    nativeSession: { sessionId: 'copilot-sess', executionNodeId: 'local' },
  } as Pick<CopilotRuntimeSession, 'status' | 'nativeSession'>;
  const copilotStoppedWithRetainedSession = {
    status: 'stopped',
    nativeSession: { sessionId: 'copilot-sess', executionNodeId: 'local' },
  } as Pick<CopilotRuntimeSession, 'status' | 'nativeSession'>;

  assert.equal(isCopilotSessionActive(copilotActive), true);
  assert.equal(isCopilotSessionActive({ status: 'starting' }), true);
  assert.equal(isCopilotSessionActive({ status: 'reconnecting' }), true);
  assert.equal(isCopilotSessionActive(copilotStoppedWithRetainedSession), false);
  assert.equal(isCopilotSessionActive({ status: 'failed' }), false);
  assert.equal(isCopilotSessionActive(null), false);

  const localGatewayMachine = resolveLocalGatewayMachine([
    makeSlot('mini-1', {
      machine: 'mini',
      health: { ssh: 'OK', device: 'sim:OK', devserver: 'OK', cdp: 'OK', fixtures: 'OK' },
    }),
    makeSlot('macwork-1', { machine: 'macwork' }),
  ]);
  assert.equal(localGatewayMachine, 'macwork');

  const makeNative = (id: string, overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo =>
    ({
      id,
      executionNodeId: 'local',
      runner: 'claude',
      model: 'opus',
      cwd: '/repo/farmslot',
      state: 'idle',
      ...overrides,
    }) as NativeSessionInfo;

  const sessions = [
    makeNative('older', { executionNodeId: 'mini', runner: 'codex', model: 'gpt-5' }),
    makeNative('copilot-sess', { executionNodeId: 'local' }),
    makeNative('worker-1', { workerManaged: true }),
    makeNative('newest', { executionNodeId: 'local', observedModel: 'claude-sonnet-4' }),
  ];

  const all = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: [] },
    copilotActive,
    localGatewayMachine,
  );
  assert.deepEqual(
    all.map((s) => s.id),
    ['newest', 'older'],
  );

  const miniOnly = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['mini'] },
    copilotActive,
    localGatewayMachine,
  );
  assert.deepEqual(
    miniOnly.map((s) => s.id),
    ['older'],
  );

  const gatewayHostOnly = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['macwork'] },
    copilotActive,
    localGatewayMachine,
  );
  assert.deepEqual(
    gatewayHostOnly.map((s) => s.id),
    ['newest'],
  );

  const whenCopilotStopped = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['macwork'] },
    copilotStoppedWithRetainedSession,
    localGatewayMachine,
  );
  assert.deepEqual(
    whenCopilotStopped.map((s) => s.id),
    ['newest', 'copilot-sess'],
  );

  assert.equal(nativeSessionTitle(all[0]!), 'claude · claude-sonnet-4');
  assert.equal(nativeSessionHref(all[1]!), '#native?sessionId=older&executionNodeId=mini');
  assert.match(nativeSessionSearchText(all[1]!), /farmslot chat native codex gpt-5 mini idle/);
  assert.equal(sessionsEmptyMessage('native'), 'No Farmslot Chat sessions match these filters.');
  assert.equal(sessionsEmptyMessage('tmux'), 'No tmux sessions match these filters.');
  assert.equal(
    sessionsEmptyMessage('all'),
    'No Farmslot Chat or tmux sessions match these filters.',
  );

  // Closed and failed standalone native sessions are hidden by default and opt-in via includeClosed.
  assert.equal(isLiveNativeSession({ state: 'running' }), true);
  assert.equal(isLiveNativeSession({ state: 'idle' }), true);
  assert.equal(isLiveNativeSession({ state: 'waiting' }), true);
  assert.equal(isLiveNativeSession({ state: 'closed' }), false);
  assert.equal(isLiveNativeSession({ state: 'failed' }), false);

  const mixed = [
    ...sessions,
    makeNative('closed-old', { state: 'closed', executionNodeId: 'local' }),
    makeNative('failed-old', { state: 'failed', executionNodeId: 'mini' }),
    makeNative('active-live', { state: 'running', executionNodeId: 'local' }),
  ];

  const liveOnly = filterStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    copilotActive,
    localGatewayMachine,
  );
  assert.deepEqual(
    liveOnly.map((s) => s.id),
    ['active-live', 'newest', 'older'],
  );

  const withClosed = filterStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    copilotActive,
    localGatewayMachine,
    { includeClosed: true },
  );
  assert.deepEqual(
    withClosed.map((s) => s.id),
    ['active-live', 'failed-old', 'closed-old', 'newest', 'older'],
  );

  const partitioned = partitionStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    copilotActive,
    localGatewayMachine,
  );
  assert.deepEqual(
    partitioned.active.map((s) => s.id),
    ['active-live', 'newest', 'older'],
  );
  assert.deepEqual(
    partitioned.closed.map((s) => s.id),
    ['failed-old', 'closed-old'],
  );

  // Show closed toggle persists in URL view state when true and omits default false.
  const params = new URLSearchParams();
  assert.equal(SHOW_CLOSED_NATIVE_FIELD.read(params), false);
  SHOW_CLOSED_NATIVE_FIELD.write(params, true);
  assert.equal(params.get('panels'), 'sessions-show-closed');
  assert.equal(SHOW_CLOSED_NATIVE_FIELD.read(params), true);
  SHOW_CLOSED_NATIVE_FIELD.write(params, false);
  assert.equal(params.has('panels'), false);
  assert.equal(SHOW_CLOSED_NATIVE_FIELD.read(params), false);
});

test('inline native session grid panes parse, toggle, remove, cap, and resolve live headers cleanly', () => {
  const paneA: NativeSessionPaneRef = {
    sessionId: 'sess-a',
    executionNodeId: 'local',
    label: 'claude · farmslot',
  };
  const paneB: NativeSessionPaneRef = {
    sessionId: 'sess-b',
    executionNodeId: 'mini',
    label: 'codex · mobile',
  };
  const paneCopilot: NativeSessionPaneRef = {
    sessionId: 'sess-cp',
    executionNodeId: 'local',
    label: 'Co-Pilot',
    copilot: true,
  };

  assert.equal(isNativeSessionPaneRef(paneA), true);
  assert.equal(isNativeSessionPaneRef({ sessionId: '', executionNodeId: 'local' }), false);
  assert.equal(isNativeSessionPaneRef({ sessionId: 'sess-a' }), false);
  assert.equal(encodeNativePaneKey(paneA), 'native:local:sess-a');
  assert.equal(
    sameNativeSessionPane(paneA, { sessionId: 'sess-a', executionNodeId: 'local' }),
    true,
  );
  assert.equal(
    sameNativeSessionPane(paneA, { sessionId: 'sess-a', executionNodeId: 'mini' }),
    false,
  );

  // Defensive parsing filters invalid entries and deduplicates by node + sessionId.
  assert.deepEqual(
    parseNativeSessionPanes(
      JSON.stringify([
        paneA,
        { sessionId: 'sess-a', executionNodeId: 'local', label: 'dup' },
        { sessionId: 'bad' },
        paneCopilot,
      ]),
    ),
    [paneA, paneCopilot],
  );
  assert.deepEqual(parseNativeSessionPanes(null), []);

  // Toggle adds, deduplicates/removes, and respects pane cap.
  let panes = toggleNativeSessionPane([], paneA, 2);
  assert.deepEqual(panes, [paneA]);
  panes = toggleNativeSessionPane(panes, paneB, 2);
  assert.deepEqual(panes, [paneB, paneA]);
  panes = toggleNativeSessionPane(panes, paneCopilot, 2);
  assert.deepEqual(panes, [paneCopilot, paneB]);
  panes = toggleNativeSessionPane(panes, paneCopilot, 2);
  assert.deepEqual(panes, [paneB]);
  panes = removeNativeSessionPane(panes, paneB);
  assert.deepEqual(panes, []);

  // Pinned native sessions map to inline panes respecting global machine filters.
  const now = '2026-12-02T00:00:00.000Z';
  const pins = [
    {
      nativeSessionId: 'sess-cp',
      executionNodeId: 'local',
      label: 'Co-Pilot',
      createdAt: now,
      updatedAt: now,
    },
    {
      nativeSessionId: 'sess-b',
      executionNodeId: 'mini',
      label: 'codex · mobile',
      createdAt: now,
      updatedAt: now,
    },
  ];
  const copilotActive = {
    status: 'running',
    runner: 'claude',
    model: 'opus',
    nativeSession: { sessionId: 'sess-cp', executionNodeId: 'local' },
  } as Pick<CopilotRuntimeSession, 'status' | 'runner' | 'model' | 'nativeSession'>;
  assert.deepEqual(
    selectPinnedNativeSessionPanes(
      pins,
      { projects: [], machines: ['macwork'] },
      copilotActive,
      'macwork',
    ),
    [{ sessionId: 'sess-cp', executionNodeId: 'local', label: 'Co-Pilot', copilot: true }],
  );
  assert.deepEqual(
    selectPinnedNativeSessionPanes(
      pins,
      { projects: ['other-proj'], machines: [] },
      copilotActive,
      'macwork',
    ),
    [
      { sessionId: 'sess-cp', executionNodeId: 'local', label: 'Co-Pilot', copilot: true },
      { sessionId: 'sess-b', executionNodeId: 'mini', label: 'codex · mobile' },
    ],
  );

  // Header info resolves live session state, Co-Pilot href, and offline fallback.
  const liveSession = {
    id: 'sess-b',
    executionNodeId: 'mini',
    runner: 'codex',
    model: 'gpt-5',
    cwd: '/Users/me/mobile',
    state: 'running',
  } as NativeSessionInfo;
  const liveHeader = resolveNativePaneHeaderInfo(paneB, [liveSession], copilotActive);
  assert.equal(liveHeader.badge, 'Chat');
  assert.equal(liveHeader.statusLabel, 'running');
  assert.equal(liveHeader.href, '#native?sessionId=sess-b&executionNodeId=mini');
  assert.equal(liveHeader.title, 'codex · gpt-5 · mobile');

  const copilotHeader = resolveNativePaneHeaderInfo(paneCopilot, [liveSession], copilotActive);
  assert.equal(copilotHeader.badge, 'Co-Pilot');
  assert.equal(copilotHeader.href, '#copilot');
  assert.equal(copilotHeader.isCopilot, true);
  assert.equal(copilotHeader.pinLabel, 'Co-Pilot');

  const offlineHeader = resolveNativePaneHeaderInfo(paneA, [liveSession], null);
  assert.equal(offlineHeader.statusLabel, 'offline');
  assert.equal(offlineHeader.title, 'claude · farmslot');

  // A stale persisted tile marked `copilot: true` must NOT route to #copilot after Co-Pilot restarts with a new sessionId.
  const restartedCopilot = {
    status: 'running',
    runner: 'claude',
    model: 'opus',
    nativeSession: { sessionId: 'sess-cp-new', executionNodeId: 'local' },
  } as Pick<CopilotRuntimeSession, 'status' | 'runner' | 'model' | 'nativeSession'>;
  const staleCopilotHeader = resolveNativePaneHeaderInfo(
    paneCopilot,
    [liveSession],
    restartedCopilot,
  );
  assert.equal(staleCopilotHeader.isCopilot, false);
  assert.equal(staleCopilotHeader.badge, 'Chat');
  assert.equal(staleCopilotHeader.href, '#native?sessionId=sess-cp&executionNodeId=local');

  // Shared URL state (`nativePanes`) round-trips, rejects malformed entries, and preserves existing metadata.
  const urlParams = new URLSearchParams();
  assert.deepEqual(NATIVE_PANES_FIELD.read(urlParams), []);
  NATIVE_PANES_FIELD.write(urlParams, [
    encodeNativePaneUrlEntry(paneA),
    encodeNativePaneUrlEntry(paneB),
  ]);
  assert.deepEqual(urlParams.getAll('nativePanes'), ['local:sess-a', 'mini:sess-b']);
  assert.deepEqual(decodeNativePaneUrlEntry('local:sess-a'), {
    executionNodeId: 'local',
    sessionId: 'sess-a',
  });
  assert.equal(decodeNativePaneUrlEntry('invalid-no-colon'), null);
  assert.equal(decodeNativePaneUrlEntry(':missing-node'), null);
  assert.equal(decodeNativePaneUrlEntry('local:%E0%A4%A'), null);
  assert.deepEqual(
    reconcileNativePanesFromUrl(['local:sess-a', 'local:sess-a', 'mini:sess-b', 'bad'], [paneA]),
    [paneA, { executionNodeId: 'mini', sessionId: 'sess-b' }],
  );

  // Route guard and layout capacity helpers protect saved tiles on navigation and fit multi-pane URLs.
  assert.equal(isSessionsRoute('terminal'), true);
  assert.equal(isSessionsRoute('sessions'), true);
  assert.equal(isSessionsRoute('terminal/mm-1'), true);
  assert.equal(isSessionsRoute('sessions/mm-1'), true);
  assert.equal(isSessionsRoute('native'), false);
  assert.equal(isSessionsRoute('copilot'), false);
  assert.equal(isSessionsRoute('fleet'), false);

  assert.equal(layoutCapacity('1x1'), 1);
  assert.equal(layoutCapacity('2x1'), 2);
  assert.equal(layoutCapacity('2x2'), 4);
  assert.equal(ensureLayoutFitsPanes('1x1', 1), '1x1');
  assert.equal(ensureLayoutFitsPanes('1x1', 2), 'auto');
  assert.equal(ensureLayoutFitsPanes('2x1', 3), 'auto');
  assert.equal(ensureLayoutFitsPanes('2x2', 3), '2x2');
});
