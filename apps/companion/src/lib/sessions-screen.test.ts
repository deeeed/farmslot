import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type CopilotRuntimeSession,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  buildCopilotCardModel,
  filterStandaloneNativeSessions,
  filterWaitingStandaloneNativeSessions,
  inboxWaitingSessions,
  isCopilotNativeSession,
  isCopilotSessionActive,
  isLiveNativeSession,
  nativeSessionRouteParams,
  nativeSessionStateTone,
  nativeSessionTitle,
  partitionStandaloneNativeSessions,
  requestNativeSessionLinksUpdate,
  resolveLocalGatewayMachine,
  resolveNativePickerSessionRoute,
  withInventoryWorkLinks,
} from './sessions-screen';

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

test('Inbox surfaces standalone waiting chats and clears them when resolved', () => {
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

test('saved links from the inventory survive closing and reopening a conversation', () => {
  const snapshot = makeNativeSession('lane-a', { name: 'lane-a' });
  const listed = { ...snapshot, workLinks: linkedWork };
  const opened = withInventoryWorkLinks(snapshot, [listed]);
  assert.deepEqual(opened?.workLinks, linkedWork);
  // Reopening yields a fresh host snapshot without links; the inventory still supplies them.
  const reopened = withInventoryWorkLinks({ ...snapshot }, [listed]);
  assert.deepEqual(reopened?.workLinks, linkedWork);
  // No inventory entry keeps the snapshot object itself, so nothing re-renders.
  assert.equal(withInventoryWorkLinks(snapshot, []), snapshot);
});

test("an open conversation follows its unit in the inventory, and drops it when it's gone", () => {
  const unit = (seq: number) => ({
    id: 'a'.repeat(32),
    title: 'Ship it',
    state: 'running' as const,
    verifiedPass: false,
    updatedAt: seq,
  });
  const plain = makeNativeSession('lane-a', { name: 'lane-a' });
  const read = { ...plain, observableWork: unit(1) };
  assert.equal(
    withInventoryWorkLinks(read, [{ ...plain, observableWork: unit(2) }])?.observableWork
      ?.updatedAt,
    2,
  );
  assert.equal(withInventoryWorkLinks(read, [plain])?.observableWork, undefined);
  assert.equal(withInventoryWorkLinks(read, []), read);
  assert.equal(withInventoryWorkLinks(plain, [plain]), plain);
  const project = { id: 'app-farm', label: 'app' };
  assert.deepEqual(withInventoryWorkLinks(plain, [{ ...plain, project }])?.project, project);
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
