import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import { NATIVE_WORKER_CANCEL, NATIVE_WORKER_ENSURE } from '@farmslot/agent-runtime/native';
import {
  isNativeHostVersionSkewError,
  NATIVE_HOST_VERSION_SKEW,
} from '@farmslot/agent-runtime/native/host-unavailable';
import {
  type AgentContext,
  contextIdFor,
  nativeWorkerBindingIsHeld,
  type NativeWorkerSessionBinding,
  type Run,
} from '@farmslot/protocol';

import '../../runtime/mock-pty.test-support.js';

// The real run store and its ownership guards, under an isolated home with a native owner.
const home = await mkdtemp(path.join(tmpdir(), 'unsent-reservation-'));
const keys = ['FARMSLOT_HOME', 'FARMSLOT_RUNS_DIR', 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID'] as const;
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_RUNS_DIR = path.join(home, 'runs');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'automation';
const created: Run[] = [];
let routeNativeOverride:
  | ((owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>)
  | null = null;
const node = await import('./node.js');
mock.module('./node.js', {
  namedExports: {
    ...node,
    routeNativeExecution: async (
      ownerId: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      if (routeNativeOverride) return routeNativeOverride(ownerId, method, params);
      throw new Error(`Unexpected native RPC ${method}`);
    },
  },
});
after(async () => {
  try {
    for (const run of created) {
      const completedAt = new Date().toISOString();
      const current = getRun(run.id);
      const settled = updateRun(run.id, {
        status: 'done',
        completedAt,
        ...(current?.reviewWorkspace
          ? { reviewWorkspace: { ...current.reviewWorkspace, cleanedAt: completedAt } }
          : {}),
        agentContexts: current?.agentContexts?.map((context) => ({
          ...context,
          nativeSession: context.nativeSession
            ? {
                ...context.nativeSession,
                closedAt: completedAt,
                releasedAt: completedAt,
                recovery: undefined,
              }
            : undefined,
        })),
      });
      await persistRunNow(settled);
      await deleteRun(run.id);
    }
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
const { CredentialStoreRuntime, CredentialStoreWriter } =
  await import('@farmslot/credential-store');
const writer = new CredentialStoreWriter(new CredentialStoreRuntime({ FARMSLOT_HOME: home }), true);
const owner = writer.createPrincipal({ type: 'service', displayName: 'automation' }, [
  { role: 'admin', scope: { kind: 'global' } },
]);
writer.issueCredential(owner.id, 'fixture');
const { runWithSessionOriginator } = await import('../../security/work-originator.js');
const { upsertAgentContext } = await import('../../agents/contexts.js');
const { createRun, deleteRun, getRun, persistRunNow, updateRun } =
  await import('../../runs/store.js');
const { ensureNativeWorkerWithHostWait } = await import('./host-skew-launch.js');
const { fallbackWarmReviewWorkspaceToFreshSession } =
  await import('./review-workspace-fallback.js');
const { forgetUnsentNativeLaunch, forgetUnsentNativeReservation } =
  await import('./worker-unsent-reservation.js');
const contextId = contextIdFor('primary');

/** A native dispatch's reservation recorded through the real store, before ENSURE was sent. */
function reservedRun(): { run: Run; binding: NativeWorkerSessionBinding } {
  const run = runWithSessionOriginator(owner, () =>
    createRun({
      flowType: 'dev',
      project: 'fixture',
      ticketOrPr: `PROJ-${Date.now()}`,
      transport: 'native',
    }),
  );
  created.push(run);
  const binding: NativeWorkerSessionBinding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    launchDigest: 'digest-of-the-refused-launch',
    safetyTier: 'sandboxed',
  };
  const context: AgentContext = {
    id: contextId,
    runId: run.id,
    slotId: 'unsent-slot',
    role: 'primary',
    label: 'Primary',
    status: 'launching',
    taskFile: 'tasks/unsent/TASK.md',
    runner: 'claude',
    model: 'sonnet',
    nativeSession: binding,
  };
  return { run: updateRun(run.id, { slotId: 'unsent-slot', agentContexts: [context] }), binding };
}

test('an unsent launch is forgotten in one write the store guard admits', async () => {
  const { run, binding } = reservedRun();
  // The store never lets a held reservation be dropped; forgetting keeps its session and lease.
  assert.throws(
    () =>
      updateRun(run.id, {
        agentContexts: [{ ...run.agentContexts![0]!, nativeSession: undefined }],
      }),
    /Native worker ownership cannot be discarded/,
  );
  await forgetUnsentNativeLaunch({
    runId: run.id,
    role: 'primary',
    contextId,
    binding,
    checkRun: () => {},
  });
  const context = getRun(run.id)!.agentContexts![0]!;
  assert.equal(context.nativeSession?.sessionId, binding.sessionId);
  assert.equal(context.nativeSession?.leaseId, binding.leaseId);
  assert.equal(context.nativeSession?.launchDigest, undefined);
  assert.equal(context.nativeSession?.safetyTier, undefined);
  assert.equal(context.nativeSessionHistory, undefined, 'no session is invented for history');
});

test('a superseded attempt leaves the reservation its replay may be reusing', async () => {
  const { run, binding } = reservedRun();
  await assert.rejects(
    forgetUnsentNativeLaunch({
      runId: run.id,
      role: 'primary',
      contextId,
      binding,
      checkRun: () => {
        throw new Error('Native worker dispatch generation changed');
      },
    }),
    /generation changed/,
  );
  const context = getRun(run.id)!.agentContexts![0]!;
  assert.equal(context.nativeSession?.launchDigest, binding.launchDigest);
});

test('forgetUnsentNativeReservation releases an unadmitted primary reservation on NATIVE_HOST_VERSION_SKEW and allows clean dispatch replay', async () => {
  const { run, binding } = reservedRun();
  assert.equal(nativeWorkerBindingIsHeld(binding), true);

  routeNativeOverride = async (_ownerId, method) => {
    if (method === NATIVE_WORKER_ENSURE) {
      throw Object.assign(new Error('Native host runtime is draining an older version'), {
        code: NATIVE_HOST_VERSION_SKEW,
      });
    }
    throw new Error(`Unexpected native RPC ${method}`);
  };
  try {
    await assert.rejects(
      ensureNativeWorkerWithHostWait({
        runId: run.id,
        binding,
        runner: 'claude',
        model: 'sonnet',
        cwd: '/tmp/fixture-repo',
        launch: {
          leaseId: binding.leaseId,
          environment: { set: {}, unset: [] },
          safetyTier: 'sandboxed',
        },
        hostSkewWaitBudgetMs: 0,
        admission: async () => {},
        checkCancel: () => {},
        checkedSession: (info) => info,
        refuseUnsentLaunch: async () => {},
        clearUnsentReservation: () =>
          forgetUnsentNativeReservation({
            runId: run.id,
            role: 'primary',
            contextId,
            binding,
            checkRun: () => {},
          }),
      }),
      (error) => {
        assert.equal(
          isNativeHostVersionSkewError(error),
          true,
          'real NATIVE_HOST_VERSION_SKEW refusal must surface instead of store ownership error',
        );
        return true;
      },
    );
  } finally {
    routeNativeOverride = null;
  }

  const cleared = getRun(run.id)!.agentContexts!.find((item) => item.id === contextId)!;
  assert.equal(cleared.nativeSession, undefined);
  assert.equal(nativeWorkerBindingIsHeld(cleared.nativeSession), false);
  assert.equal(cleared.nativeSessionHistory, undefined);

  // Subsequent dispatch replay reserves a fresh sessionId/leaseId without tripping the store guard.
  const replayedBinding: NativeWorkerSessionBinding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    safetyTier: 'sandboxed',
  };
  const replayed = await upsertAgentContext(run.id, 'primary', {
    id: contextId,
    status: 'launching',
    nativeSession: replayedBinding,
  });
  assert.equal(replayed?.nativeSession?.sessionId, replayedBinding.sessionId);
  assert.equal(replayed?.nativeSession?.leaseId, replayedBinding.leaseId);
  assert.equal(nativeWorkerBindingIsHeld(replayed?.nativeSession), true);
});

test('forgetUnsentNativeReservation releases an unadmitted warm reviewer reservation without disturbing a held primary worker and allows review replay', async () => {
  const { run, binding: primaryBinding } = reservedRun();
  const admittedPrimary: NativeWorkerSessionBinding = {
    ...primaryBinding,
    generation: 'gen-worker-1',
    acceptedAt: new Date().toISOString(),
  };
  const reviewContextId = 'review-loop-1-abc';
  const warmReviewBinding: NativeWorkerSessionBinding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    generation: 'gen-source-1',
    handoffFrom: {
      runId: 'prior-run-id',
      contextId: 'review-prior',
      leaseId: randomUUID(),
    },
    launchDigest: 'digest-warm-review',
    launchRequestedAt: new Date().toISOString(),
    safetyTier: 'sandboxed',
  };
  updateRun(run.id, {
    agentContexts: [
      { ...run.agentContexts![0]!, status: 'working', nativeSession: admittedPrimary },
      {
        id: reviewContextId,
        runId: run.id,
        slotId: 'unsent-slot',
        role: 'review',
        label: 'Review',
        status: 'launching',
        taskFile: 'tasks/unsent/REVIEW.md',
        runner: 'codex',
        model: 'gpt-5.3-codex',
        runnerSessionId: 'source-conversation-id',
        nativeSession: warmReviewBinding,
      },
    ],
  });

  await forgetUnsentNativeReservation({
    runId: run.id,
    role: 'review',
    contextId: reviewContextId,
    binding: warmReviewBinding,
    checkRun: () => {},
  });

  const updatedRun = getRun(run.id)!;
  const primaryAfter = updatedRun.agentContexts!.find((item) => item.id === contextId)!;
  const reviewAfter = updatedRun.agentContexts!.find((item) => item.id === reviewContextId)!;
  assert.equal(primaryAfter.nativeSession?.sessionId, admittedPrimary.sessionId);
  assert.equal(primaryAfter.nativeSession?.leaseId, admittedPrimary.leaseId);
  assert.equal(nativeWorkerBindingIsHeld(primaryAfter.nativeSession), true);
  assert.equal(reviewAfter.nativeSession, undefined);
  assert.equal(nativeWorkerBindingIsHeld(reviewAfter.nativeSession), false);
  assert.equal(reviewAfter.runnerSessionId, null);

  // Subsequent review replay binds a fresh session cleanly.
  const nextReviewBinding: NativeWorkerSessionBinding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    safetyTier: 'sandboxed',
  };
  const replayedReview = await upsertAgentContext(run.id, 'review', {
    id: reviewContextId,
    status: 'launching',
    nativeSession: nextReviewBinding,
  });
  assert.equal(replayedReview?.nativeSession?.sessionId, nextReviewBinding.sessionId);
  assert.equal(replayedReview?.nativeSession?.leaseId, nextReviewBinding.leaseId);
});

test('genuinely admitted or held bindings still reject nativeSession: undefined even with releaseUnsentNativeReservation', async () => {
  const now = new Date().toISOString();
  const cases: Array<{
    label: string;
    mutate: (b: NativeWorkerSessionBinding) => NativeWorkerSessionBinding;
  }> = [
    { label: 'admitted generation', mutate: (b) => ({ ...b, generation: 'gen-1' }) },
    { label: 'accepted command', mutate: (b) => ({ ...b, generation: 'gen-1', acceptedAt: now }) },
    {
      label: 'completed warm handoff',
      mutate: (b) => ({
        ...b,
        generation: 'gen-1',
        handoffFrom: { runId: 'prior', contextId: 'review', leaseId: randomUUID() },
        handoffCompletedAt: now,
      }),
    },
    {
      label: 'pending stopped-worker recovery',
      mutate: (b) => ({
        ...b,
        generation: 'gen-1',
        closedAt: now,
        recovery: { fromGeneration: 'gen-1', commandId: randomUUID() },
      }),
    },
  ];

  for (const { label, mutate } of cases) {
    const { run, binding } = reservedRun();
    const admitted = mutate(binding);
    updateRun(run.id, {
      agentContexts: [{ ...run.agentContexts![0]!, nativeSession: admitted }],
    });

    // forgetUnsentNativeReservation is a safe no-op for admitted/held bindings.
    await forgetUnsentNativeReservation({
      runId: run.id,
      role: 'primary',
      contextId,
      binding: admitted,
      checkRun: () => {},
    });
    assert.equal(
      getRun(run.id)!.agentContexts![0]!.nativeSession?.sessionId,
      admitted.sessionId,
      `${label}: forgetUnsentNativeReservation must preserve binding`,
    );

    // Direct updateRun still rejects discarding the held binding.
    assert.throws(
      () =>
        updateRun(run.id, {
          agentContexts: [{ ...getRun(run.id)!.agentContexts![0]!, nativeSession: undefined }],
        }),
      /Native worker ownership cannot be discarded/,
      `${label}: direct updateRun must reject`,
    );

    // Even passing releaseUnsentNativeReservation to upsertAgentContext is rejected by the store guard.
    await assert.rejects(
      upsertAgentContext(
        run.id,
        'primary',
        { id: contextId },
        {
          releaseUnsentNativeReservation: admitted,
          resolvePatch: () => ({ nativeSession: undefined }),
        },
      ),
      /Native worker ownership cannot be discarded/,
      `${label}: store guard must reject releaseUnsentNativeReservation for admitted binding`,
    );
  }
});

test('fallbackWarmReviewWorkspaceToFreshSession persists confirmed stop before replacing held binding in the real store', async () => {
  const run = runWithSessionOriginator(owner, () =>
    createRun({
      flowType: 'review-pr',
      project: 'fixture',
      ticketOrPr: `PR-${Date.now()}`,
      transport: 'native',
    }),
  );
  created.push(run);
  const workspace = {
    workspaceId: 'ws-1',
    machine: 'local',
    executionNodeId: 'local',
    checkoutPath: '/tmp/ws-1/repo',
    taskPath: '/tmp/ws-1/task',
    artifactPath: '/tmp/ws-1/artifacts',
  };
  const oldBinding: NativeWorkerSessionBinding = {
    sessionId: randomUUID(),
    leaseId: randomUUID(),
    commandId: randomUUID(),
    ownerPrincipalId: owner.id,
    executionNodeId: 'local',
    generation: 'gen-1',
    stateDirectory: '/tmp/ws-1/state',
    safetyTier: 'sandboxed',
  };
  updateRun(run.id, {
    reviewMode: 'warm',
    reviewWorkspace: workspace,
    agentContexts: [
      {
        id: 'review',
        runId: run.id,
        slotId: null,
        role: 'review',
        label: 'Review',
        status: 'launching',
        runner: 'codex',
        model: 'gpt-5.3-codex',
        runnerSessionId: 'old-conversation',
        nativeSession: oldBinding,
      },
    ],
  });

  routeNativeOverride = async (_ownerId, method, params) => {
    if (method === NATIVE_WORKER_CANCEL) {
      return {
        cancelled: true,
        sessionId: params.sessionId,
        leaseId: params.leaseId,
        session: { state: 'closed', processStopped: true },
      };
    }
    throw new Error(`Unexpected native RPC ${method}`);
  };
  try {
    await fallbackWarmReviewWorkspaceToFreshSession({
      runId: run.id,
      workspace,
      binding: oldBinding,
      detail: 'Retained native reviewer resume was refused; falling back to fresh delta review.',
      check: async () => getRun(run.id)!,
    });
  } finally {
    routeNativeOverride = null;
  }

  const afterFallback = getRun(run.id)!;
  const replacement = afterFallback.agentContexts!.find((item) => item.id === 'review')!;
  assert.ok(replacement.nativeSession);
  assert.notEqual(replacement.nativeSession.sessionId, oldBinding.sessionId);
  assert.notEqual(replacement.nativeSession.leaseId, oldBinding.leaseId);
  assert.equal(afterFallback.reviewMode, 'cold');
  assert.equal(replacement.reviewFallback?.reason, 'session-unavailable');
});
