// @farmslot:serial — owns temporary project, pool, and native-route mocks in this checkout.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_SEND,
} from '@farmslot/agent-runtime/native';
import {
  CONTEXT_TOO_LARGE_ERROR_CODE,
  FRESH_SESSION_REPLAY_ACTION,
  MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  PipelineSteps,
  type RunReplayStepParams,
} from '@farmslot/protocol';

const statusDir = mkdtempSync(path.join(os.tmpdir(), 'native-413-status-'));
const statusFile = path.join(statusDir, 'farm-status.json');
const previousStatusFile = process.env.FARMSLOT_TEST_STATUS_FILE;
process.env.FARMSLOT_TEST_STATUS_FILE = statusFile;
after(() => {
  rmSync(statusDir, { recursive: true, force: true });
  if (previousStatusFile === undefined) delete process.env.FARMSLOT_TEST_STATUS_FILE;
  else process.env.FARMSLOT_TEST_STATUS_FILE = previousStatusFile;
});

await import('../core/private-pool.test-support.js');
await import('../runtime/mock-pty.test-support.js');

let currentSnapshot: NativeSessionReadResult;
let workerSendCalls: Array<Record<string, unknown>> = [];
let workerStopCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

const nativeNode = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nativeNode,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      if (method === NATIVE_WORKER_SEND) {
        workerSendCalls.push(params);
        return { commandId: params.commandId, accepted: true, queued: false };
      }
      if (
        method === NATIVE_WORKER_CANCEL ||
        method === NATIVE_WORKER_CLOSE ||
        method === NATIVE_WORKER_CONFIRM_STOPPED
      ) {
        workerStopCalls.push({ method, params });
        currentSnapshot = {
          ...currentSnapshot,
          session: {
            ...currentSnapshot.session,
            state: 'closed',
            processStopped: true,
          },
        };
        if (method === NATIVE_WORKER_CANCEL) {
          return {
            cancelled: true,
            sessionId: params.sessionId,
            leaseId: params.leaseId,
            session: currentSnapshot.session,
          };
        }
        return { session: currentSnapshot.session };
      }
      return currentSnapshot;
    },
  },
});

const resourcePosture = await import('./resource-posture.js');
mock.module('./resource-posture.js', {
  namedExports: {
    ...resourcePosture,
    reconcileRunPosture: async () => ({ ok: true as const }),
  },
});

const sessionCapture = await import('../run-traces/session-capture.js');
mock.module('../run-traces/session-capture.js', {
  namedExports: {
    ...sessionCapture,
    captureSessionBeforeReplay: async () => undefined,
  },
});

const { poolDirectory } = await import('../core/config.js');
const { farmslotRoot } = await import('../fleet/state.js');
const { runReplayStep } = await import('../methods/run/replay-step.js');
const { runResolveDecision } = await import('../methods/run/resolve-decision.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { monitorRun, resolveMonitorDecision } = await import('./run-monitor.js');
const { sendNudge } = await import('./run-monitor/nudges.js');
const { buildInitialMonitorState } = await import('./run-monitor/state-persistence.js');
const { detectViolations } = await import('./run-monitor/violations.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

interface FixtureSetup {
  runId: string;
  slotId: string;
  sessionId: string;
  generation: string;
  leaseId: string;
  controller: AbortController;
  cleanup: () => Promise<void>;
}

async function setup413WorkerRun(
  t: test.TestContext,
  options: {
    runner: string;
    legacyWithoutSessionErrorCode?: boolean;
    errorDetail: string;
  },
): Promise<FixtureSetup> {
  workerSendCalls = [];
  workerStopCalls = [];
  const project = `native-413-${options.runner}-${randomUUID()}`;
  const projectDir = path.join(farmslotRoot(), 'projects', project);
  const poolFile = path.join(poolDirectory(), `${project}.json`);
  const workerDir = await mkdtemp(path.join(os.tmpdir(), 'native-413-worker-'));
  const taskDir = path.join(projectDir, 'tasks/fix-bug/fixture');
  const signalFile = path.join(workerDir, 'SIGNAL.json');
  const slotId = `${project}-slot`;
  const controller = new AbortController();
  const previousOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  let ownedRunId: string | undefined;

  const cleanup = async () => {
    try {
      controller.abort();
      for (const decision of (ownedRunId && getRun(ownedRunId)?.decisions) || []) {
        if (!decision.resolvedAt) resolveMonitorDecision(decision.id, 'abort');
      }
      if (ownedRunId) {
        const live = getRun(ownedRunId);
        if (
          live?.agentContexts?.some((ctx) => ctx.nativeSession && !ctx.nativeSession.releasedAt)
        ) {
          const closedAt = new Date().toISOString();
          updateRun(ownedRunId, {
            agentContexts: live.agentContexts.map((ctx) =>
              ctx.nativeSession
                ? {
                    ...ctx,
                    nativeSession: { ...ctx.nativeSession, closedAt, releasedAt: closedAt },
                  }
                : ctx,
            ),
          });
        }
        await deleteTestRunIfPresent(ownedRunId);
      }
    } finally {
      await rm(projectDir, { recursive: true, force: true });
      await rm(poolFile, { force: true });
      await rm(workerDir, { recursive: true, force: true });
      if (previousOwner === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
      else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previousOwner;
    }
  };
  t.signal.addEventListener('abort', () => controller.abort(), { once: true });

  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'fixture-service';
  const run = createRun(
    {
      project,
      flowType: 'fix-bug',
      mode: 'autonomous',
      safetyTier: 'dangerous',
      ticketOrPr: 'ISSUE-413',
      transport: 'native',
      runner: options.runner,
    },
    { nativeOwnerPrincipalId: 'fixture-service' },
  );
  ownedRunId = run.id;

  await mkdir(taskDir, { recursive: true });
  await mkdir(path.dirname(poolFile), { recursive: true });
  await writeFile(
    statusFile,
    JSON.stringify({
      slots: [
        {
          slot: slotId,
          project,
          machine: 'localhost',
          current_run_id: run.id,
          phase: 'active',
        },
      ],
    }),
  );
  await writeFile(
    path.join(projectDir, 'project.json'),
    JSON.stringify({
      name: project,
      monitoring: {
        poll_interval_min: 1 / 60_000,
        stuck_timeout_min: 1 / 60_000,
        idle_timeout_min: 15,
        total_timeout_min: 90,
        max_nudges: 5,
      },
    }),
  );
  await writeFile(
    poolFile,
    JSON.stringify({
      machine: 'localhost',
      project,
      host: 'localhost',
      ssh_user: os.userInfo().username,
      platform: 'cli',
      os: 'darwin',
      slots: [{ id: slotId, enabled: true, repo: workerDir, session: slotId }],
    }),
  );
  await writeFile(path.join(taskDir, 'TASK.md'), '# Worker\n');

  const sessionId = `session-${randomUUID()}`;
  const generation = 'gen-1';
  const leaseId = 'lease-1';
  const commandId = 'cmd-1';
  const startedAt = new Date(Date.now() - 10_000).toISOString();

  const errorEvent: NativeSessionEvent = {
    sessionId,
    generation,
    sequence: 3,
    at: new Date().toISOString(),
    type: 'error',
    commandId,
    text: options.errorDetail,
    ...(options.legacyWithoutSessionErrorCode ? {} : { errorCode: CONTEXT_TOO_LARGE_ERROR_CODE }),
  };
  const failedTurnEvent: NativeSessionEvent = {
    sessionId,
    generation,
    sequence: 4,
    at: new Date().toISOString(),
    type: 'turn.completed',
    commandId,
    status: 'failed',
    ...(options.legacyWithoutSessionErrorCode ? {} : { errorCode: CONTEXT_TOO_LARGE_ERROR_CODE }),
    data: { error: options.errorDetail },
  };

  const session: NativeSessionInfo = {
    id: sessionId,
    generation,
    workerLeaseId: leaseId,
    ownerPrincipalId: 'fixture-service',
    executionNodeId: 'local',
    runner: options.runner,
    nativeSessionId: `${options.runner}-conv-413`,
    accountContextId: 'account-1',
    cwd: workerDir,
    executable: options.runner,
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    ...(options.legacyWithoutSessionErrorCode
      ? {}
      : { errorCode: CONTEXT_TOO_LARGE_ERROR_CODE, error: options.errorDetail }),
    processPid: 9876,
    hostPid: process.pid,
    processStopped: false,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: options.runner !== 'pi',
      questions: options.runner === 'claude',
      interrupt: true,
      resume: true,
    },
  };

  currentSnapshot = {
    session,
    events: [errorEvent, failedTurnEvent],
    pendingRequests: [],
    commands: [],
    cursor: 4,
    hasMore: false,
  };

  const preMonitorSteps = new Set<string>([
    PipelineSteps.WRITE_TASK,
    PipelineSteps.FIND_SLOT,
    PipelineSteps.PREPARE,
    PipelineSteps.DISPATCH,
  ]);
  updateRun(run.id, {
    status: 'monitoring',
    transport: 'native',
    slotId,
    taskFile: path.join(taskDir, 'TASK.md'),
    steps: run.steps.map((step) =>
      step.name === PipelineSteps.MONITOR
        ? { ...step, status: 'running', startedAt }
        : preMonitorSteps.has(step.name)
          ? { ...step, status: 'done', startedAt, completedAt: startedAt }
          : step,
    ),
    agentContexts: [
      {
        id: 'fix-bug',
        role: 'fix-bug',
        label: 'Worker',
        runner: options.runner,
        runnerSessionId: `${options.runner}-conv-413`,
        status: 'working',
        runId: run.id,
        slotId,
        signalAttemptId: 'attempt-1',
        signalFile,
        taskFile: path.join(workerDir, 'TASK.md'),
        startedAt,
        attemptStartedAt: startedAt,
        nativeSession: {
          sessionId,
          generation,
          leaseId,
          commandId,
          ownerPrincipalId: 'fixture-service',
          executionNodeId: 'local',
          safetyTier: 'dangerous',
          launchRequestedAt: startedAt,
          acceptedAt: startedAt,
        },
      },
    ],
    monitorState: {
      nudgeCount: 0,
      startedAt,
      lastPollAt: startedAt,
      lastStructuredProgressAt: startedAt,
    },
  });

  return { runId: run.id, slotId, sessionId, generation, leaseId, controller, cleanup };
}

for (const testCase of [
  { runner: 'pi', errorDetail: '413 ContentTooLarge: request body too large' },
  { runner: 'claude', errorDetail: 'API Error: 413 request_too_large' },
  { runner: 'codex', errorDetail: '413 Payload Too Large' },
  {
    runner: 'cursor',
    errorDetail: '413 Request Entity Too Large',
    legacyWithoutSessionErrorCode: true,
  },
]) {
  test(
    `HTTP 413 immediately blocks ${testCase.runner} worker with context-too-large, zero stuck nudges, and fresh-session replay`,
    { timeout: 25_000 },
    async (t) => {
      const fixture = await setup413WorkerRun(t, testCase);
      let monitorExecution: Promise<unknown> | undefined;
      t.after(async () => {
        fixture.controller.abort();
        for (const decision of getRun(fixture.runId)?.decisions ?? []) {
          if (!decision.resolvedAt) resolveMonitorDecision(decision.id, 'abort');
        }
        if (monitorExecution) await Promise.allSettled([monitorExecution]);
        await fixture.cleanup();
      });

      monitorExecution = monitorRun(fixture.runId, fixture.slotId, fixture.controller.signal);

      let pendingDecision: NonNullable<ReturnType<typeof getRun>>['decisions'][number] | undefined;
      for (let i = 0; i < 400; i++) {
        const live = getRun(fixture.runId)!;
        pendingDecision = live.decisions.find(
          (entry) => !entry.resolvedAt && entry.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
        );
        if (pendingDecision) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.ok(pendingDecision, `expected ${MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE} decision`);
      assert.equal(pendingDecision.context?.blockedReason, CONTEXT_TOO_LARGE_ERROR_CODE);
      assert.equal(pendingDecision.context?.errorCode, CONTEXT_TOO_LARGE_ERROR_CODE);
      assert.deepEqual(
        pendingDecision.actions.map((action) => action.id),
        [FRESH_SESSION_REPLAY_ACTION, 'abort'],
      );

      const blockedRun = getRun(fixture.runId)!;
      assert.equal(blockedRun.status, 'blocked');
      assert.equal(blockedRun.agentContexts?.[0]?.status, 'blocked');
      assert.match(blockedRun.error ?? '', /^context-too-large:/);
      assert.equal(blockedRun.metrics.nudgeCount, 0, 'must send zero stuck nudges');
      assert.equal(workerSendCalls.length, 0, 'must never deliver a nudge to a 413 session');

      // Direct violation detection and sendNudge also suppress stuck nudges on a 413 session.
      const priorProgressAt = Date.now() - 120_000;
      const monitorState = buildInitialMonitorState(undefined, priorProgressAt);
      const violations = await detectViolations(
        fixture.runId,
        fixture.slotId,
        monitorState,
        {
          pollIntervalMs: 1_000,
          stuckTimeoutMs: 1_000,
          idleTimeoutMs: 1_000,
          totalTimeoutMs: 60_000,
          maxNudges: 5,
          maxTurns: null,
          maxTotalTokens: null,
        },
        'fix-bug',
        'fix-bug',
      );
      assert.deepEqual(violations, []);
      assert.equal(monitorState.lastStructuredProgressAt, priorProgressAt);

      const nudged = await sendNudge(
        fixture.runId,
        fixture.slotId,
        {
          slotId: fixture.slotId,
          role: 'fix-bug',
          contextId: 'fix-bug',
          type: 'stuck',
          message: 'stuck',
          nudgeSent: null,
          timestamp: new Date().toISOString(),
        },
        'fix-bug',
        'fix-bug',
      );
      assert.equal(nudged, false);
      assert.equal(workerSendCalls.length, 0);

      // Resolving with replay-fresh-session triggers fresh dispatch replay (not resuming poisoned session).
      const replayCalls: RunReplayStepParams[] = [];
      let startedEngineRunId: string | undefined;
      await runResolveDecision(
        {
          runId: fixture.runId,
          decisionId: pendingDecision.id,
          actionId: FRESH_SESSION_REPLAY_ACTION,
        },
        () => {},
        {
          replayStep: async (params, emit) => {
            replayCalls.push(params);
            return runReplayStep(params, emit, {
              startEngine: async (id) => {
                startedEngineRunId = id;
              },
            });
          },
        },
      );

      for (let i = 0; i < 1500; i++) {
        if (startedEngineRunId === fixture.runId) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.equal(replayCalls.length, 1);
      assert.equal(replayCalls[0]?.stepName, PipelineSteps.DISPATCH);
      assert.equal(replayCalls[0]?.freshDispatch, true);
      assert.equal(replayCalls[0]?.triggeredBy, 'operator');
      assert.equal(startedEngineRunId, fixture.runId);
      assert.ok(workerStopCalls.length >= 1, 'poisoned 413 native worker session must be stopped');

      const replayedRun = getRun(fixture.runId)!;
      assert.equal(replayedRun.error, undefined);
      assert.equal(replayedRun.agentContexts?.[0]?.nativeSession, undefined);
      assert.equal(replayedRun.agentContexts?.[0]?.runnerSessionId, null);
      assert.equal(replayedRun.agentContexts?.[0]?.nativeSessionHistory?.length, 1);
      assert.equal(
        replayedRun.agentContexts?.[0]?.nativeSessionHistory?.[0]?.sessionId,
        fixture.sessionId,
      );
      assert.equal(
        replayedRun.steps.find((s) => s.name === PipelineSteps.DISPATCH)?.status,
        'pending',
      );
      assert.equal(
        workerSendCalls.length,
        0,
        'zero nudges sent throughout entire 413 -> replay flow',
      );

      const monitorResult = (await monitorExecution) as { exitReason: string };
      assert.equal(monitorResult.exitReason, 'aborted');
    },
  );
}

test(
  'aborting a monitor_context_too_large decision cancels the run cleanly without advancing',
  { timeout: 8000 },
  async (t) => {
    const fixture = await setup413WorkerRun(t, {
      runner: 'pi',
      errorDetail: '413 ContentTooLarge',
    });
    let monitorExecution: Promise<unknown> | undefined;
    t.after(async () => {
      fixture.controller.abort();
      for (const decision of getRun(fixture.runId)?.decisions ?? []) {
        if (!decision.resolvedAt) resolveMonitorDecision(decision.id, 'abort');
      }
      if (monitorExecution) await Promise.allSettled([monitorExecution]);
      await fixture.cleanup();
    });

    monitorExecution = monitorRun(fixture.runId, fixture.slotId, fixture.controller.signal);

    let pendingDecision: NonNullable<ReturnType<typeof getRun>>['decisions'][number] | undefined;
    for (let i = 0; i < 400; i++) {
      const live = getRun(fixture.runId)!;
      pendingDecision = live.decisions.find(
        (entry) => !entry.resolvedAt && entry.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
      );
      if (pendingDecision) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(pendingDecision);

    const cancelledCalls: Array<{ runId: string; reason?: string }> = [];
    await runResolveDecision(
      {
        runId: fixture.runId,
        decisionId: pendingDecision.id,
        actionId: 'abort',
      },
      () => {},
      {
        cancelRun: async (params) => {
          cancelledCalls.push(params);
          updateRun(params.runId, { status: 'cancelled' });
          return { run: getRun(params.runId)! };
        },
      },
    );

    const monitorResult = (await monitorExecution) as { exitReason: string };
    assert.equal(monitorResult.exitReason, 'aborted');
    assert.equal(cancelledCalls.length, 1);
    assert.match(cancelledCalls[0]?.reason ?? '', /context-too-large/i);
    assert.equal(getRun(fixture.runId)?.status, 'cancelled');
    assert.equal(workerSendCalls.length, 0);
  },
);
