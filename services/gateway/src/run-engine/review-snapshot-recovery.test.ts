import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

import {
  type ExecResult,
  FLOW_STEPS,
  NodeLinkFailure,
  PipelineSteps as S,
} from '@farmslot/protocol';

const root = await mkdtemp(path.join(os.tmpdir(), 'review-snapshot-recovery-'));
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'owner-1';
after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
await import('../runtime/mock-pty.test-support.js');

const repo = path.join(root, 'repo');
await mkdir(repo, { recursive: true });
const git = (...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'fixture@example.invalid');
git('config', 'user.name', 'Fixture');
git('config', 'commit.gpgsign', 'false');
await writeFile(path.join(repo, 'app.ts'), 'export const v = 1;\n');
git('add', '.');
git('commit', '-qm', 'seed');
git('update-ref', 'refs/remotes/origin/main', 'HEAD');
git('checkout', '-q', '-b', 'feat/snapshot-recovery');
await writeFile(path.join(repo, 'app.ts'), 'export const v = 2;\n');
git('add', '.');
git('commit', '-qm', 'change');
const headSha = git('rev-parse', 'HEAD');

const slotId = 'snapshot-slot';
await mkdir(path.join(root, 'pool'), { recursive: true });
await mkdir(path.join(root, 'projects/snapshot-proj'), { recursive: true });
await writeFile(
  path.join(root, 'pool/local.json'),
  JSON.stringify({
    machine: os.hostname(),
    host: 'localhost',
    ssh_user: os.userInfo().username,
    project: 'snapshot-proj',
    platform: 'cli',
    slots: [{ id: slotId, repo, resources: {} }],
  }),
);
await writeFile(
  path.join(root, 'projects/snapshot-proj/project.json'),
  JSON.stringify({ name: 'snapshot-proj', hooks: {}, review: { enabled: true } }),
);
await writeFile(
  process.env.FARMSLOT_TEST_STATUS_FILE!,
  JSON.stringify({ slots: [{ slot: slotId, status: 'ready', phase: 'idle' }] }),
);

const coreExec = await import('../core/exec.js');
const gitMethods = await import('../methods/git.js');
const slotWrites = await import('../methods/dispatch/slot-file-write.js');
const { NodeExecUnconfirmedError, NodeTransportUnavailableError } =
  await import('../fleet/node-rpc.js');

let injectedDiffError: Error | null = null;
let injectedReviewError: Error | null = null;
let failFirstBaseVerify = false;
let baseVerifyCalls = 0;
let refreshCalls = 0;
let diffExecCalls = 0;
let injectedStatWriteError: Error | null = null;
let statWriteCalls = 0;
let cancelReviewerError: Error | null = null;
let cancelReviewerCalls: string[] = [];

mock.module('../core/exec.js', {
  namedExports: {
    ...coreExec,
    execOnSlot: async (_vars: unknown, command: string): Promise<ExecResult> => {
      if (command.startsWith('git rev-parse --verify')) {
        baseVerifyCalls++;
        if (failFirstBaseVerify && baseVerifyCalls === 1) {
          throw new NodeLinkFailure(
            'RESULT_EXPIRED',
            'Output window is incomplete; reconcile the known outcome without replay.',
          );
        }
      }
      if (command.includes(' diff ') && !command.includes('--numstat')) {
        diffExecCalls++;
        if (injectedDiffError) throw injectedDiffError;
      }
      const result = spawnSync('bash', ['-c', command], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  },
});
mock.module('../methods/git.js', {
  namedExports: {
    ...gitMethods,
    refreshRemoteBaseRef: async () => {
      refreshCalls++;
    },
  },
});
mock.module('../methods/dispatch/slot-file-write.js', {
  namedExports: {
    ...slotWrites,
    writeTextFileOnSlot: async () => {
      statWriteCalls++;
      if (injectedStatWriteError) throw injectedStatWriteError;
    },
    writeLargeTextFileOnSlot: async () => undefined,
  },
});

const { captureReviewSnapshot } = await import('../review/snapshots.js');
const { ReviewerStartupError, ReviewSnapshotUnavailableError } =
  await import('../review/terminal-result.js');
const { loadSlotVars } = await import('../core/config.js');
const { readSlotField, updateSlotStatus } = await import('../core/state.js');
const store = await import('../runs/store.js');

let capturedSnapshots = 0;
mock.module('./post-dispatch-steps.js', {
  namedExports: {
    executeReviewStep: async () => {
      if (injectedReviewError) throw injectedReviewError;
      const vars = await loadSlotVars(slotId);
      const captured = await captureReviewSnapshot(vars, path.join(root, 'task'), 1, null, {
        mode: 'cold',
      });
      if (
        !captured.snapshot.baseSha ||
        !captured.snapshot.headSha ||
        captured.snapshot.source === 'unavailable'
      ) {
        throw new ReviewSnapshotUnavailableError(
          captured.snapshot.missingReason,
          captured.snapshot.error,
          captured.errorCause,
        );
      }
      capturedSnapshots++;
      return {
        inputs: { mode: 'cold' },
        outputs: { reviewedHeadSha: captured.snapshot.headSha },
      };
    },
    executeHumanGateStep: async () => ({ inputs: {}, outputs: { skipped: true } }),
    executeMonitorStep: async () => assert.fail('monitor must not rerun'),
    executeCompleteStep: async () => ({ inputs: {}, outputs: { completed: true } }),
    holdInteractiveCompletionForOperator: () => assert.fail('unexpected interactive hold'),
    isFlowTerminalStep: (stepName: string) => stepName === S.COMPLETE,
    readyGateReviewSubjectMatches: () => false,
    persistedUpdateBranchNeedsReview: () => false,
    shouldSkipRetrospectiveAtComplete: () => true,
    baseReviewPolicy: () => 'static-code',
    holdSlotForPublicationGate: () => assert.fail('unexpected publication gate'),
    rerunReviewIfReviewedInputsChanged: () => false,
  },
});

const nativeNode = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nativeNode,
    routeNativeExecution: async (
      _ownerPrincipalId: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      cancelReviewerCalls.push(`${method}:${String(params.leaseId ?? '')}`);
      if (cancelReviewerError) throw cancelReviewerError;
      return {
        cancelled: true,
        sessionId: params.sessionId,
        leaseId: params.leaseId,
        session: {
          id: params.sessionId,
          generation: params.generation,
          workerLeaseId: params.leaseId,
          executionNodeId: 'mini',
          ownerPrincipalId: 'owner-1',
          state: 'closed',
          processStopped: true,
        },
      };
    },
  },
});

const { admitReviewRound, reviewContextRoundId } = await import('../review/review-round-budget.js');
const { isPublicationReviewRecoveryHeld } = await import('./recovery.js');
const { startRun } = await import('./orchestrator.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');

test('transient snapshot RESULT_EXPIRED holds run in review-failed and replay succeeds on the retained slot', async () => {
  const run = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-1',
    },
    { deferBackgroundPersist: true },
  );
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskDir = path.join(root, 'task');
  await mkdir(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, '# Snapshot recovery fixture\n');

  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: run.id,
  });
  store.updateRun(run.id, {
    status: 'reviewing',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : 'pending',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
    })),
  });

  // First attempt: transient RESULT_EXPIRED exhausts the single in-capture retry,
  // preserving the structured cause so orchestrator holds the run in review-failed.
  diffExecCalls = 0;
  capturedSnapshots = 0;
  injectedDiffError = new NodeLinkFailure(
    'RESULT_EXPIRED',
    'Output window is incomplete; reconcile the known outcome without replay.',
  );
  await startRun(run.id);

  const held = store.getRun(run.id)!;
  assert.equal(diffExecCalls, 2, 'capture retried the failed diff command exactly once');
  assert.equal(held.status, 'review-failed');
  assert.equal(held.slotId, slotId, 'retained slot must stay owned across review-failed hold');
  assert.equal(await readSlotField(slotId, 'current_run_id'), run.id);
  assert.equal(held.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
  assert.equal(isPublicationReviewRecoveryHeld(held), true);
  assert.equal(held.completedAt, undefined);

  // Operator replays the review step after the transient node-link error clears.
  injectedDiffError = null;
  let replayEngineDone: Promise<void> | undefined;
  await runReplayStep({ runId: run.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      replayEngineDone = startRun(id);
      await replayEngineDone;
    },
  });
  await replayEngineDone;

  const replayed = store.getRun(run.id)!;
  assert.equal(capturedSnapshots, 1, 'replay captured the immutable snapshot on the retained slot');
  assert.equal(replayed.engineState?.publishGate?.reviewRecovery, undefined);
  assert.equal(isPublicationReviewRecoveryHeld(replayed), false);
  assert.equal(replayed.steps.find((step) => step.name === S.REVIEW)?.status, 'done');
  assert.equal(
    replayed.steps.find((step) => step.name === S.REVIEW)?.outputs?.reviewedHeadSha,
    headSha,
  );
});

test('permanent snapshot POLICY_REFUSED fails fast instead of holding the slot', async () => {
  const run = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-2',
    },
    { deferBackgroundPersist: true },
  );
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskFile = path.join(root, 'task/TASK.md');

  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: run.id,
  });
  store.updateRun(run.id, {
    status: 'reviewing',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : 'pending',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
    })),
  });

  diffExecCalls = 0;
  injectedDiffError = new NodeLinkFailure('POLICY_REFUSED', 'Denied by node policy');
  await startRun(run.id);

  const failed = store.getRun(run.id)!;
  assert.equal(diffExecCalls, 1, 'POLICY_REFUSED is never retried');
  assert.equal(
    failed.status,
    'failed',
    'permanent snapshot failure must not hold in review-failed',
  );
  assert.equal(failed.engineState?.publishGate?.reviewRecovery, undefined);
});

test('unconfirmed snapshot stat write does not overwrite statRel again and does not hold for unsafe replay', async () => {
  const run = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-3',
    },
    { deferBackgroundPersist: true },
  );
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskFile = path.join(root, 'task/TASK.md');

  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: run.id,
  });
  store.updateRun(run.id, {
    status: 'reviewing',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : 'pending',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
    })),
  });

  injectedDiffError = null;
  statWriteCalls = 0;
  injectedStatWriteError = new NodeExecUnconfirmedError('mini', 'cmd-write-1', 'timeout');
  try {
    await startRun(run.id);
  } finally {
    injectedStatWriteError = null;
  }

  const failed = store.getRun(run.id)!;
  assert.equal(
    statWriteCalls,
    1,
    'catch block must not issue a second racing write to review-diff-stat.json',
  );
  assert.equal(
    failed.status,
    'failed',
    'unconfirmed snapshot write must not hold for replay against the same artifact path',
  );
  assert.equal(failed.engineState?.publishGate?.reviewRecovery, undefined);

  // The unconfirmed write must persist a durable fence that blocks BOTH reusing the
  // same artifact path in captureReviewSnapshot AND slot release / replay on the slot.
  const { clearSnapshotWriteFence, reconcileSlotSnapshotWriteFences, snapshotWriteFenceKey } =
    await import('../review/snapshot-write-fence.js');
  const vars = await loadSlotVars(slotId);
  const taskDir = path.dirname(taskFile);
  const loop1FenceKey = snapshotWriteFenceKey(
    vars.remoteRepo,
    taskDir,
    'artifacts/pipeline-review-loop-1',
  );
  await assert.rejects(
    captureReviewSnapshot(vars, taskDir, 1, null, { mode: 'cold' }),
    (error: unknown) =>
      error instanceof NodeExecUnconfirmedError && error.requestId === 'cmd-write-1',
    'reusing the fenced artifact directory must fail closed until the prior write settles',
  );
  await assert.rejects(
    reconcileSlotSnapshotWriteFences(slotId),
    (error: unknown) =>
      error instanceof NodeExecUnconfirmedError && error.requestId === 'cmd-write-1',
    'slot release/replay fence must block while the ambiguous snapshot write is unsettled',
  );
  // Automatic failure teardown (`releaseCompletedRunSlot`) must also enforce the fence
  // before touching tmux/git or publishing the slot as reusable.
  const { releaseCompletedRunSlot } = await import('../methods/run/lifecycle-control.js');
  await assert.rejects(
    releaseCompletedRunSlot(failed),
    (error: unknown) =>
      error instanceof NodeExecUnconfirmedError && error.requestId === 'cmd-write-1',
    'releaseCompletedRunSlot must refuse teardown while an ambiguous snapshot write is fenced',
  );
  await clearSnapshotWriteFence(slotId, loop1FenceKey);

  // An acknowledged remote write failure (for example EISDIR) proves the remote handler
  // exited and must NOT leave a permanent fence wedging replay or slot release.
  injectedStatWriteError = Object.assign(new Error('EISDIR: illegal operation on a directory'), {
    code: 'EISDIR',
  });
  try {
    const acknowledgedErr = await captureReviewSnapshot(vars, taskDir, 1, null, { mode: 'cold' });
    assert.equal(acknowledgedErr.snapshot.source, 'unavailable');
  } finally {
    injectedStatWriteError = null;
  }
  await reconcileSlotSnapshotWriteFences(slotId);

  // A legacy transport not-connected error during stat write cannot prove an earlier
  // retry never dispatched, so it fails fast instead of allowing unsafe replay.
  // Only an explicit structured non-admission refusal ({ admitted: false }) holds.
  for (const [ticket, writeErr, expectedStatus] of [
    [
      'SNAP-3B',
      new NodeTransportUnavailableError(
        'mini',
        'not-connected',
        'Configured node link is offline.',
      ),
      'failed',
    ],
    [
      'SNAP-3C',
      new NodeLinkFailure('CAPACITY', 'Node grant table is full.', { admitted: false }),
      'review-failed',
    ],
    [
      'SNAP-3D',
      new NodeTransportUnavailableError(
        'mini',
        'not-connected',
        'Configured node link is offline.',
        { admitted: false },
      ),
      'review-failed',
    ],
  ] as const) {
    const writeRun = store.createRun(
      {
        project: 'snapshot-proj',
        flowType: 'dev',
        mode: 'autonomous',
        ticketOrPr: ticket,
      },
      { deferBackgroundPersist: true },
    );
    await updateSlotStatus(slotId, {
      status: 'busy',
      phase: 'reviewing',
      branch: 'feat/snapshot-recovery',
      current_run_id: writeRun.id,
    });
    store.updateRun(writeRun.id, {
      status: 'reviewing',
      slotId,
      taskFile,
      engineState: { generation: 1 },
      steps: FLOW_STEPS.dev.map((name, index) => ({
        name,
        status: index < reviewIndex ? 'done' : 'pending',
        ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      })),
    });
    statWriteCalls = 0;
    injectedStatWriteError = writeErr;
    try {
      await startRun(writeRun.id);
    } finally {
      injectedStatWriteError = null;
      if (expectedStatus === 'failed') {
        await clearSnapshotWriteFence(slotId, loop1FenceKey);
      }
    }
    const resultRun = store.getRun(writeRun.id)!;
    assert.equal(statWriteCalls, 1);
    assert.equal(resultRun.status, expectedStatus);
  }
});

test('resolveReviewContext retries a transient base-ref probe once without repeating git fetch', async () => {
  const vars = await loadSlotVars(slotId);
  injectedDiffError = null;
  injectedStatWriteError = null;
  refreshCalls = 0;
  baseVerifyCalls = 0;
  failFirstBaseVerify = true;
  try {
    const captured = await captureReviewSnapshot(vars, path.join(root, 'task'), 2, null, {
      mode: 'cold',
    });
    assert.equal(refreshCalls, 1, 'remote base refresh must stay single-shot');
    assert.equal(baseVerifyCalls, 2, 'failed rev-parse --verify probe retries once');
    assert.equal(captured.snapshot.source, 'local-git');
    assert.equal(captured.snapshot.headSha, headSha);
  } finally {
    failFirstBaseVerify = false;
  }
});

test('offline snapshot read skips stat write and still holds in review-failed, and BACKPRESSURE retries once then holds', async () => {
  for (const [ticket, injected, expectedDiffCalls] of [
    ['SNAP-4', new NodeTransportUnavailableError('mini', 'disconnected', 'Node disconnected'), 1],
    [
      'SNAP-5',
      new NodeLinkFailure('BACKPRESSURE', 'Link queue byte limit reached.', { admitted: false }),
      2,
    ],
    ['SNAP-5B', new NodeExecUnconfirmedError('mini', 'cmd-read-unconfirmed', 'timeout'), 1],
  ] as const) {
    const run = store.createRun(
      {
        project: 'snapshot-proj',
        flowType: 'dev',
        mode: 'autonomous',
        ticketOrPr: ticket,
      },
      { deferBackgroundPersist: true },
    );
    const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
    const taskFile = path.join(root, 'task/TASK.md');
    await updateSlotStatus(slotId, {
      status: 'busy',
      phase: 'reviewing',
      branch: 'feat/snapshot-recovery',
      current_run_id: run.id,
    });
    store.updateRun(run.id, {
      status: 'reviewing',
      slotId,
      taskFile,
      engineState: { generation: 1 },
      steps: FLOW_STEPS.dev.map((name, index) => ({
        name,
        status: index < reviewIndex ? 'done' : 'pending',
        ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      })),
    });

    diffExecCalls = 0;
    statWriteCalls = 0;
    injectedDiffError = injected;
    injectedStatWriteError = new NodeTransportUnavailableError('mini', 'disconnected', 'offline');
    try {
      await startRun(run.id);
    } finally {
      injectedDiffError = null;
      injectedStatWriteError = null;
    }

    const held = store.getRun(run.id)!;
    assert.equal(diffExecCalls, expectedDiffCalls);
    assert.equal(
      statWriteCalls,
      0,
      'recoverable read failure must not attempt a remote stat write that could mask the cause',
    );
    assert.equal(held.status, 'review-failed');
    assert.equal(held.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
  }
});

test('replaying review after an unconfirmed reviewer stop requires stop confirmation before clearing the marker', async () => {
  const run = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-6',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskFile = path.join(root, 'task/TASK.md');
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: run.id,
  });
  const startedAt = '2026-11-30T10:00:00.000Z';
  const unconfirmedReviewer = {
    id: 'review-unconfirmed-stop',
    role: 'review' as const,
    label: 'Review',
    status: 'failed' as const,
    runId: run.id,
    slotId,
    runner: 'codex',
    startedAt,
    reviewLoopNumber: 3,
    reviewId: 'rev-stop-1',
    nativeSession: {
      sessionId: 'rev-session-1',
      leaseId: 'rev-lease-1',
      commandId: 'rev-cmd-1',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'rev-gen-1',
      launchRequestedAt: startedAt,
    },
  };
  const roundId = reviewContextRoundId(unconfirmedReviewer);
  assert(roundId, 'reviewer context must derive a deterministic round receipt id');
  store.updateRun(run.id, {
    status: 'reconciling',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [unconfirmedReviewer],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : index === reviewIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      ...(name === S.REVIEW ? { outputs: { nativeWorkerOperationUncertain: 'stop' } } : {}),
    })),
  });
  await admitReviewRound(run.id, roundId);

  // While native cancellation still fails at the transport boundary, real cancelNativeWorkerContext
  // throws, keeping the binding open, the slot owned, the round unsettled, and the stop marker set.
  cancelReviewerCalls = [];
  await assert.rejects(
    runReplayStep({ runId: run.id, stepName: S.COMPLETE }, () => {}, {
      startEngine: async () =>
        assert.fail('must not advance past review while reviewer stop is unconfirmed'),
    }),
    /reviewer process stop is still unconfirmed/,
  );
  assert.equal(
    store.getRun(run.id)?.steps.find((step) => step.name === S.REVIEW)?.status,
    'failed',
    'refused later-step replay must not normalize failed review step to done',
  );

  cancelReviewerError = new NodeTransportUnavailableError('mini', 'timeout', 'stop timed out');
  try {
    await assert.rejects(
      runReplayStep({ runId: run.id, stepName: S.REVIEW }, () => {}, {
        startEngine: async () =>
          assert.fail('must not launch replacement while stop is unconfirmed'),
      }),
      /stop timed out/,
    );
  } finally {
    cancelReviewerError = null;
  }
  const stillUnconfirmed = store.getRun(run.id)!;
  assert.equal(cancelReviewerCalls.length, 1);
  assert.equal(stillUnconfirmed.agentContexts?.[0]?.nativeSession?.closedAt, undefined);
  assert.equal(stillUnconfirmed.reviewRoundSettlements?.[roundId]?.kind, 'pending');
  assert.equal(await readSlotField(slotId, 'current_run_id'), run.id);
  assert.equal(
    stillUnconfirmed.steps.find((step) => step.name === S.REVIEW)?.outputs
      ?.nativeWorkerOperationUncertain,
    'stop',
  );

  // Once the node confirms stop, real cancelNativeWorkerContext closes the binding and replay
  // settles the no-verdict round receipt before launching the replacement reviewer.
  cancelReviewerCalls = [];
  let replayEngineDone: Promise<void> | undefined;
  capturedSnapshots = 0;
  await runReplayStep({ runId: run.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      const beforeLaunch = store.getRun(id)!;
      assert.ok(
        beforeLaunch.agentContexts?.[0]?.nativeSession?.closedAt,
        'old reviewer binding must be closed before replacement launches',
      );
      assert.equal(
        beforeLaunch.reviewRoundSettlements?.[roundId]?.reason,
        'reviewer process stop confirmed on replay',
        'confirmed stopped reviewer round must be settled before replacement launches',
      );
      assert.notEqual(beforeLaunch.reviewRoundSettlements?.[roundId]?.kind, 'pending');
      replayEngineDone = startRun(id);
      await replayEngineDone;
    },
  });
  await replayEngineDone;
  assert.equal(cancelReviewerCalls.length, 1);
  assert.equal(capturedSnapshots, 1);
  assert.equal(store.getRun(run.id)?.steps.find((step) => step.name === S.REVIEW)?.status, 'done');

  // Crash-window idempotency: if a previous replay persisted closedAt on the stopped
  // reviewer but crashed before settleReviewRoundNoVerdict, the next replay still
  // settles the pending round receipt without calling cancel again.
  const crashedRun = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-7',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: crashedRun.id,
  });
  const alreadyStoppedReviewer = {
    ...unconfirmedReviewer,
    id: 'review-already-closed',
    runId: crashedRun.id,
    reviewId: 'rev-stop-2',
    nativeSession: {
      ...unconfirmedReviewer.nativeSession,
      sessionId: 'rev-session-2',
      leaseId: 'rev-lease-2',
      closedAt: '2026-11-30T10:05:00.000Z',
    },
  };
  const crashedRoundId = reviewContextRoundId(alreadyStoppedReviewer)!;
  store.updateRun(crashedRun.id, {
    status: 'reconciling',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [alreadyStoppedReviewer],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : index === reviewIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      ...(name === S.REVIEW ? { outputs: { nativeWorkerOperationUncertain: 'stop' } } : {}),
    })),
  });
  await admitReviewRound(crashedRun.id, crashedRoundId);
  cancelReviewerCalls = [];
  let crashedReplayDone: Promise<void> | undefined;
  await runReplayStep({ runId: crashedRun.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      assert.equal(
        store.getRun(id)?.reviewRoundSettlements?.[crashedRoundId]?.reason,
        'reviewer process stop confirmed on replay',
      );
      crashedReplayDone = startRun(id);
      await crashedReplayDone;
    },
  });
  await crashedReplayDone;
  assert.equal(cancelReviewerCalls.length, 0, 'already-closed reviewer does not re-cancel');

  // Crash-window idempotency for warm handoff source acknowledgement: if cancelNativeWorkerContext
  // persisted closedAt on the destination before finishing source lease release, replay still
  // resumes cancelNativeWorkerContext to release the source lease before settling the round.
  const sourceRun = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-8A',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const sourceReviewer = {
    ...unconfirmedReviewer,
    id: 'review-handoff-source',
    runId: sourceRun.id,
    reviewId: 'rev-handoff-1',
    status: 'complete' as const,
    nativeSession: {
      ...unconfirmedReviewer.nativeSession,
      sessionId: 'rev-session-handoff',
      leaseId: 'rev-lease-source',
      closedAt: '2026-11-30T10:00:00.000Z',
    },
  };
  store.updateRun(sourceRun.id, {
    status: 'done',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [sourceReviewer],
  });
  const handoffRun = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-8',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: handoffRun.id,
  });
  const closedPendingHandoff = {
    ...unconfirmedReviewer,
    id: 'review-handoff-dest',
    runId: handoffRun.id,
    reviewId: 'rev-handoff-1',
    reviewLoopNumber: 2,
    nativeSession: {
      ...unconfirmedReviewer.nativeSession,
      sessionId: 'rev-session-handoff',
      leaseId: 'rev-lease-dest',
      closedAt: '2026-11-30T10:06:00.000Z',
      handoffFrom: {
        runId: sourceRun.id,
        contextId: sourceReviewer.id,
        leaseId: sourceReviewer.nativeSession.leaseId,
      },
    },
  };
  const handoffRoundId = reviewContextRoundId(closedPendingHandoff)!;
  store.updateRun(handoffRun.id, {
    status: 'reconciling',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [closedPendingHandoff],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : index === reviewIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      ...(name === S.REVIEW ? { outputs: { nativeWorkerOperationUncertain: 'stop' } } : {}),
    })),
  });
  await admitReviewRound(handoffRun.id, handoffRoundId);
  cancelReviewerCalls = [];
  let handoffReplayDone: Promise<void> | undefined;
  await runReplayStep({ runId: handoffRun.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      const refreshed = store.getRun(id)!;
      const refreshedSource = store
        .getRun(sourceRun.id)
        ?.agentContexts?.find((c) => c.id === sourceReviewer.id);
      assert.ok(
        refreshedSource?.nativeSession?.releasedAt,
        'source handoff lease must be released before settling the round and launching replacement',
      );
      const refreshedDest = refreshed.agentContexts?.find((c) => c.id === closedPendingHandoff.id);
      assert.ok(
        refreshedDest?.nativeSession?.handoffSourceReleasedAt,
        'destination binding must persist handoffSourceReleasedAt after releasing source lease',
      );
      assert.equal(
        refreshed.reviewRoundSettlements?.[handoffRoundId]?.reason,
        'reviewer process stop confirmed on replay',
      );
      handoffReplayDone = startRun(id);
      await handoffReplayDone;
    },
  });
  await handoffReplayDone;
  assert.equal(
    cancelReviewerCalls.length,
    0,
    'already-closed destination finishes source release without re-sending cancel RPC',
  );

  // Once handoffSourceReleasedAt is persisted, a subsequent cancellation converges even if
  // the source run has since replaced or retired its old binding.
  store.updateRun(sourceRun.id, { agentContexts: [] });
  const { cancelNativeWorkerContext } = await import('../runners/native/worker.js');
  const acknowledgedDest = store
    .getRun(handoffRun.id)!
    .agentContexts!.find((c) => c.id === closedPendingHandoff.id)!;
  await cancelNativeWorkerContext(handoffRun.id, acknowledgedDest);

  // Persisted nativeWorkerOperationUncertainContextId + LeaseId reconciles ONLY the named
  // destination lease without sending a stale cancel for an earlier open source context.
  const targetedRun = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-9',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: targetedRun.id,
  });
  const staleOlderLease = {
    ...unconfirmedReviewer,
    id: 'review-older-open',
    runId: targetedRun.id,
    reviewId: 'rev-target-1',
    reviewLoopNumber: 1,
    nativeSession: {
      ...unconfirmedReviewer.nativeSession,
      sessionId: 'rev-session-target',
      leaseId: 'rev-lease-older',
      closedAt: undefined,
    },
  };
  const namedFailedStop = {
    ...unconfirmedReviewer,
    id: 'review-named-dest',
    runId: targetedRun.id,
    reviewId: 'rev-target-1',
    reviewLoopNumber: 2,
    nativeSession: {
      ...unconfirmedReviewer.nativeSession,
      sessionId: 'rev-session-target',
      leaseId: 'rev-lease-dest-only',
      closedAt: undefined,
    },
  };
  const targetedRoundId = reviewContextRoundId(namedFailedStop)!;
  store.updateRun(targetedRun.id, {
    status: 'reconciling',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [staleOlderLease, namedFailedStop],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : index === reviewIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      ...(name === S.REVIEW
        ? {
            outputs: {
              nativeWorkerOperationUncertain: 'stop',
              nativeWorkerOperationUncertainContextId: namedFailedStop.id,
              nativeWorkerOperationUncertainLeaseId: namedFailedStop.nativeSession.leaseId,
            },
          }
        : {}),
    })),
  });
  await admitReviewRound(targetedRun.id, targetedRoundId);
  cancelReviewerCalls = [];
  let targetedReplayDone: Promise<void> | undefined;
  await runReplayStep({ runId: targetedRun.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      assert.equal(cancelReviewerCalls.length, 1, 'only the named failing stop lease is cancelled');
      assert.equal(
        cancelReviewerCalls[0],
        `native.worker.cancel:${namedFailedStop.nativeSession.leaseId}`,
      );
      targetedReplayDone = startRun(id);
      await targetedReplayDone;
    },
  });
  await targetedReplayDone;

  // 7. freshDispatch replay also reconciles the named unconfirmed stop destination BEFORE
  // restartNativeWorkerContexts cancels contexts in stored order.
  const freshRun = store.createRun(
    {
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-901',
      flowType: 'dev',
      transport: 'native',
    },
    { nativeOwnerPrincipalId: 'owner-1' },
  );
  const olderSourceCtx = {
    ...staleOlderLease,
    id: 'review-fresh-older-source',
    runId: freshRun.id,
    nativeSession: {
      ...staleOlderLease.nativeSession,
      sessionId: 'rev-session-fresh-order',
      leaseId: 'rev-lease-fresh-source',
      closedAt: undefined,
    },
  };
  const destStopCtx = {
    ...namedFailedStop,
    id: 'review-fresh-dest-stop',
    runId: freshRun.id,
    nativeSession: {
      ...namedFailedStop.nativeSession,
      sessionId: 'rev-session-fresh-order',
      leaseId: 'rev-lease-fresh-dest',
      closedAt: undefined,
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  const freshRoundId = reviewContextRoundId(destStopCtx)!;
  store.updateRun(freshRun.id, {
    status: 'reconciling',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [olderSourceCtx, destStopCtx],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : index === reviewIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      ...(name === S.REVIEW
        ? {
            outputs: {
              nativeWorkerOperationUncertain: 'stop',
              nativeWorkerOperationUncertainContextId: destStopCtx.id,
              nativeWorkerOperationUncertainLeaseId: destStopCtx.nativeSession.leaseId,
            },
          }
        : {}),
    })),
  });
  await updateSlotStatus(slotId, { current_run_id: freshRun.id });
  await admitReviewRound(freshRun.id, freshRoundId);
  cancelReviewerCalls = [];
  let freshReplayStarted = false;
  await runReplayStep({ runId: freshRun.id, stepName: S.DISPATCH, freshDispatch: true }, () => {}, {
    startEngine: async () => {
      assert.ok(cancelReviewerCalls.length >= 1, 'freshDispatch must cancel the named stop target');
      assert.equal(
        cancelReviewerCalls[0],
        `native.worker.cancel:${destStopCtx.nativeSession.leaseId}`,
        'freshDispatch must reconcile the recorded destination stop before stored-order worker restart',
      );
      assert.notEqual(
        store.getRun(freshRun.id)?.reviewRoundSettlements?.[freshRoundId]?.kind,
        'pending',
      );
      freshReplayStarted = true;
    },
  });
  assert.equal(freshReplayStarted, true);

  // 8. Publication gate refuses another review launch while a prior reviewer stop is unconfirmed
  // (stopUnconfirmedAt persisted on nativeSession), and allows launch once cancellation confirms.
  const { executePublishGateReviewPlan } = await import('./ready-gate.js');
  const gateRun = store.createRun(
    {
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-902',
      flowType: 'dev',
      transport: 'native',
    },
    { nativeOwnerPrincipalId: 'owner-1' },
  );
  const gateUnconfirmedCtx = {
    ...destStopCtx,
    id: 'review-gate-stop-unconfirmed',
    runId: gateRun.id,
    nativeSession: {
      ...destStopCtx.nativeSession,
      sessionId: 'rev-session-gate-stop',
      leaseId: 'rev-lease-gate-stop',
      closedAt: undefined,
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  store.updateRun(gateRun.id, {
    status: 'human-gating',
    slotId,
    taskFile,
    engineState: { generation: 1, publishGate: { reviews: [] } },
    agentContexts: [gateUnconfirmedCtx],
  });
  await updateSlotStatus(slotId, { current_run_id: gateRun.id });
  cancelReviewerError = new Error('Node still offline for publication stop check');
  let gateLaunched = 0;
  try {
    const blockedPlan = await executePublishGateReviewPlan(
      gateRun.id,
      slotId,
      [{ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', mode: 'cold' }],
      'human-gate',
      {
        assertLaunchAllowed: async () => undefined,
        executeReview: async () => {
          gateLaunched += 1;
          throw new Error('must not launch while prior stop is unconfirmed');
        },
      },
    );
    assert.equal(gateLaunched, 0);
    assert.equal(blockedPlan.rejection?.code, 'PUBLICATION_REVIEW_LAUNCH_REJECTED');
    assert.match(blockedPlan.rejection?.message ?? '', /stop is unconfirmed/i);
  } finally {
    cancelReviewerError = null;
  }

  // Once the node recovers and confirms the stop, stopUnconfirmedAt clears and launch proceeds.
  await executePublishGateReviewPlan(
    gateRun.id,
    slotId,
    [{ runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', mode: 'cold' }],
    'human-gate',
    {
      assertLaunchAllowed: async () => undefined,
      executeReview: async () => {
        gateLaunched += 1;
        return {
          mode: 'cold',
          reviewId: 'rev-gate-after-reconcile',
          runner: 'codex',
          model: 'gpt-6.2-sol',
          verdict: 'pass',
          retryCount: 0,
          validationDepth: 'static-code',
          attempts: [],
        };
      },
    },
  );
  assert.equal(gateLaunched, 1);
  assert.equal(
    store.getRun(gateRun.id)?.agentContexts?.find((c) => c.id === gateUnconfirmedCtx.id)
      ?.nativeSession?.stopUnconfirmedAt,
    undefined,
  );

  // 9. Crash-convergence + last-round budget: if the prior reviewer holds the last available
  // review round (`pending`) and has `stopUnconfirmedAt` (including after a crash where
  // `closedAt` was persisted before round settlement), `run.resolveDecision` reconciles the
  // stop and settles the round BEFORE checking `assertReviewRoundAvailable`.
  const { runResolveDecision } = await import('../methods/run.js');
  const lastRoundRun = store.createRun(
    {
      project: 'farmslot-farm',
      ticketOrPr: 'PROJ-903',
      flowType: 'dev',
      transport: 'native',
    },
    { nativeOwnerPrincipalId: 'owner-1' },
  );
  const lastRoundCtx = {
    ...gateUnconfirmedCtx,
    id: 'review-last-round-stop-unconfirmed',
    runId: lastRoundRun.id,
    reviewId: 'rev-last-round',
    reviewLoopNumber: 5,
    nativeSession: {
      ...gateUnconfirmedCtx.nativeSession,
      sessionId: 'rev-session-last-round',
      leaseId: 'rev-lease-last-round',
      closedAt: new Date().toISOString(),
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  const lastRoundId = reviewContextRoundId(lastRoundCtx)!;
  const { settleReviewRoundNoVerdict } = await import('../review/review-round-budget.js');
  store.updateRun(lastRoundRun.id, {
    status: 'human-gating',
    slotId,
    taskFile,
    engineState: {
      generation: 1,
      publishGate: { reviews: [] },
    },
    decisions: [
      {
        id: 'dec-last-round-gate',
        type: 'engine_human_gate',
        title: 'Ready gate',
        description: 'Review or approve',
        createdAt: new Date().toISOString(),
        actions: [{ id: 'request-review', label: 'Request review', style: 'primary' }],
      },
    ],
    agentContexts: [lastRoundCtx],
  });
  await updateSlotStatus(slotId, { current_run_id: lastRoundRun.id });
  for (let i = 1; i <= 4; i += 1) {
    await admitReviewRound(lastRoundRun.id, `prior-round-${i}`);
    await settleReviewRoundNoVerdict(lastRoundRun.id, `prior-round-${i}`, 'prior settled round');
  }
  await admitReviewRound(lastRoundRun.id, lastRoundId);
  const resolved = await runResolveDecision(
    {
      runId: lastRoundRun.id,
      decisionId: 'dec-last-round-gate',
      actionId: 'request-review',
      selectionData: {
        reviewRequest: { runner: 'codex', model: 'gpt-6.2-sol', effort: 'high', mode: 'cold' },
      },
    },
    () => {},
    { resumeRun: async () => undefined },
  );
  assert.ok(
    resolved.run.decisions.find((d) => d.id === 'dec-last-round-gate')?.resolvedAt,
    'runResolveDecision must resolve the request-review decision after reconciling the stop',
  );
  assert.equal(
    store.getRun(lastRoundRun.id)?.reviewRoundSettlements?.[lastRoundId]?.reason,
    'unconfirmed reviewer stop reconciled before review launch',
    'resolveDecision must settle the pending round before checking budget',
  );
  assert.notEqual(
    store.getRun(lastRoundRun.id)?.reviewRoundSettlements?.[lastRoundId]?.kind,
    'pending',
  );
  assert.equal(
    store.getRun(lastRoundRun.id)?.agentContexts?.find((c) => c.id === lastRoundCtx.id)
      ?.nativeSession?.stopUnconfirmedAt,
    undefined,
    'stopUnconfirmedAt must clear only after round settlement succeeds',
  );
});

test('slotWriteFiles preserves admitted: false on pre-send offline waitForNode refusal and strips it after partial batch dispatch', async () => {
  const { slotWriteFiles } = await import('../core/slot-io.js');
  // 1. Offline remote node before sending any batch preserves admitted: false.
  await assert.rejects(
    slotWriteFiles(
      { host: 'offline.invalid', machine: 'offline-slot-io-test-node', sshTarget: '' },
      '/tmp/remote',
      [{ path: 'review.diff', content: Buffer.from('diff').toString('base64') }],
    ),
    (err: unknown) =>
      err instanceof NodeTransportUnavailableError &&
      err.reason === 'not-connected' &&
      err.admitted === false,
  );
  // 2. If batch 1 already ran and batch 2 fails with a pre-send error, admitted: false is stripped.
  let calls = 0;
  await assert.rejects(
    slotWriteFiles(
      {
        host: 'offline.invalid',
        machine: 'offline-slot-io-test-node',
        sshTarget: '',
        nodeRequest: async () => {
          calls += 1;
          if (calls === 1) return { ok: true };
          throw new NodeTransportUnavailableError(
            'offline-slot-io-test-node',
            'not-connected',
            'Node went offline before batch 2',
            { admitted: false },
          );
        },
      },
      '/tmp/remote',
      [
        { path: 'a.txt', content: Buffer.alloc(600_000, 'a').toString('base64') },
        { path: 'b.txt', content: Buffer.alloc(600_000, 'b').toString('base64') },
      ],
    ),
    (err: unknown) =>
      err instanceof NodeTransportUnavailableError &&
      err.reason === 'not-connected' &&
      err.admitted !== false,
  );
  assert.equal(calls, 2);
});

test('persisted stopUnconfirmedAt blocks later-step replay, enforces stop confirmation on review replay without step outputs, and gates continuation paths', async () => {
  const { resumeInterruptedPublicationReview } = await import('./ready-gate.js');
  const { isRecoverableReviewInfrastructureError } = await import('../review/terminal-result.js');
  const { copyTaskFilesToSlot } = await import('./task-sync.js');
  const { reviewContextRoundId } = await import('../review/review-round-budget.js');
  const taskFile = path.join(root, 'TASK.md');

  // 1. Crash after persisting stopUnconfirmedAt BEFORE writing review step output:
  //    - Replaying a later step (create-pr) must be rejected.
  //    - Replaying review while host cancel fails must fail without clearing stopUnconfirmedAt.
  //    - Replaying review once host cancel succeeds confirms stop, settles pending round, and clears marker.
  const crashRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-902',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const crashStartedAt = '2026-11-30T10:20:00.000Z';
  const crashCtx = {
    id: 'review:crash-unconfirmed',
    role: 'review' as const,
    label: 'Review',
    status: 'failed' as const,
    runId: crashRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-crash-1',
    startedAt: crashStartedAt,
    nativeSession: {
      sessionId: 'sess-crash-unconfirmed',
      leaseId: 'lease-crash-unconfirmed',
      commandId: 'cmd-crash-unconfirmed',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-crash-1',
      launchRequestedAt: crashStartedAt,
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  const crashRoundId = reviewContextRoundId(crashCtx)!;
  const reviewStepIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  store.updateRun(crashRun.id, {
    status: 'review-failed',
    slotId: 'snapshot-slot',
    taskFile,
    engineState: { generation: 1 },
    agentContexts: [crashCtx],
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewStepIndex ? 'done' : index === reviewStepIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
      // Notice: NO outputs.nativeWorkerOperationUncertain = 'stop' (simulating crash before step output write)
    })),
  });
  await admitReviewRound(crashRun.id, crashRoundId);
  await updateSlotStatus('snapshot-slot', {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: crashRun.id,
  });

  await assert.rejects(
    runReplayStep({ runId: crashRun.id, stepName: S.COMPLETE }, () => undefined, {
      startEngine: async () => undefined,
    }),
    /reviewer process stop is still unconfirmed/,
  );

  cancelReviewerCalls = [];
  cancelReviewerError = new Error('node still offline');
  await assert.rejects(
    runReplayStep({ runId: crashRun.id, stepName: S.REVIEW }, () => undefined, {
      startEngine: async () => undefined,
    }),
    /node still offline/,
  );
  assert.deepEqual(cancelReviewerCalls, ['native.worker.cancel:lease-crash-unconfirmed']);
  assert.ok(
    store.getRun(crashRun.id)?.agentContexts?.find((c) => c.id === crashCtx.id)?.nativeSession
      ?.stopUnconfirmedAt,
    'stopUnconfirmedAt must remain set when host cancel fails on replay',
  );

  cancelReviewerCalls = [];
  cancelReviewerError = null;
  await runReplayStep({ runId: crashRun.id, stepName: S.REVIEW }, () => undefined, {
    startEngine: async () => undefined,
  });
  assert.deepEqual(cancelReviewerCalls, ['native.worker.cancel:lease-crash-unconfirmed']);
  assert.equal(
    store.getRun(crashRun.id)?.agentContexts?.find((c) => c.id === crashCtx.id)?.nativeSession
      ?.stopUnconfirmedAt,
    undefined,
    'stopUnconfirmedAt must clear after confirmed cancel and round settlement on replay',
  );
  assert.notEqual(
    store.getRun(crashRun.id)?.reviewRoundSettlements?.[crashRoundId]?.kind,
    'pending',
  );

  // 2. Gate continuation (resumeInterruptedPublicationReview) cannot bypass unconfirmed stop guard.
  const contRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-903',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const contStartedAt = '2026-11-30T10:25:00.000Z';
  const contCtx = {
    id: 'review:cont-unconfirmed',
    role: 'review' as const,
    label: 'Review',
    status: 'waiting' as const,
    artifactScope: 'rev-cont-1',
    runId: contRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-cont-1',
    startedAt: contStartedAt,
    nativeSession: {
      sessionId: 'sess-cont-unconfirmed',
      leaseId: 'lease-cont-unconfirmed',
      commandId: 'cmd-cont-unconfirmed',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-cont-1',
      launchRequestedAt: contStartedAt,
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  store.updateRun(contRun.id, {
    status: 'human-gating',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [
      contCtx,
      {
        id: 'review-fix:cont-1',
        role: 'review-fix' as const,
        label: 'Fix',
        status: 'working' as const,
        runId: contRun.id,
        slotId: 'snapshot-slot',
        startedAt: contStartedAt,
      },
    ],
    engineState: {
      publishGate: {
        reviews: [
          {
            id: 'rev-cont-1',
            source: 'human-gate',
            mode: 'cold',
            loopNumber: 1,
            verdict: 'issues',
            runner: 'codex',
            model: 'gpt-6.1-sol',
            effort: 'high',
            issues: [{ file: 'src/example.ts', description: 'Fix edge case' }],
            unresolvedCount: 1,
            retryCount: 0,
            feedbackSent: false,
            recoveryContinuationPending: true,
            completedAt: new Date().toISOString(),
          },
        ],
      },
    },
  });
  const { reviewerIsActiveForReview } = await import('./gate-policy.js');
  const contReviewRow = store.getRun(contRun.id)!.engineState!.publishGate!.reviews![0]!;
  assert.equal(
    reviewerIsActiveForReview(store.getRun(contRun.id)!, contReviewRow),
    false,
    'a waiting review context with stopUnconfirmedAt must not hide Continue Fixing or bypass reconciliation',
  );
  let executeReviewInvoked = 0;
  cancelReviewerCalls = [];
  cancelReviewerError = new Error('node offline during continuation');
  const blockedCont = await resumeInterruptedPublicationReview(contRun.id, 'snapshot-slot', {
    executeReview: async () => {
      executeReviewInvoked += 1;
      return { verdict: 'pass', issues: [], retryCount: 1, feedbackSent: true };
    },
  });
  assert.equal(blockedCont, null, 'continuation must stay recoverable when stop cancel fails');
  assert.equal(
    executeReviewInvoked,
    0,
    'resumeInterruptedPublicationReview must not call executeReview while prior stop is unconfirmed',
  );
  assert.deepEqual(cancelReviewerCalls, ['native.worker.cancel:lease-cont-unconfirmed']);
  assert.ok(
    store.getRun(contRun.id)?.agentContexts?.find((c) => c.id === contCtx.id)?.nativeSession
      ?.stopUnconfirmedAt,
  );

  // 2b. HUMAN_GATE replay reconciles a gate reviewer's unconfirmed stop when REVIEW is done,
  //     while COMPLETE replay remains blocked until stop is confirmed.
  const humanGateStepIndex = FLOW_STEPS.dev.indexOf(S.HUMAN_GATE);
  store.updateRun(contRun.id, {
    status: 'human-gating',
    engineState: { ...store.getRun(contRun.id)!.engineState, generation: 1 },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status:
        index < humanGateStepIndex ? 'done' : index === humanGateStepIndex ? 'failed' : 'skipped',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
    })),
  });
  await updateSlotStatus('snapshot-slot', {
    status: 'busy',
    phase: 'human-gating',
    branch: 'feat/snapshot-recovery',
    current_run_id: contRun.id,
  });
  await assert.rejects(
    runReplayStep({ runId: contRun.id, stepName: S.COMPLETE }, () => undefined, {
      startEngine: async () => undefined,
    }),
    /reviewer process stop is still unconfirmed/,
  );
  cancelReviewerCalls = [];
  cancelReviewerError = new Error('gate node still offline');
  await assert.rejects(
    runReplayStep({ runId: contRun.id, stepName: S.HUMAN_GATE }, () => undefined, {
      startEngine: async () => undefined,
    }),
    /gate node still offline/,
  );
  assert.deepEqual(cancelReviewerCalls, ['native.worker.cancel:lease-cont-unconfirmed']);
  assert.ok(
    store.getRun(contRun.id)?.agentContexts?.find((c) => c.id === contCtx.id)?.nativeSession
      ?.stopUnconfirmedAt,
  );
  cancelReviewerCalls = [];
  cancelReviewerError = null;
  await runReplayStep({ runId: contRun.id, stepName: S.HUMAN_GATE }, () => undefined, {
    startEngine: async () => undefined,
  });
  assert.deepEqual(cancelReviewerCalls, ['native.worker.cancel:lease-cont-unconfirmed']);
  const reconciledGateCtx = store
    .getRun(contRun.id)
    ?.agentContexts?.find((c) => c.id === contCtx.id);
  assert.equal(reconciledGateCtx?.nativeSession?.stopUnconfirmedAt, undefined);
  assert.equal(reconciledGateCtx?.status, 'failed');

  // 3. copyTaskFilesToSlot preserves typed pre-dispatch refusal cause for review recovery classifier.
  const taskSyncRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-904',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  store.updateRun(taskSyncRun.id, {
    slotId: 'snapshot-slot',
    taskFile: path.join(root, 'missing-task-dir', 'TASK.md'),
  });
  await assert.rejects(
    copyTaskFilesToSlot(taskSyncRun.id, { slotId: 'snapshot-slot' }),
    (err: unknown) => err instanceof Error && err.cause !== undefined,
    'copyTaskFilesToSlot must preserve underlying cause on failure',
  );
  const wrappedOffline = new Error('[run-engine] task file copy to slot failed: offline', {
    cause: new NodeTransportUnavailableError(
      'mini',
      'not-connected',
      'Configured node link is offline.',
      {
        admitted: false,
      },
    ),
  });
  assert.equal(
    isRecoverableReviewInfrastructureError(wrappedOffline),
    true,
    'classifier must recognize pre-dispatch offline refusal through copyTaskFilesToSlot cause',
  );

  // 4. reconcileUnconfirmedReviewStops propagates typed stop uncertainty for run-engine holds,
  //    while reconcileUnconfirmedReviewStopsForPublicationGate translates it for the gate UI,
  //    continueNativeReviewCompletion refuses contexts with stopUnconfirmedAt, and
  //    execReadOnlyReviewProbe retries and classifies transient RESULT_EXPIRED.
  const { reconcileUnconfirmedReviewStops, reconcileUnconfirmedReviewStopsForPublicationGate } =
    await import('../review/reconcile-unconfirmed-stops.js');
  const { continueNativeReviewCompletion } = await import('../review/native-review-completion.js');
  const { findUncertainReviewerOperation } = await import('../review/terminal-result.js');
  const { execReadOnlyReviewProbe } = await import('../review/snapshots.js');
  const { GatewayMethodError } = await import('../core/method-error.js');
  const { PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES } = await import('@farmslot/protocol');

  const stopRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-905',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const stopCtx = {
    id: 'review:stop-typed',
    role: 'review' as const,
    label: 'Review',
    status: 'working' as const,
    runId: stopRun.id,
    slotId: 'snapshot-slot',
    taskFile,
    runner: 'codex',
    runnerSessionId: 'sess-stop-typed',
    reviewResultFile: path.join(root, 'review-result.json'),
    startedAt: new Date().toISOString(),
    nativeSession: {
      sessionId: 'sess-stop-typed',
      leaseId: 'lease-stop-typed',
      commandId: 'cmd-stop-typed',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-stop-typed',
      launchRequestedAt: new Date().toISOString(),
      stopUnconfirmedAt: new Date().toISOString(),
    },
  };
  store.updateRun(stopRun.id, {
    status: 'reviewing',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [stopCtx],
  });

  const { NativeWorkerOperationUncertainError } = await import('../runners/native/worker-error.js');
  cancelReviewerCalls = [];
  cancelReviewerError = new Error('host unreachable during startup reconciliation');
  await assert.rejects(
    reconcileUnconfirmedReviewStops(stopRun.id),
    (err: unknown) => {
      const uncertain = findUncertainReviewerOperation(err);
      return (
        uncertain instanceof NativeWorkerOperationUncertainError &&
        uncertain.operation === 'stop' &&
        uncertain.contextId === stopCtx.id &&
        uncertain.leaseId === stopCtx.nativeSession.leaseId
      );
    },
    'reconcileUnconfirmedReviewStops must propagate typed stop uncertainty with context and lease',
  );
  await assert.rejects(
    reconcileUnconfirmedReviewStopsForPublicationGate(stopRun.id),
    (err: unknown) =>
      err instanceof GatewayMethodError &&
      err.code === PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
    'publication-gate wrapper must translate stop uncertainty into launch rejection',
  );
  const probeVars = await loadSlotVars('snapshot-slot');
  await assert.rejects(
    continueNativeReviewCompletion({
      runId: stopRun.id,
      vars: probeVars,
      context: stopCtx,
      snapshot: {
        session: {
          id: stopCtx.nativeSession.sessionId,
          generation: stopCtx.nativeSession.generation,
          hostPid: 12345,
          workerLeaseId: stopCtx.nativeSession.leaseId,
          executionNodeId: stopCtx.nativeSession.executionNodeId,
          ownerPrincipalId: stopCtx.nativeSession.ownerPrincipalId,
          accountContextId: 'acct-1',
          nativeSessionId: 'native-sess-1',
          executable: 'codex',
          version: '1.0.0',
          mode: 'default',
          accountMode: 'native',
          capabilities: {
            modes: ['default'],
            streaming: true,
            tools: true,
            approvals: true,
            questions: false,
            interrupt: true,
            resume: true,
          },
          state: 'idle',
          runner: 'codex',
          model: 'gpt-6.1-sol',
          cwd: root,
        },
        commands: [],
        events: [],
        pendingRequests: [],
        cursor: 0,
        hasMore: false,
      },
      probe: { ok: false, code: 'missing', message: 'missing' },
      assertCurrent: () => undefined,
    }),
    /ownership changed/,
    'continueNativeReviewCompletion must refuse any reviewer context carrying stopUnconfirmedAt',
  );
  cancelReviewerError = null;

  let probeCalls = 0;
  await assert.rejects(
    execReadOnlyReviewProbe(
      probeVars,
      'git rev-parse HEAD && git status --porcelain=v1 -z --untracked-files=all',
      { timeout: 10_000 },
      async () => {
        probeCalls += 1;
        throw new NodeLinkFailure('RESULT_EXPIRED', 'Output window expired');
      },
    ),
    (err: unknown) => isRecoverableReviewInfrastructureError(err),
    'execReadOnlyReviewProbe must wrap unrecovered RESULT_EXPIRED as recoverable infrastructure error',
  );
  assert.equal(probeCalls, 2, 'execReadOnlyReviewProbe must retry transient RESULT_EXPIRED once');

  // 5. Bare NODE_LINK_NOT_READY without admitted:false is NOT replay-safe outside snapshot reads;
  //    explicit admitted:false IS replay-safe.
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('NODE_LINK_NOT_READY', 'Daemon registering'),
    ),
    false,
    'bare NODE_LINK_NOT_READY without admitted:false must not allow write replay',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('NODE_LINK_NOT_READY', 'Daemon registering', { admitted: false }),
    ),
    true,
    'pre-admission NODE_LINK_NOT_READY with admitted:false remains replay-safe',
  );

  // 6. cancelNativeWorkerContext preserves stopUnconfirmedAt on review contexts (even when
  //    closedAt is already set), reconcileUnconfirmedReviewStops transitions idle->failed before
  //    clearing, and recoverInflightPublicationReviews reports reconciledStopIds to reopen gate.
  const { cancelNativeWorkerContext } = await import('../runners/native/worker.js');
  const { recoverInflightPublicationReviews, publicationReviewRecoveryNeedsReplay } =
    await import('./recover-inflight-reviews.js');
  const idleStopRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-906',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const idleStopStartedAt = '2026-11-30T11:00:00.000Z';
  const idleStopCtx = {
    id: 'review:idle-stop-gate',
    role: 'review' as const,
    label: 'Review',
    status: 'idle' as const,
    runId: idleStopRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-idle-stop-1',
    startedAt: idleStopStartedAt,
    nativeSession: {
      sessionId: 'sess-idle-stop',
      leaseId: 'lease-idle-stop',
      commandId: 'cmd-idle-stop',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-idle-stop',
      launchRequestedAt: idleStopStartedAt,
      closedAt: idleStopStartedAt,
      stopUnconfirmedAt: idleStopStartedAt,
    },
  };
  const idleStopRoundId = reviewContextRoundId(idleStopCtx)!;
  store.updateRun(idleStopRun.id, {
    status: 'human-gating',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [idleStopCtx],
    decisions: [],
  });
  await admitReviewRound(idleStopRun.id, idleStopRoundId);
  await cancelNativeWorkerContext(idleStopRun.id, idleStopCtx);
  assert.ok(
    store.getRun(idleStopRun.id)?.agentContexts?.find((c) => c.id === idleStopCtx.id)?.nativeSession
      ?.stopUnconfirmedAt,
    'cancelNativeWorkerContext must not clear stopUnconfirmedAt on review contexts before round settlement',
  );
  const recoveryRes = await recoverInflightPublicationReviews(idleStopRun.id, 'snapshot-slot');
  assert.deepEqual(recoveryRes.reconciledStopIds, [idleStopCtx.id]);
  const afterIdleRecovery = store.getRun(idleStopRun.id)!;
  const reconciledIdleCtx = afterIdleRecovery.agentContexts?.find((c) => c.id === idleStopCtx.id);
  assert.equal(
    reconciledIdleCtx?.status,
    'failed',
    'reconcileUnconfirmedReviewStops must mark idle stop-marked reviewer failed for warm continuation',
  );
  assert.equal(reconciledIdleCtx?.nativeSession?.stopUnconfirmedAt, undefined);
  assert.notEqual(afterIdleRecovery.reviewRoundSettlements?.[idleStopRoundId]?.kind, 'pending');
  assert.equal(
    publicationReviewRecoveryNeedsReplay(recoveryRes, [], afterIdleRecovery),
    true,
    'reconciling the last gate reviewer stop must trigger gate replay when no decision is pending',
  );
});

test('overlapping stop reconciliation, partial handoff source cleanup, and marked recovery freshDispatch replay stay safe', async () => {
  const { cancelNativeWorkerContext } = await import('../runners/native/worker.js');
  const { clearNativeWorkerStopUnconfirmed } =
    await import('../runners/native/stop-unconfirmed.js');
  const { runReplayStep } = await import('../methods/run/replay-step.js');
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskFile = path.join(root, 'task/TASK.md');

  // 1. Overlapping stop reconciliation bound to (sessionId, leaseId, generation, stopUnconfirmedAt):
  //    a slower caller whose stop intent was already reconciled and resumed must neither cancel
  //    the resumed generation nor overwrite its working status to failed.
  const raceRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-911',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const oldStopAt = '2026-11-30T12:00:00.000Z';
  const staleCtxSnapshot = {
    id: 'review:race-stop',
    role: 'review' as const,
    label: 'Review',
    status: 'idle' as const,
    runId: raceRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-race-1',
    startedAt: oldStopAt,
    nativeSession: {
      sessionId: 'sess-race',
      leaseId: 'lease-race',
      commandId: 'cmd-race',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-1',
      launchRequestedAt: oldStopAt,
      stopUnconfirmedAt: oldStopAt,
    },
  };
  // Simulate the faster reconciler having already cleared stopUnconfirmedAt and resumed to gen-2.
  store.updateRun(raceRun.id, {
    status: 'reviewing',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [
      {
        ...staleCtxSnapshot,
        status: 'working',
        nativeSession: {
          sessionId: 'sess-race',
          leaseId: 'lease-race',
          commandId: 'cmd-race-2',
          executionNodeId: 'mini',
          ownerPrincipalId: 'owner-1',
          generation: 'gen-2',
          launchRequestedAt: oldStopAt,
        },
      },
    ],
  });
  const staleIntent = {
    sessionId: 'sess-race',
    leaseId: 'lease-race',
    generation: 'gen-1',
    stopUnconfirmedAt: oldStopAt,
  };
  const priorCancelCount = cancelReviewerCalls.length;
  await cancelNativeWorkerContext(raceRun.id, staleCtxSnapshot, {
    keepStopUnconfirmedMarker: true,
    expectedStopIntent: staleIntent,
  });
  assert.equal(
    cancelReviewerCalls.length,
    priorCancelCount,
    'stale stop reconciler must not send host cancel to a newly resumed generation',
  );
  const clearedStale = await clearNativeWorkerStopUnconfirmed(raceRun.id, staleCtxSnapshot, {
    expectedIntent: staleIntent,
    markFailedIfNonTerminal: true,
  });
  assert.equal(clearedStale, false);
  const afterStaleRace = store
    .getRun(raceRun.id)
    ?.agentContexts?.find((c) => c.id === staleCtxSnapshot.id);
  assert.equal(afterStaleRace?.status, 'working');
  assert.equal(afterStaleRace?.nativeSession?.generation, 'gen-2');

  // 2. Retried handoff destination cancellation must still cancel remaining held source workers
  //    even when an earlier runCancel already marked the source run terminal (`cancelled`).
  const sourceRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-912-SRC',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const destRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-912-DST',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const handoffAt = '2026-11-30T12:05:00.000Z';
  const sourceHandedCtx = {
    id: 'dev:src-handed',
    role: 'dev' as const,
    label: 'Dev',
    status: 'idle' as const,
    runId: sourceRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-src-handed',
      leaseId: 'lease-src-handed',
      commandId: 'cmd-src-handed',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-src-1',
      launchRequestedAt: handoffAt,
    },
  };
  const sourceAliveCtx = {
    id: 'review:src-still-alive',
    role: 'review' as const,
    label: 'Review',
    status: 'working' as const,
    runId: sourceRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-src-alive',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-src-alive',
      leaseId: 'lease-src-alive',
      commandId: 'cmd-src-alive',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-src-alive',
      launchRequestedAt: handoffAt,
    },
  };
  store.updateRun(sourceRun.id, {
    status: 'cancelled',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [sourceHandedCtx, sourceAliveCtx],
  });
  const destCtx = {
    id: 'dev:dst-handoff',
    role: 'dev' as const,
    label: 'Dev',
    status: 'idle' as const,
    runId: destRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-src-handed',
      leaseId: 'lease-dst-1',
      commandId: 'cmd-dst-1',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-dst-1',
      launchRequestedAt: handoffAt,
      closedAt: handoffAt,
      handoffFrom: {
        runId: sourceRun.id,
        contextId: sourceHandedCtx.id,
        leaseId: 'lease-src-handed',
      },
    },
  };
  store.updateRun(destRun.id, {
    status: 'cancelled',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [destCtx],
  });
  cancelReviewerError = new Error('source host offline');
  try {
    await assert.rejects(
      cancelNativeWorkerContext(destRun.id, destCtx),
      /source host offline/,
      'retry must fail while another source native worker has not confirmed stop',
    );
  } finally {
    cancelReviewerError = null;
  }
  assert.equal(
    store.getRun(destRun.id)?.agentContexts?.[0]?.nativeSession?.handoffSourceReleasedAt,
    undefined,
    'handoffSourceReleasedAt must stay unset while source worker cleanup failed',
  );
  await cancelNativeWorkerContext(destRun.id, destCtx);
  const settledSourceAlive = store
    .getRun(sourceRun.id)
    ?.agentContexts?.find((c) => c.id === sourceAliveCtx.id);
  assert.ok(
    settledSourceAlive?.nativeSession?.closedAt,
    'retried handoff release must cancel remaining held source workers',
  );
  assert.ok(
    store.getRun(destRun.id)?.agentContexts?.[0]?.nativeSession?.handoffSourceReleasedAt,
    'handoffSourceReleasedAt is recorded once all source workers confirm stop',
  );

  // 3. freshDispatch replay must reconcile a reviewer that has BOTH pending recovery AND
  //    stopUnconfirmedAt instead of rejecting early at the pending-recovery guard, while
  //    continuing to reject unmarked pending recovery contexts.
  const unmarkedRecoveryRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-913',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const dispatchIdx = FLOW_STEPS.dev.indexOf(S.DISPATCH);
  store.updateRun(unmarkedRecoveryRun.id, {
    status: 'failed',
    slotId: 'snapshot-slot',
    taskFile,
    steps: FLOW_STEPS.dev.map((name, idx) => ({
      name,
      status: idx < dispatchIdx ? 'done' : idx === dispatchIdx ? 'failed' : 'pending',
    })),
    agentContexts: [
      {
        id: 'dev:unmarked-recovery',
        role: 'dev',
        label: 'Dev',
        status: 'working',
        runId: unmarkedRecoveryRun.id,
        slotId: 'snapshot-slot',
        runner: 'codex',
        startedAt: handoffAt,
        nativeSession: {
          sessionId: 'sess-unmarked-rec',
          leaseId: 'lease-unmarked-rec',
          commandId: 'cmd-unmarked-rec',
          executionNodeId: 'mini',
          ownerPrincipalId: 'owner-1',
          generation: 'gen-rec-1',
          launchRequestedAt: handoffAt,
          recovery: {
            fromGeneration: 'gen-rec-1',
            commandId: 'cmd-resume-1',
            requestedAt: handoffAt,
          },
        },
      },
    ],
  });
  await assert.rejects(
    runReplayStep(
      { runId: unmarkedRecoveryRun.id, stepName: S.DISPATCH, freshDispatch: true },
      () => {},
    ),
    /Reconcile the pending native recovery before restarting its task/,
  );

  const markedRecoveryRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-914',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const markedCtx = {
    id: 'review:marked-recovery-stop',
    role: 'review' as const,
    label: 'Review',
    status: 'working' as const,
    runId: markedRecoveryRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-marked-rec-1',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-marked-rec',
      leaseId: 'lease-marked-rec',
      commandId: 'cmd-marked-rec',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-mrec-1',
      launchRequestedAt: handoffAt,
      stopUnconfirmedAt: handoffAt,
      recovery: {
        fromGeneration: 'gen-mrec-1',
        commandId: 'cmd-mrec-resume-1',
        requestedAt: handoffAt,
      },
    },
  };
  store.updateRun(markedRecoveryRun.id, {
    status: 'review-failed',
    slotId: 'snapshot-slot',
    taskFile,
    steps: FLOW_STEPS.dev.map((name, idx) => ({
      name,
      status: idx < reviewIndex ? 'done' : idx === reviewIndex ? 'failed' : 'pending',
    })),
    agentContexts: [markedCtx],
  });
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'review-failed',
    branch: 'feat/snapshot-recovery',
    current_run_id: markedRecoveryRun.id,
  });
  // Fail cancel once to prove we reached stop reconciliation (NOT the early pending-recovery guard).
  cancelReviewerError = new Error('stop reconciliation reached');
  try {
    await assert.rejects(
      runReplayStep(
        { runId: markedRecoveryRun.id, stepName: S.DISPATCH, freshDispatch: true },
        () => {},
      ),
      /stop reconciliation reached/,
      'freshDispatch replay must reach stop reconciliation for marked reviewer recovery',
    );
  } finally {
    cancelReviewerError = null;
  }

  // 4. markNativeWorkerStopUnconfirmed returns the exact persisted intent so a caller holding
  //    a pre-marker context snapshot can clear stopUnconfirmedAt once stop & settlement confirm.
  const { markNativeWorkerStopUnconfirmed } = await import('../runners/native/stop-unconfirmed.js');
  const markClearRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-915',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const preMarkerCtx = {
    id: 'review:pre-marker-ctx',
    role: 'review' as const,
    label: 'Review',
    status: 'working' as const,
    runId: markClearRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-pre-marker-1',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-pre-marker',
      leaseId: 'lease-pre-marker',
      commandId: 'cmd-pre-marker',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      generation: 'gen-pm-1',
      launchRequestedAt: handoffAt,
    },
  };
  store.updateRun(markClearRun.id, {
    status: 'reviewing',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [preMarkerCtx],
  });
  const persistedStop = await markNativeWorkerStopUnconfirmed(markClearRun.id, preMarkerCtx);
  assert.ok(
    persistedStop?.stopUnconfirmedAt,
    'markNativeWorkerStopUnconfirmed must return persisted intent',
  );
  const cancelRes = await cancelNativeWorkerContext(markClearRun.id, preMarkerCtx, {
    keepStopUnconfirmedMarker: true,
    expectedStopIntent: persistedStop!,
  });
  assert.equal(cancelRes.confirmed, true);
  assert.equal(cancelRes.generation, 'gen-pm-1');
  const clearedWithIntent = await clearNativeWorkerStopUnconfirmed(markClearRun.id, preMarkerCtx, {
    expectedIntent: { ...persistedStop!, generation: cancelRes.generation },
  });
  assert.equal(clearedWithIntent, true);
  assert.equal(
    store.getRun(markClearRun.id)?.agentContexts?.[0]?.nativeSession?.stopUnconfirmedAt,
    undefined,
  );

  // 5. Pre-launch reviewer binding without a generation confirms stop cleanly and clears
  //    stopUnconfirmedAt, while { generation: undefined } still refuses to clear a newer generation.
  const preLaunchRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-916',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const preLaunchCtx = {
    id: 'review:pre-launch-no-gen',
    role: 'review' as const,
    label: 'Review',
    status: 'working' as const,
    runId: preLaunchRun.id,
    slotId: 'snapshot-slot',
    runner: 'codex',
    reviewLoopNumber: 1,
    reviewId: 'rev-pre-launch-1',
    startedAt: handoffAt,
    nativeSession: {
      sessionId: 'sess-pre-launch',
      leaseId: 'lease-pre-launch',
      commandId: 'cmd-pre-launch',
      executionNodeId: 'mini',
      ownerPrincipalId: 'owner-1',
      launchRequestedAt: handoffAt,
      stopUnconfirmedAt: handoffAt,
    },
  };
  store.updateRun(preLaunchRun.id, {
    status: 'review-failed',
    slotId: 'snapshot-slot',
    taskFile,
    agentContexts: [preLaunchCtx],
  });
  const { reconcileUnconfirmedReviewStops } =
    await import('../review/reconcile-unconfirmed-stops.js');
  const preLaunchReconciled = await reconcileUnconfirmedReviewStops(preLaunchRun.id);
  assert.deepEqual(preLaunchReconciled, [preLaunchCtx.id]);
  assert.equal(
    store.getRun(preLaunchRun.id)?.agentContexts?.[0]?.nativeSession?.stopUnconfirmedAt,
    undefined,
    'confirmed stop of a pre-launch binding without generation must clear stopUnconfirmedAt',
  );
  // Now simulate a newer generation having replaced the pre-launch binding and verify
  // an explicit `{ generation: undefined }` intent does not clear the newer generation.
  store.updateRun(preLaunchRun.id, {
    agentContexts: [
      {
        ...preLaunchCtx,
        nativeSession: {
          ...preLaunchCtx.nativeSession,
          generation: 'gen-newer',
          stopUnconfirmedAt: handoffAt,
        },
      },
    ],
  });
  const mismatchedClear = await clearNativeWorkerStopUnconfirmed(preLaunchRun.id, preLaunchCtx, {
    expectedIntent: {
      sessionId: 'sess-pre-launch',
      leaseId: 'lease-pre-launch',
      generation: undefined,
      stopUnconfirmedAt: handoffAt,
    },
  });
  assert.equal(mismatchedClear, false);
  assert.equal(
    store.getRun(preLaunchRun.id)?.agentContexts?.[0]?.nativeSession?.stopUnconfirmedAt,
    handoffAt,
    'explicit undefined generation intent must not clear a newer generation marker',
  );

  // 6. reclaimCancelledSlot must refuse while a snapshot write fence exists on the slot
  //    WITHOUT persisting slotReclaimed, and succeed once the fence clears.
  const { reclaimCancelledSlot } = await import('../run-lifecycle/cancelled-slot-reclaim.js');
  const {
    recordSnapshotWriteFence,
    clearSnapshotWriteFence,
    snapshotWriteFenceKey,
    reconcileSlotSnapshotWriteFences,
  } = await import('../review/snapshot-write-fence.js');
  const cancelledHolder = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-917',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  const successorRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-918',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  store.updateRun(cancelledHolder.id, {
    status: 'cancelled',
    slotId,
    taskFile,
  });
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'cancelled',
    branch: 'feat/snapshot-recovery',
    current_run_id: cancelledHolder.id,
  });
  const reclaimFenceKey = snapshotWriteFenceKey(root, 'task', 'artifacts/pipeline-review-loop-99');
  await recordSnapshotWriteFence({
    slotId,
    machine: 'mini',
    artifactDir: 'artifacts/pipeline-review-loop-99',
    key: reclaimFenceKey,
    transport: 'legacy-unconfirmed',
    createdAt: new Date().toISOString(),
    error: 'snapshot write still in flight',
  });
  try {
    await assert.rejects(
      reclaimCancelledSlot(slotId, successorRun.id),
      (err: unknown) => err instanceof NodeExecUnconfirmedError,
      'reclaimCancelledSlot must block while a snapshot write fence is active',
    );
    assert.equal(
      store.getRun(cancelledHolder.id)?.slotReclaimed,
      undefined,
      'blocked reclaimCancelledSlot must not persist slotReclaimed',
    );
  } finally {
    await clearSnapshotWriteFence(slotId, reclaimFenceKey);
  }
  await reconcileSlotSnapshotWriteFences(slotId);

  // 7. A chunked slotWriteFiles refusal after an earlier chunk succeeded sets writerStopped: true
  //    (without admitted: false) so callers treat it as failed without leaving a permanent fence.
  const { slotWriteFiles } = await import('../core/slot-io.js');
  const partialMachine = 'partial-chunk-machine';
  let chunkCalls = 0;
  const halfChunk = Buffer.alloc(450 * 1024, 'a').toString('base64');
  await assert.rejects(
    slotWriteFiles(
      {
        host: 'remote-host',
        machine: partialMachine,
        sshTarget: '',
        nodeRequest: async (method: string) => {
          if (method === 'fs.writeFiles') {
            chunkCalls += 1;
            if (chunkCalls === 1) return { written: 1 };
            throw new NodeTransportUnavailableError(
              partialMachine,
              'disconnected',
              'node disconnected before second batch',
              { admitted: false },
            );
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      root,
      [
        { path: 'a.txt', content: halfChunk },
        { path: 'b.txt', content: halfChunk },
      ],
    ),
    (err: unknown) =>
      err instanceof NodeTransportUnavailableError &&
      err.admitted === undefined &&
      err.writerStopped === true,
    'second-batch pre-dispatch refusal must strip admitted:false and mark writerStopped:true',
  );

  // 8. captureReviewSnapshot refuses new writes while slot phase is releasing.
  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'releasing',
    branch: 'feat/snapshot-recovery',
    current_run_id: null,
  });
  try {
    const releasingVars = await loadSlotVars(slotId);
    const blocked = await captureReviewSnapshot(releasingVars, path.join(root, 'task'), 1, null, {
      mode: 'cold',
    });
    assert.equal(blocked.snapshot.source, 'unavailable');
    assert.equal(blocked.snapshot.missingReason, 'slot-exec-error');
    assert.ok(
      blocked.errorCause instanceof NodeLinkFailure &&
        blocked.errorCause.code === 'STALE_AUTHORITY' &&
        blocked.errorCause.details?.admitted === false,
      'releasing slot must refuse snapshot writes with pre-admission STALE_AUTHORITY',
    );
  } finally {
    await updateSlotStatus(slotId, {
      status: 'ready',
      phase: 'ready',
      branch: 'feat/snapshot-recovery',
      current_run_id: null,
    });
  }

  // 9. Legacy snapshot-write fences clear via owed closeout promise or verified node-side closeout.
  const { trackLegacySnapshotCloseout } = await import('../review/snapshot-write-fence.js');
  const { registerNode, unregisterByWs } = await import('../fleet/machine-registry.js');
  const { handleNodeResponse } = await import('../fleet/node-rpc.js');
  const { WebSocket } = await import('ws');
  const legacyFenceKey = snapshotWriteFenceKey(root, 'task', 'artifacts/pipeline-review-loop-88');
  let resolveCloseout!: () => void;
  const closeoutPromise = new Promise<void>((resolve) => {
    resolveCloseout = resolve;
  });
  const legacyCreatedAt = new Date().toISOString();
  await recordSnapshotWriteFence({
    slotId,
    machine: 'legacy-closeout-machine',
    artifactDir: 'artifacts/pipeline-review-loop-88',
    key: legacyFenceKey,
    transport: 'legacy-unconfirmed',
    createdAt: legacyCreatedAt,
    error: 'owed closeout pending',
  });
  trackLegacySnapshotCloseout(slotId, legacyFenceKey, legacyCreatedAt, closeoutPromise);
  await assert.rejects(
    reconcileSlotSnapshotWriteFences(slotId),
    (err: unknown) => err instanceof NodeExecUnconfirmedError,
  );
  resolveCloseout();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await reconcileSlotSnapshotWriteFences(slotId);

  // Connected legacy node requires BOTH a new daemon PID AND ps proof that the old daemon
  // exited before clearing an in-process fs fence, and real exec RPC ps check gates exec fences.
  let oldDaemonRunning = true;
  let psRunning = true;
  const fakeWs = {
    readyState: WebSocket.OPEN,
    send: (raw: string) => {
      const frame = JSON.parse(raw) as {
        id: string;
        method: string;
        params?: { argv?: string[]; cmd?: string };
      };
      if (frame.method === 'exec') {
        const argv = frame.params?.argv;
        if (Array.isArray(argv) && argv[2] === 'pid=') {
          assert.deepEqual(argv, ['ps', '-eo', 'pid=']);
          const stdout = oldDaemonRunning ? '  9001\n  9002\n' : '  9002\n';
          queueMicrotask(() =>
            handleNodeResponse(
              frame.id,
              true,
              { exitCode: 0, stdout, stderr: '' },
              undefined,
              undefined,
              fakeWs as unknown as InstanceType<typeof WebSocket>,
            ),
          );
          return;
        }
        assert.deepEqual(argv, ['ps', '-eo', 'args=']);
        const stdout = psRunning
          ? 'python3 - farmslot-snap-write=write-tag-88\n'
          : 'node services/node/dist/index.js\n';
        queueMicrotask(() =>
          handleNodeResponse(
            frame.id,
            true,
            { exitCode: 0, stdout, stderr: '' },
            undefined,
            undefined,
            fakeWs as unknown as InstanceType<typeof WebSocket>,
          ),
        );
      }
    },
  } as unknown as InstanceType<typeof WebSocket>;
  registerNode('legacy-closeout-machine', 9002, fakeWs);
  try {
    await recordSnapshotWriteFence({
      slotId,
      machine: 'legacy-closeout-machine',
      artifactDir: 'artifacts/pipeline-review-loop-88',
      key: legacyFenceKey,
      transport: 'legacy-unconfirmed',
      createdAt: new Date().toISOString(),
      error: 'lost fs reply before node restart',
      nodePid: 9001,
      writeKind: 'fs',
      remoteRepo: root,
    });
    // Even with a replacement PID 9002 registered, fence stays active while old PID 9001 is alive.
    await assert.rejects(
      reconcileSlotSnapshotWriteFences(slotId),
      (err: unknown) => err instanceof NodeExecUnconfirmedError,
    );
    // Once ps confirms old daemon PID 9001 exited, the in-process fs fence clears cleanly.
    oldDaemonRunning = false;
    await reconcileSlotSnapshotWriteFences(slotId);

    await recordSnapshotWriteFence({
      slotId,
      machine: 'legacy-closeout-machine',
      artifactDir: 'artifacts/pipeline-review-loop-88',
      key: legacyFenceKey,
      transport: 'legacy-unconfirmed',
      createdAt: new Date().toISOString(),
      error: 'lost python3 exec reply',
      writeKind: 'exec',
      writeId: 'write-tag-88',
      remoteRepo: root,
    });
    // While ps still sees farmslot-snap-write=write-tag-88, fence remains enforced.
    await assert.rejects(
      reconcileSlotSnapshotWriteFences(slotId),
      (err: unknown) => err instanceof NodeExecUnconfirmedError,
    );
    // Once ps confirms the writer exited, reconciliation clears the fence.
    psRunning = false;
    await reconcileSlotSnapshotWriteFences(slotId);
  } finally {
    unregisterByWs(fakeWs);
    await clearSnapshotWriteFence(slotId, legacyFenceKey);
  }

  // 10. Pre-admission RESOURCE_BUSY is recoverable for replay holds, and sendNativeWorkerInstruction
  //     refuses to send new work while stopUnconfirmedAt is set.
  const { isRecoverableReviewInfrastructureError } = await import('../review/terminal-result.js');
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('RESOURCE_BUSY', 'Previous closeout pending', { admitted: false }),
    ),
    true,
    'pre-admission RESOURCE_BUSY must keep review-failed hold recoverable',
  );
  assert.equal(
    isRecoverableReviewInfrastructureError(
      new NodeLinkFailure('RESOURCE_BUSY', 'Unqualified busy'),
    ),
    false,
  );
  const { sendNativeWorkerInstruction } = await import('../runners/native/worker-control.js');
  const blockedInputRun = store.createRun(
    {
      project: 'proj',
      ticketOrPr: 'PROJ-919',
      flowType: 'dev',
      mode: 'autonomous',
      transport: 'native',
    },
    { deferBackgroundPersist: true, nativeOwnerPrincipalId: 'owner-1' },
  );
  store.updateRun(blockedInputRun.id, {
    status: 'reviewing',
    slotId,
    taskFile,
    agentContexts: [
      {
        id: 'review:stop-blocks-input',
        role: 'review',
        label: 'Review',
        status: 'working',
        runId: blockedInputRun.id,
        slotId,
        runner: 'codex',
        startedAt: handoffAt,
        nativeSession: {
          sessionId: 'sess-stop-input',
          leaseId: 'lease-stop-input',
          commandId: 'cmd-stop-input',
          executionNodeId: 'mini',
          ownerPrincipalId: 'owner-1',
          generation: 'gen-stop-input',
          launchRequestedAt: handoffAt,
          stopUnconfirmedAt: handoffAt,
        },
      },
    ],
  });
  const sendOutcome = await sendNativeWorkerInstruction({
    runId: blockedInputRun.id,
    slotId,
    role: 'review',
    contextId: 'review:stop-blocks-input',
    key: 'nudge-1',
    text: 'continue',
  });
  assert.equal(
    sendOutcome,
    'not-attempted',
    'sendNativeWorkerInstruction must refuse new instructions while stopUnconfirmedAt is set',
  );
});

test('reviewer missing env var startup failure holds slot in review-failed and 1-click replay succeeds', async () => {
  const run = store.createRun(
    {
      project: 'snapshot-proj',
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'SNAP-99',
    },
    { deferBackgroundPersist: true },
  );
  const reviewIndex = FLOW_STEPS.dev.indexOf(S.REVIEW);
  const taskDir = path.join(root, 'task');
  await mkdir(taskDir, { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, '# Env startup recovery fixture\n');

  await updateSlotStatus(slotId, {
    status: 'busy',
    phase: 'reviewing',
    branch: 'feat/snapshot-recovery',
    current_run_id: run.id,
  });
  store.updateRun(run.id, {
    status: 'reviewing',
    slotId,
    taskFile,
    engineState: { generation: 1 },
    metrics: {
      ...run.metrics,
      runner: 'claude',
      model: 'opus',
      disposition: 'fixed',
    },
    steps: FLOW_STEPS.dev.map((name, index) => ({
      name,
      status: index < reviewIndex ? 'done' : 'pending',
      ...(name === S.WRITE_TASK ? { outputs: { skipped: true } } : {}),
    })),
  });

  capturedSnapshots = 0;
  injectedDiffError = null;
  injectedReviewError = new ReviewerStartupError('Missing environment variable: CODEX_LB_API_KEY');
  try {
    await startRun(run.id);
  } finally {
    injectedReviewError = null;
  }

  const held = store.getRun(run.id)!;
  assert.equal(held.status, 'review-failed');
  assert.equal(held.slotId, slotId, 'slot must remain owned across reviewer startup failure');
  assert.equal(await readSlotField(slotId, 'current_run_id'), run.id);
  assert.equal(held.engineState?.publishGate?.reviewRecovery?.status, 'operator-required');
  assert.equal(isPublicationReviewRecoveryHeld(held), true);
  assert.equal(held.completedAt, undefined);
  assert.notEqual(held.metrics.outcome, 'failure');

  let replayEngineDone: Promise<void> | undefined;
  await runReplayStep({ runId: run.id, stepName: S.REVIEW }, () => {}, {
    startEngine: async (id) => {
      replayEngineDone = startRun(id);
      await replayEngineDone;
    },
  });
  await replayEngineDone;

  const replayed = store.getRun(run.id)!;
  assert.equal(capturedSnapshots, 1, '1-click review replay succeeded on the retained slot');
  assert.equal(replayed.engineState?.publishGate?.reviewRecovery, undefined);
  assert.equal(replayed.steps.find((step) => step.name === S.REVIEW)?.status, 'done');
});
