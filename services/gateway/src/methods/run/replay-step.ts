import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readTaskProvenance } from '@farmslot/agent-runtime';
import {
  isTerminalRunStatus,
  PipelineSteps as PS,
  type Run,
  type RunReplayStepParams,
  type RunReplayStepResult,
} from '@farmslot/protocol';

import { useReviewWorkspaceStorage } from '../../review-workspaces/storage-use.js';
import { readRetainedRunText } from '../../run-completion/retained-artifacts.js';
import { assertRunNotArchiving } from '../../run-lifecycle/archive-fence.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { readFrozenWorkerTerminalContractForRun } from '../../tasks/worker-terminal-contract.js';

import {
  type BlockedWorkerContinuedDependencies,
  createDefaultBlockedWorkerContinuedDeps,
  resumeBlockedRunWithDeps,
} from './replay-step/blocked-worker-resume.js';
import { executeReplayRunStep } from './replay-step/execute.js';
import {
  assertReplayOutsideTerminalCleanup,
  type Emit,
  type ReviewReplayFlight,
  type RunReplayStepHooks,
} from './replay-step/types.js';
import {
  completedTaskReplayAnchor,
  readCompletedTaskReplayBinding,
} from './completed-task-replay.js';

export {
  blockedMonitorOwnsSlot,
  blockedMonitorProofReady,
  blockedRunResumableSignal,
  type BlockedRunResumeCheck,
  blockedRunWorkerRunningAgain,
  blockedWorkerContext,
  type BlockedWorkerContinuedDependencies,
  freshBlockedWorkerAttempt,
  rebindReleasedSlot,
} from './replay-step/blocked-worker-resume.js';
export {
  canAdoptTaskSignalAfterUncertainDispatch,
  readAdoptableTaskSignal,
  ReplayTaskSignalProbeError,
} from './replay-step/signal-adoption.js';
export { replaySlotReclaimCheck } from './replay-step/slot-reclaim-policy.js';
export {
  blockedReviewFixTaskFile,
  freshDispatchEngineStateForReplay,
  normalizeReplayPrerequisites,
  partitionReplayGateDecisions,
  resetPublishGateApprovalForReplay,
  retainReplayLifetimeUsage,
  shouldRerouteEvalReplayToPrepare,
} from './replay-step/state-helpers.js';
export {
  rollbackReclaimedSlotReleaseOptions,
  type RunReplayStepHooks,
} from './replay-step/types.js';

// `auto-recovery`, the only automatic trigger; an `operator` replay would
// mark auto-recovery manual-in-progress for the rest of the run. Budget: the
// replay is recorded as an automatic monitor attempt, so it counts toward
// the auto-recovery watcher's per-step limit. That limit does not gate this
// resume (the watcher's classifier is not consulted), so a resume still
// happens once the budget is spent, and each one can leave a later monitor
// failure unrepaired, skipped as `max_attempts_per_step`.
const DEFAULT_BLOCKED_WORKER_CONTINUED_DEPS = createDefaultBlockedWorkerContinuedDeps(
  async (runId, stepName) =>
    (
      await runReplayStep({ runId, stepName, triggeredBy: 'auto-recovery' }, () => {}, {
        acceptRunningBlockedAttempt: true,
      })
    ).run,
);

/**
 * A blocked run whose worker is working again resumes without an operator:
 * the monitor is replayed on its running signal, the same path `run resume`
 * takes, and SIGNAL.json is never written.
 */
export async function resumeBlockedRunWhoseWorkerContinued(
  runId: string,
  emit: Emit,
  deps: BlockedWorkerContinuedDependencies = DEFAULT_BLOCKED_WORKER_CONTINUED_DEPS,
): Promise<Run | null> {
  return resumeBlockedRunWithDeps(runId, emit, deps);
}

// Persisted fixing state can outlive its observer after a gateway restart.
// Coalesce only a replay whose preflight or engine driver is still here.
const pendingReviewReplays = new Map<
  string,
  { flight: ReviewReplayFlight; result: Promise<RunReplayStepResult> }
>();

export async function runReplayStep(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks = {},
): Promise<RunReplayStepResult> {
  return useReviewWorkspaceStorage(() => replayStepWithStorage(params, emit, hooks));
}

async function restoreCompletedTaskBindingIfNeeded(current: Run, stepName: string): Promise<void> {
  assertRunNotArchiving(current.id);
  assertReplayOutsideTerminalCleanup(current);
  if (current.transport === 'native') assertNativeRunOwner(current);
  const expectedTask = current.taskFile;
  const expectedGeneration = current.engineState?.generation;
  const expectedBundle = current.artifactBundle ? { ...current.artifactBundle } : undefined;
  const binding = await readCompletedTaskReplayBinding(current, stepName, {
    taskRoot: async (run) => {
      const { getOrchestratorTaskRoot, loadProjectVars } = await import('../../core/config.js');
      return getOrchestratorTaskRoot(run.project, (await loadProjectVars(run.project)).projectJson);
    },
    handoff: (taskFile) =>
      readFile(path.join(path.dirname(taskFile), 'inputs/handoff.json'), 'utf8'),
    capturedHandoff: (run) => readRetainedRunText(run, 'inputs/handoff.json'),
    assertContract: async (run) => {
      if (!(await readFrozenWorkerTerminalContractForRun(run)))
        throw new Error('Completed task has no frozen dispatch contract.');
    },
    provenance: async (taskFile) => readTaskProvenance(path.dirname(taskFile)),
  });
  if (!binding) return;

  const latest = getRun(current.id);
  if (
    !latest ||
    latest.taskFile !== expectedTask ||
    latest.engineState?.generation !== expectedGeneration ||
    completedTaskReplayAnchor(latest, stepName) !== binding.taskFile ||
    !isDeepStrictEqual(latest.artifactBundle, expectedBundle)
  )
    throw new Error('Run changed while restoring its completed task.');
  assertRunNotArchiving(current.id);
  const restored = updateRun(current.id, {
    ...binding,
    engineState: {
      ...latest.engineState,
      taskInit: { taskFile: binding.taskFile, status: 'initialized' },
    },
  });
  await persistRunNow(restored, 'Restore completed task identity before completion replay');
}

async function replayStepWithStorage(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks,
): Promise<RunReplayStepResult> {
  // Cancelled replay and completed-task rebinding serialize their state changes.
  // Other terminal replays protect only claim-to-revive, so their preflight stays
  // interruptible by force-complete. Blocked resume already holds its transition.
  const candidate = getRun(params.runId);
  if (
    candidate?.status === 'cancelled' ||
    (candidate && completedTaskReplayAnchor(candidate, params.stepName))
  )
    return withRunTransition(params.runId, async () => {
      const current = getRun(params.runId);
      if (current && completedTaskReplayAnchor(current, params.stepName)) {
        await restoreCompletedTaskBindingIfNeeded(current, params.stepName);
      }
      return replayRunStepCoalesced(params, emit, hooks, true);
    });
  return replayRunStepCoalesced(params, emit, hooks);
}

/** Internal proof continuation keeps validation, acknowledgement and replay serialized. */
export async function continuePRCompletionStep(
  runId: string,
  stepName: 'monitor' | 'review' | 'complete' | 'finalize',
  emit: Emit,
  acknowledge: () => Promise<boolean>,
): Promise<RunReplayStepResult & { continued: boolean }> {
  return withRunTransition(runId, async () => {
    if (!(await acknowledge())) return { run: getRun(runId)!, continued: false };
    const result = await replayRunStepCoalesced(
      { runId, stepName, triggeredBy: 'operator' },
      emit,
      { continuesRetainedWorker: stepName === 'monitor' },
      true,
    );
    return { run: getRun(runId) ?? result.run, continued: true };
  });
}

async function replayRunStepCoalesced(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks,
  machineTransitionHeld = false,
): Promise<RunReplayStepResult> {
  const run = getRun(params.runId);
  if (run?.reviewWorkspaceTarget) assertNativeRunOwner(run);
  if (params.stepName !== PS.REVIEW)
    return executeReplayRunStep(params, emit, hooks, undefined, machineTransitionHeld);
  const pending = pendingReviewReplays.get(params.runId);
  // Setup in flight always coalesces. Once its engine runs, an operator replay of a reviewing run
  // supersedes the reviewer it started (a hung reviewer never settles); a fix wait still coalesces.
  const supersedesReviewer =
    run?.status === 'reviewing' && (params.triggeredBy ?? 'operator') === 'operator';
  if (
    pending &&
    pending.flight.generation === (run?.engineState?.generation ?? 0) &&
    (!pending.flight.driver ||
      (run &&
        !supersedesReviewer &&
        !isTerminalRunStatus(run.status) &&
        run.status !== 'paused' &&
        run.steps.some(
          (step) =>
            step.name === PS.REVIEW && (step.status === 'pending' || step.status === 'running'),
        )))
  ) {
    await pending.result;
    return { run: getRun(params.runId)! };
  }
  const flight: ReviewReplayFlight = { generation: run?.engineState?.generation ?? 0 };
  const result = executeReplayRunStep(params, emit, hooks, flight, machineTransitionHeld);
  const entry = { flight, result };
  pendingReviewReplays.set(params.runId, entry);
  const release = () => {
    if (pendingReviewReplays.get(params.runId) === entry) pendingReviewReplays.delete(params.runId);
  };
  try {
    return await result;
  } finally {
    if (flight.driver) void flight.driver.then(release);
    else release();
  }
}
