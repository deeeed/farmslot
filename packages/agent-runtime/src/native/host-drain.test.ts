import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type {
  NativeConversationUpdate,
  NativeSessionCreateParams,
  NativeSessionInfo,
  NativeSessionRequester,
} from '@farmslot/protocol';

import { prepareIdleRunnerUpgrade, prepareUpgrade } from './manager/admission.js';
import { type ManagerState, NativeCommandReceipts, type SessionRecord } from './manager/types.js';
import {
  annotateSkewedConversationUpdate,
  annotateSkewedReadOrList,
  annotateSkewedSession,
  buildDrainRehydrateLaunch,
  drainIdleKeepReason,
  findQueuedOrPendingBusyReasons,
  findRefreshBusyReasons,
  type NativeHostDrainClient,
  NativeHostDrainMonitor,
  type RefreshAndRehydrateClient,
  refreshAndRehydrateStaleHost,
} from './host-drain.js';
import type { HostIdentity } from './ipc.js';
import { NativeWorkerHistory } from './worker-history.js';

function sessionFixture(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'session-1',
    generation: 'gen-1',
    hostPid: 1234,
    runner: 'codex',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    accountContextId: 'acct-1',
    cwd: '/tmp/project',
    executable: '/usr/bin/codex',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    state: 'idle',
    ...overrides,
  };
}

function managerStateFixture(record: SessionRecord): ManagerState {
  return {
    root: '/tmp/unused',
    executionNodeId: 'node-a',
    sessions: new Map([[record.info.id, record]]),
    waitingSessions: new Set(),
    attachments: {} as ManagerState['attachments'],
    conversationGeneration: 'conv-1',
    processObservations: new Map(),
    delivering: new Map(),
    persisted: new WeakMap(),
    archived: new WeakSet(),
    dormant: new WeakMap(),
    upgradePrepared: false,
    pendingAdmissions: 0,
    scheduleQueuedInput: () => {},
  };
}

function sessionRecordFixture(info: NativeSessionInfo): SessionRecord {
  return {
    workerHistory: new NativeWorkerHistory(),
    conversations: new Map(),
    info,
    events: [],
    commands: new NativeCommandReceipts(),
    pendingRequests: new Map(),
    context: {},
    sending: false,
  };
}

test('prepareIdleRunnerUpgrade and prepareUpgrade refuse sessions with actively queued commands', () => {
  const info = sessionFixture({ state: 'idle', processStopped: false });
  const record = sessionRecordFixture(info);
  record.commands.set('cmd-queued', {
    commandId: 'cmd-queued',
    generation: info.generation,
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    text: 'follow-up turn',
  });
  const state = managerStateFixture(record);

  assert.deepEqual(prepareIdleRunnerUpgrade(state), ['session-1 (queued input pending)']);
  assert.equal(state.upgradePrepared, false);

  // Even when the process is marked stopped, prepareUpgrade refuses a queued command.
  record.info.processStopped = true;
  assert.equal(prepareUpgrade(state), false);
  assert.equal(state.upgradePrepared, false);

  // Once the queued command settles/cancels, idle-runner upgrade can fence cleanly.
  record.info.processStopped = false;
  record.commands.get('cmd-queued')!.queued = false;
  record.commands.get('cmd-queued')!.state = 'failed';
  assert.deepEqual(prepareIdleRunnerUpgrade(state), []);
  assert.equal(state.upgradePrepared, true);
  clearTimeout(state.idleRunnerFence);
});

test('findQueuedOrPendingBusyReasons blocks queued commands, pending requests, non-idle state, and read failures', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'native-drain-ipc-'));
  const socketPath = path.join(dir, 'host.sock');
  const token = 'test-token';
  let mode: 'idle' | 'queued' | 'pending-request' | 'running' | 'error' = 'queued';
  const server = createServer((socket) => {
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      raw += chunk;
    });
    socket.on('end', () => {
      const envelope = JSON.parse(raw) as { token: string; request: { id: string } };
      assert.equal(envelope.token, token);
      if (mode === 'error') {
        socket.end(JSON.stringify({ error: 'temporary read failure' }));
        return;
      }
      const session = sessionFixture({
        id: envelope.request.id,
        state: mode === 'running' ? 'running' : 'idle',
      });
      const commands =
        mode === 'queued'
          ? [
              {
                commandId: 'q1',
                generation: session.generation,
                state: 'pending',
                queued: true,
                submitted: false,
                accepted: false,
              },
            ]
          : [];
      const pendingRequests =
        mode === 'pending-request'
          ? [
              {
                sessionId: session.id,
                sequence: 1,
                generation: session.generation,
                at: new Date().toISOString(),
                type: 'approval.requested',
              },
            ]
          : [];
      socket.end(
        JSON.stringify({
          value: {
            session,
            events: [],
            cursor: 0,
            hasMore: false,
            commands,
            pendingRequests,
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  chmodSync(socketPath, 0o600);
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const host: HostIdentity = { pid: process.pid, token, socket: socketPath };
  const idleSession = sessionFixture({ state: 'idle' });

  mode = 'queued';
  assert.deepEqual(await findQueuedOrPendingBusyReasons(host, [idleSession]), [
    'session-1 (queued input pending)',
  ]);
  assert.deepEqual(await findRefreshBusyReasons(host, [idleSession], new Map()), [
    'session-1 (queued input pending)',
  ]);

  mode = 'pending-request';
  assert.deepEqual(await findQueuedOrPendingBusyReasons(host, [idleSession]), [
    'session-1 (waiting on a request)',
  ]);

  mode = 'running';
  assert.deepEqual(await findQueuedOrPendingBusyReasons(host, [idleSession]), [
    'session-1 (running)',
  ]);

  mode = 'error';
  assert.deepEqual(await findQueuedOrPendingBusyReasons(host, [idleSession]), [
    'session-1 (status unreadable)',
  ]);

  mode = 'idle';
  assert.deepEqual(await findQueuedOrPendingBusyReasons(host, [idleSession]), []);
});

test('NativeHostDrainMonitor waits while sessions are active, retires on idle, warms replacement, re-hydrates idle standalone sessions, and disarms', async (t) => {
  let skewed = true;
  let live: NativeSessionInfo[] = [sessionFixture({ state: 'running' })];
  let refreshCalls = 0;
  let warmCalls = 0;
  let lastAllowAllIdleRunners: boolean | undefined;
  const rehydrated: Array<{
    owner: string;
    params: NativeSessionCreateParams;
    requester?: NativeSessionRequester;
    executable?: string;
  }> = [];

  const client: NativeHostDrainClient = {
    metadata: () => (skewed ? { hostUpdatePending: true } : {}),
    liveSessions: async () => live,
    refreshStaleHost: async (policy, options) => {
      refreshCalls += 1;
      lastAllowAllIdleRunners = options?.allowAllIdleRunners;
      assert.ok(policy);
      const kept = await policy(live);
      assert.equal(kept.size, 0);
      skewed = false;
      live = [];
      return { refreshed: true, busy: [] };
    },
    warm: async () => {
      warmCalls += 1;
    },
    create: async (owner, params, requester, executable) => {
      rehydrated.push({ owner, params, requester, executable });
      return sessionFixture({ id: 'session-1', state: 'idle' });
    },
  };

  const logs: string[] = [];
  const monitor = new NativeHostDrainMonitor(client, {
    pollIntervalMs: 60_000,
    onLog: (_level, message) => logs.push(message),
  });
  t.after(() => monitor.dispose());

  monitor.arm();
  monitor.arm(); // idempotent
  assert.equal(monitor.isArmed, true);

  // Running session: must not attempt retirement.
  await monitor.tick();
  assert.equal(refreshCalls, 0);
  assert.equal(monitor.isArmed, true);

  // Starting / waiting / approvalModePending / compacting sessions: must not attempt retirement.
  for (const active of [
    sessionFixture({ state: 'starting' }),
    sessionFixture({ state: 'waiting' }),
    sessionFixture({ state: 'idle', approvalModePending: 'bypass' }),
    sessionFixture({
      state: 'idle',
      contextCompactions: [
        {
          operationId: 'op-1',
          lineageId: 'lin-1',
          packetDigest: 'dig-1',
          nativeSessionId: 'native-1',
          focusSha256: 'hash',
          status: 'pending',
          requestedAt: new Date().toISOString(),
        },
      ],
    }),
  ]) {
    live = [active];
    await monitor.tick();
    assert.equal(refreshCalls, 0);
    assert.equal(monitor.isArmed, true);
  }

  // Once every live session is idle and resumable, monitor retires host cleanly, warms
  // replacement, re-hydrates the idle standalone session, and disarms.
  live = [
    sessionFixture({
      state: 'idle',
      name: 'harness-neon',
      model: 'gpt-5',
      approvalMode: 'bypass',
      effort: 'high',
      requestedByPrincipalId: 'alice',
      requestedByPrincipalGeneration: 2,
      nativeSessionHasInput: true,
    }),
  ];
  await monitor.tick();
  assert.equal(refreshCalls, 1);
  assert.equal(lastAllowAllIdleRunners, true);
  assert.equal(warmCalls, 1);
  assert.equal(monitor.isArmed, false);
  assert.equal(rehydrated.length, 1);
  assert.deepEqual(rehydrated[0], {
    owner: 'owner',
    params: {
      runner: 'codex',
      cwd: '/tmp/project',
      resumeSessionId: 'native-1',
      mode: 'default',
      model: 'gpt-5',
      approvalMode: 'bypass',
      effort: 'high',
    },
    requester: { principalId: 'alice', principalGeneration: 2 },
    executable: '/usr/bin/codex',
  });
  assert.ok(logs.some((line) => line.includes('Retired stale native host on idle')));
  assert.ok(logs.some((line) => line.includes('Re-hydrated 1/1 idle session(s)')));
});

test('NativeHostDrainMonitor keeps worker-managed and non-resumable idle sessions and continues re-hydrating after one failure', async (t) => {
  let live: NativeSessionInfo[] = [];
  let refreshCalls = 0;
  const createdIds: string[] = [];
  const logs: Array<{ level: 'info' | 'warn'; message: string }> = [];

  const client: NativeHostDrainClient = {
    metadata: () => ({ hostUpdatePending: true }),
    liveSessions: async () => live,
    refreshStaleHost: async (policy) => {
      refreshCalls += 1;
      const kept = policy ? await policy(live) : new Map<string, string>();
      if (kept.size > 0) return { refreshed: false, busy: [...kept.values()] };
      return { refreshed: true, busy: [] };
    },
    warm: async () => {},
    create: async (_owner, params) => {
      if (params.resumeSessionId === 'native-fail') throw new Error('workspace missing');
      createdIds.push(params.resumeSessionId ?? '');
      return sessionFixture({ state: 'idle' });
    },
  };

  const monitor = new NativeHostDrainMonitor(client, {
    pollIntervalMs: 60_000,
    onLog: (level, message) => logs.push({ level, message }),
  });
  t.after(() => monitor.dispose());
  monitor.arm();

  // Worker-managed and non-resumable sessions must NOT be retired automatically.
  for (const blocked of [
    sessionFixture({ id: 'worker-1', state: 'idle', workerManaged: true }),
    sessionFixture({
      id: 'no-resume',
      state: 'idle',
      capabilities: { ...sessionFixture().capabilities, resume: false },
    }),
    sessionFixture({ id: 'no-native-id', state: 'idle', nativeSessionId: '' }),
    sessionFixture({ id: 'empty-codex', state: 'idle', nativeSessionHasInput: false }),
    sessionFixture({
      id: 'old-cli',
      state: 'idle',
      capabilities: {
        ...sessionFixture().capabilities,
        resumeUnavailableReason: 'upgrade CLI',
      },
    }),
  ]) {
    assert.ok(drainIdleKeepReason(blocked));
    live = [blocked];
    await monitor.tick();
    assert.equal(refreshCalls, 0);
    assert.equal(monitor.isArmed, true);
  }

  // Two resumable standalone sessions: one fails re-hydration, the second still re-hydrates.
  const first = sessionFixture({ id: 's1', name: 'broken', nativeSessionId: 'native-fail' });
  const second = sessionFixture({
    id: 's2',
    name: 'sparks',
    nativeSessionId: 'native-ok',
    profileId: 'prof-1',
    accountContextId: 'acct-prof-1',
  });
  assert.equal(drainIdleKeepReason(first), undefined);
  assert.equal(drainIdleKeepReason(second), undefined);
  assert.deepEqual(buildDrainRehydrateLaunch(second).params, {
    runner: 'codex',
    cwd: '/tmp/project',
    resumeSessionId: 'native-ok',
    mode: 'default',
    profileId: 'prof-1',
    accountContextId: 'acct-prof-1',
  });

  live = [first, second];
  await monitor.tick();
  assert.equal(refreshCalls, 1);
  assert.deepEqual(createdIds, ['native-ok']);
  assert.equal(monitor.isArmed, false);
  assert.ok(
    logs.some(
      (entry) =>
        entry.level === 'warn' && entry.message.includes('Failed to re-hydrate idle session s1'),
    ),
  );
  assert.ok(
    logs.some(
      (entry) =>
        entry.level === 'info' && entry.message.includes('Re-hydrated 1/2 idle session(s)'),
    ),
  );
});

test('NativeHostDrainMonitor serializes concurrent ticks, disarms when host is current/absent, and stops on dispose', async () => {
  let releaseLive!: () => void;
  let liveCalls = 0;
  let refreshCalls = 0;
  let skewed = true;

  const client: NativeHostDrainClient = {
    metadata: () => (skewed ? { hostUpdatePending: true } : {}),
    liveSessions: async () => {
      liveCalls += 1;
      await new Promise<void>((resolve) => {
        releaseLive = resolve;
      });
      return [sessionFixture({ state: 'running' })];
    },
    refreshStaleHost: async () => {
      refreshCalls += 1;
      return { refreshed: false, busy: [] };
    },
    warm: async () => {},
    create: async () => sessionFixture({ state: 'idle' }),
  };

  const monitor = new NativeHostDrainMonitor(client, { pollIntervalMs: 60_000 });
  monitor.arm();
  const first = monitor.tick();
  const second = monitor.tick();
  assert.equal(first, second);
  releaseLive();
  await first;
  assert.equal(liveCalls, 1);
  assert.equal(refreshCalls, 0);

  // If the host is already current, monitor disarms without touching liveSessions.
  skewed = false;
  await monitor.tick();
  assert.equal(liveCalls, 1);
  assert.equal(monitor.isArmed, false);

  // Re-arming after disarm works until dispose(); dispose() prevents re-arming permanently.
  skewed = true;
  monitor.arm();
  assert.equal(monitor.isArmed, true);
  monitor.dispose();
  assert.equal(monitor.isArmed, false);
  monitor.arm();
  assert.equal(monitor.isArmed, false);
});

test('NativeHostDrainMonitor disarms cleanly when liveSessions reports host unavailable', async (t) => {
  const client: NativeHostDrainClient = {
    metadata: () => ({ hostUpdatePending: true }),
    liveSessions: async () => {
      throw Object.assign(new Error('Native host unavailable'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    },
    refreshStaleHost: async () => {
      throw new Error('should not be called');
    },
    warm: async () => {},
    create: async () => sessionFixture({ state: 'idle' }),
  };
  const monitor = new NativeHostDrainMonitor(client, { pollIntervalMs: 60_000 });
  t.after(() => monitor.dispose());
  monitor.arm();
  await monitor.tick();
  assert.equal(monitor.isArmed, false);
});

test('skewed session annotations mark only live sessions on skewed hosts', () => {
  const live = sessionFixture({ state: 'running', processStopped: false });
  const stopped = sessionFixture({ state: 'closed', processStopped: true });

  assert.equal(annotateSkewedSession(live, false).hostUpdatePending, undefined);
  assert.equal(annotateSkewedSession(live, true).hostUpdatePending, true);
  assert.equal(annotateSkewedSession(stopped, true).hostUpdatePending, undefined);

  const list = annotateSkewedReadOrList('list', [live, stopped], true);
  assert.equal(list[0].hostUpdatePending, true);
  assert.equal(list[1].hostUpdatePending, undefined);

  const delta: NativeConversationUpdate = {
    kind: 'delta',
    cursor: {
      sessionId: live.id,
      executionNodeId: live.executionNodeId,
      hostGeneration: 'h1',
      generation: live.generation,
      sequence: 1,
    },
    page: { events: [], cursor: 1, session: live },
  };
  const annotatedDelta = annotateSkewedConversationUpdate(delta, true);
  assert.equal(annotatedDelta.kind, 'delta');
  assert.equal(annotatedDelta.page.session?.hostUpdatePending, true);
});

test('refreshAndRehydrateStaleHost respects workerKeepPolicy and re-hydrates only resumable standalone sessions', async () => {
  const copilot = sessionFixture({
    id: 'copilot-1',
    name: 'copilot',
    state: 'idle',
    nativeSessionId: 'native-copilot-1',
  });
  const warmReviewer = sessionFixture({
    id: 'reviewer-1',
    workerManaged: true,
    state: 'idle',
    nativeSessionId: 'native-reviewer-1',
  });
  const devWorker = sessionFixture({
    id: 'dev-1',
    workerManaged: true,
    state: 'idle',
    nativeSessionId: 'native-dev-1',
  });
  const unresumable = sessionFixture({
    id: 'no-resume-1',
    state: 'idle',
    nativeSessionId: '',
  });

  const created: Array<{ owner: string; params: NativeSessionCreateParams }> = [];
  const rehydratedHooks: string[] = [];
  let live: NativeSessionInfo[] = [copilot, devWorker];
  let warmCalls = 0;

  const client: RefreshAndRehydrateClient = {
    refreshStaleHost: async (policy) => {
      const kept = policy ? await policy(live) : new Map<string, string>();
      if (kept.size > 0) {
        return {
          refreshed: false,
          busy: [...kept.entries()].map(([id, reason]) => `${id} (${reason})`),
        };
      }
      return { refreshed: true, busy: [] };
    },
    warm: async () => {
      warmCalls += 1;
    },
    create: async (owner, params) => {
      created.push({ owner, params });
      return sessionFixture({
        id: copilot.id,
        generation: 'gen-2',
        state: 'idle',
        nativeSessionId: params.resumeSessionId ?? '',
      });
    },
  };

  const workerKeepPolicy = async (workers: NativeSessionInfo[]) => {
    const kept = new Map<string, string>();
    for (const worker of workers) {
      if (worker.id === 'dev-1') kept.set(worker.id, 'dev worker of run 12345678');
    }
    return kept;
  };

  // Kept active worker blocks retirement.
  const blockedByWorker = await refreshAndRehydrateStaleHost(client, {
    workerKeepPolicy,
    onLog: () => undefined,
  });
  assert.equal(blockedByWorker.refreshed, false);
  assert.deepEqual(blockedByWorker.busy, ['dev-1 (dev worker of run 12345678)']);
  assert.equal(warmCalls, 0);
  assert.equal(created.length, 0);

  // Non-resumable standalone session also blocks retirement.
  live = [copilot, unresumable];
  const blockedByStandalone = await refreshAndRehydrateStaleHost(client, {
    workerKeepPolicy,
    onLog: () => undefined,
  });
  assert.equal(blockedByStandalone.refreshed, false);
  assert.deepEqual(blockedByStandalone.busy, [
    'no-resume-1 (session cannot be automatically resumed)',
  ]);
  assert.equal(warmCalls, 0);

  // Released warm reviewer + resumable standalone/Co-Pilot -> retires, warms, re-hydrates only standalone/Co-Pilot.
  live = [copilot, warmReviewer];
  const refreshed = await refreshAndRehydrateStaleHost(client, {
    workerKeepPolicy,
    onRehydrated: (session) => {
      rehydratedHooks.push(session.id);
    },
    onLog: () => undefined,
  });
  assert.deepEqual(refreshed, {
    refreshed: true,
    busy: [],
    warmed: true,
    rehydrateAttempted: 1,
    rehydrated: 1,
  });
  assert.equal(warmCalls, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].params.resumeSessionId, 'native-copilot-1');
  assert.deepEqual(rehydratedHooks, ['copilot-1']);
});

test('NativeHostDrainMonitor lets a worker keep policy release idle workers and reports re-hydrated sessions', async (t) => {
  const worker = sessionFixture({ id: 'worker-1', state: 'idle', workerManaged: true });
  const chat = sessionFixture({ id: 'chat-1', state: 'idle' });
  let kept = new Map([['worker-1', 'dev worker of run 12345678']]);
  let refreshed = false;
  const rehydrated: string[] = [];
  const client: NativeHostDrainClient = {
    metadata: () => (refreshed ? {} : { hostUpdatePending: true }),
    liveSessions: async () => [worker, chat],
    refreshStaleHost: async (policy) => {
      const busy = [...((await policy?.([worker, chat])) ?? new Map<string, string>()).values()];
      refreshed = busy.length === 0;
      return { refreshed, busy };
    },
    warm: async () => {},
    create: async () => chat,
  };
  const monitor = new NativeHostDrainMonitor(client, {
    pollIntervalMs: 60_000,
    workerKeepPolicy: async () => kept,
    onRehydrated: (session) => void rehydrated.push(session.id),
    onLog: () => undefined,
  });
  t.after(() => monitor.dispose());
  monitor.arm();

  await monitor.tick();
  assert.equal(refreshed, false);
  assert.equal(monitor.isArmed, true);

  kept = new Map();
  await monitor.tick();
  assert.equal(refreshed, true);
  assert.deepEqual(rehydrated, ['chat-1']);
  assert.equal(monitor.isArmed, false);
});

test('NativeHostDrainMonitor stops no session once disposed, however far its check got', async () => {
  const chat = sessionFixture({ id: 'chat-1', state: 'idle' });
  for (const disposeAt of ['liveSessions', 'refreshStaleHost'] as const) {
    let retired = false;
    const client: NativeHostDrainClient = {
      metadata: () => ({ hostUpdatePending: true }),
      liveSessions: async () => {
        if (disposeAt === 'liveSessions') monitor.dispose();
        return [chat];
      },
      refreshStaleHost: async (policy) => {
        monitor.dispose();
        const busy = [...((await policy?.([chat])) ?? new Map<string, string>()).values()];
        retired = busy.length === 0;
        return { refreshed: retired, busy };
      },
      warm: async () => assert.fail('no replacement host starts'),
      create: async () => assert.fail('nothing is resumed'),
    };
    const monitor = new NativeHostDrainMonitor(client, {
      pollIntervalMs: 60_000,
      onLog: () => undefined,
    });
    monitor.arm();
    await monitor.tick();
    assert.equal(retired, false, disposeAt);
  }
});
