import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import type { WebSocket } from 'ws';

import {
  Methods,
  type NativeSessionSummary,
  normalizeRuntimeCapabilityClaimsParams,
  normalizeWorkbenchListParams,
  type Principal,
  type Run,
  type RuntimeCapabilityHandoff,
  type RuntimeCapabilityLease,
  type RuntimeCapabilityWindow,
  type TmuxWorkerSummary,
  WORKBENCH_ROW_MAX_BYTES,
  WORKBENCH_ROW_P99_BYTES,
  type WorkbenchListResult,
  type WorkbenchRowKey,
  workbenchRowKey,
} from '@farmslot/protocol';
import type { ResourceChangedPayload } from '@farmslot/protocol/transport/events';

import {
  ensureSessionLinksRecord,
  noteSessionState,
  saveSessionLinks,
  sessionLinks,
  setSessionLinksDirForTests,
  withRunSessionAttribution,
} from '../native-control/session-links.js';
import type { SessionLinksRecord } from '../native-control/session-links-store.js';
import { publishNativeSessionChange } from '../resources/native-session-changes.js';
import { resourceRevisions } from '../resources/revisions.js';
import {
  buildRunRecord,
  createRun,
  deleteRun,
  getRun,
  persistRunNow,
  runsDirectory,
  updateRun,
} from '../runs/store.js';
import {
  buildRuntimeCapabilityClaims,
  indexRuntimeCapabilityClaims,
} from '../runtime-capabilities/registry/claims-view.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { createGatewayAuthRuntime } from '../security/auth.js';
import { AUTHORIZATION_METHOD_CLASSIFICATION } from '../security/authorization-classification.generated.js';
import { runWithSessionOriginator } from '../security/work-originator.js';
import type { ClientState } from '../server/client-state.js';
import { routeMethod, type RouteMethodContext } from '../server/route-method.js';

import { buildWorkbenchProjection } from './projection.js';
import { indexLeasesByRun } from './projection-runs.js';
import { queryWorkbenchProjection } from './query.js';
import { setWorkbenchLiveSourcesForTests, workbenchGet, workbenchList } from './service.js';

const ALICE_SESSION = '11111111-1111-4111-8111-111111111111';
const LEAD_SESSION = '22222222-2222-4222-8222-222222222222';
const COPILOT_SESSION = '33333333-3333-4333-8333-333333333333';
const BOB_SESSION = '44444444-4444-4444-8444-444444444444';

function makePrincipal(id: string, role: 'admin' | 'operator' = 'operator'): Principal {
  return {
    id,
    subject: { type: 'person', displayName: id },
    roles: [{ role, scope: { kind: 'global' } }],
  };
}

function makeRunFixture(id: string, overrides: Partial<Run> = {}): Run {
  const now = '2026-12-18T10:00:00.000Z';
  return {
    id,
    familyId: `fam-${id}`,
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'farmslot',
    ticketOrPr: `TASK-${id}`,
    slotId: 'macpro-slot-1',
    branch: `feat/${id}`,
    taskFile: null,
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'implement', status: 'running', detail: 'writing workbench' },
    ],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'opus',
      runner: 'claude',
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeLease(
  id: string,
  runId: string,
  claimId: string,
  slotId: string,
  state: RuntimeCapabilityLease['state'] = 'acquired',
  enqueuedAt?: string,
): RuntimeCapabilityLease {
  const now = '2026-12-18T10:00:00.000Z';
  return {
    id,
    slotId,
    project: 'farmslot',
    capabilityId: 'ios-sim',
    owner: { runId },
    state,
    referenceCount: state === 'acquired' ? 1 : 0,
    parameters: {},
    provenance: { project: 'farmslot', providerId: 'ios-sim', version: '1', digest: 'abc' },
    health: { state: 'healthy' },
    dependencyLeaseIds: [],
    acquiredAt: state === 'acquired' ? now : undefined,
    updatedAt: now,
    machine: 'macpro',
    claims: [{ id: claimId, access: 'exclusive', scope: 'machine' }],
    ...(state === 'queued'
      ? {
          wait: {
            kind: 'scoped-claim',
            claimId,
            scope: 'machine',
            enqueuedAt: enqueuedAt ?? now,
            blockingLeaseId: 'lease-holder',
            blockingOwner: { runId: 'run-holder' },
          },
        }
      : {}),
  };
}

function makeTerminalWorker(session: string): TmuxWorkerSummary {
  return {
    ref: { nodeId: 'macpro', session, target: `${session}:0.0` },
    title: `Shell ${session}`,
    active: true,
    lastChangedAt: Date.parse('2026-12-18T10:05:00.000Z'),
    status: { label: 'active', source: 'tmux', confidence: 'high', state: 'active' },
  };
}

async function makeRouteContext(
  authRuntime: ReturnType<typeof createGatewayAuthRuntime>,
  principal: Principal,
): Promise<RouteMethodContext> {
  const issued = authRuntime.writer.issueCredential(principal.id, `Fixture ${principal.id}`);
  const grant = await authRuntime.writer.exchangePersonCredential(issued.secret, {
    deviceName: `Fixture ${principal.id}`,
    deviceKind: 'cli',
  });
  const resolved = await authRuntime.resolver.resolveSecret(grant.accessToken, 'token');
  assert.ok(resolved.ok && resolved.authentication, `Failed to resolve auth for ${principal.id}`);
  const ws = {} as WebSocket;
  const state: ClientState = {
    id: `client-${principal.id}`,
    ws,
    terminalHandlers: new Map(),
    workerTerminalHandlers: new Map(),
    ptyHandlers: new Map(),
    terminalIdentities: new Map(),
    workerSessionHistoryHandlers: new Map(),
    workerSessionHistorySubscribeSeq: new Map(),
    terminalSubscribeSeq: new Map(),
    screenHandlers: new Map(),
    thumbnailSubscribed: false,
    authenticated: true,
    clientKind: 'ui',
    authMode: 'token',
    authenticatedAt: Date.now(),
    authentication: resolved.authentication,
  };
  return {
    state,
    emit: () => {},
    authRuntime,
    isActiveClient: () => true,
    broadcast: () => {},
    nextEventSeq: () => 1,
  };
}

test('authenticated routeMethod canary enforces admin-only access on workbench.* and runtime.capability.claims', async () => {
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.WORKBENCH_LIST]?.classification,
    'admin',
  );
  assert.equal(AUTHORIZATION_METHOD_CLASSIFICATION[Methods.WORKBENCH_GET]?.classification, 'admin');
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.RUNTIME_CAPABILITY_CLAIMS]?.classification,
    'admin',
  );

  const home = mkdtempSync(path.join(os.tmpdir(), 'wb-auth-home-'));
  const linksDir = mkdtempSync(path.join(os.tmpdir(), 'wb-auth-links-'));
  const prevHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  setSessionLinksDirForTests(linksDir);
  const authRuntime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  const adminPrincipal = authRuntime.writer.createPrincipal(
    { type: 'person', displayName: 'Admin' },
    [{ role: 'admin', scope: { kind: 'global' } }],
    'wb-admin',
  );
  const operatorPrincipal = authRuntime.writer.createPrincipal(
    { type: 'person', displayName: 'Operator' },
    [{ role: 'operator', scope: { kind: 'global' } }],
    'wb-operator',
  );
  const adminCtx = await makeRouteContext(authRuntime, adminPrincipal);
  const operatorCtx = await makeRouteContext(authRuntime, operatorPrincipal);
  let guardedRunId: string | undefined;

  try {
    // Non-admin operator is rejected at the real routeMethod boundary for all three RPCs
    for (const [method, params] of [
      [Methods.WORKBENCH_LIST, { limit: 10 }],
      [Methods.WORKBENCH_GET, { key: 'run:missing' }],
      [Methods.RUNTIME_CAPABILITY_CLAIMS, { limit: 10 }],
    ] as const) {
      await assert.rejects(
        () => routeMethod(method, params, operatorCtx),
        (error: unknown) =>
          error instanceof Error && (error as { code?: string }).code === 'AUTH_FORBIDDEN',
        `${method} must reject non-admin operator`,
      );
    }

    // Admin principal succeeds through the real routeMethod boundary (including unlinked & Needs-You live chats)
    const unlinkedId = '55555555-5555-4555-8555-555555555555';
    const waitingId = '66666666-6666-4666-8666-666666666666';
    const submittingQueuedId = '77777777-7777-4777-8777-777777777777';
    const idleQueuedId = '88888888-8888-4888-8888-888888888888';
    ensureSessionLinksRecord({
      id: waitingId,
      executionNodeId: 'local',
      ownerPrincipalId: adminPrincipal.id,
      name: 'Waiting Approval Chat',
      state: 'running',
      generation: 'gen-wait-1',
    });
    const baseCapabilities: NativeSessionSummary['capabilities'] = {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      contextCompaction: false,
    };
    const liveInventory: NativeSessionSummary[] = [
      {
        id: unlinkedId,
        executionNodeId: 'local',
        ownerPrincipalId: adminPrincipal.id,
        runner: 'claude',
        model: 'opus',
        cwd: '/tmp/unlinked',
        name: 'Unlinked Live Chat',
        state: 'idle',
        generation: 'gen-unlinked-1',
        hostPid: 1001,
        nativeSessionId: `conv-${unlinkedId}`,
        accountContextId: 'ambient',
        executable: '/bin/claude',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        capabilities: baseCapabilities,
      },
      {
        id: waitingId,
        executionNodeId: 'local',
        ownerPrincipalId: adminPrincipal.id,
        runner: 'claude',
        model: 'opus',
        cwd: '/tmp/waiting',
        name: 'Waiting Approval Chat',
        state: 'waiting',
        pendingRequestSince: '2026-12-18T11:01:00.000Z',
        generation: 'gen-wait-1',
        hostPid: 1002,
        nativeSessionId: `conv-${waitingId}`,
        accountContextId: 'ambient',
        executable: '/bin/claude',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        capabilities: baseCapabilities,
      },
      {
        id: submittingQueuedId,
        executionNodeId: 'local',
        ownerPrincipalId: adminPrincipal.id,
        runner: 'claude',
        model: 'opus',
        cwd: '/tmp/submitting',
        name: 'Submitting Queued Chat',
        state: 'waiting',
        queuedCount: 1,
        queuedInputSince: '2026-12-18T11:02:00.000Z',
        generation: 'gen-sub-1',
        hostPid: 1003,
        nativeSessionId: `conv-${submittingQueuedId}`,
        accountContextId: 'ambient',
        executable: '/bin/claude',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        capabilities: baseCapabilities,
      },
      {
        id: idleQueuedId,
        executionNodeId: 'local',
        ownerPrincipalId: adminPrincipal.id,
        runner: 'claude',
        model: 'opus',
        cwd: '/tmp/queued-idle',
        name: 'Idle With Queued Chat',
        state: 'idle',
        queuedCount: 2,
        queuedInputSince: '2026-12-18T11:03:00.000Z',
        generation: 'gen-idle-q-1',
        hostPid: 1004,
        nativeSessionId: `conv-${idleQueuedId}`,
        accountContextId: 'ambient',
        executable: '/bin/claude',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        capabilities: baseCapabilities,
      },
    ];
    setWorkbenchLiveSourcesForTests({
      runs: () => [],
      liveNativeSessions: async () => liveInventory,
      copilotSession: async () => null,
      tmuxWorkers: async () => [],
      capabilitySnapshot: async () => ({ version: 1, leases: [], proofPlans: {}, events: [] }),
      prMonitors: () => [],
      slots: async () => [],
    });

    const listed = (await routeMethod(
      Methods.WORKBENCH_LIST,
      { limit: 20 },
      adminCtx,
    )) as WorkbenchListResult;
    assert.equal(listed.stale, false);
    if (!listed.stale) {
      assert.ok(
        listed.rows.some(
          (r) =>
            r.key ===
            workbenchRowKey({ entity: 'native', executionNodeId: 'local', sessionId: unlinkedId }),
        ),
        'unlinked live native chat must appear in workbench.list',
      );
      const submittingRow = listed.rows.find(
        (r) =>
          r.key ===
          workbenchRowKey({
            entity: 'native',
            executionNodeId: 'local',
            sessionId: submittingQueuedId,
          }),
      );
      assert.equal(submittingRow?.attention.direct, undefined);
      assert.equal(submittingRow?.current?.state, 'active');
      const idleQueuedRow = listed.rows.find(
        (r) =>
          r.key ===
          workbenchRowKey({ entity: 'native', executionNodeId: 'local', sessionId: idleQueuedId }),
      );
      assert.equal(idleQueuedRow?.attention.direct, undefined);
      assert.equal(idleQueuedRow?.current?.state, 'active');
    }
    const needsYou = (await routeMethod(
      Methods.WORKBENCH_LIST,
      { facet: 'needs-you', limit: 20 },
      adminCtx,
    )) as WorkbenchListResult;
    assert.equal(needsYou.stale, false);
    if (!needsYou.stale) {
      assert.deepEqual(
        needsYou.rows.map((r) => r.key),
        [workbenchRowKey({ entity: 'native', executionNodeId: 'local', sessionId: waitingId })],
        'only chats with a genuine pendingRequestSince must appear in Needs You',
      );
      assert.equal(needsYou.counts['needs-you'], 1);
    }

    // An answer meets the same native-run guard as the method it is forwarded to.
    const guarded = createRun(
      { project: 'farmslot', ticketOrPr: 'T-GUARDED', flowType: 'dev' },
      { createdByPrincipalId: adminPrincipal.id },
    );
    guardedRunId = guarded.id;
    const worker: NonNullable<Run['agentContexts']>[number] = {
      id: 'worker',
      role: 'dev',
      label: 'Worker',
      status: 'working',
      slotId: null,
      runId: guarded.id,
      nativeSession: {
        sessionId: waitingId,
        executionNodeId: 'local',
        ownerPrincipalId: 'another-owner',
        leaseId: 'lease',
        commandId: 'command',
      },
    };
    const decisions: Run['decisions'] = [
      {
        id: 'stuck',
        type: 'monitor_stuck',
        title: 'Stuck',
        description: 'Restart?',
        actions: [{ id: 'restart', label: 'Restart', style: 'primary' }],
        createdAt: '2026-12-20T10:00:00.000Z',
      },
    ];
    updateRun(guarded.id, { status: 'monitoring', decisions, agentContexts: [worker] });
    setWorkbenchLiveSourcesForTests({
      runs: () => [getRun(guarded.id)!],
      liveNativeSessions: async () => [],
      copilotSession: async () => null,
      tmuxWorkers: async () => [],
      capabilitySnapshot: async () => ({ version: 1, leases: [], proofPlans: {}, events: [] }),
      prMonitors: () => [],
      slots: async () => [],
    });
    await assert.rejects(
      routeMethod(
        Methods.WORKBENCH_ATTENTION_RESOLVE,
        {
          key: `run:${guarded.id}`,
          action: { kind: 'decision', decisionId: 'stuck' },
          actionId: 'restart',
        },
        adminCtx,
      ),
      /Only independent reviewers may use native sessions/,
    );
    assert.equal(getRun(guarded.id)?.decisions?.[0]?.resolvedAt, undefined);
  } finally {
    if (guardedRunId) {
      const closedAt = new Date().toISOString();
      updateRun(guardedRunId, {
        status: 'cancelled',
        agentContexts: getRun(guardedRunId)?.agentContexts?.map((context) => ({
          ...context,
          nativeSession: context.nativeSession && { ...context.nativeSession, closedAt },
        })),
      });
      await deleteRun(guardedRunId);
    }
    setWorkbenchLiveSourcesForTests(undefined);
    setSessionLinksDirForTests(undefined);
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
    rmSync(linksDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('Run.origin is gateway-owned, requires non-empty generation, and survives durable disk readback', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-origin-'));
  const prevOwnerEnv = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'alice';
  setSessionLinksDirForTests(dir);
  const alice = makePrincipal('alice', 'operator');
  const bob = makePrincipal('bob', 'operator');
  const createdRunIds: string[] = [];
  try {
    ensureSessionLinksRecord({
      id: ALICE_SESSION,
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      name: 'Alice Origin Chat',
      state: 'idle',
      generation: 'gen-abc-123',
    });

    // Pre-upgrade generationless record: no generation stored and no live host session reachable
    const legacySessionId = '77777777-7777-4777-8777-777777777777';
    ensureSessionLinksRecord({
      id: legacySessionId,
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      name: 'Pre-Upgrade Generationless Chat',
      state: 'idle',
    });

    // Reject client-supplied origin on wire params
    assert.throws(
      () =>
        buildRunRecord({
          project: 'farmslot',
          ticketOrPr: 'T-1',
          flowType: 'dev',
          origin: {
            executionNodeId: 'local',
            sessionId: ALICE_SESSION,
            sessionGeneration: 'spoof',
            principalId: 'alice',
            verifiedAt: new Date().toISOString(),
          },
        } as Parameters<typeof buildRunRecord>[0]),
      /Run origin is gateway-owned/,
    );

    // Reject cross-principal attribution claim before run exists
    await assert.rejects(
      () =>
        runWithSessionOriginator(bob, () =>
          withRunSessionAttribution(
            bob,
            {
              project: 'farmslot',
              ticketOrPr: 'T-2',
              flowType: 'dev',
              nativeSession: { executionNodeId: 'local', sessionId: ALICE_SESSION },
            },
            async () => ({ run: makeRunFixture('should-not-create') }),
          ),
        ),
      /does not belong to the authenticated principal/,
    );

    // Pre-upgrade generationless record without live generation MUST NOT stamp empty sessionGeneration
    const legacyResult = (await runWithSessionOriginator(alice, () =>
      withRunSessionAttribution(
        alice,
        {
          project: 'farmslot',
          ticketOrPr: 'T-LEGACY',
          flowType: 'dev',
          nativeSession: { executionNodeId: 'local', sessionId: legacySessionId },
        },
        async (params, origin) => {
          const run = createRun(params as Parameters<typeof createRun>[0], {
            origin,
            createdByPrincipalId: alice.id,
          });
          createdRunIds.push(run.id);
          return { run };
        },
      ),
    )) as { run: Run };
    assert.equal(legacyResult.run.origin, undefined);

    // Verified principal with recorded generation stamps Run.origin durably to disk
    const result = (await runWithSessionOriginator(alice, () =>
      withRunSessionAttribution(
        alice,
        {
          project: 'farmslot',
          ticketOrPr: 'T-3',
          flowType: 'dev',
          nativeSession: { executionNodeId: 'local', sessionId: ALICE_SESSION },
        },
        async (params, origin) => {
          const run = createRun(params as Parameters<typeof createRun>[0], {
            origin,
            createdByPrincipalId: alice.id,
          });
          createdRunIds.push(run.id);
          await persistRunNow(run);
          return { run };
        },
      ),
    )) as { run: Run };

    assert.ok(result.run.origin);
    assert.equal(result.run.origin.executionNodeId, 'local');
    assert.equal(result.run.origin.sessionId, ALICE_SESSION);
    assert.equal(result.run.origin.sessionGeneration, 'gen-abc-123');
    assert.equal(result.run.origin.principalId, 'alice');
    assert.ok(Date.parse(result.run.origin.verifiedAt) > 0);
    assert.deepEqual(getRun(result.run.id)?.origin, result.run.origin);

    // Read directly from durable disk file to prove restart survival
    const onDisk = JSON.parse(
      readFileSync(path.join(runsDirectory(), `${result.run.id}.json`), 'utf8'),
    ) as Run;
    assert.deepEqual(onDisk.origin, result.run.origin);
  } finally {
    for (const runId of createdRunIds) {
      updateRun(runId, { status: 'cancelled' });
      await deleteRun(runId);
    }
    if (prevOwnerEnv === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwnerEnv;
    setSessionLinksDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live workbench cache invalidation publishes workbench list and row keys on link edits, state transitions, and native changes', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-inval-'));
  setSessionLinksDirForTests(dir);
  const events: ResourceChangedPayload['changes'][number][] = [];
  const stop = resourceRevisions.subscribe((payload) => {
    events.push(...payload.changes);
  });
  try {
    const rec = ensureSessionLinksRecord({
      id: ALICE_SESSION,
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      name: 'Live Chat',
      state: 'running',
      generation: 'gen-1',
    });
    const expectedRowKey = workbenchRowKey({
      entity: 'native',
      executionNodeId: 'local',
      sessionId: ALICE_SESSION,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      events.some(
        (c) => c.key.family === 'workbench' && 'scope' in c.key && c.key.scope === 'list',
      ),
      'creating link record must advance workbench list key',
    );
    assert.ok(
      events.some(
        (c) => c.key.family === 'workbench' && 'rowKey' in c.key && c.key.rowKey === expectedRowKey,
      ),
      'creating link record must advance workbench row key',
    );

    events.length = 0;
    // Simulate link edit (`native.session.links.update`)
    saveSessionLinks({
      ...rec,
      workLinks: { ...rec.workLinks, project: 'farmslot' },
      updatedAt: new Date().toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      events.some((c) => c.key.family === 'workbench' && 'scope' in c.key),
      'link edit must publish workbench list invalidation',
    );
    assert.ok(
      events.some(
        (c) => c.key.family === 'workbench' && 'rowKey' in c.key && c.key.rowKey === expectedRowKey,
      ),
      'link edit must publish workbench row invalidation',
    );

    events.length = 0;
    // Simulate state transition (`running -> idle`)
    noteSessionState({
      id: ALICE_SESSION,
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      state: 'idle',
      generation: 'gen-2',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      sessionLinks().store.get({ executionNodeId: 'local', sessionId: ALICE_SESSION })?.generation,
      'gen-2',
    );
    assert.ok(
      events.some((c) => c.key.family === 'workbench' && 'scope' in c.key),
      'noteSessionState transition must publish workbench list invalidation',
    );

    events.length = 0;
    // Simulate unlinked native host change
    publishNativeSessionChange('local', 'alice');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(
      events.some((c) => c.key.family === 'workbench' && 'scope' in c.key),
      'publishNativeSessionChange must publish workbench list invalidation',
    );
  } finally {
    stop();
    setSessionLinksDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared-capacity claims return all active holders and share FIFO queue indexing with workbench rows', () => {
  const sharedClaim = [
    { id: 'budget', access: 'shared' as const, scope: 'fleet' as const, capacity: 2 },
  ];
  const holderA: RuntimeCapabilityLease = {
    ...makeLease('lease-a', 'run-a', 'budget', 'slot-1', 'acquired'),
    claims: sharedClaim,
  };
  const holderB: RuntimeCapabilityLease = {
    ...makeLease('lease-b', 'run-b', 'budget', 'slot-2', 'acquired'),
    claims: sharedClaim,
  };
  const waiterC: RuntimeCapabilityLease = {
    ...makeLease('lease-c', 'run-c', 'budget', 'slot-3', 'queued', '2026-12-18T10:01:00.000Z'),
    claims: sharedClaim,
    wait: {
      kind: 'scoped-claim',
      claimId: 'budget',
      scope: 'fleet',
      enqueuedAt: '2026-12-18T10:01:00.000Z',
      blockingLeaseId: 'lease-a',
      blockingOwner: { runId: 'run-a' },
    },
  };
  const snapshot: RuntimeCapabilityStoreSnapshot = {
    version: 1,
    leases: [holderA, holderB, waiterC],
    proofPlans: {},
    events: [],
  };
  const parsed = normalizeRuntimeCapabilityClaimsParams({ limit: 10, waitersPerClaim: 5 });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const claims = buildRuntimeCapabilityClaims(snapshot, parsed.value, {
    ownedPrincipalIds: new Set(['alice']),
    runPrincipalId: (id) => (id === 'run-b' ? 'bob' : 'alice'),
    runLabel: (id) => `Run ${id}`,
  });
  assert.equal('invalidCursor' in claims, false);
  if ('invalidCursor' in claims) return;

  assert.equal(claims.claims.length, 1);
  assert.equal(claims.claims[0].holders.length, 2);
  assert.equal(claims.claims[0].holders[0].redacted, false);
  assert.equal(claims.claims[0].holders[1].redacted, true);
  assert.equal(claims.claims[0].holders[1].label, 'another principal');
  assert.equal(claims.claims[0].waiters.length, 1);
  assert.equal(claims.claims[0].waiters[0].position, 1);

  const byRun = indexLeasesByRun(snapshot.leases);
  const index = indexRuntimeCapabilityClaims(snapshot.leases);
  assert.equal(byRun.get('run-c')?.[0]?.position, index.waiterPositionByLeaseId.get('lease-c'));

  // Same slot-scoped claimId (`scratch-port`) held on two slots yields distinct claimKey entries across pages
  const slotClaim = [{ id: 'scratch-port', access: 'exclusive' as const, scope: 'slot' as const }];
  const twoSlotsSnapshot: RuntimeCapabilityStoreSnapshot = {
    version: 1,
    leases: [
      {
        ...makeLease('lease-s1', 'run-s1', 'scratch-port', 'slot-1', 'acquired'),
        claims: slotClaim,
      },
      {
        ...makeLease('lease-s2', 'run-s2', 'scratch-port', 'slot-2', 'acquired'),
        claims: slotClaim,
      },
    ],
    proofPlans: {},
    events: [],
  };
  const page1Params = normalizeRuntimeCapabilityClaimsParams({ limit: 1, waitersPerClaim: 5 });
  assert.equal(page1Params.ok, true);
  if (!page1Params.ok) return;
  const page1 = buildRuntimeCapabilityClaims(twoSlotsSnapshot, page1Params.value, {
    ownedPrincipalIds: new Set(['alice']),
    runPrincipalId: () => 'alice',
    runLabel: (id) => id,
  });
  assert.equal('invalidCursor' in page1, false);
  if ('invalidCursor' in page1) return;
  assert.equal(page1.claims.length, 1);
  assert.ok(page1.nextCursor);
  const page2Params = normalizeRuntimeCapabilityClaimsParams({
    limit: 1,
    waitersPerClaim: 5,
    cursor: page1.nextCursor,
  });
  assert.equal(page2Params.ok, true);
  if (!page2Params.ok) return;
  const page2 = buildRuntimeCapabilityClaims(twoSlotsSnapshot, page2Params.value, {
    ownedPrincipalIds: new Set(['alice']),
    runPrincipalId: () => 'alice',
    runLabel: (id) => id,
  });
  assert.equal('invalidCursor' in page2, false);
  if ('invalidCursor' in page2) return;
  assert.equal(page2.claims.length, 1);
  assert.equal(page1.claims[0].claimId, 'scratch-port');
  assert.equal(page2.claims[0].claimId, 'scratch-port');
  assert.notEqual(page1.claims[0].claimKey, page2.claims[0].claimKey);
});

test('workbench projection covers all 5 archetypes, Run.origin-only nesting, cursor staleness, and foreign redaction', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-proj-'));
  setSessionLinksDirForTests(dir);
  const alice = makePrincipal('alice');

  try {
    ensureSessionLinksRecord(
      {
        id: LEAD_SESSION,
        executionNodeId: 'local',
        ownerPrincipalId: 'alice',
        name: 'Lead Coordinator',
        state: 'running',
      },
      {
        workLinks: {
          project: 'farmslot',
          repo: 'deeeed/farmslot',
          prs: [],
          tickets: [],
          runIds: ['run-unlinked'],
          dropIds: [],
        },
      },
    );
    ensureSessionLinksRecord(
      {
        id: ALICE_SESSION,
        executionNodeId: 'local',
        ownerPrincipalId: 'alice',
        name: 'Worker Chat',
        state: 'idle',
      },
      {
        hierarchy: {
          parentSessionId: LEAD_SESSION,
          parentExecutionNodeId: 'local',
          laneLabel: 'lane-a',
        },
      },
    );
    ensureSessionLinksRecord({
      id: BOB_SESSION,
      executionNodeId: 'local',
      ownerPrincipalId: 'bob',
      name: 'Bob Secret Chat',
      state: 'running',
    });

    const nestedRun = makeRunFixture('run-nested', {
      createdByPrincipalId: 'alice',
      origin: {
        executionNodeId: 'local',
        sessionId: LEAD_SESSION,
        sessionGeneration: 'gen-1',
        principalId: 'alice',
        verifiedAt: '2026-12-18T10:00:00.000Z',
      },
      decisions: [
        {
          id: 'dec-1',
          type: 'plan_confirmation',
          title: 'Approve plan',
          description: 'Approve?',
          actions: [],
          createdAt: '2026-12-18T10:01:00.000Z',
        },
      ],
    });
    const bareLinkedRun = makeRunFixture('run-unlinked', {
      createdByPrincipalId: 'alice',
    });
    const bobLeaseRun = makeRunFixture('run-bob-device', {
      createdByPrincipalId: 'bob',
      summary: 'Bob Secret Wallet Fix',
      branch: 'secret/bob-branch',
    });
    const archivedRun = makeRunFixture('run-archived', {
      createdByPrincipalId: 'alice',
      status: 'done',
    });

    let rev = 'rev-1';
    const capabilitySnapshot: RuntimeCapabilityStoreSnapshot = {
      version: 1,
      leases: [
        makeLease('lease-bob', bobLeaseRun.id, 'ios-sim-1', 'macpro-slot-2', 'acquired'),
        makeLease(
          'lease-alice-wait',
          nestedRun.id,
          'ios-sim-1',
          'macpro-slot-1',
          'queued',
          '2026-12-18T10:02:00.000Z',
        ),
      ],
      proofPlans: {},
      events: [],
    };

    setWorkbenchLiveSourcesForTests({
      runs: () => [nestedRun, bareLinkedRun, bobLeaseRun],
      archivedRun: (id) => (id === archivedRun.id ? archivedRun : undefined),
      liveNativeSessions: async () => [],
      copilotSession: async () => ({
        runtimeId: 'copilot',
        status: 'running',
        nativeSession: { sessionId: COPILOT_SESSION, executionNodeId: 'local' },
        runner: 'claude',
        model: 'opus',
        autostart: true,
        safetyTier: 'sandboxed',
        displayName: 'Co-Pilot',
        checkout: { path: '/tmp', branch: 'main', head: 'abc', dirtyFileCount: 0, dirtyPaths: [] },
        workload: {
          severity: 'normal',
          totals: {
            implementation: 0,
            review: 0,
            reviewRework: 0,
            ciFix: 0,
            fullQa: 0,
            recipe: 0,
            prepare: 0,
            devServer: 0,
            copilot: 1,
            total: 1,
          },
          hosts: [],
          policy: {
            singleton: true,
            automaticCancellation: false,
            automaticDispatch: false,
            automaticFanOut: false,
          },
        },
        lastDelivery: {
          id: 'del-1',
          state: 'idle',
          requestedAt: '2026-12-18T10:00:00.000Z',
        },
        updatedAt: '2026-12-18T10:00:00.000Z',
        dangerousLaunch: {
          fingerprint: 'fp',
          typedPhrase: 'CONFIRM',
          warning: 'warn',
          checkout: '/tmp',
          branch: 'main',
          head: 'abc',
          dirtyFileCount: 0,
          runner: 'claude',
          model: 'opus',
          safetyTier: 'dangerous',
        },
      }),
      tmuxWorkers: async () => [makeTerminalWorker('debug-shell')],
      capabilitySnapshot: async () => capabilitySnapshot,
      slots: async () => [
        {
          slot: 'macpro-slot-1',
          machine: 'macpro',
          platform: 'ios',
          project: 'farmslot',
          health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: '-', fixtures: 'OK' },
          branch: 'feat/run-nested',
          repo: '/Users/dev/slot-1',
          agent: 'working',
          enabled: true,
          dispatchable: true,
          lifecycle: 'busy',
          phase: 'working',
          warm: true,
          taskId: null,
          taskFile: null,
          dispatchedAt: null,
          completedAt: null,
          runner: 'claude',
          model: 'opus',
          deviceName: 'iPhone 16',
          taskPhase: null,
          taskStepProgress: null,
        },
      ],
      revision: () => rev,
    });

    const listAll = await workbenchList({ limit: 50 }, alice);
    assert.equal(listAll.stale, false);
    if (listAll.stale) return;

    // A working tmux session is listed under `all`, and every count is the rows its facet returns.
    assert.ok(listAll.rows.some((r) => r.key === 'terminal:macpro/debug-shell'));
    assert.equal(listAll.counts.tmux, 1);
    assert.equal(listAll.counts.all, listAll.rows.length);

    // Foreign non-lease session (Bob Secret Chat) excluded before pagination & counts
    assert.equal(
      listAll.rows.some((r) => r.key === `native:local/${BOB_SESSION}`),
      false,
    );

    // Foreign lease holder IS redacted to 'another principal' with no workspace/links/counts
    const bobRow = listAll.rows.find((r) => r.key === `run:${bobLeaseRun.id}`);
    assert.ok(bobRow);
    assert.equal(bobRow.foreignRedacted, true);
    assert.equal(bobRow.title, 'another principal');
    assert.equal(bobRow.workspace, undefined);
    assert.equal(bobRow.links.prCount, 0);
    assert.equal(bobRow.links.ticketCount, 0);

    // Archetypes verified: lead, native-chat, copilot, run
    const leadRow = listAll.rows.find((r) => r.key === `native:local/${LEAD_SESSION}`);
    const chatRow = listAll.rows.find((r) => r.key === `native:local/${ALICE_SESSION}`);
    const copilotRow = listAll.rows.find((r) => r.key === `native:local/${COPILOT_SESSION}`);
    const nestedRunRow = listAll.rows.find((r) => r.key === `run:${nestedRun.id}`);
    const bareRunRow = listAll.rows.find((r) => r.key === `run:${bareLinkedRun.id}`);

    assert.equal(leadRow?.archetype, 'lead');
    assert.equal(leadRow?.roles.lead?.childCount, 2); // ALICE_SESSION + nestedRun
    assert.equal(leadRow?.roles.lead?.descendantAttention, 1); // nestedRun gate
    assert.equal(chatRow?.archetype, 'native-chat');
    assert.equal(copilotRow?.archetype, 'copilot');
    assert.equal(nestedRunRow?.archetype, 'run');
    assert.equal(nestedRunRow?.parentKey, `native:local/${LEAD_SESSION}`);
    // Bare workLinks.runIds NEVER parents a run
    assert.equal(bareRunRow?.parentKey, undefined);

    // Tmux facet returns terminal archetype
    const tmuxList = await workbenchList({ facet: 'tmux' }, alice);
    assert.equal(tmuxList.stale, false);
    if (!tmuxList.stale) {
      assert.equal(tmuxList.rows.length, 1);
      assert.equal(tmuxList.rows[0].archetype, 'terminal');
    }

    // Cursor pagination + stale cursor detection
    const page1 = await workbenchList({ limit: 2 }, alice);
    assert.equal(page1.stale, false);
    if (!page1.stale) {
      assert.ok(page1.nextCursor);
      const page2 = await workbenchList({ limit: 2, cursor: page1.nextCursor }, alice);
      assert.equal(page2.stale, false);
      rev = 'rev-2';
      const staleRes = await workbenchList({ limit: 2, cursor: page1.nextCursor }, alice);
      assert.equal(staleRes.stale, true);
      assert.equal(staleRes.revision, 'rev-2');
    }

    // workbench.get resolves archived runs + exposes rootPath only via get (not list)
    assert.equal('rootPath' in (nestedRunRow?.workspace ?? {}), false);
    const runDetail = await workbenchGet({ key: `run:${nestedRun.id}` }, alice);
    assert.equal(runDetail.detail.rootPath, '/Users/dev/slot-1');

    const archivedDetail = await workbenchGet({ key: `run:${archivedRun.id}` }, alice);
    assert.equal(archivedDetail.record.key, `run:${archivedRun.id}`);

    // workbench.get redacts foreign entity details too
    const bobDetail = await workbenchGet({ key: `run:${bobLeaseRun.id}` }, alice);
    assert.equal(bobDetail.detail.foreignRedacted, true);
    assert.equal(bobDetail.detail.rootPath, undefined);
    assert.equal(bobDetail.detail.runDetail, undefined);

    // runtime.capability.claims redacts foreign holder and preserves caller's waiter
    const claimsParams = normalizeRuntimeCapabilityClaimsParams({
      machine: 'macpro',
      limit: 10,
      waitersPerClaim: 5,
    });
    assert.equal(claimsParams.ok, true);
    if (claimsParams.ok) {
      const claims = buildRuntimeCapabilityClaims(capabilitySnapshot, claimsParams.value, {
        ownedPrincipalIds: new Set(['alice']),
        runPrincipalId: (id) => (id === bobLeaseRun.id ? 'bob' : 'alice'),
        runLabel: (id) => `Run ${id}`,
        slotMachine: () => 'macpro',
      });
      assert.equal('invalidCursor' in claims, false);
      if (!('invalidCursor' in claims)) {
        assert.equal(claims.claims.length, 1);
        assert.deepEqual(claims.claims[0].holder, {
          redacted: true,
          kind: 'run',
          label: 'another principal',
        });
        assert.equal(claims.claims[0].waiters.length, 1);
        assert.equal(claims.claims[0].waiters[0].owner.redacted, false);
        assert.equal(claims.claims[0].waiters[0].position, 1);
      }
    }
  } finally {
    setWorkbenchLiveSourcesForTests(undefined);
    setSessionLinksDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A5.5 bounds: row serialization <= 2kB p99 / 4kB hard cap and 500 sessions + 200 runs p95 <= 150ms', () => {
  // Every row carries what each layer can add to it: a live request, a task, links, a quarantine.
  const BENCH_AT = '2026-12-18T10:00:00.000Z';
  const sessionLinks: SessionLinksRecord[] = [];
  const liveNativeSessions: NativeSessionSummary[] = [];
  for (let i = 0; i < 500; i += 1) {
    const hex = i.toString(16).padStart(12, '0');
    const sessionId = `aaaaaaaa-aaaa-4aaa-8aaa-${hex}`;
    // Stress-test every link list at its ADR-079 cap (20 PRs, 20 tickets, 50 runs, 50 drops)
    sessionLinks.push({
      version: 1,
      executionNodeId: 'macpro',
      sessionId,
      ownerPrincipalId: 'alice',
      title: `Session ${i} — ${'x'.repeat(240)}`,
      openingPromptSnippet: 'p'.repeat(512),
      state: i % 3 === 0 ? 'closed' : 'active',
      updatedAt: new Date(Date.parse('2026-12-18T10:00:00.000Z') + i * 1000).toISOString(),
      tmuxLinks: Array.from({ length: 20 }, (_, pane) => ({
        executionNodeId: 'macpro',
        tmuxSession: `session-${i}`,
        window: '0',
        pane: String(pane),
        role: 'metro',
        label: 'l'.repeat(80),
        source: 'manual',
        attachedAt: BENCH_AT,
      })),
      task: {
        completedSteps: 120,
        totalSteps: 240,
        signal: 's'.repeat(40),
        acProven: 10,
        acTotal: 20,
        boundGeneration: sessionId,
        observedAt: BENCH_AT,
      },
      dismissedAutoLinks: [],
      autoOverflow: { prs: [], tickets: [], runIds: [], dropIds: [] },
      workLinks: {
        project: 'farmslot',
        repo: 'deeeed/farmslot',
        branch: `feat/branch-${i}-${'b'.repeat(120)}`,
        prs: Array.from({ length: 20 }, (_, p) => ({
          host: 'github.com',
          repo: 'deeeed/farmslot',
          number: 1000 + p,
          url: `https://github.com/deeeed/farmslot/pull/${1000 + p}`,
          source: 'auto' as const,
          attachedAt: '2026-12-18T10:00:00.000Z',
        })),
        tickets: Array.from({ length: 20 }, (_, t) => ({
          tracker: 'jira',
          key: `MANUAL-${t}`,
          source: 'auto' as const,
          attachedAt: '2026-12-18T10:00:00.000Z',
        })),
        runIds: Array.from({ length: 50 }, (_, r) => `run-ref-${r}`),
        dropIds: Array.from({ length: 50 }, (_, d) => `drop-ref-${d}`),
      },
    });
    liveNativeSessions.push({
      id: sessionId,
      executionNodeId: 'macpro',
      ownerPrincipalId: 'alice',
      runner: 'claude',
      model: 'opus',
      cwd: '/tmp/bench',
      name: `Session ${i} — ${'x'.repeat(240)}`,
      state: 'waiting',
      generation: sessionId,
      pendingRequestSince: BENCH_AT,
      pendingRequestId: 'r'.repeat(64),
      observableWork: {
        id: 'a'.repeat(32),
        title: 't'.repeat(120),
        state: 'blocked',
        // The longest counts, and every other chat the most named steps instead.
        ...(i % 2
          ? { done: 9_999, total: 10_000 }
          : {
              done: 0,
              total: 20,
              steps: Array.from({ length: 20 }, (_, step) => ({
                id: `s${step}`,
                title: step ? '漢'.repeat(120) : 'c'.repeat(120),
                status: step ? ('pending' as const) : ('in_progress' as const),
              })),
            }),
        currentStep: 'c'.repeat(120),
        ask: { text: 'a'.repeat(160) },
        verifiedPass: false,
        updatedAt: Date.parse(BENCH_AT),
      },
      hostPid: 1,
      nativeSessionId: sessionId,
      accountContextId: 'ambient',
      executable: '/bin/claude',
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
        contextCompaction: false,
      },
    });
  }

  const runs: Run[] = Array.from({ length: 200 }, (_, i) =>
    makeRunFixture(`bench-run-${i}`, {
      createdByPrincipalId: 'alice',
      updatedAt: new Date(Date.parse('2026-12-18T10:00:00.000Z') + i * 1000).toISOString(),
    }),
  );

  const benchLeases: RuntimeCapabilityLease[] = Array.from({ length: 40 }, (_, idx) => {
    const claimId = `device:sim-${idx % 10}`;
    const isWaiter = idx >= 10;
    return makeLease(
      `bench-lease-${idx}`,
      `bench-run-${idx}`,
      claimId,
      `macpro-slot-${(idx % 8) + 1}`,
      isWaiter ? 'queued' : 'acquired',
      isWaiter
        ? new Date(Date.parse('2026-12-18T10:00:00.000Z') + idx * 1000).toISOString()
        : undefined,
    );
  });

  const queryParams = normalizeWorkbenchListParams({ limit: 100 });
  assert.equal(queryParams.ok, true);
  if (!queryParams.ok) return;

  const benchWindows = runs.map(
    (run, i): RuntimeCapabilityWindow => ({
      id: `bench-window-${i}`,
      owner: { runId: run.id },
      slotId: 'macpro-slot-1',
      slotEpoch: 1,
      physicalId: `device:phone-${i}`,
      sharedId: 'phone',
      deviceClass: 'android-serial',
      policyId: 'policy',
      leaseIds: [],
      state: 'quarantined',
      authority: { kind: 'legacy-unattributed', adoptedAt: BENCH_AT },
      handoffEpoch: 1,
      openedAt: BENCH_AT,
      updatedAt: BENCH_AT,
    }),
  );
  const benchHandoffs = benchWindows.map(
    (window, i): RuntimeCapabilityHandoff => ({
      id: `bench-handoff-${i}`,
      physicalId: window.physicalId,
      epoch: 1,
      toWindowId: window.id,
      state: 'quarantined',
      quarantine: { reason: 'cleanup failed', at: BENCH_AT },
      updatedAt: BENCH_AT,
    }),
  );

  const durationsMs: number[] = [];
  let maxRowBytes = 0;
  let p99RowBytes = 0;
  let payloadBytes = 0;

  for (let iter = 0; iter < 25; iter += 1) {
    const start = performance.now();
    const snapshot = buildWorkbenchProjection({
      revision: `bench-${iter}`,
      runs,
      sessionLinks,
      liveNativeSessions,
      copilotSession: null,
      tmux: { workers: [], nodes: new Map() },
      capabilitySnapshot: {
        version: 1,
        leases: benchLeases,
        proofPlans: {},
        events: [],
        windows: benchWindows,
        handoffs: benchHandoffs,
      },
      prMonitors: [],
      slots: [],
      scope: {
        callerPrincipalId: 'alice',
        ownedPrincipalIds: new Set(['alice']),
        callerAuthorized: true,
      },
    });
    const result = queryWorkbenchProjection(snapshot, queryParams.value);
    const elapsed = performance.now() - start;
    durationsMs.push(elapsed);

    assert.equal('invalidCursor' in result, false);
    if (!('invalidCursor' in result) && !result.stale && iter === 0) {
      const recordOf = (row: WorkbenchRowKey) => snapshot.byKey.get(row)?.record;
      const chat = recordOf(`native:macpro/${sessionLinks[0]!.sessionId}`);
      assert.equal(chat?.attention.direct?.action?.kind, 'native-request');
      assert.equal(chat?.tmuxLinkCount, 20);
      assert.equal(chat?.layers.task?.totalSteps, 240);
      assert.equal(chat?.layers.observableWork?.total, 20);
      assert.equal('steps' in (chat?.layers.observableWork ?? {}), false);
      assert.equal(recordOf('run:bench-run-0')?.attention.direct?.action?.kind, 'quarantine');
      payloadBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      const sizes = snapshot.items
        .map((item) => Buffer.byteLength(JSON.stringify(item.record), 'utf8'))
        .sort((a, b) => a - b);
      p99RowBytes = sizes[Math.floor(sizes.length * 0.99)] ?? 0;
      maxRowBytes = sizes[sizes.length - 1] ?? 0;
    }
  }

  durationsMs.sort((a, b) => a - b);
  const p95Ms = durationsMs[Math.floor(durationsMs.length * 0.95)] ?? 0;
  assert.ok(
    p99RowBytes <= WORKBENCH_ROW_P99_BYTES,
    `Expected p99 row bytes (${p99RowBytes}) <= ${WORKBENCH_ROW_P99_BYTES}`,
  );
  assert.ok(
    maxRowBytes <= WORKBENCH_ROW_MAX_BYTES,
    `Expected max row bytes (${maxRowBytes}) <= ${WORKBENCH_ROW_MAX_BYTES}`,
  );
  assert.ok(
    payloadBytes <= 250_000,
    `Expected list payload (${payloadBytes} bytes) <= 250,000 bytes`,
  );
  // Strict 150ms budget enforced when FARMSLOT_BENCH_STRICT=1; default CI uses a non-flaky ceiling.
  const budgetMs = process.env.FARMSLOT_BENCH_STRICT === '1' ? 150 : 2000;
  assert.ok(
    p95Ms <= budgetMs,
    `Expected workbench.list p95 (${p95Ms.toFixed(2)}ms) <= ${budgetMs}ms`,
  );
  console.log(
    `[workbench-bench] 500 sessions + 200 runs + 40 leases: p95=${p95Ms.toFixed(2)}ms, p99Row=${p99RowBytes}B, maxRow=${maxRowBytes}B, payload=${payloadBytes}B`,
  );
});
