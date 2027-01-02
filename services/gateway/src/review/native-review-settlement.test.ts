import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { NativeSessionEvent, Principal, RunnerSessionUsage } from '@farmslot/protocol';

import type { ReviewSnapshotRange } from './snapshots.js';

await import('../runtime/mock-pty.test-support.js');
const config = await import('../core/config.js');
const slotIo = await import('../core/slot-io.js');
const taskSync = await import('../run-engine/task-sync.js');
const checklist = await import('../tasks/checklist-target.js');
const snapshots = await import('./snapshots.js');
const feedback = await import('./feedback.js');
const { firstOutputFixture } = await import('../evals/first-output.test-support.js');
const { readEvalJudgeReceipt } = await import('../evals/judge.js');
const { freezeEvalFirstOutputPackage } = await import('../evals/package-store.js');
const reviewAgent = await import('./review-agent.js');
const watcher = await import('../tasks/watcher.js');
const { upsertAgentContext } = await import('../agents/contexts.js');
const { rewriteStatusFile } = await import('../core/state.js');
const { createRun, deleteRun, getRun, updateRun } = await import('../runs/store.js');
const { runWithSessionOriginator } = await import('../security/work-originator.js');
const { NodeRpcTimeoutError, NodeTransportUnavailableError } = await import('../fleet/node-rpc.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const { NativeWorkerOperationUncertainError } = await import('../runners/native/worker-error.js');
const { PromptDeliveryUncertainError } = await import('../runners/registry.js');

type Ending =
  | 'never-started'
  | 'missing-terminal'
  | 'signal-read-error'
  | 'command-failed'
  | 'command-error'
  | 'timeout'
  | 'exit'
  | 'incomplete'
  | 'blocked-signal'
  | 'verdict'
  | 'uncertain-launch'
  | 'uncertain-delivery'
  | 'checklist-progress'
  | 'tool-progress'
  | 'paged-tools'
  | 'foreign-tools'
  | 'stale-checklist'
  | 'accepted-start'
  | 'inactive'
  | 'open-tool'
  | 'hung-tool'
  | 'completion-turn'
  | 'completion-provider-error'
  | 'completion-unfinished'
  | 'completion-live'
  | 'completion-restart'
  | 'completion-closed-restart'
  | 'completion-deferred'
  | 'completion-interrupted'
  | 'completion-invalid-idle'
  | 'completion-unfinished-pass'
  | 'completion-late-signal'
  | 'completion-never-marked'
  | 'completion-reask-missing'
  | 'completion-invalid-schema'
  | 'completion-infra'
  | 'reattach-config-changed'
  | 'completion-invalid';
let ending: Ending = 'verdict';
let completionReadWake: ((runId: string, contextId: string) => void) | undefined;
let dispatchCalls = 0;
let signalReadErrorProbes = 0;
let lateSignalProbes = 0;
let markerPresent = true;
let provenancePresent = true;
let restoreTaskFails = false;
const restoredTasks: string[] = [];
let reattachProbes = 0;
let timeline: { now: number; polls: number; stepMs?: number; maxPolls?: number } | undefined;
let configuredInactivityMinutes: number | undefined;
const readCursors: Array<number | undefined> = [];
/** Reviewer reads, and approval refusals, that time out at the node before one is answered. */
let snapshotTimeouts = 0;
let timedOutReads = 0;
let refusalTimeouts = 0;
const vars = makeVars();
const owner: Principal = {
  id: 'native-review-settlement-owner',
  subject: { type: 'person', displayName: 'Owner' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const binding = {
  sessionId: 'reviewer-session',
  executionNodeId: 'local',
  ownerPrincipalId: owner.id,
  leaseId: 'lease',
  generation: 'generation',
  commandId: 'review-command',
};
const noop = async () => {};
// Reviewer contexts whose process the agent stopped, and whether that stop fails.
const stopped: string[] = [];
let stopFails = false;
let snapshotRange: ReviewSnapshotRange | undefined;
let judgeRecordedBeforeStop = false;
let reviewNodeOffline = false;
let authPreflightError: Error | undefined;
const completionCommands: string[] = [];
let loseCompletionReply = false;
let completionLaunches = 0;
/**
 * Runs while the reviewer's feedback is read, as a cancel or settlement landing mid-read; the
 * feedback it returns, if any, replaces the scripted one.
 */
let onFeedbackRead: (() => Promise<{ verdict: 'pass'; issues: [] } | void>) | undefined;
let completionActivityPages: NativeSessionEvent[][] | undefined;
let deferredClock: { now: number; polls: number } | undefined;
/** Advanced by each read of an ended completion turn whose signal check cannot run. */
let infraClock: { now: number } | undefined;
const completionCase = () => ending.startsWith('completion-');

// The reviewer's host, slot files and runner are scripted; the run store and the
// review round budget are real.
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadProjectVars: async () => ({
      projectJson: { review: { review_inactivity_timeout_min: configuredInactivityMinutes } },
    }),
  },
});
// The reviewer's TASK.md, by path.
const slotFiles = new Map<string, string>();
mock.module('../methods/dispatch/slot-file-write.js', {
  namedExports: {
    writeTextFileOnSlot: async (_vars: unknown, file: string, content: string) => {
      slotFiles.set(file, content);
    },
  },
});
mock.module('../run-engine/run-monitor.js', {
  namedExports: {
    probeWorkerSignalForRun: async (runId: string) => {
      if (ending === 'reattach-config-changed' && ++reattachProbes === 1)
        return {
          ok: false,
          code: 'non_terminal',
          signal: { status: 'running', timestamp: new Date().toISOString() },
        };
      if (completionCase()) {
        const context = getRun(runId)!.agentContexts?.find((entry) => entry.role === 'review');
        const continued = context?.nativeSession?.commandId !== binding.commandId;
        if (continued && ending === 'completion-infra')
          return {
            ok: false,
            code: 'terminal_contract_infrastructure',
            message: 'slot contract check unavailable',
          };
        // The reviewer writes its terminal mark after its turn has ended.
        if (ending === 'completion-late-signal')
          return ++lateSignalProbes <= 2
            ? { ok: false, code: 'missing', message: 'review signal missing' }
            : { ok: true };
        if (
          ending === 'completion-never-marked' ||
          (continued && ending === 'completion-reask-missing')
        )
          return { ok: false, code: 'missing', message: 'review signal missing' };
        if (!continued && ending === 'completion-invalid-schema')
          return { ok: false, code: 'invalid_schema', message: 'review signal has no status' };
        if (
          ending !== 'completion-unfinished' &&
          ending !== 'completion-unfinished-pass' &&
          ending !== 'completion-provider-error' &&
          ending !== 'completion-interrupted' &&
          ending !== 'completion-closed-restart' &&
          context?.nativeSession?.commandId !== binding.commandId
        )
          return { ok: true };
        return {
          ok: false,
          code: 'non_terminal',
          signal: { status: 'running', timestamp: new Date().toISOString() },
        };
      }
      if (ending === 'signal-read-error' && ++signalReadErrorProbes === 1)
        return { ok: false, code: 'missing', message: 'Failed to read SIGNAL.json: Node timeout' };
      if (ending === 'blocked-signal')
        return {
          ok: true,
          signal: {
            status: 'blocked',
            outcome: 'partial',
            disposition: 'blocked',
            reason: 'Step 6 cannot close: domain row 2 is open.',
          },
        };
      if (ending === 'missing-terminal')
        return { ok: false, code: 'missing', message: 'review signal missing' };
      if (timeline) {
        if (ending !== 'inactive' && ending !== 'hung-tool' && timeline.polls >= 4)
          return { ok: true };
        return {
          ok: false,
          code: 'non_terminal',
          signal: {
            role: 'review',
            status: 'running',
            timestamp: new Date(timeline.now).toISOString(),
            checklistTiming: {
              schemaVersion: 1,
              events:
                ending === 'checklist-progress' || ending === 'stale-checklist'
                  ? [
                      {
                        stepNumber: timeline.polls,
                        label: 'Inspect',
                        checkedAt: new Date(
                          ending === 'stale-checklist' ? 0 : timeline.now,
                        ).toISOString(),
                      },
                    ]
                  : [],
            },
          },
        };
      }
      if (ending === 'command-error')
        return {
          ok: false,
          code: 'non_terminal',
          signal: { status: 'running', timestamp: new Date().toISOString() },
        };
      return ending === 'timeout' || ending === 'exit' || ending === 'command-failed'
        ? { ok: false, code: 'missing', message: 'no signal' }
        : { ok: true };
    },
  },
});
mock.module('../run-engine/stack-base.js', { namedExports: { stackPrBase: async () => null } });
const authPreflightMod = await import('../runners/native/auth-preflight.js');
mock.module('../runners/native/auth-preflight.js', {
  namedExports: {
    ...authPreflightMod,
    assertNativeRunnerAuthReady: async () => {
      if (authPreflightError) throw authPreflightError;
    },
  },
});
mock.module('../runners/native/manager.js', { namedExports: { validateNativeRunner: () => {} } });
mock.module('../runners/native/review-owner.js', {
  namedExports: {
    nativeReviewerOwner: () => {
      if (reviewNodeOffline)
        throw new NodeTransportUnavailableError(
          'review-node',
          'not-connected',
          'Native execution node is temporarily unavailable',
        );
      return owner.id;
    },
    nativeReviewerResultSchema: () => undefined,
  },
});
mock.module('../runners/native/worker.js', {
  namedExports: {
    cancelNativeWorkerContext: async (_runId: string, context: { id: string }) => {
      stopped.push(context.id);
      if (getRun(_runId)?.engineState?.evalExperiment)
        judgeRecordedBeforeStop = Boolean(await readEvalJudgeReceipt(getRun(_runId)!));
      if (stopFails) throw new Error('native worker stop is unconfirmed');
    },
    dispatchNativeWorker: async (input: { runId: string; contextId: string }) => {
      assert.equal(markerPresent, true, 'reviewer launched without its retained task marker');
      dispatchCalls++;
      const current = getRun(input.runId)!.agentContexts?.find(
        (entry) => entry.id === input.contextId,
      );
      if (ending === 'reattach-config-changed' && current?.nativeSession?.acceptedAt)
        throw new Error(
          'Native worker launch configuration changed; explicit recovery is required',
        );
      if (current?.nativeSession?.closedAt)
        throw new Error('Native worker task lease is closed; use explicit recovery');
      if (
        getRun(input.runId)!.agentContexts?.find((entry) => entry.id === input.contextId)
          ?.nativeCommandId
      )
        return;
      if (completionCase()) completionLaunches++;
      await upsertAgentContext(input.runId, 'review', {
        id: input.contextId,
        status: 'working',
        runnerSessionId: 'saved-review-conversation',
        nativeSession: completionCase()
          ? { ...binding, acceptedAt: new Date().toISOString() }
          : ending === 'accepted-start'
            ? { ...binding, acceptedAt: new Date(0).toISOString() }
            : binding,
      });
      // The host may have started the reviewer before its reply was lost.
      if (ending === 'uncertain-launch')
        throw new NativeWorkerOperationUncertainError('launch', 'launch reply lost', undefined);
      if (ending === 'uncertain-delivery')
        throw new PromptDeliveryUncertainError('review prompt delivery is unconfirmed');
    },
  },
});
const mockedCommandError = async () =>
  ending === 'completion-provider-error'
    ? new Error('Provider refused the completion command')
    : ending === 'command-error'
      ? new Error('Provider refused this request: cybersecurity policy')
      : ['completion-turn', 'completion-restart'].includes(ending)
        ? new Error('Provider turn ended after writing valid findings')
        : undefined;
mock.module('../runners/native/worker-control.js', {
  namedExports: {
    readNativeWorkerCommandError: mockedCommandError,
    readNativeWorkerCommandFailureSummary: async () => ({
      failure: await mockedCommandError(),
      turnStarted: true,
    }),
    readNativeWorkerSnapshot: async (
      _runId: string,
      _role: string,
      _contextId: string,
      history?: { after?: number },
    ) => {
      if (completionReadWake) {
        const wake = completionReadWake;
        completionReadWake = undefined;
        // The notification arrives while an older snapshot is still in flight.
        wake(_runId, _contextId);
        return {
          session: { state: 'running' },
          commands: [{ commandId: binding.commandId, state: 'accepted', accepted: true }],
          events: [],
          pendingRequests: [],
          cursor: 1,
          hasMore: false,
        };
      }
      if (snapshotTimeouts > 0) {
        snapshotTimeouts--;
        timedOutReads++;
        if (timeline) timeline.now += timeline.stepMs ?? 10 * 60_000;
        throw new NodeRpcTimeoutError('macpro', 60_000);
      }
      if (completionCase()) {
        const current = getRun(_runId)!.agentContexts!.find((entry) => entry.role === 'review')!;
        const continued = current.nativeSession!.commandId !== binding.commandId;
        if (continued && infraClock) infraClock.now += 11 * 60_000;
        // These first turns end cleanly and leave the session idle.
        const idleEnding = [
          'completion-live',
          'completion-invalid-idle',
          'completion-late-signal',
          'completion-never-marked',
        ].includes(ending);
        return {
          session: {
            state:
              ending === 'completion-closed-restart'
                ? 'closed'
                : continued || idleEnding
                  ? 'idle'
                  : 'closed',
            processStopped: ending === 'completion-closed-restart' || (!continued && !idleEnding),
            nativeSessionId: 'saved-review-conversation',
          },
          commands: [
            {
              commandId: current.nativeSession!.commandId,
              generation: current.nativeSession!.generation,
              accepted: true,
              state:
                continued && ending === 'completion-provider-error'
                  ? 'failed'
                  : continued || idleEnding
                    ? 'completed'
                    : 'failed',
              outcome:
                continued && ending === 'completion-provider-error'
                  ? 'failed'
                  : continued && ending === 'completion-interrupted'
                    ? 'interrupted'
                    : continued || idleEnding
                      ? 'completed'
                      : 'failed',
            },
          ],
          events: completionActivityPages?.[history?.after ?? 0] ?? [],
          pendingRequests: [],
          cursor: completionActivityPages ? (history?.after ?? 0) + 1 : 0,
          hasMore: completionActivityPages
            ? (history?.after ?? 0) + 1 < completionActivityPages.length
            : false,
        };
      }
      if (timeline) {
        readCursors.push(history?.after);
        timeline.now += timeline.stepMs ?? 10 * 60_000;
        timeline.polls++;
        assert.ok(
          timeline.polls <= (timeline.maxPolls ?? Infinity),
          'Reviewer exceeded its millisecond inactivity limit',
        );
        // One long tool call: started at the first read; open-tool ends it at the third.
        const longTool =
          (ending === 'open-tool' || ending === 'hung-tool') && timeline.polls === 1
            ? 'tool.started'
            : ending === 'open-tool' && timeline.polls === 3
              ? 'tool.completed'
              : undefined;
        const events: NativeSessionEvent[] = [
          {
            ...(longTool ? { nativeId: 'toolu_long' } : {}),
            sessionId: binding.sessionId,
            generation: binding.generation,
            commandId: ending === 'foreign-tools' ? 'earlier-command' : binding.commandId,
            sequence: timeline.polls,
            at: new Date(
              ending === 'paged-tools' && timeline.polls === 1 ? 0 : timeline.now,
            ).toISOString(),
            type: longTool
              ? longTool
              : ending === 'accepted-start'
                ? timeline.polls === 1
                  ? 'command.accepted'
                  : 'tool.completed'
                : ['tool-progress', 'paged-tools', 'foreign-tools'].includes(ending)
                  ? 'tool.completed'
                  : 'text.delta',
          },
        ];
        return {
          session: { state: 'running' },
          commands:
            ending === 'never-started'
              ? [{ commandId: binding.commandId, state: 'accepted', accepted: true }]
              : ending !== 'inactive' && ending !== 'hung-tool' && timeline.polls >= 4
                ? [{ commandId: binding.commandId, state: 'completed', outcome: 'completed' }]
                : [],
          events: ending === 'never-started' ? [] : events,
          cursor: timeline.polls,
          hasMore: ending === 'paged-tools' && timeline.polls === 1,
        };
      }
      return {
        session:
          ending === 'exit'
            ? { state: 'closed', processStopped: true, error: 'reviewer process exited' }
            : { state: ending === 'command-error' ? 'idle' : 'running', processStopped: false },
        commands: ['command-failed', 'command-error'].includes(ending)
          ? [{ commandId: binding.commandId, state: 'failed', outcome: 'failed', accepted: true }]
          : ending === 'timeout' || ending === 'exit'
            ? []
            : [
                {
                  commandId: binding.commandId,
                  generation: binding.generation,
                  accepted: true,
                  state: 'completed',
                  outcome: 'completed',
                },
              ],
        events: [],
        pendingRequests: [],
        cursor: 0,
        hasMore: false,
      };
    },
  },
});
mock.module('../runners/native/worker-recovery.js', {
  namedExports: {
    resumeNativeWorker: async (
      runId: string,
      options: { contextId: string; commandId?: string; text: string },
    ) => {
      assert.ok(options.commandId, 'completion must reserve a stable command before recovery');
      const context = getRun(runId)!.agentContexts!.find(
        (entry) => entry.id === options.contextId,
      )!;
      assert.equal(context.nativeCommandId, options.commandId);
      assert.equal(context.nativeCommandText, options.text);
      if (deferredClock) {
        deferredClock.now += 600001;
        if (++deferredClock.polls > 2)
          throw new Error('Deferred completion bypassed the inactivity watchdog');
        return;
      }
      completionCommands.push(options.commandId);
      if (loseCompletionReply) {
        loseCompletionReply = false;
        await upsertAgentContext(runId, 'review', {
          id: context.id,
          nativeSession: {
            ...context.nativeSession!,
            recovery: {
              fromGeneration: context.nativeSession!.generation!,
              commandId: options.commandId,
              text: options.text,
            },
          },
        });
        throw new NativeWorkerOperationUncertainError(
          'delivery',
          'completion reply lost',
          undefined,
        );
      }
      await upsertAgentContext(runId, 'review', {
        id: context.id,
        nativeSession: {
          ...context.nativeSession!,
          commandId: options.commandId,
          generation: 'continued-generation',
          recovery: undefined,
          ...(ending === 'completion-closed-restart' ? { closedAt: new Date().toISOString() } : {}),
        },
      });
    },
  },
});
mock.module('../security/native-worker-owner.js', {
  namedExports: { assertNativeRunOwner: () => {} },
});
mock.module('../tasks/checklist-target.js', {
  namedExports: {
    ...checklist,
    restoreWorkerChecklistTargetFromSlot: noop,
    syncChecklistTargetForRole: noop,
  },
});
mock.module('../core/slot-io.js', {
  namedExports: {
    ...slotIo,
    slotFileExists: async (_vars: unknown, file: string) =>
      file.endsWith('/mark') ? markerPresent : provenancePresent,
  },
});
mock.module('../run-engine/task-sync.js', {
  namedExports: {
    ...taskSync,
    copyTaskFilesToSlot: async (runId: string) => {
      restoredTasks.push(runId);
      if (!restoreTaskFails) {
        markerPresent = true;
        provenancePresent = true;
      }
    },
  },
});
mock.module('../tasks/watcher.js', { namedExports: { ...watcher, unwatchContext: noop } });
mock.module('./feedback.js', {
  namedExports: {
    ...feedback,
    readReviewFeedback: async () => {
      const replaced = await onFeedbackRead?.();
      if (replaced) return replaced;
      return ['completion-invalid', 'completion-invalid-idle'].includes(ending)
        ? {
            verdict: 'issues',
            issues: [],
            incomplete: true,
            terminalInvalidReason: 'invalid scoped review result',
          }
        : ['incomplete', 'command-error'].includes(ending)
          ? { verdict: 'pass', issues: [], incomplete: true }
          : ending === 'completion-unfinished-pass'
            ? { verdict: 'pass', issues: [] }
            : { verdict: 'issues', issues: [{ file: 'a.ts', description: 'finding' }] };
    },
  },
});
mock.module('./native-reviewer-approvals.js', {
  namedExports: {
    refuseReviewerApprovals: async () => {
      if (refusalTimeouts > 0) {
        refusalTimeouts--;
        throw new NodeRpcTimeoutError('macpro', 60_000);
      }
      return 0;
    },
  },
});
mock.module('./progress.js', { namedExports: { startProgressWatcher: () => ({ stop() {} }) } });
mock.module('./review-agent.js', {
  namedExports: {
    ...reviewAgent,
    persistReviewOutputArtifacts: async () => ({ artifactPaths: [] }),
  },
});
mock.module('./reviewed-inputs.js', { namedExports: { noteReviewInputsAtLaunch: noop } });
mock.module('./snapshots.js', {
  namedExports: {
    ...snapshots,
    captureReviewSnapshot: async (...args: Parameters<typeof snapshots.captureReviewSnapshot>) => {
      snapshotRange = args[4];
      if (snapshotRange?.frozenContribution)
        return { snapshot: snapshotRange.frozenContribution.snapshot, artifactPaths: [] };
      return {
        snapshot: {
          source: 'local-git',
          baseSha: 'b'.repeat(40),
          headSha: 'a'.repeat(40),
          diffPath: 'artifacts/review.diff',
          capturedAt: new Date().toISOString(),
        },
        artifactPaths: [],
      };
    },
    removeSlotFiles: noop,
    readPersistedReviewSnapshot: async () => ({
      snapshot: {
        source: 'local-git',
        baseSha: 'b'.repeat(40),
        headSha: 'a'.repeat(40),
        diffPath: 'artifacts/review.diff',
        capturedAt: new Date().toISOString(),
      },
      artifactPaths: [],
    }),
  },
});
mock.module('./templates.js', {
  namedExports: { expandReviewTemplate: async () => '# Review\n' },
});

const accounting = await import('../runtime/session-usage.js');
const usageReads: Array<{
  runner: string;
  runnerSessionId: string | null;
  executionNodeId?: string;
}> = [];
mock.module('../runtime/session-usage.js', {
  namedExports: {
    ...accounting,
    extractNativeAgentSessionUsage: async (input: {
      runner: string;
      runnerSessionId: string | null;
      nativeSession?: { executionNodeId: string };
    }): Promise<RunnerSessionUsage> => {
      usageReads.push({
        runner: input.runner,
        runnerSessionId: input.runnerSessionId,
        executionNodeId: input.nativeSession?.executionNodeId,
      });
      return {
        runner: input.runner,
        runnerSessionId: input.runnerSessionId,
        runnerSessionPath: '/fixture/recorded-review.jsonl',
        source: 'runner-transcript',
        scope: 'session-total',
        measuredAt: new Date().toISOString(),
        turns: 72,
        inputTokens: 123,
        outputTokens: 334000,
        cacheRead: 13100000,
        cacheCreation: 12,
        totalTokens: 13434135,
        costUsd: 12.5,
      };
    },
  },
});

const { publishNativeSessionChange } = await import('../resources/native-session-changes.js');
const { emitWorkerSignal } = await import('../tasks/watcher.js');
const { runNativeReviewAgent } = await import('./native-review-agent.js');
const { reviewContextRoundId, runReviewRoundBudget } = await import('./review-round-budget.js');

async function nativeRun(t: TestContext) {
  const previous = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = owner.id;
  const run = runWithSessionOriginator(owner, () =>
    createRun({
      flowType: 'dev',
      project: 'native-review-settlement',
      ticketOrPr: `SETTLE-${ending}`,
      slotId: vars.slotId,
      transport: 'native',
    }),
  );
  updateRun(run.id, { status: 'reviewing', taskFile: 'tasks/review/TASK.md' });
  const slotRow = (row: Record<string, unknown>[]) =>
    rewriteStatusFile((current) => ({
      ...current,
      slots: [...(current?.slots ?? []).filter((entry) => entry.slot !== vars.slotId), ...row],
    }));
  t.after(async () => {
    await slotRow([]);
    const closedAt = new Date().toISOString();
    updateRun(run.id, {
      status: 'done',
      completedAt: closedAt,
      agentContexts: getRun(run.id)!.agentContexts?.map((context) =>
        context.nativeSession
          ? { ...context, nativeSession: { ...context.nativeSession, closedAt } }
          : context,
      ),
    });
    await deleteRun(run.id);
    if (previous === undefined) delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
    else process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = previous;
  });
  await slotRow([{ slot: vars.slotId, current_run_id: run.id }]);
  return run;
}

const review = (runId: string, runner = 'claude', overrideVars = vars) =>
  runNativeReviewAgent({
    vars: overrideVars,
    runner,
    model: 'opus',
    taskDir: 'tasks/review',
    runId,
    reviewTimeoutMs: [
      'timeout',
      'missing-terminal',
      'completion-never-marked',
      'completion-invalid-idle',
      'completion-interrupted',
    ].includes(ending)
      ? 0
      : timeline
        ? (ending === 'inactive' ? 60 : 30) * 60_000
        : 60_000,
    loopNumber: 1,
    validationDepth: 'static-code',
    mode: 'cold',
    reviewId: `pipeline-review-${runId}`,
  });

test('an existing prepared task is not recopied for a new reviewer', async (t) => {
  ending = 'verdict';
  markerPresent = true;
  const run = await nativeRun(t);
  const before = restoredTasks.length;
  await review(run.id);
  assert.equal(restoredTasks.length, before);
});

test('a review on a released checkout restores the prepared task before launching', async (t) => {
  ending = 'verdict';
  markerPresent = false;
  restoredTasks.length = 0;
  t.after(() => {
    markerPresent = true;
  });
  const run = await nativeRun(t);
  const before = dispatchCalls;
  const result = await review(run.id);
  assert.equal(result.verdict, 'issues');
  assert.deepEqual(restoredTasks, [run.id]);
  assert.equal(dispatchCalls, before + 1);
});

test('a present marker with a lost runtime receipt restores retained artifacts before launch', async (t) => {
  ending = 'verdict';
  markerPresent = true;
  provenancePresent = false;
  t.after(() => {
    provenancePresent = true;
  });
  const run = await nativeRun(t);
  updateRun(run.id, {
    artifactBundle: {
      storeId: 'store',
      bundleDigest: 'a'.repeat(64),
      taskKey: run.id,
      manifestDigest: 'b'.repeat(64),
    },
  });
  const before = restoredTasks.length;
  await review(run.id);
  assert.deepEqual(restoredTasks.slice(before), [run.id]);
  assert.equal(provenancePresent, true);
});

test('an unreleased run with output.artifactBundle skips redundant task copy when slot artifacts are intact', async (t) => {
  ending = 'verdict';
  markerPresent = true;
  provenancePresent = true;
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), 'native-review-stage-'));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const localVars = { ...vars, remoteRepo: repoRoot };
  const artifactsDir = path.join(repoRoot, 'tasks/review/artifacts');
  await mkdir(artifactsDir, { recursive: true });
  await writeFile(path.join(artifactsDir, 'harness-provenance.json'), '{"ok":true}\n');
  await writeFile(path.join(artifactsDir, 'report.md'), '# report\n');

  const run = await nativeRun(t);
  const bundle = {
    storeId: 'store',
    bundleDigest: 'a'.repeat(64),
    taskKey: run.id,
    manifestDigest: 'b'.repeat(64),
  };
  const makeOutput = (taskKey: string, manifestPaths: string[], bundleDigest = 'a'.repeat(64)) => ({
    capturedAt: '2027-01-02T00:00:00Z',
    workerFinished: true,
    artifactManifest: manifestPaths.map((p, idx) => ({
      path: p,
      purpose: idx === 0 ? ('provenance' as const) : ('report' as const),
      sizeBytes: 10,
      sha256: 'a'.repeat(64),
    })),
    manifestDigest: 'b'.repeat(64),
    artifactBundle: {
      storeId: 'store',
      bundleDigest,
      taskKey,
      manifestDigest: 'b'.repeat(64),
    },
  });

  // Normal capture sets BOTH artifactBundle and output.artifactBundle; canonical regular files
  // on the local checkout must skip copyTaskFilesToSlot.
  updateRun(run.id, {
    artifactBundle: bundle,
    output: makeOutput(run.id, ['artifacts/harness-provenance.json', 'artifacts/report.md']),
  });
  const beforeIntact = restoredTasks.length;
  await review(run.id, 'claude', localVars);
  assert.deepEqual(
    restoredTasks.slice(beforeIntact),
    [],
    'intact live slot artifacts must not trigger redundant copyTaskFilesToSlot',
  );

  // Missing manifest file on the real local checkout triggers staging restoration.
  const runMissing = await nativeRun(t);
  updateRun(runMissing.id, {
    artifactBundle: { ...bundle, taskKey: runMissing.id },
    output: makeOutput(runMissing.id, ['artifacts/missing.md']),
  });
  const beforeMissing = restoredTasks.length;
  await review(runMissing.id, 'claude', localVars);
  assert.deepEqual(restoredTasks.slice(beforeMissing), [runMissing.id]);

  // Symlink at a manifest path must NOT satisfy canonical regular-file check.
  await writeFile(path.join(repoRoot, 'outside.md'), 'outside\n');
  await symlink(path.join(repoRoot, 'outside.md'), path.join(artifactsDir, 'linked.md'));
  const runSymlink = await nativeRun(t);
  updateRun(runSymlink.id, {
    artifactBundle: { ...bundle, taskKey: runSymlink.id },
    output: makeOutput(runSymlink.id, ['artifacts/linked.md']),
  });
  const beforeSymlink = restoredTasks.length;
  await review(runSymlink.id, 'claude', localVars);
  assert.deepEqual(restoredTasks.slice(beforeSymlink), [runSymlink.id]);

  // Directory at a manifest path must NOT satisfy canonical regular-file check.
  await mkdir(path.join(artifactsDir, 'dir-not-file'), { recursive: true });
  const runDir = await nativeRun(t);
  updateRun(runDir.id, {
    artifactBundle: { ...bundle, taskKey: runDir.id },
    output: makeOutput(runDir.id, ['artifacts/dir-not-file']),
  });
  const beforeDir = restoredTasks.length;
  await review(runDir.id, 'claude', localVars);
  assert.deepEqual(restoredTasks.slice(beforeDir), [runDir.id]);

  // If run.artifactBundle advanced past output.artifactBundle, fall back to staging.
  const runAdvanced = await nativeRun(t);
  updateRun(runAdvanced.id, {
    artifactBundle: { ...bundle, bundleDigest: 'e'.repeat(64), taskKey: runAdvanced.id },
    output: makeOutput(runAdvanced.id, ['artifacts/report.md']),
  });
  const beforeAdvanced = restoredTasks.length;
  await review(runAdvanced.id, 'claude', localVars);
  assert.deepEqual(restoredTasks.slice(beforeAdvanced), [runAdvanced.id]);
});

test('a missing retained marker refuses review before spending an attempt', async (t) => {
  ending = 'verdict';
  markerPresent = false;
  restoreTaskFails = true;
  t.after(() => {
    markerPresent = true;
    restoreTaskFails = false;
  });
  const run = await nativeRun(t);
  const before = dispatchCalls;
  await assert.rejects(review(run.id), /prepared task marker is missing/);
  assert.equal(dispatchCalls, before);
  assert.equal(getRun(run.id)?.reviewRoundAdmissions?.length ?? 0, 0);
});

test('an eval pins the blind range and records its only judge before settling the reviewer', async (t) => {
  ending = 'verdict';
  const root = await mkdtemp(path.join(os.tmpdir(), 'eval-native-judge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = await nativeRun(t);
  const fixture = await firstOutputFixture(root, getRun(run.id)!);
  updateRun(run.id, { engineState: fixture.engineState, taskFile: fixture.taskFile });
  await freezeEvalFirstOutputPackage(getRun(run.id)!, {});
  judgeRecordedBeforeStop = false;
  const before = dispatchCalls;
  const result = await review(run.id);
  assert.equal(result.verdict, 'issues');
  assert.equal(dispatchCalls, before + 1);
  assert.equal(snapshotRange?.frozenContribution?.snapshot.baseSha, 'b'.repeat(40));
  assert.equal(snapshotRange?.frozenContribution?.snapshot.headSha, 'a'.repeat(40));
  assert.equal(snapshotRange?.frozenContribution?.diffText, 'first contribution\n');
  assert.equal(judgeRecordedBeforeStop, true);
  const receipt = await readEvalJudgeReceipt(getRun(run.id)!);
  assert.equal(receipt?.result.verdict, 'issues');
  assert.deepEqual(receipt?.result.issues, result.issues);
  assert.equal(receipt?.result.usage?.source, 'runner-transcript');
  assert.deepEqual(receipt?.result.usage, result.usage);
  assert.deepEqual(receipt?.result.attempts?.[0]?.usage, result.usage);
  assert.equal(
    getRun(run.id)?.agentContexts?.find(({ id }) => id === receipt?.contextId)?.status,
    'complete',
  );
});

test('a review re-entered before its node reconnects waits for it and stops when superseded', async (t) => {
  // F303: a reload re-enters REVIEW while the review node is still reconnecting.
  const run = await nativeRun(t);
  reviewNodeOffline = true;
  t.after(() => {
    reviewNodeOffline = false;
  });
  const before = dispatchCalls;
  const pending = review(run.id);
  await new Promise((resolve) => setTimeout(resolve, 250));
  updateRun(run.id, { status: 'cancelled' });
  await assert.rejects(pending, /superseded/);
  assert.equal(dispatchCalls, before);
});

test('a failed native turn with valid findings receives one completion turn in the same admission', async (t) => {
  ending = 'completion-turn';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  const result = await review(run.id);
  assert.equal(result.verdict, 'issues');
  assert.equal(completionCommands.length, 1);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.equal(context.runnerSessionId, 'saved-review-conversation');
  assert.equal(context.nativeSession?.sessionId, binding.sessionId);
  assert.equal(context.nativeSession?.leaseId, binding.leaseId);
  assert.equal(context.nativeSession?.commandId, completionCommands[0]);
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 1);
});

// 961d55d3: a valid REQUEST_CHANGES result, then the re-asked turn ended without its mark.
test('a completion turn that ends without its mark keeps its valid ISSUES result as the verdict', async (t) => {
  ending = 'completion-unfinished';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  const result = await review(run.id);
  assert.equal(result.verdict, 'issues');
  assert.equal(completionCommands.length, 1, 'no second completion turn');
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.equal(context.status, 'complete');
  assert.ok(context.reviewResultValidatedAt);
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 1);
});

test('a PASS result without its terminal mark is not accepted and settles no-verdict', async (t) => {
  ending = 'completion-unfinished-pass';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /PASS result is not accepted without one/);
  assert.equal(completionCommands.length, 1);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.equal(context.status, 'failed');
  const budget = await runReviewRoundBudget(getRun(run.id)!);
  assert.deepEqual([budget.used, budget.noVerdict], [0, 1]);
});

test('valid findings whose signal reads invalid-schema get the one completion re-ask', async (t) => {
  ending = 'completion-invalid-schema';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(completionCommands.length, 1);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.match(context.nativeCommandText ?? '', /Do not run start/);
});

test('a terminal mark written after the turn ended is accepted without a completion re-ask', async (t) => {
  ending = 'completion-late-signal';
  lateSignalProbes = 0;
  completionCommands.length = 0;
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(completionCommands.length, 0, 'a missing signal waits instead of re-asking');
  assert.ok(lateSignalProbes > 2);
});

test('a clean turn that never writes its terminal mark gets no re-ask and fails at its deadline', async (t) => {
  ending = 'completion-never-marked';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(
    review(run.id),
    /completed its turn but its terminal signal remains unavailable: review signal missing/,
  );
  assert.equal(completionCommands.length, 0, 'a missing signal is not re-asked');
});

test('a completion re-ask that ends with its signal missing keeps its valid ISSUES result', async (t) => {
  // A re-ask reserved before an upgrade, or one whose signal read fails, ends with `missing`.
  ending = 'completion-reask-missing';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(completionCommands.length, 1);
});

test('an ended completion whose signal cannot be checked is re-read, then fails closed', async (t) => {
  ending = 'completion-infra';
  completionCommands.length = 0;
  const clock = { now: Date.now() };
  infraClock = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    infraClock = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /terminal signal could not be checked/);
  assert.equal(completionCommands.length, 1);
});

test('a valid result is taken only from an active reviewer whose round has not settled', async (t) => {
  ending = 'completion-turn';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await review(run.id);
  ending = 'completion-unfinished';
  t.after(() => {
    onFeedbackRead = undefined;
  });
  const { continueNativeReviewCompletion } = await import('./native-review-completion.js');
  const control = await import('../runners/native/worker-control.js');
  const reviewer = () => getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  const roundId = reviewContextRoundId(reviewer())!;
  const settlements = getRun(run.id)!.reviewRoundSettlements!;
  const setSettled = (settled: boolean) =>
    updateRun(run.id, {
      reviewRoundSettlements: Object.fromEntries(
        Object.entries(settlements).filter(([id]) => settled || id !== roundId),
      ),
    });
  const setStatus = (status: 'working' | 'failed') =>
    upsertAgentContext(run.id, 'review', { id: reviewer().id, status });
  const attempt = async () =>
    continueNativeReviewCompletion({
      runId: run.id,
      vars,
      context: reviewer(),
      snapshot: await control.readNativeWorkerSnapshot(run.id, 'review', reviewer().id),
      probe: { ok: false, code: 'non_terminal', message: 'running', signalFile: null },
      assertCurrent: () => {},
    });
  const refused = /completion turn ended without a valid terminal signal/;
  // Working, round settled: only the settlement guard refuses.
  await setStatus('working');
  await assert.rejects(attempt(), refused);
  // Failed, round unsettled: only the status guard refuses.
  setSettled(false);
  await setStatus('failed');
  await assert.rejects(attempt(), refused);
  // A settlement or a failure that lands while the result is read is seen before it is taken.
  await setStatus('working');
  onFeedbackRead = async () => {
    setSettled(true);
  };
  await assert.rejects(attempt(), refused);
  setSettled(false);
  onFeedbackRead = async () => {
    await setStatus('failed');
  };
  await assert.rejects(attempt(), refused);
  // Working, round unsettled: the result is taken.
  onFeedbackRead = undefined;
  await setStatus('working');
  assert.equal(await attempt(), 'result');
});

test('an accepted result whose re-read verdict is no longer ISSUES is refused', async (t) => {
  ending = 'completion-unfinished';
  completionCommands.length = 0;
  // Once the completion check has taken the ISSUES result, the agent's own read says PASS.
  let accepted = false;
  const warn = console.warn;
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    if (String(args[0]).includes('accepting its valid ISSUES result')) accepted = true;
    warn(...args);
  });
  onFeedbackRead = async () => (accepted ? { verdict: 'pass', issues: [] } : undefined);
  t.after(() => {
    onFeedbackRead = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /only an ISSUES result is taken without one/);
  assert.ok(accepted);
  const budget = await runReviewRoundBudget(getRun(run.id)!);
  assert.deepEqual([budget.used, budget.noVerdict], [0, 1]);
});

for (const progress of ['checklist-progress', 'tool-progress', 'paged-tools'] as const) {
  test(`a native reviewer with ${progress} survives its configured total-time boundary`, async (t) => {
    ending = progress;
    const clock = { now: 0, polls: 0 };
    timeline = clock;
    readCursors.length = 0;
    t.mock.method(Date, 'now', () => clock.now);
    t.after(() => {
      timeline = undefined;
    });
    const run = await nativeRun(t);
    const result = await review(run.id);
    assert.equal(result.verdict, 'issues');
    assert.equal(clock.polls >= 4, true);
    assert.deepEqual(readCursors.slice(0, 4), [undefined, 1, 2, 3]);
    const budget = await runReviewRoundBudget(getRun(run.id)!);
    assert.equal(budget.used, 1);
  });
}

test('a clean idle native turn also finishes its missing signal in the same conversation', async (t) => {
  ending = 'completion-live';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(completionCommands.length, 1);
});

test('restart after an uncertain completion reply reuses its reserved command and admission', async (t) => {
  ending = 'completion-restart';
  completionCommands.length = 0;
  completionLaunches = 0;
  loseCompletionReply = true;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /completion reply lost/);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.equal(context.status, 'waiting');
  assert.ok(context.nativeCommandId);
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 0);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(completionLaunches, 1);
  assert.deepEqual(completionCommands, [context.nativeCommandId, context.nativeCommandId]);
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 1);
});

test('invalid scoped result never gets an automatic completion turn', async (t) => {
  ending = 'completion-invalid';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /stopped without a valid terminal signal/);
  assert.equal(completionCommands.length, 0);
  assert.equal(
    getRun(run.id)!.agentContexts?.find((entry) => entry.role === 'review')?.status,
    'failed',
  );
});

test('an idle native turn with invalid artifacts retains its normal inactivity failure', async (t) => {
  ending = 'completion-invalid-idle';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /no checklist or tool progress/);
  assert.equal(completionCommands.length, 0);
});

test('deferred completion delivery still reaches the inactivity watchdog', async (t) => {
  ending = 'completion-deferred';
  const clock = { now: Date.now(), polls: 0 };
  deferredClock = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    deferredClock = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /no checklist or tool progress/);
  assert.equal(clock.polls, 1);
});

test('an interrupted completion fails with its terminal-signal reason', async (t) => {
  ending = 'completion-interrupted';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /completion turn.*terminal signal/);
  assert.equal(completionCommands.length, 1);
});

test('restart settles a stopped unfinished completion without redispatching its closed lease', async (t) => {
  ending = 'completion-closed-restart';
  completionCommands.length = 0;
  completionLaunches = 0;
  loseCompletionReply = true;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /completion reply lost/);
  await assert.rejects(review(run.id), /completion turn.*terminal signal/);
  assert.equal(completionLaunches, 1);
  assert.equal(completionCommands.length, 2);
  assert.equal(completionCommands[0], completionCommands[1]);
});

test('restart recovery enforces the completion inactivity limit and drains fresh tool activity', async (t) => {
  ending = 'completion-turn';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await review(run.id);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  const acceptedAt = Date.parse(context.nativeSession!.acceptedAt!);
  const now = acceptedAt + 600001;
  t.mock.method(Date, 'now', () => now);
  ending = 'completion-unfinished';
  const control = await import('../runners/native/worker-control.js');
  const monitor = await import('../run-engine/run-monitor.js');
  const { continueNativeReviewCompletion } = await import('./native-review-completion.js');
  const read = await control.readNativeWorkerSnapshot(run.id, 'review', context.id);
  const snapshot = {
    ...read,
    commands: read.commands.map((command) => ({
      ...command,
      state: 'accepted' as const,
      outcome: undefined,
    })),
  };
  const probe = await monitor.probeWorkerSignalForRun(run.id, vars.slotId, context);
  const input = {
    runId: run.id,
    vars,
    context,
    snapshot,
    probe,
    assertCurrent: () => {},
    enforceProgressTimeout: true,
  };
  await assert.rejects(continueNativeReviewCompletion(input), /inactivity limit/);
  const event: NativeSessionEvent = {
    sessionId: context.nativeSession!.sessionId,
    generation: context.nativeSession!.generation!,
    commandId: context.nativeCommandId!,
    sequence: 1,
    at: new Date(now).toISOString(),
    type: 'tool.completed',
  };
  completionActivityPages = [[event]];
  t.after(() => {
    completionActivityPages = undefined;
  });
  assert.equal(
    await continueNativeReviewCompletion({
      ...input,
      snapshot: { ...snapshot, cursor: 0, hasMore: true },
    }),
    false,
  );
  assert.equal(completionCommands.length, 1);
});

/** A finished review read back after a restart, its completion turn still accepted and open. */
async function recoveredCompletion(t: TestContext) {
  ending = 'completion-turn';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  await review(run.id);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  const acceptedAt = Date.parse(context.nativeSession!.acceptedAt!);
  ending = 'completion-unfinished';
  const control = await import('../runners/native/worker-control.js');
  const monitor = await import('../run-engine/run-monitor.js');
  const read = await control.readNativeWorkerSnapshot(run.id, 'review', context.id);
  const snapshot = {
    ...read,
    commands: read.commands.map((command) => ({
      ...command,
      state: 'accepted' as const,
      outcome: undefined,
    })),
  };
  const probe = await monitor.probeWorkerSignalForRun(run.id, vars.slotId, context);
  const toolEvent = (
    type: 'tool.started' | 'tool.completed',
    at: number,
    sequence: number,
  ): NativeSessionEvent => ({
    nativeId: 'toolu_long',
    sessionId: context.nativeSession!.sessionId,
    generation: context.nativeSession!.generation!,
    commandId: context.nativeCommandId!,
    sequence,
    at: new Date(at).toISOString(),
    type,
  });
  t.after(() => {
    completionActivityPages = undefined;
  });
  const input = {
    runId: run.id,
    vars,
    context,
    snapshot: { ...snapshot, cursor: 0, hasMore: true },
    probe,
    assertCurrent: () => {},
    enforceProgressTimeout: true,
  };
  return { acceptedAt, toolEvent, input };
}

test('restart recovery waits on an open tool call up to the open-tool limit', async (t) => {
  const { acceptedAt, toolEvent, input } = await recoveredCompletion(t);
  let now = acceptedAt + 600001;
  t.mock.method(Date, 'now', () => now);
  const { continueNativeReviewCompletion } = await import('./native-review-completion.js');
  // One tool call started as the turn began and has not ended.
  completionActivityPages = [[toolEvent('tool.started', acceptedAt, 1)]];
  assert.equal(await continueNativeReviewCompletion(input), false);
  now = acceptedAt + 1800001;
  await assert.rejects(continueNativeReviewCompletion(input), /exceeded its open-tool limit/);
});

test('restart recovery reads every page before it trusts an open tool call', async (t) => {
  const { acceptedAt, toolEvent, input } = await recoveredCompletion(t);
  t.mock.method(Date, 'now', () => acceptedAt + 17 * 60_000);
  const { continueNativeReviewCompletion } = await import('./native-review-completion.js');
  // The tool opened on the first page closed on the second, eleven idle minutes ago.
  completionActivityPages = [
    [toolEvent('tool.started', acceptedAt + 5 * 60_000, 1)],
    [toolEvent('tool.completed', acceptedAt + 6 * 60_000, 2)],
  ];
  await assert.rejects(
    continueNativeReviewCompletion(input),
    /exceeded its checklist\/tool inactivity limit/,
  );
});

test('an accepted reviewer with no native turn reports never started', async (t) => {
  ending = 'never-started';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /never started a turn/);
  assert.equal(clock.polls, 1);
});

test('a completed review survives a transient signal read failure', async (t) => {
  ending = 'signal-read-error';
  signalReadErrorProbes = 0;
  const run = await nativeRun(t);
  const before = dispatchCalls;
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(signalReadErrorProbes, 2);
  assert.equal(dispatchCalls, before + 1);
});

test('a completed native turn reports unavailable terminal signal at its existing deadline', async (t) => {
  ending = 'missing-terminal';
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /completed its turn but.*terminal signal/);
});

test('a reviewer waiting on one tool call past the inactivity limit is not stopped', async (t) => {
  // 961d55d3: one Bash call ran ten minutes and the reviewer was killed 0.77 s before it ended.
  ending = 'open-tool';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(clock.polls >= 4, true);
});

test('a tool call that never ends is stopped at the open-tool limit', async (t) => {
  ending = 'hung-tool';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(
    review(run.id),
    /tool call made no progress for 1800000ms \(open-tool limit 1800000ms/,
  );
});

test('a native reviewer with no checklist or tool progress fails at ten idle minutes, before a one-hour budget', async (t) => {
  ending = 'inactive';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /no checklist or tool progress for 600000ms/);
  assert.equal(clock.polls, 1);
});

test('a node timeout while a native reviewer works is read again, not a review failure', async (t) => {
  ending = 'verdict';
  snapshotTimeouts = 2;
  t.after(() => {
    snapshotTimeouts = 0;
  });
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(snapshotTimeouts, 0);
});

test('a node that stays unreachable fails the reviewer once it has not answered for an inactivity window', async (t) => {
  ending = 'inactive';
  snapshotTimeouts = Number.POSITIVE_INFINITY;
  timedOutReads = 0;
  const clock = { now: 0, polls: 0, stepMs: 4 * 60_000 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
    snapshotTimeouts = 0;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /Node macpro timeout after 60000ms/);
  // Reads at 0, 4 and 8 minutes are deferred; the one ending at 12 minutes is past the window.
  assert.equal(timedOutReads, 3);
  assert.equal(clock.polls, 0);
});

test('a node timeout while refusing a reviewer approval is read again, not a review failure', async (t) => {
  ending = 'verdict';
  refusalTimeouts = 1;
  t.after(() => {
    refusalTimeouts = 0;
  });
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(refusalTimeouts, 0);
});

test('the native review inactivity window uses its project override', async (t) => {
  ending = 'inactive';
  configuredInactivityMinutes = 5;
  const clock = { now: 0, polls: 0, stepMs: 5 * 60_000 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
    configuredInactivityMinutes = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /no checklist or tool progress for 300000ms/);
  assert.equal(clock.polls, 1);
});

test('a previous native command cannot keep the current reviewer alive', async (t) => {
  ending = 'foreign-tools';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /never started a turn/);
  assert.equal(clock.polls, 1);
});

test('re-reading old checklist marks and fresh signal heartbeats does not count as progress', async (t) => {
  ending = 'stale-checklist';
  const clock = { now: 0, polls: 0 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /no checklist or tool progress for 600000ms/);
  assert.equal(clock.polls, 1);
});

test('a recovered native command gets its startup grace from its verified acceptance', async (t) => {
  ending = 'accepted-start';
  const clock = { now: 2 * 60 * 60_000, polls: 0, stepMs: 60_000 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
  });
  const run = await nativeRun(t);
  const result = await review(run.id);
  assert.equal(result.verdict, 'issues');
});

for (const [end, reason] of [
  ['timeout', /never started a turn/],
  ['exit', /reviewer process exited/],
] as const) {
  test(`a reviewer ${end} settles its admitted round no-verdict`, async (t) => {
    ending = end;
    const run = await nativeRun(t);
    await assert.rejects(review(run.id));
    const settled = Object.values(getRun(run.id)!.reviewRoundSettlements ?? {});
    assert.equal(settled.length, 1);
    assert.match(settled[0]!.reason, reason);
    const budget = await runReviewRoundBudget(getRun(run.id)!);
    assert.deepEqual([budget.used, budget.noVerdict], [0, 1]);
  });
}

test('a reviewer that leaves no feedback file settles no-verdict; a verdict counts', async (t) => {
  ending = 'incomplete';
  const incomplete = await nativeRun(t);
  assert.equal((await review(incomplete.id)).incomplete, true);
  assert.deepEqual(
    Object.values(getRun(incomplete.id)!.reviewRoundSettlements ?? {}).map((entry) => entry.reason),
    ['no-feedback-file'],
  );

  ending = 'verdict';
  const reviewed = await nativeRun(t);
  assert.equal((await review(reviewed.id)).verdict, 'issues');
  assert.deepEqual(
    Object.values(getRun(reviewed.id)!.reviewRoundSettlements ?? {}).map((entry) => entry.kind),
    ['verdict'],
  );
  const budget = await runReviewRoundBudget(getRun(reviewed.id)!);
  assert.deepEqual([budget.used, budget.noVerdict], [1, 0]);
});

test('a reviewer that closes blocked settles with its block reason, not a missing file', async (t) => {
  ending = 'blocked-signal';
  const run = await nativeRun(t);
  const result = await review(run.id);
  const reason = 'review-blocked: Step 6 cannot close: domain row 2 is open.';
  assert.deepEqual([result.incomplete, result.incompleteReason], [true, reason]);
  assert.equal(result.timeline?.at(-1)?.verdict, 'skipped');
  assert.deepEqual(
    Object.values(getRun(run.id)!.reviewRoundSettlements ?? {}).map((entry) => entry.reason),
    [reason],
  );
});

test('a static slot reviewer reads recorded evidence without launching validation', async (t) => {
  // A gate reviewer's probe tests in the task's artifacts broke the product's unit run.
  ending = 'verdict';
  const run = await nativeRun(t);
  await review(run.id);
  const reviewer = getRun(run.id)!.agentContexts!.find((context) => context.role === 'review')!;
  const contract = slotFiles.get(reviewer.taskFile!) ?? '';
  assert.match(contract, /^## Reviewer-specific execution contract/);
  assert.match(contract, /Tests and code validation belong to CI/);
  assert.match(contract, /CI results and CI receipts/);
  assert.match(contract, /unverified/);
  assert.doesNotMatch(contract, /Put probe tests|reviewer_recipe_replay\(\)|mkdir -p/);
});

for (const [end, uncertainty] of [
  ['uncertain-launch', NativeWorkerOperationUncertainError],
  ['uncertain-delivery', PromptDeliveryUncertainError],
] as const) {
  test(`an ${end.replace('-', ' ')} reserves capacity without spending a round while the reviewer may run`, async (t) => {
    ending = end;
    const run = await nativeRun(t);
    await assert.rejects(review(run.id), uncertainty);
    assert.deepEqual(
      Object.values(getRun(run.id)!.reviewRoundSettlements ?? {}).map((entry) => entry.kind),
      ['pending'],
    );
    const budget = await runReviewRoundBudget(getRun(run.id)!);
    assert.deepEqual([budget.used, budget.noVerdict], [0, 0]);
  });
}

// TAT-4006 run 7721a02b, 10-20: its reviewer completed at 03:15Z and its
// process, with seven MCP servers, was still alive at 08:20Z.
test('an accepted live review reattaches after launch configuration changes without redispatch', async (t) => {
  ending = 'verdict';
  const run = await nativeRun(t);
  await review(run.id);
  const before = getRun(run.id)!;
  const context = before.agentContexts!.find((entry) => entry.role === 'review')!;
  updateRun(run.id, {
    agentContexts: before.agentContexts!.map((entry) =>
      entry.id === context.id
        ? {
            ...entry,
            status: 'working',
            completedAt: undefined,
            reviewResultValidatedAt: undefined,
            nativeSession: { ...entry.nativeSession!, acceptedAt: new Date().toISOString() },
          }
        : entry,
    ),
  });
  ending = 'reattach-config-changed';
  reattachProbes = 0;
  const launches = dispatchCalls;
  const admitted = getRun(run.id)!.reviewRoundAdmissions!.length;
  assert.equal((await review(run.id)).verdict, 'issues');
  assert.equal(dispatchCalls, launches);
  const after = getRun(run.id)!;
  const current = after.agentContexts!.find((entry) => entry.id === context.id)!;
  assert.equal(current.status, 'complete');
  assert.equal(current.nativeSession!.sessionId, context.nativeSession!.sessionId);
  assert.equal(current.nativeSession!.leaseId, context.nativeSession!.leaseId);
  assert.equal(current.nativeSession!.generation, context.nativeSession!.generation);
  assert.equal(after.reviewRoundAdmissions!.length, admitted);
});

test('a settled reviewer stops its process and keeps its resumable identity', async (t) => {
  for (const end of ['verdict', 'incomplete'] as const) {
    ending = end;
    stopped.length = 0;
    const run = await nativeRun(t);
    await review(run.id);
    const reviewer = getRun(run.id)!.agentContexts!.find((context) => context.role === 'review')!;
    assert.deepEqual(stopped, [reviewer.id], `${end}: the reviewer process is stopped once`);
    assert.equal(reviewer.nativeSession?.sessionId, binding.sessionId);
    assert.equal(reviewer.nativeSession?.releasedAt, undefined, `${end}: identity kept for WARM`);
  }

  // The verdict is already recorded, so an unconfirmed stop does not fail the review.
  ending = 'verdict';
  stopFails = true;
  t.after(() => {
    stopFails = false;
  });
  const run = await nativeRun(t);
  assert.equal((await review(run.id)).verdict, 'issues');
  const budget = await runReviewRoundBudget(getRun(run.id)!);
  assert.deepEqual([budget.used, budget.noVerdict], [1, 0]);
});

// TAT-4158 4237202e: the failed schema-bound turn left its runner and MCP children alive.
test('a failed native command stops its still-live process before returning no verdict', async (t) => {
  ending = 'command-failed';
  stopped.length = 0;
  const run = await nativeRun(t);
  await assert.rejects(review(run.id));
  const reviewer = getRun(run.id)!.agentContexts!.find((context) => context.role === 'review')!;
  assert.deepEqual(stopped, [reviewer.id]);
  const budget = await runReviewRoundBudget(getRun(run.id)!);
  assert.equal(budget.used, 0, 'a runner failure produces no review round');
});

test('an unconfirmed failed-command stop keeps the round reserved until cleanup is confirmed', async (t) => {
  ending = 'command-failed';
  stopFails = true;
  t.after(() => {
    stopFails = false;
  });
  const run = await nativeRun(t);
  await assert.rejects(review(run.id), /process cleanup is unconfirmed/);
  assert.deepEqual(
    Object.values(getRun(run.id)!.reviewRoundSettlements ?? {}).map((entry) => entry.kind),
    ['pending'],
  );
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 0);
});

test('a failed native turn reports its provider refusal without a completion retry', async (t) => {
  ending = 'command-error';
  completionCommands.length = 0;
  const run = await nativeRun(t);
  const before = dispatchCalls;
  await assert.rejects(review(run.id), /Provider refused this request: cybersecurity policy/);
  assert.equal(dispatchCalls - before, 1);
  assert.equal(completionCommands.length, 0);
  const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
  assert.equal(context.status, 'failed');
  assert.ok(stopped.includes(context.id));
  assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 0);
});

for (const restart of [false, true]) {
  test(`a failed completion command retains its provider cause ${restart ? 'after restart' : 'live'}`, async (t) => {
    ending = 'completion-provider-error';
    completionCommands.length = 0;
    completionLaunches = 0;
    loseCompletionReply = restart;
    const run = await nativeRun(t);
    if (restart) await assert.rejects(review(run.id), /completion reply lost/);
    await assert.rejects(review(run.id), /Provider refused the completion command/);
    assert.equal(new Set(completionCommands).size, 1);
    assert.equal(completionLaunches, 1);
    assert.equal((await runReviewRoundBudget(getRun(run.id)!)).used, 0);
  });
}

for (const runner of ['claude', 'codex'])
  test(`native ${runner} reviewer completion retains shared session accounting`, async (t) => {
    ending = 'verdict';
    const run = await nativeRun(t);
    const before = usageReads.length;
    const result = await review(run.id, runner);
    const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
    assert.deepEqual(context.usage, result.usage);
    const receipt = getRun(run.id)!.sessionUsage?.find(
      (row) => row.runnerSessionId === context.runnerSessionId,
    );
    assert.ok(receipt, 'Every reviewer conversation survives on the durable session ledger');
    assert.equal(receipt.role, 'review');
    assert.equal(receipt.flowType, 'dev');
    assert.equal(receipt.runId, run.id);
    assert.equal(receipt.costStatus, 'estimated');
    assert.equal(receipt.source, 'runner-transcript');
    assert.equal(receipt.error, undefined);
    assert.ok(typeof receipt.durationMs === 'number');
    assert.equal(result.usage?.source, 'runner-transcript');
    assert.equal(result.usage?.runner, runner);
    assert.equal(result.usage?.runnerSessionId, 'saved-review-conversation');
    assert.equal(result.usage?.runnerSessionPath, '/fixture/recorded-review.jsonl');
    assert.equal(result.usage?.turns, 72);
    assert.equal(result.usage?.outputTokens, 334000);
    assert.equal(result.usage?.cacheRead, 13100000);
    assert.equal(usageReads.length, before + 1, 'Collect once for both result owners');
    assert.equal(usageReads.at(-1)?.executionNodeId, binding.executionNodeId);
  });

for (const runner of ['claude', 'codex'])
  test(`failed native ${runner} reviewer retains spend without a verdict`, async (t) => {
    ending = 'command-error';
    const run = await nativeRun(t);
    const before = usageReads.length;
    await assert.rejects(review(run.id, runner), /Provider refused/);
    const context = getRun(run.id)!.agentContexts!.find((entry) => entry.role === 'review')!;
    assert.equal(context.status, 'failed');
    assert.equal(context.usage?.source, 'runner-transcript');
    assert.equal(context.usage?.runner, runner);
    assert.equal(context.usage?.runnerSessionId, context.runnerSessionId);
    assert.equal(usageReads.length, before + 1);
    assert.equal(getRun(run.id)!.engineState?.publishGate?.reviews?.length ?? 0, 0);
  });

test('a project can give its reviewer a millisecond inactivity limit', async (t) => {
  ending = 'inactive';
  configuredInactivityMinutes = 500 / 60_000;
  const clock = { now: 0, polls: 0, stepMs: 500, maxPolls: 1 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
    configuredInactivityMinutes = undefined;
  });
  const run = await nativeRun(t);
  updateRun(run.id, { metrics: { ...getRun(run.id)!.metrics, runner: 'scripted' } });
  await assert.rejects(review(run.id), /inactivity limit 500ms/);
  assert.equal(clock.polls, 1);
});

test('an explicit project inactivity limit also applies to a scripted run', async (t) => {
  ending = 'inactive';
  configuredInactivityMinutes = 5;
  const clock = { now: 0, polls: 0, stepMs: 300_000, maxPolls: 1 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
    configuredInactivityMinutes = undefined;
  });
  const run = await nativeRun(t);
  updateRun(run.id, { metrics: { ...getRun(run.id)!.metrics, runner: 'scripted' } });
  await assert.rejects(review(run.id), /inactivity limit 300000ms/);
  assert.equal(clock.polls, 1);
});

test('a review replay uses the current project inactivity limit', async (t) => {
  ending = 'inactive';
  configuredInactivityMinutes = 0.5;
  const clock = { now: 0, polls: 0, stepMs: 30_000, maxPolls: 1 };
  timeline = clock;
  t.mock.method(Date, 'now', () => clock.now);
  t.after(() => {
    timeline = undefined;
    configuredInactivityMinutes = undefined;
  });
  const run = await nativeRun(t);
  updateRun(run.id, {
    metrics: { ...getRun(run.id)!.metrics, runner: 'scripted' },
    recoveryAttempts: [
      {
        id: 'replay',
        attempt: 1,
        stepName: 'review',
        startedAt: new Date().toISOString(),
        status: 'started',
        triggeredBy: 'operator',
      },
    ],
  });
  await assert.rejects(review(run.id), /inactivity limit 30000ms/);
  assert.equal(clock.polls, 1);
});

for (const replaying of [false, true]) {
  test(`a native reviewer keeps its default window with a scripted worker, replay=${replaying}`, async (t) => {
    ending = 'inactive';
    const clock = { now: 0, polls: 0, stepMs: 600_000, maxPolls: 1 };
    timeline = clock;
    t.mock.method(Date, 'now', () => clock.now);
    t.after(() => {
      timeline = undefined;
    });
    const run = await nativeRun(t);
    updateRun(run.id, {
      metrics: { ...getRun(run.id)!.metrics, runner: 'scripted' },
      scripted: { mode: 'scenario', scenario: 'late-ack' },
      ...(replaying
        ? {
            recoveryAttempts: [
              {
                id: 'replay',
                attempt: 1,
                stepName: 'review',
                startedAt: new Date().toISOString(),
                status: 'started' as const,
                triggeredBy: 'operator' as const,
              },
            ],
          }
        : {}),
    });
    await assert.rejects(review(run.id, 'codex'), /inactivity limit 600000ms/);
    assert.equal(clock.polls, 1);
  });
}

for (const source of ['native', 'signal'] as const) {
  test(`review completion rechecks a ${source} notification received during its snapshot read`, async (t) => {
    ending = 'verdict';
    const run = await nativeRun(t);
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) => {
      assert.notEqual(args[1], 500, 'Observable completion must not wait for the polling interval');
      return schedule(...args);
    });
    completionReadWake = (runId, contextId) => {
      if (source === 'native') {
        publishNativeSessionChange(binding.executionNodeId, binding.ownerPrincipalId);
        // A snapshot that takes the native read floor needs no further delay.
        t.mock.timers.tick(100);
      } else
        emitWorkerSignal(
          vars.slotId,
          runId,
          {
            status: 'complete',
            outcome: 'success',
            timestamp: new Date().toISOString(),
          },
          'review',
          contextId,
        );
    };
    t.after(() => {
      completionReadWake = undefined;
    });
    assert.equal((await review(run.id)).verdict, 'issues');
    assert.equal(Date.now(), now + (source === 'native' ? 100 : 0));
  });
}

test('unauthenticated native reviewer fails at preflight with RUNNER_AUTH_REQUIRED before admitting a round', async (t) => {
  ending = 'verdict';
  const run = await nativeRun(t);
  const callsBefore = dispatchCalls;
  authPreflightError = authPreflightMod.createRunnerAuthRequiredError({
    runner: 'antigravity',
    node: 'macpro',
    detail: 'CLI is not signed in',
  });
  t.after(() => {
    authPreflightError = undefined;
  });
  await assert.rejects(review(run.id, 'antigravity'), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, 'RUNNER_AUTH_REQUIRED');
    assert.match((error as { userAction?: string }).userAction ?? '', /macpro.*`agy acp --login`/);
    assert.doesNotMatch(error.message, /Native reviewer stopped without a valid terminal signal/);
    return true;
  });
  assert.equal(dispatchCalls, callsBefore);
  assert.equal(getRun(run.id)?.reviewRoundAdmissions?.length ?? 0, 0);
});
