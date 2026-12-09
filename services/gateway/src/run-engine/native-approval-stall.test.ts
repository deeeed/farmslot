// @farmslot:serial — owns temporary project, pool, and native-route mocks in this checkout.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

import { NATIVE_WORKER_RESPOND } from '@farmslot/agent-runtime/native';
import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
} from '@farmslot/protocol';

const statusDir = mkdtempSync(path.join(os.tmpdir(), 'native-approval-status-'));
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
let postureReconcileCalls = 0;
let respondedRequests: Array<Record<string, unknown>> = [];
let onWorkerRespond: ((params: Record<string, unknown>) => void) | undefined;

const nativeNode = await import('../runners/native/node.js');
mock.module('../runners/native/node.js', {
  namedExports: {
    ...nativeNode,
    routeNativeExecution: async (
      _owner: string,
      method: string,
      params: Record<string, unknown>,
    ) => {
      if (method === NATIVE_WORKER_RESPOND) {
        respondedRequests.push(params);
        onWorkerRespond?.(params);
        return { ok: true };
      }
      return currentSnapshot;
    },
  },
});

const resourcePosture = await import('./resource-posture.js');
mock.module('./resource-posture.js', {
  namedExports: {
    ...resourcePosture,
    reconcileRunPosture: async () => {
      postureReconcileCalls += 1;
      return { ok: true as const };
    },
  },
});

const { poolDirectory } = await import('../core/config.js');
const { farmslotRoot } = await import('../fleet/state.js');
const { routeNativeWorkerInput } = await import('../runners/native/worker-input.js');
const { createRun, getRun, updateRun } = await import('../runs/store.js');
const { monitorRun, resolveMonitorDecision } = await import('./run-monitor.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

for (const reportedState of ['waiting', 'running'] as const) {
  test(
    `autonomous native worker pending approval.requested surfaces blocked decision and resumes via native.session.respond (host state=${reportedState})`,
    { timeout: 6000 },
    async (t) => {
      postureReconcileCalls = 0;
      respondedRequests = [];
      onWorkerRespond = undefined;
      const project = `native-approval-${randomUUID()}`;
      const projectDir = path.join(farmslotRoot(), 'projects', project);
      const poolFile = path.join(poolDirectory(), `${project}.json`);
      const workerDir = await mkdtemp(path.join(os.tmpdir(), 'native-approval-'));
      const taskDir = path.join(projectDir, 'tasks/fix-bug/fixture');
      const signalFile = path.join(workerDir, 'SIGNAL.json');
      const slotId = `${project}-slot`;
      const controller = new AbortController();
      const previousOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
      let ownedRunId: string | undefined;
      let monitorExecution: Promise<unknown> | undefined;

      t.signal.addEventListener('abort', () => controller.abort(), { once: true });
      t.after(async () => {
        try {
          controller.abort();
          for (const decision of (ownedRunId && getRun(ownedRunId)?.decisions) || []) {
            if (!decision.resolvedAt) resolveMonitorDecision(decision.id, 'abort');
          }
          if (monitorExecution) await Promise.allSettled([monitorExecution]);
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
      });

      process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'fixture-service';
      const run = createRun(
        {
          project,
          flowType: 'fix-bug',
          mode: 'autonomous',
          safetyTier: 'dangerous',
          ticketOrPr: 'ISSUE-1',
          transport: 'native',
          runner: 'claude',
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
            stuck_timeout_min: 20,
            idle_timeout_min: 15,
            total_timeout_min: 90,
            max_nudges: 0,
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
      const requestId = `${generation}:approval-1`;
      const startedAt = new Date(Date.now() - 5_000).toISOString();

      const approvalEvent: NativeSessionEvent = {
        sessionId,
        generation,
        sequence: 3,
        at: new Date().toISOString(),
        type: 'approval.requested',
        nativeId: 'approval-1',
        request: {
          id: requestId,
          title: 'Allow runner action?',
          detail: 'Read',
        },
      };

      const makeSession = (state: NativeSessionInfo['state']): NativeSessionInfo => ({
        id: sessionId,
        generation,
        workerLeaseId: leaseId,
        ownerPrincipalId: 'fixture-service',
        executionNodeId: 'local',
        runner: 'claude',
        nativeSessionId: 'claude-conv-1',
        accountContextId: 'account-1',
        cwd: workerDir,
        executable: 'claude',
        version: '1.0.0',
        mode: 'default',
        accountMode: 'native',
        state,
        processPid: 9876,
        hostPid: process.pid,
        processStopped: false,
        capabilities: {
          modes: ['default'],
          streaming: true,
          tools: true,
          approvals: true,
          questions: true,
          interrupt: true,
          resume: true,
        },
      });

      currentSnapshot = {
        session: makeSession(reportedState),
        events: [approvalEvent],
        pendingRequests: [approvalEvent],
        commands: [],
        cursor: 3,
        hasMore: false,
      };
      onWorkerRespond = () => {
        currentSnapshot = {
          session: makeSession('running'),
          events: [],
          pendingRequests: [],
          commands: [],
          cursor: 4,
          hasMore: false,
        };
      };

      updateRun(run.id, {
        status: 'monitoring',
        transport: 'native',
        slotId,
        taskFile: path.join(taskDir, 'TASK.md'),
        agentContexts: [
          {
            id: 'fix-bug',
            role: 'fix-bug',
            label: 'Worker',
            runner: 'claude',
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

      monitorExecution = monitorRun(run.id, slotId, controller.signal);

      // The monitor must immediately surface a pending decision and block status/context.
      let pendingDecision: NonNullable<ReturnType<typeof getRun>>['decisions'][number] | undefined;
      for (let i = 0; i < 400; i++) {
        const live = getRun(run.id)!;
        pendingDecision = live.decisions.find(
          (entry) => !entry.resolvedAt && entry.type === 'monitor_interactive_handoff',
        );
        if (pendingDecision) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      assert.ok(
        pendingDecision,
        'expected monitor_interactive_handoff decision for pending approval',
      );
      assert.equal(pendingDecision.context?.workerQuestion, true);
      assert.match(pendingDecision.description, /Allow runner action\?/);
      assert.match(pendingDecision.description, /Read/);

      const blockedRun = getRun(run.id)!;
      assert.equal(blockedRun.status, 'blocked');
      assert.equal(blockedRun.agentContexts?.[0]?.status, 'blocked');
      assert.equal(blockedRun.metrics.nudgeCount, 0);
      assert.equal(
        postureReconcileCalls,
        0,
        'a live native worker waiting on a mid-turn approval prompt must not trigger operator-wait parking',
      );

      // Answer the approval through the real gateway worker-input route while the run is blocked.
      await routeNativeWorkerInput(Methods.NATIVE_SESSION_RESPOND, {
        sessionId,
        executionNodeId: 'local',
        requestId,
        decision: 'approve',
        worker: {
          runId: run.id,
          contextId: 'fix-bug',
          generation,
          leaseId,
        },
      });

      assert.equal(respondedRequests.length, 1);
      assert.equal(respondedRequests[0]?.requestId, requestId);
      assert.deepEqual(respondedRequests[0]?.response, {
        decision: 'approve',
        answers: undefined,
      });

      for (let i = 0; i < 400; i++) {
        const live = getRun(run.id)!;
        const settled = live.decisions.find((entry) => entry.id === pendingDecision!.id);
        if (settled?.resolvedAt && live.status === 'monitoring') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const resumedRun = getRun(run.id)!;
      const resolvedDecision = resumedRun.decisions.find(
        (entry) => entry.id === pendingDecision!.id,
      );
      assert.equal(resolvedDecision?.resolvedAction, 'question-closed');
      assert.equal(resumedRun.status, 'monitoring');
      assert.equal(resumedRun.agentContexts?.[0]?.status, 'working');

      controller.abort();
      await monitorExecution;
    },
  );
}
