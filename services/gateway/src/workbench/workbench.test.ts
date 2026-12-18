import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  Methods,
  normalizeRuntimeCapabilityClaimsParams,
  normalizeWorkbenchListParams,
  type Principal,
  type Run,
  type RuntimeCapabilityLease,
  type TmuxWorkerSummary,
  WORKBENCH_ROW_MAX_BYTES,
  WORKBENCH_ROW_P99_BYTES,
} from '@farmslot/protocol';

import {
  ensureSessionLinksRecord,
  setSessionLinksDirForTests,
  withRunSessionAttribution,
} from '../native-control/session-links.js';
import type { SessionLinksRecord } from '../native-control/session-links-store.js';
import { buildRunRecord, createRun, deleteRun, getRun, updateRun } from '../runs/store.js';
import { buildRuntimeCapabilityClaims } from '../runtime-capabilities/registry/claims-view.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { AUTHORIZATION_METHOD_CLASSIFICATION } from '../security/authorization-classification.generated.js';
import { runWithSessionOriginator } from '../security/work-originator.js';

import { buildWorkbenchProjection } from './projection.js';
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

test('admin-only authorization classifies workbench.list, workbench.get, and runtime.capability.claims as admin', () => {
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.WORKBENCH_LIST]?.classification,
    'admin',
  );
  assert.equal(AUTHORIZATION_METHOD_CLASSIFICATION[Methods.WORKBENCH_GET]?.classification, 'admin');
  assert.equal(
    AUTHORIZATION_METHOD_CLASSIFICATION[Methods.RUNTIME_CAPABILITY_CLAIMS]?.classification,
    'admin',
  );
});

test('Run.origin is gateway-owned, stamped once at run.create after ADR-079 check, and persisted', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-origin-'));
  const prevOwnerEnv = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'alice';
  setSessionLinksDirForTests(dir);
  const alice = makePrincipal('alice', 'operator');
  const bob = makePrincipal('bob', 'operator');
  let createdRunId: string | undefined;
  try {
    ensureSessionLinksRecord({
      id: ALICE_SESSION,
      executionNodeId: 'local',
      ownerPrincipalId: 'alice',
      name: 'Alice Origin Chat',
      state: 'idle',
      generation: 'gen-abc-123',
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

    // Verified principal stamps Run.origin durably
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
          createdRunId = run.id;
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
  } finally {
    if (createdRunId) {
      updateRun(createdRunId, { status: 'cancelled' });
      await deleteRun(createdRunId);
    }
    if (prevOwnerEnv === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = prevOwnerEnv;
    setSessionLinksDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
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

    // Terminal is excluded from default `all` facet (visible only under `tmux` / `kind=terminal`)
    assert.equal(
      listAll.rows.some((r) => r.archetype === 'terminal'),
      false,
    );
    assert.equal(listAll.counts.tmux, 1);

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
  const sessionLinks: SessionLinksRecord[] = [];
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
  }

  const runs: Run[] = Array.from({ length: 200 }, (_, i) =>
    makeRunFixture(`bench-run-${i}`, {
      createdByPrincipalId: 'alice',
      updatedAt: new Date(Date.parse('2026-12-18T10:00:00.000Z') + i * 1000).toISOString(),
    }),
  );

  const queryParams = normalizeWorkbenchListParams({ limit: 100 });
  assert.equal(queryParams.ok, true);
  if (!queryParams.ok) return;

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
      liveNativeSessions: [],
      copilotSession: null,
      tmuxWorkers: [],
      capabilitySnapshot: { version: 1, leases: [], proofPlans: {}, events: [] },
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
  assert.ok(p95Ms <= 150, `Expected workbench.list p95 (${p95Ms.toFixed(2)}ms) <= 150ms`);
  console.log(
    `[workbench-bench] 500 sessions + 200 runs: p95=${p95Ms.toFixed(2)}ms, p99Row=${p99RowBytes}B, maxRow=${maxRowBytes}B, payload=${payloadBytes}B`,
  );
});
