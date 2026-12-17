import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  NativeSessionWorkLinks,
  SlotStatus,
  TmuxWorkerNodeResult,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  linkedWorkRows,
  linkInputForKind,
  requestNativeSessionLinksUpdate,
} from './native-session-links';
import {
  buildCopilotCardModel,
  buildSessionListItems,
  buildSessionReadObservations,
  filterNativeSessionsBySearch,
  filterStandaloneNativeSessions,
  filterWaitingStandaloneNativeSessions,
  inboxWaitingSessions,
  isCopilotNativeSession,
  isCopilotSessionActive,
  isLiveNativeSession,
  nativeSessionRouteParams,
  nativeSessionStateTone,
  nativeSessionTitle,
  nativeSessionTreeItems,
  partitionStandaloneNativeSessions,
  resolveLocalGatewayMachine,
  resolveNativePickerSessionRoute,
  scheduleNativeSessionSearch,
  sessionsEmptyText,
  sessionTransportCounts,
  shouldObserveNativeSessions,
} from './sessions-screen';
import { buildTmuxWorkerRows } from './tmux-workers';

function makeNativeSession(
  id: string,
  overrides: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'macwork',
    runner: 'claude',
    model: 'sonnet',
    cwd: '/Users/dev/farmslot',
    state: 'idle',
    ...overrides,
  } as NativeSessionInfo;
}

function makeCopilotRuntime(overrides: Partial<CopilotRuntimeSession> = {}): CopilotRuntimeSession {
  return {
    runtimeId: 'copilot-1',
    status: 'running',
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    autostart: true,
    safetyTier: 'sandboxed',
    nativeSession: { sessionId: 'copilot-native', executionNodeId: 'local' },
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  } as CopilotRuntimeSession;
}

test('buildCopilotCardModel formats pinned Co-Pilot status, runner/model, and route', () => {
  const running = buildCopilotCardModel(makeCopilotRuntime(), true, false);
  assert.equal(running.title, 'Co-Pilot');
  assert.equal(running.statusLabel, 'running');
  assert.equal(running.statusTone, 'ok');
  assert.equal(running.modelLine, 'claude · opus · high');
  assert.equal(running.statusLine, 'Co-Pilot is running');
  assert.equal(running.active, true);
  assert.equal(running.pathname, '/(tabs)/copilot');

  const stoppedWithRetainedNative = buildCopilotCardModel(
    makeCopilotRuntime({ status: 'stopped', effort: undefined }),
    true,
    false,
  );
  assert.equal(stoppedWithRetainedNative.statusLabel, 'stopped');
  assert.equal(stoppedWithRetainedNative.statusTone, 'muted');
  assert.equal(stoppedWithRetainedNative.modelLine, 'claude · opus');
  assert.equal(stoppedWithRetainedNative.active, false);
  assert.equal(isCopilotSessionActive(makeCopilotRuntime({ status: 'stopped' })), false);
  assert.deepEqual(
    sessionTransportCounts({
      copilotActive: stoppedWithRetainedNative.active,
      nativeCount: 1,
      tmuxCount: 2,
    }),
    { all: 3, native: 1, tmux: 2 },
  );

  const failedWithReason = buildCopilotCardModel(
    makeCopilotRuntime({
      status: 'failed',
      terminalReason:
        'This Co-Pilot was resumed from another native view. Stop it before starting another.',
    }),
    true,
    false,
  );
  assert.equal(failedWithReason.statusLabel, 'failed');
  assert.equal(failedWithReason.statusTone, 'warn');
  assert.equal(failedWithReason.active, false);
  assert.equal(
    failedWithReason.statusLine,
    'Co-Pilot is failed · This Co-Pilot was resumed from another native view. Stop it before starting another.',
  );

  const runningWithStaleReason = buildCopilotCardModel(
    makeCopilotRuntime({ status: 'running', terminalReason: 'stale reason' }),
    true,
    false,
  );
  assert.equal(runningWithStaleReason.statusTone, 'ok');
  assert.equal(runningWithStaleReason.statusLine, 'Co-Pilot is running');

  const offline = buildCopilotCardModel(null, false, false);
  assert.equal(offline.statusLabel, 'offline');
  assert.equal(offline.statusLine, '');
  assert.equal(offline.modelLine, '');

  assert.equal(shouldObserveNativeSessions(true, 'all'), true);
  assert.equal(shouldObserveNativeSessions(true, 'native'), true);
  assert.equal(shouldObserveNativeSessions(true, 'tmux'), false);
  assert.equal(shouldObserveNativeSessions(false, 'all'), false);
});

test('filterStandaloneNativeSessions excludes workers and pinned Co-Pilot and applies machine filters including gateway-local', () => {
  const runtime = makeCopilotRuntime();
  const localGatewayMachine = resolveLocalGatewayMachine([
    { machine: 'mini', health: { ssh: 'OK' } } as Pick<SlotStatus, 'machine' | 'health'>,
    { machine: 'macwork', health: { ssh: 'LOCAL' } } as Pick<SlotStatus, 'machine' | 'health'>,
  ]);
  assert.equal(localGatewayMachine, 'macwork');

  const sessions = [
    makeNativeSession('s1', { executionNodeId: 'mini', runner: 'codex', model: 'gpt-5' }),
    makeNativeSession('copilot-native', { executionNodeId: 'local' }),
    makeNativeSession('worker-managed', { workerManaged: true }),
    makeNativeSession('s2', { executionNodeId: 'local', observedModel: 'claude-opus-4' }),
  ];

  const all = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: [] },
    runtime,
    localGatewayMachine,
  );
  assert.deepEqual(
    all.map((session) => session.id),
    ['s2', 's1'],
  );
  assert.equal(nativeSessionTitle(all[0]!), 'claude · claude-opus-4');
  assert.deepEqual(nativeSessionRouteParams(all[1]!), {
    sessionId: 's1',
    executionNodeId: 'mini',
  });
  assert.equal(nativeSessionStateTone('running'), 'ok');
  assert.equal(nativeSessionStateTone('waiting'), 'warn');
  assert.equal(nativeSessionStateTone('closed'), 'muted');

  const filteredMini = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['mini'] },
    runtime,
    localGatewayMachine,
  );
  assert.deepEqual(
    filteredMini.map((session) => session.id),
    ['s1'],
  );

  const filteredGatewayHost = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['macwork'] },
    runtime,
    localGatewayMachine,
  );
  assert.deepEqual(
    filteredGatewayHost.map((session) => session.id),
    ['s2'],
  );

  // Closed and failed standalone native sessions are hidden by default and opt-in via includeClosed.
  const mixed = [
    ...sessions,
    makeNativeSession('closed-1', { state: 'closed', executionNodeId: 'local' }),
    makeNativeSession('failed-1', { state: 'failed', executionNodeId: 'mini' }),
    makeNativeSession('running-1', { state: 'running', executionNodeId: 'local' }),
  ];
  assert.equal(isLiveNativeSession({ state: 'running' }), true);
  assert.equal(isLiveNativeSession({ state: 'idle' }), true);
  assert.equal(isLiveNativeSession({ state: 'waiting' }), true);
  assert.equal(isLiveNativeSession({ state: 'closed' }), false);
  assert.equal(isLiveNativeSession({ state: 'failed' }), false);

  const defaultOnlyLive = filterStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    runtime,
    localGatewayMachine,
  );
  assert.deepEqual(
    defaultOnlyLive.map((session) => session.id),
    ['running-1', 's2', 's1'],
  );

  const includingClosed = filterStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    runtime,
    localGatewayMachine,
    { includeClosed: true },
  );
  assert.deepEqual(
    includingClosed.map((session) => session.id),
    ['running-1', 'failed-1', 'closed-1', 's2', 's1'],
  );

  const partitioned = partitionStandaloneNativeSessions(
    mixed,
    { projects: [], machines: [] },
    runtime,
    localGatewayMachine,
  );
  assert.deepEqual(
    partitioned.active.map((session) => session.id),
    ['running-1', 's2', 's1'],
  );
  assert.deepEqual(
    partitioned.closed.map((session) => session.id),
    ['failed-1', 'closed-1'],
  );
});

test('filterStandaloneNativeSessions deduplicates Co-Pilot nativeSession across every runtime status', () => {
  const copilotLive = makeNativeSession('copilot-native', {
    executionNodeId: 'local',
    runner: 'pi',
    model: 'localsparks/deepseek',
    state: 'idle',
  });
  const copilotClosed = makeNativeSession('copilot-native', {
    executionNodeId: 'local',
    state: 'closed',
  });
  const otherSameIdOtherNode = makeNativeSession('copilot-native', {
    executionNodeId: 'mini',
    state: 'idle',
  });
  const standalone = makeNativeSession('standalone-1', {
    executionNodeId: 'local',
    state: 'running',
  });

  const statuses = [
    'starting',
    'running',
    'reconnecting',
    'stopping',
    'stopped',
    'failed',
    'ambiguous',
  ] as const;

  for (const status of statuses) {
    const runtime = makeCopilotRuntime({
      status,
      nativeSession: { sessionId: 'copilot-native', executionNodeId: 'local' },
      ...(status === 'failed'
        ? {
            terminalReason:
              'This Co-Pilot was resumed from another native view. Stop it before starting another.',
          }
        : {}),
    });

    const filtered = filterStandaloneNativeSessions(
      [copilotLive, otherSameIdOtherNode, standalone],
      { projects: [], machines: [] },
      runtime,
    );
    assert.deepEqual(
      filtered.map((session) => `${session.executionNodeId}:${session.id}`),
      ['local:standalone-1', 'mini:copilot-native'],
      `status=${status} must not leak Co-Pilot nativeSession into standalone native list`,
    );

    const partitioned = partitionStandaloneNativeSessions(
      [copilotClosed, standalone],
      { projects: [], machines: [] },
      runtime,
    );
    assert.deepEqual(
      partitioned.active.map((session) => session.id),
      ['standalone-1'],
    );
    assert.deepEqual(
      partitioned.closed.map((session) => session.id),
      [],
      `status=${status} must not leak closed Co-Pilot nativeSession into closed list`,
    );

    // Verify transport counts never double-count Co-Pilot + its own native session.
    const solo = partitionStandaloneNativeSessions(
      [copilotLive],
      { projects: [], machines: [] },
      runtime,
    );
    assert.equal(solo.active.length, 0);
    const counts = sessionTransportCounts({
      copilotActive: isCopilotSessionActive(runtime),
      nativeCount: solo.active.length,
      tmuxCount: 0,
    });
    assert.equal(
      counts.native,
      isCopilotSessionActive(runtime) ? 1 : 0,
      `status=${status} must never double-count Co-Pilot`,
    );
  }

  // Omitted executionNodeId on copilot.nativeSession defaults to 'local'.
  const runtimeWithoutNode = makeCopilotRuntime({
    status: 'failed',
    nativeSession: { sessionId: 'copilot-native' },
  });
  assert.equal(isCopilotNativeSession(copilotLive, runtimeWithoutNode), true);
  assert.equal(isCopilotNativeSession(otherSameIdOtherNode, runtimeWithoutNode), false);
  assert.equal(isCopilotNativeSession(standalone, runtimeWithoutNode), false);
});

test('resolveNativePickerSessionRoute routes Co-Pilot session to Co-Pilot tab and standalone sessions to /native', () => {
  const copilotSession = makeNativeSession('copilot-native', { executionNodeId: 'local' });
  const standaloneSession = makeNativeSession('standalone-1', { executionNodeId: 'mini' });
  const failedCopilot = makeCopilotRuntime({
    status: 'failed',
    nativeSession: { sessionId: 'copilot-native', executionNodeId: 'local' },
  });

  assert.deepEqual(resolveNativePickerSessionRoute(copilotSession, { copilot: failedCopilot }), {
    pathname: '/(tabs)/copilot',
  });
  assert.deepEqual(
    resolveNativePickerSessionRoute(copilotSession, {
      copilot: failedCopilot,
      draft: 'Check status',
    }),
    { pathname: '/(tabs)/copilot', params: { draft: 'Check status' } },
  );
  assert.deepEqual(resolveNativePickerSessionRoute(standaloneSession, { copilot: failedCopilot }), {
    pathname: '/native',
    params: { sessionId: 'standalone-1', executionNodeId: 'mini' },
  });
  assert.deepEqual(
    resolveNativePickerSessionRoute(standaloneSession, {
      copilot: failedCopilot,
      draft: 'Hello',
    }),
    {
      pathname: '/native',
      params: { sessionId: 'standalone-1', executionNodeId: 'mini', draft: 'Hello' },
    },
  );
});

test('buildSessionListItems switches cleanly between All, Native, and Tmux with pinned Co-Pilot card', () => {
  const copilotCard = buildCopilotCardModel(makeCopilotRuntime(), true, false);
  const nativeSessions = [makeNativeSession('native-1')];
  const nodes: TmuxWorkerNodeResult[] = [
    {
      nodeId: 'macwork',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [
        {
          ref: { nodeId: 'macwork', session: 'dev', target: '%1', window: '0', pane: '0' },
          status: { source: 'tmux', label: 'idle', stale: false },
          command: 'zsh',
        } as TmuxWorkerNodeResult['workers'][number],
      ],
    },
  ];
  const workerRows = buildTmuxWorkerRows(nodes);
  const watchEntries: TmuxWorkerWatchEntry[] = [];

  const allItems = buildSessionListItems({
    transportFilter: 'all',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    allItems.map((item) => item.type),
    ['copilot-pinned', 'native-header', 'native-session', 'header', 'worker'],
  );

  const nativeOnly = buildSessionListItems({
    transportFilter: 'native',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    nativeOnly.map((item) => item.type),
    ['copilot-pinned', 'native-header', 'native-session'],
  );

  const tmuxOnly = buildSessionListItems({
    transportFilter: 'tmux',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    tmuxOnly.map((item) => item.type),
    ['header', 'worker'],
  );

  assert.deepEqual(sessionTransportCounts({ copilotActive: true, nativeCount: 1, tmuxCount: 3 }), {
    all: 5,
    native: 2,
    tmux: 3,
  });
  assert.equal(
    sessionsEmptyText({
      connected: true,
      transportFilter: 'native',
      workerFilter: 'adhoc',
      totalNodeCount: 1,
      filteredNodeCount: 0,
    }),
    'No standalone Farmslot Chat sessions reported.',
  );
});

test('buildSessionReadObservations merges active session observations into one list per transport filter', () => {
  const workersObservation = { status: 'ready' as const };
  const nativeObservation = { status: 'ready' as const };

  assert.deepEqual(
    buildSessionReadObservations({
      transportFilter: 'all',
      workersObservation,
      nativeObservation,
      hasNativeQuery: true,
    }).map((item) => item.label),
    ['workers', 'Chat sessions'],
  );

  assert.deepEqual(
    buildSessionReadObservations({
      transportFilter: 'all',
      workersObservation,
      nativeObservation,
      hasNativeQuery: false,
    }).map((item) => item.label),
    ['workers'],
  );

  assert.deepEqual(
    buildSessionReadObservations({
      transportFilter: 'native',
      workersObservation,
      nativeObservation,
      hasNativeQuery: true,
    }).map((item) => item.label),
    ['Chat sessions'],
  );

  assert.deepEqual(
    buildSessionReadObservations({
      transportFilter: 'tmux',
      workersObservation,
      nativeObservation,
      hasNativeQuery: true,
    }).map((item) => item.label),
    ['workers'],
  );
});

test('buildSessionListItems places unified Watchlist (runs + native + tmux) directly beneath Co-Pilot', () => {
  const copilotCard = buildCopilotCardModel(makeCopilotRuntime(), true, false);
  const nativeSessions = [makeNativeSession('native-1')];
  const orchestratorWatchItems = [
    {
      item: {
        kind: 'run' as const,
        id: 'run:run-42',
        runId: 'run-42',
        slotId: 'macwork-ff-1',
        title: 'PR #128',
        addedAt: '2026-12-05T10:00:00.000Z',
      },
      title: 'PR #128',
      subtitle: 'macwork-ff-1 · Monitoring',
      live: true,
      pulsing: true,
      statusLabel: 'Monitoring',
      statusTone: 'running' as const,
      talkHref: {
        pathname: '/workspace/slot/[slotId]/slot' as const,
        params: {
          slotId: 'macwork-ff-1',
          runId: 'run-42',
          recipeRun: 'decision-evidence',
          mode: 'chat' as const,
        },
      },
    },
  ];
  const watchEntries: TmuxWorkerWatchEntry[] = [
    {
      id: 'tmux-1',
      live: true,
      ref: { nodeId: 'macwork', session: 'dev', target: '%1' },
      item: {
        id: 'tmux-1',
        nodeId: 'macwork',
        target: '%1',
        ref: { nodeId: 'macwork', session: 'dev', target: '%1' },
      },
    } as TmuxWorkerWatchEntry,
  ];

  const allItems = buildSessionListItems({
    transportFilter: 'all',
    copilotCard,
    nativeSessions,
    orchestratorWatchItems,
    watchEntries,
    workerRows: [],
  });
  assert.deepEqual(
    allItems.map((item) => item.type),
    [
      'copilot-pinned',
      'watch-header',
      'orchestrator-watch',
      'watch-entry',
      'native-header',
      'native-session',
    ],
  );
  const header = allItems.find((item) => item.type === 'watch-header');
  assert.equal(header?.type === 'watch-header' ? header.count : 0, 2);

  const nativeItems = buildSessionListItems({
    transportFilter: 'native',
    copilotCard,
    nativeSessions,
    orchestratorWatchItems,
    watchEntries,
    workerRows: [],
  });
  assert.deepEqual(
    nativeItems.map((item) => item.type),
    ['copilot-pinned', 'watch-header', 'orchestrator-watch', 'native-header', 'native-session'],
  );

  const tmuxItems = buildSessionListItems({
    transportFilter: 'tmux',
    copilotCard,
    nativeSessions,
    orchestratorWatchItems,
    watchEntries,
    workerRows: [],
  });
  assert.deepEqual(
    tmuxItems.map((item) => item.type),
    ['watch-header', 'watch-entry'],
  );
});

test('Companion Workers and Inbox surface standalone waiting count and clear when resolved', () => {
  const copilotId = 'copilot-native';
  const copilot = { nativeSession: { sessionId: copilotId, executionNodeId: 'local' } };
  const waiting = makeNativeSession('waiting-1', {
    name: 'worker-w2',
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
    executionNodeId: 'local',
  });
  const running = makeNativeSession('running-1', {
    name: 'worker-w3',
    state: 'running',
    executionNodeId: 'mini',
  });
  const copilotWaiting = makeNativeSession(copilotId, {
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
    executionNodeId: 'local',
  });
  const workerManaged = makeNativeSession('managed-1', {
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
    workerManaged: true,
    executionNodeId: 'local',
  });
  const transientSend = makeNativeSession('transient-1', {
    state: 'waiting',
    executionNodeId: 'local',
  });
  const all = [waiting, running, copilotWaiting, workerManaged, transientSend];

  assert.deepEqual(
    filterWaitingStandaloneNativeSessions(all, { projects: [], machines: [] }, copilot).map(
      (s) => s.id,
    ),
    ['waiting-1'],
  );
  assert.deepEqual(
    inboxWaitingSessions(all, { projects: [], machines: [] }, copilot).map((s) => s.id),
    ['waiting-1'],
  );

  const copilotCard = buildCopilotCardModel(null, true, false);
  const headerWithWaiting = buildSessionListItems({
    transportFilter: 'all',
    copilotCard,
    nativeSessions: [waiting, running],
    watchEntries: [],
    workerRows: [],
  }).find((item) => item.type === 'native-header');
  assert.equal(
    headerWithWaiting?.type === 'native-header' ? headerWithWaiting.waitingCount : -1,
    1,
  );

  const resolved = makeNativeSession('waiting-1', {
    name: 'worker-w2',
    state: 'running',
    executionNodeId: 'local',
  });
  assert.equal(
    filterWaitingStandaloneNativeSessions(
      [resolved, running],
      { projects: [], machines: [] },
      copilot,
    ).length,
    0,
  );
  const clearedHeader = buildSessionListItems({
    transportFilter: 'all',
    copilotCard,
    nativeSessions: [resolved, running],
    watchEntries: [],
    workerRows: [],
  }).find((item) => item.type === 'native-header');
  assert.equal(clearedHeader?.type === 'native-header' ? clearedHeader.waitingCount : -1, 0);
});

const LEAD = '11111111-1111-4111-8111-111111111111';
const lane = (id: string, state: NativeSessionInfo['state'] = 'idle') =>
  makeNativeSession(id, {
    state,
    name: id,
    hierarchy: { parentSessionId: LEAD, parentExecutionNodeId: 'macwork' },
  });

test('WorkersScreen rows follow the shared tree: nested lanes with rollups, Repo and PR / Work headers', () => {
  const pr = {
    host: 'github.com',
    repo: 'deeeed/farmslot',
    number: 3012,
    url: 'https://github.com/deeeed/farmslot/pull/3012',
    source: 'auto' as const,
    attachedAt: '2026-12-17T00:00:00.000Z',
  };
  const sessions = [
    makeNativeSession(LEAD, {
      name: 'lead',
      workLinks: { repo: 'deeeed/farmslot', prs: [pr], tickets: [], runIds: [], dropIds: [] },
    }),
    lane('lane-a', 'waiting'),
    lane('lane-b'),
  ];
  const tree = nativeSessionTreeItems(sessions);
  assert.deepEqual(
    tree.map((item) =>
      item.type === 'native-session'
        ? [item.session.id, item.depth, item.lanes?.count, item.lanes?.rollup.attention]
        : [item.type],
    ),
    [
      [LEAD, 0, 2, 1],
      ['lane-a', 1, undefined, undefined],
      ['lane-b', 1, undefined, undefined],
    ],
  );
  const work = nativeSessionTreeItems(sessions, 'work');
  assert.deepEqual(
    work.filter((item) => item.type === 'native-group').map((item) => item.label),
    ['deeeed/farmslot#3012', 'No linked work'],
  );
  assert.ok(work.every((item) => item.type !== 'native-session' || item.depth === 0));
  assert.deepEqual(
    nativeSessionTreeItems(sessions, 'project')
      .filter((item) => item.type === 'native-group')
      .map((item) => item.label),
    ['deeeed/farmslot', 'No repo'],
  );
});

test('inline search keeps native.session.search hits, including closed sessions, over local text', () => {
  const open = [lane('lane-a'), lane('lane-b')];
  const closed = makeNativeSession('closed-1', { state: 'closed', name: 'old' });
  const all = [...open, closed];
  assert.equal(filterNativeSessionsBySearch(open, all, '  ', null), open);
  assert.deepEqual(
    filterNativeSessionsBySearch(open, all, 'lane-b', null).map((session) => session.id),
    ['lane-b'],
  );
  assert.deepEqual(
    filterNativeSessionsBySearch(
      open,
      all,
      'state:closed',
      new Set(['macwork/closed-1', 'macwork/lane-a']),
    ).map((session) => session.id),
    ['lane-a', 'closed-1'],
  );
});

test('scheduleNativeSessionSearch maps hits to tree keys, reports errors, and drops cancelled answers', async () => {
  const hit = {
    sessionId: 'lane-a',
    executionNodeId: 'macwork',
    updatedAt: '2026-12-17T00:00:00.000Z',
    matchReasons: ['pr' as const],
  };
  const answered = await new Promise((resolve) =>
    scheduleNativeSessionSearch(
      'pr:3012',
      async () => ({ hits: [hit], truncated: false, engine: 'fts5' as const, elapsedMs: 1 }),
      resolve,
      0,
    ),
  );
  assert.deepEqual(answered, { hits: new Set(['macwork/lane-a']), error: '' });
  const failed = await new Promise((resolve) =>
    scheduleNativeSessionSearch(
      'pr:x',
      async () => {
        throw new Error('pr: must be a number');
      },
      resolve,
      0,
    ),
  );
  assert.deepEqual(failed, { hits: null, error: 'pr: must be a number' });
  let late = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = scheduleNativeSessionSearch(
    'q',
    async () => {
      await gate;
      return { hits: [hit], truncated: false, engine: 'fts5' as const, elapsedMs: 1 };
    },
    () => {
      late = true;
    },
    0,
  );
  await new Promise((resolve) => setImmediate(resolve));
  cancel();
  release();
  await gate;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late, false);
});

const linkedWork: NativeSessionWorkLinks = {
  repo: 'deeeed/farmslot',
  prs: [
    {
      host: 'github.com',
      repo: 'deeeed/farmslot',
      number: 3012,
      url: 'https://github.com/deeeed/farmslot/pull/3012',
      source: 'auto',
      attachedAt: '2026-12-17T00:00:00.000Z',
    },
  ],
  tickets: [
    { tracker: 'jira', key: 'ABC-1', source: 'manual', attachedAt: '2026-12-17T00:00:00.000Z' },
  ],
  runIds: ['run-1'],
  dropIds: ['drop-1'],
};

test('+ Link sheet validates each kind with the shared qualifier grammar', () => {
  const add = (kind: Parameters<typeof linkInputForKind>[0], raw: string, repo?: string) => {
    const parsed = linkInputForKind(kind, raw, repo);
    return parsed.ok ? JSON.stringify(parsed.add) : 'error';
  };
  assert.equal(
    add('pr', '#9', 'deeeed/farmslot'),
    '{"prs":[{"host":"github.com","repo":"deeeed/farmslot","number":9,"url":"https://github.com/deeeed/farmslot/pull/9"}]}',
  );
  assert.equal(add('ticket', 'linear:eng-2'), '{"tickets":[{"tracker":"linear","key":"ENG-2"}]}');
  assert.equal(add('ticket', 'abc-7'), '{"tickets":[{"tracker":"jira","key":"ABC-7"}]}');
  assert.equal(add('run', 'run-9'), '{"runIds":["run-9"]}');
  assert.equal(add('drop', 'drop-9'), '{"dropIds":["drop-9"]}');
  assert.equal(add('pr', '#9'), 'error');
  assert.equal(add('pr', 'nope'), 'error');
});

test('linked-work rows open PRs on the web and runs or drops in app, with Dismiss for auto links', () => {
  assert.deepEqual(
    linkedWorkRows(linkedWork).map((row) => [row.key, row.auto, JSON.stringify(row.target)]),
    [
      [
        'pr:github.com/deeeed/farmslot#3012',
        true,
        '{"url":"https://github.com/deeeed/farmslot/pull/3012"}',
      ],
      ['ticket:jira:ABC-1', false, 'null'],
      ['run:run-1', false, '{"href":{"pathname":"/run/[id]","params":{"id":"run-1"}}}'],
      ['drop:drop-1', false, '{"href":{"pathname":"/drops","params":{"drop":"drop-1"}}}'],
    ],
  );
  assert.deepEqual(linkedWorkRows(linkedWork)[0]?.remove, {
    prs: [{ host: 'github.com', repo: 'deeeed/farmslot', number: 3012 }],
  });
});

test('requestNativeSessionLinksUpdate sends native.session.links.update for the session', async () => {
  // Stubbed RPC port: records the call and echoes the links.
  const calls: unknown[] = [];
  await requestNativeSessionLinksUpdate(
    {
      request: async <T>(method: string, params?: unknown) => {
        calls.push([method, params]);
        return { sessionId: 's', executionNodeId: 'macwork', workLinks: linkedWork } as T;
      },
    },
    { id: 's', executionNodeId: 'macwork' },
    { remove: { prs: [{ host: 'github.com', repo: 'deeeed/farmslot', number: 3012 }] } },
  );
  assert.deepEqual(calls, [
    [
      'native.session.links.update',
      {
        sessionId: 's',
        executionNodeId: 'macwork',
        remove: { prs: [{ host: 'github.com', repo: 'deeeed/farmslot', number: 3012 }] },
      },
    ],
  ]);
});
