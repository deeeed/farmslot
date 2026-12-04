import {
  closeStepWait,
  type CompleteStepTiming,
  Events,
  isHeldForResultDecision,
  isSlotFreedByPark,
  isTerminalRunStatus,
  MachineParkEligibilityCodes,
  type Run,
  type RunCancelParams,
  type RunCancelResult,
  type RunForceCompleteParams,
  type RunForceCompleteResult,
  type RunPauseParams,
  type RunPauseResult,
  type RunResumeParams,
  type RunResumeResult,
  type RunStatus,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { execOnSlot } from '../../core/exec.js';
import { resolveTmuxSession, shellQuote, tmuxShellSnippet } from '../../core/tmux.js';
import { usesEvalTrialCapsule } from '../../evals/trial-policy.js';
import { measurePhases, timePhase } from '../../run-completion/phase-timing.js';
import { hasValidPrNumber } from '../../run-engine/gate-policy.js';
import {
  bumpRunGeneration,
  cancelRunEngine,
  type RunEngineStepStartAcknowledgement,
  startRunWithStepAcknowledgement,
} from '../../run-engine/orchestrator.js';
import {
  cancelTransitionDeps,
  defaultCancelCollaborators,
} from '../../run-lifecycle/cancel-transition.js';
import { captureEpisodeAfterRelease } from '../../run-lifecycle/episode-capture-effect.js';
import { failedBeforeWorkerLaunch } from '../../run-lifecycle/pre-worker-failure.js';
import {
  operatorCompletionCollaborators,
  terminalTransitionDeps,
} from '../../run-lifecycle/terminal-transition.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import {
  routeRunTransition,
  type RunTransitionEffectOutcome,
} from '../../run-lifecycle/transition-router.js';
import { parksBranchCommits } from '../../run-lifecycle/validation-run-commits.js';
import {
  isRunnerPaneRetired,
  normalizeRunner,
  runnerContinueCommand,
  runnerPaneLooksIdle,
  sendRunnerInstructionSafely,
} from '../../runners/registry.js';
import {
  resolveRunRetainedSessionBinding,
  retainedSessionSendOption,
} from '../../runners/session-process.js';
import { getRun, timeRunSlotRelease, updateRun } from '../../runs/store.js';

import type { BlockedRunResumeCheck } from './replay-step.js';

type Emit = (event: string, payload: unknown) => void;

interface SlotReleaseResult {
  released: boolean;
  skipped?: string;
}

/**
 * Takes no emitter: ADR-053 makes the transition own both store propagation and
 * global publication. Passing one in is what made a cancel's reach depend on
 * which caller invoked it.
 */
export async function runCancel(params: RunCancelParams): Promise<RunCancelResult> {
  return withRunTransition(params.runId, () => runCancelTransitionLocked(params));
}

export async function runCancelTransitionLocked(params: RunCancelParams): Promise<RunCancelResult> {
  const current = getRun(params.runId);
  if (current && isHeldForResultDecision(current))
    throw new Error(
      `Run ${current.id.slice(0, 8)} waits for a result decision. Send it back, accept or close it instead of cancelling.`,
    );
  if (current?.reviewWorkspace && isTerminalRunStatus(current.status)) {
    // Retrying cleanup must preserve the terminal result and never restart the reviewer.
    const { teardownReviewWorkspace } = await import('../../review-workspaces/pipeline.js');
    await teardownReviewWorkspace(current.id);
    return { run: getRun(current.id)!, effects: [{ name: 'review-workspace', status: 'ok' }] };
  }
  const { machineParkingService } = await import('../../machine-parking/service.js');
  const parkedCancel = await machineParkingService.prepareRunCancel(params.runId);
  const { run, effects } = await routeRunTransition(
    {
      kind: 'cancel',
      runId: params.runId,
      actor: 'operator',
      ...(params.reason ? { reason: params.reason } : {}),
    },
    cancelTransitionDeps(defaultCancelCollaborators()),
  );

  // A cancel can reach its terminal state while an advisory effect failed. Returning
  // only `run` reported unqualified success for a partially-applied cancel; the
  // outcomes travel with the result so callers and operators can see the gap.
  const failed = effects.filter((effect) => effect.status === 'failed');
  // The router publishes `cancelled` before the after-effects finish. The mutation's
  // write-ahead marker blocks archive/delete until backlog settlement clears it, so
  // a failed settle always leaves a live repair source.
  let settled = run;
  if (failed.length > 0) {
    // The backlog projection is repaired from this durable marker on next load,
    // so a failed settle self-heals instead of waiting for someone to notice.
    if (failed.some((effect) => effect.name === 'backlog-settle')) {
      // A marker-clear write can itself fail after the backlog write succeeds. Re-set
      // it on any reported settle failure so restart reconciliation remains conservative.
      settled = getRun(run.id)
        ? updateRun(run.id, { backlogReconcilePending: true })
        : { ...run, backlogReconcilePending: true };
    }
    console.warn(
      `[run] cancel ${run.id.slice(0, 8)} applied with ${failed.length} failed effect(s): ${failed
        .map((effect) => `${effect.name} (${effect.detail ?? 'no detail'})`)
        .join('; ')}`,
    );
  }

  if (parkedCancel) {
    await machineParkingService.finalizeRunCancel(params.runId, effects);
    settled = getRun(params.runId) ?? settled;
  }

  return { run: settled, effects };
}

export interface RunForceCompleteTransitionDependencies {
  cancelEngine(runId: string): void;
  bumpGeneration(runId: string): number;
  attachPrNumber(runId: string, prNumber: number): Promise<void>;
  publish(run: Run): Promise<Run>;
  /** Advisory teardown runs after the public wrapper releases lifecycle locks. */
  releaseSlot(run: Run): Promise<SlotReleaseResult>;
}

const DEFAULT_RUN_FORCE_COMPLETE_DEPS: RunForceCompleteTransitionDependencies = {
  cancelEngine: cancelRunEngine,
  bumpGeneration: bumpRunGeneration,
  attachPrNumber: attachForceCompletePrNumber,
  publish: publishCompletedRun,
  releaseSlot: releaseCompletedRunSlot,
};

export async function runForceComplete(
  params: RunForceCompleteParams,
  emit: Emit,
  deps: RunForceCompleteTransitionDependencies = DEFAULT_RUN_FORCE_COMPLETE_DEPS,
): Promise<RunForceCompleteResult> {
  const result = await withRunTransition(params.runId, () =>
    runForceCompleteTransitionLocked(params, emit, deps),
  );
  if (result.run.status !== 'done') return result;
  // The terminal override fences replay before releasing the coordinator.
  // Teardown may cancel a handoff source or join another slot release; neither
  // can run while this request holds the machine/run keys they may need.
  const effects = await collectCompletedRunSlotReleaseEffect(result.run, deps.releaseSlot);
  return {
    ...result,
    run: getRun(params.runId) ?? result.run,
    effects: [...(result.effects ?? []), ...(effects ?? [])],
  };
}

export async function runForceCompleteTransitionLocked(
  params: RunForceCompleteParams,
  emit: Emit,
  deps: RunForceCompleteTransitionDependencies = DEFAULT_RUN_FORCE_COMPLETE_DEPS,
): Promise<RunForceCompleteResult> {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  if (existing.flowType === 'qa')
    throw new Error(
      'QA cannot be force-completed; resume the run to validate its runtime evidence',
    );
  assertNotMachineParkManaged(existing);
  const originalStatus = existing.status;

  const completableStatuses = new Set(['ci-watching', 'failed', 'blocked', 'reconciling']);
  const requiresPublishedPr = originalStatus === 'blocked' || originalStatus === 'reconciling';
  // These operator overrides require a published PR, including when runner
  // progress is unproven. Keep that uncertainty until this terminal transition;
  // do not relabel the run blocked just to make the override available.
  // Reuse a PR the run already owns. Every other status keeps the
  // caller-supplied value, so a stored `0` sentinel (see `hasValidPrNumber`)
  // cannot fail an otherwise valid completion. `0` is never a usable fallback.
  const linkedPrNumber = hasValidPrNumber(existing) ? (existing.prNumber ?? null) : null;
  const effectivePrNumber = params.prNumber ?? (requiresPublishedPr ? linkedPrNumber : null);
  const repairsStaleForceCompletion =
    existing.engineState?.operatorForceCompleted === true && effectivePrNumber != null;
  if (!completableStatuses.has(originalStatus) && !repairsStaleForceCompletion) {
    throw new Error(`Run ${params.runId} cannot be force-completed in status: ${originalStatus}`);
  }
  if (requiresPublishedPr && effectivePrNumber == null) {
    throw new Error(
      `Run ${params.runId} is ${originalStatus}; force-complete requires a published PR number`,
    );
  }
  if (effectivePrNumber != null) assertPositivePrNumber(effectivePrNumber);

  if (originalStatus === 'ci-watching') {
    // Abort first so an await on PR attach cannot race the watch into a new
    // status while this transition still reports ci-watching.
    deps.cancelEngine(params.runId);
    if (params.prNumber != null) {
      try {
        await deps.attachPrNumber(params.runId, params.prNumber);
      } catch (err) {
        // Advisory: the watch is already aborting. The PR number can be
        // retried via rehydrate if refresh failed.
        console.warn(
          `[run] force-complete PR attach failed for ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
        );
      }
    }
    // Abort the CI monitor's AbortController — the run-engine pipeline then
    // completes naturally: CI_WATCH returns outcome='aborted' → no chaining →
    // retrospective + slot release → FINALIZE → done
    const run = getRun(params.runId)!;
    emit(Events.RUN_UPDATED, { run });
    console.log(`[run] force-completing run ${params.runId.slice(0, 8)} (was ${existing.status})`);
    return { run };
  }

  // Terminal override path: fence recovery synchronously before any await. Replay and
  // auto-recovery key off `failed` + generation; yielding for link refresh
  // first lets them revive the run after this transition has committed done.
  deps.cancelEngine(params.runId);
  deps.bumpGeneration(params.runId);
  const current = getRun(params.runId)!;
  const reason = `operator force-completed a ${originalStatus} run`;
  const completedAt = new Date().toISOString();
  const decisions = current.decisions.map((decision) => {
    if (decision.resolvedAt || decision.type === 'retrospective') return decision;
    return {
      ...decision,
      resolvedAt: completedAt,
      resolvedAction: 'superseded',
      context: { ...decision.context, supersededBy: 'operator-force-complete' },
    };
  });
  const patch: Partial<Run> = {
    status: 'done',
    completedAt,
    error: undefined,
    metrics: { ...current.metrics, outcome: 'success' },
    recoveryProposal: {
      status: 'idle',
      generation: current.engineState?.generation ?? 0,
    },
    engineState: { ...(current.engineState ?? {}), operatorForceCompleted: true },
    decisions,
    steps: current.steps.map((step) => {
      if (step.status === 'done' || step.status === 'skipped') return step;
      const startedAt = step.startedAt ? Date.parse(step.startedAt) : NaN;
      return {
        ...step,
        ...(step.status === 'running' ? closeStepWait(step, Date.parse(completedAt)) : {}),
        ...(step.status === 'running' && step.durationMs == null && Number.isFinite(startedAt)
          ? { durationMs: Math.max(0, Date.parse(completedAt) - startedAt) }
          : {}),
        status: 'skipped',
        completedAt:
          step.status === 'failed'
            ? (step.completedAt ?? existing.completedAt ?? completedAt)
            : completedAt,
        detail: `Skipped: ${reason}`,
        outputs: { ...(step.outputs ?? {}), skipped: true, reason, source: 'operator' },
      };
    }),
    ...(params.prNumber != null ? { prNumber: params.prNumber } : {}),
    // Failed runs already emitted a failure row. Clear the marker so the
    // append-only sink records this override; query last-record-wins.
    analyticsEmittedAt: undefined,
  };
  const transition = await routeRunTransition(
    { kind: 'force-complete', runId: params.runId, actor: 'operator', reason },
    terminalTransitionDeps({
      kind: 'force-complete',
      runId: params.runId,
      actor: 'operator',
      settlingStatus: current.status,
      patch,
      collaborators: operatorCompletionCollaborators(deps.publish),
    }),
  );
  if (params.prNumber != null) {
    try {
      await deps.attachPrNumber(params.runId, params.prNumber);
    } catch (error) {
      // The PR number is durable; retain a visible repair outcome without hiding publication.
      transition.effects.push({ name: 'pr-links', status: 'failed', detail: String(error) });
      console.warn(`[run] force-complete PR attach failed: ${String(error)}`);
    }
  }
  console.log(`[run] force-completed ${originalStatus} run ${params.runId.slice(0, 8)}`);
  return { run: getRun(params.runId) ?? transition.run, effects: transition.effects };
}

/** The operator completion's slot release, then its episode (ADR-039 Amendment 4). */
export async function collectCompletedRunSlotReleaseEffect(
  run: Run,
  releaseSlot: typeof releaseCompletedRunSlot = releaseCompletedRunSlot,
): Promise<RunTransitionEffectOutcome[]> {
  const release = await releaseCompletedRunSlotEffect(run, releaseSlot);
  return [...release, await captureEpisodeAfterRelease(run.id)];
}

async function releaseCompletedRunSlotEffect(
  run: Run,
  releaseSlot: typeof releaseCompletedRunSlot,
): Promise<RunTransitionEffectOutcome[]> {
  if (!run.slotId) return [{ name: 'slot-release', status: 'skipped', detail: 'no slot bound' }];
  try {
    const { released, skipped } = await releaseSlot(run);
    return released
      ? [{ name: 'slot-release', status: 'ok' }]
      : [
          {
            name: 'slot-release',
            status: 'skipped',
            detail: skipped ?? 'already released or not owned',
          },
        ];
  } catch (err) {
    const detail = (err as Error).message;
    console.warn(`[run] completed slot release failed for ${run.id.slice(0, 8)}: ${detail}`);
    return [{ name: 'slot-release', status: 'failed', detail }];
  }
}

function assertPositivePrNumber(prNumber: number): void {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`prNumber must be a positive integer (got ${String(prNumber)})`);
  }
}

async function attachForceCompletePrNumber(runId: string, prNumber: number): Promise<void> {
  updateRun(runId, { prNumber });
  try {
    const { refreshRunLinks } = await import('../../run-engine/run-links.js');
    await refreshRunLinks(runId);
  } catch (err) {
    // Advisory: the PR number is stored. Stale links refresh on the next
    // ticketData change; do not fail the hatch after the number has landed.
    console.warn(
      `[run] force-complete could not refresh PR links for ${runId.slice(0, 8)}: ${(err as Error).message}`,
    );
  }
}

export async function releaseCompletedRunSlot(run: Run): Promise<SlotReleaseResult> {
  const { withTerminalTeardown } = await import('../../run-engine/terminal-teardown-registry.js');
  const slotId = run.slotId;
  if (!slotId) return releaseCompletedRunSlotOnce(run);
  // COMPLETE, the deferred terminal release, ci-watch and finalize free a finished run's slot
  // here, not through slot.release: time it on the run the same way.
  let timing: CompleteStepTiming | undefined;
  const result = await timeRunSlotRelease(
    run.id,
    slotId,
    async () => {
      const measured = await measurePhases(() =>
        withTerminalTeardown(slotId, () => releaseCompletedRunSlotOnce(run)),
      );
      timing = measured.timing;
      return measured.value;
    },
    () =>
      timing && {
        phasesMs: timing.phasesMs,
        exec: timing.exec,
        ...(timing.bundleLock.acquisitions ? { bundleLock: timing.bundleLock } : {}),
      },
  );
  if (getRun(run.id)?.taskDebrief) {
    const { continueTaskDebriefAfterRelease } =
      await import('../../run-completion/task-debrief.js');
    continueTaskDebriefAfterRelease(run.id);
  }
  return result;
}

async function releaseCompletedRunSlotOnce(run: Run): Promise<SlotReleaseResult> {
  if (run.reviewWorkspace) {
    const { teardownReviewWorkspace } = await import('../../review-workspaces/pipeline.js');
    await teardownReviewWorkspace(run.id);
    return { released: true };
  }
  const slotId = run.slotId;
  if (!slotId) return { released: false };
  // COMPLETE precedes finalization. Blind trials have no released-checkout receipt,
  // so retain their owner until terminal cleanup can restore Git and park the output.
  if (
    usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind) &&
    !isTerminalRunStatus(run.status)
  )
    return { released: false, skipped: 'Blind trial awaits terminal cleanup' };
  if (getRun(run.id)) {
    // An uncertain handoff can still have the parent on the slot row. Retire
    // this run's task leases before the release CAS; otherwise that CAS skips
    // the child and leaves its reserved process/handoff alive.
    await timePhase('nativeWorkers', async () => {
      const { cancelNativeRunWorkers } = await import('../../runners/native/worker.js');
      await cancelNativeRunWorkers(run.id);
      const { updateSlotStatusIf } = await import('../../core/index.js');
      await updateSlotStatusIf(slotId, (slot) => slot.handoff_run_id === run.id, {
        handoff_run_id: null,
      });
    });
  }
  const { reconcileSlotSnapshotWriteFences } = await import('../../review/snapshot-write-fence.js');
  await reconcileSlotSnapshotWriteFences(slotId);
  const {
    clearCheckoutRetainedNote,
    recordSlotTeardownBlocker,
    recordSlotTeardownSkipped,
    fenceRunSlotCleanup,
    RunOwnedResourceCleanupError,
    releaseRunOwnedCapabilities,
    releaseRunSlotOwnership,
    settleFailedRunSlotCleanup,
    shutdownRunSlotResources,
    stopRunOwnedTmuxAndWatches,
  } = await import('../../run-lifecycle/slot-teardown.js');
  const workerBlocker = await timePhase('stopWorker', () => stopRunOwnedTmuxAndWatches(run));
  let blocker: string | null = workerBlocker;
  const { readSlotRow } = await import('../../core/index.js');
  // A finished artifact-only run's checkout returns to idle with its own commits parked. A
  // failure after a launch keeps it for replay until it is closed or archived.
  const preWorkerFailure = failedBeforeWorkerLaunch(run);
  const parksOnRelease =
    isTerminalRunStatus(run.status) &&
    (run.status !== 'failed' || preWorkerFailure) &&
    parksBranchCommits(run);
  let fence = { before: await readSlotRow(slotId) };
  let checkoutHasLocalWork = false;
  const unconfirmedStops: string[] = [];
  try {
    await timePhase('capabilities', () => releaseRunOwnedCapabilities(run));
    // COMPLETE already released the slot but kept the checkout: return that exact head to idle.
    if (parksOnRelease && fence.before && !fence.before.current_run_id) {
      const { returnReleasedCheckoutToIdle } =
        await import('../../run-lifecycle/safe-idle-slot.js');
      const { broadcastEvent } = await import('../../server.js');
      const result = await timePhase('returnToIdle', () =>
        returnReleasedCheckoutToIdle(getRun(run.id) ?? run, broadcastEvent),
      );
      if (result) {
        if (result.kind !== 'ready')
          await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
        return result.kind === 'ready'
          ? { released: true }
          : { released: false, skipped: result.reason };
      }
    }
    const runtimeBlocker = await timePhase('resources', () =>
      shutdownRunSlotResources(run, unconfirmedStops),
    );
    blocker = await recordSlotTeardownBlocker(run, workerBlocker ?? runtimeBlocker);
    // A blind trial's original Git comes back while the run still owns the slot;
    // a failure holds the slot for retry rather than leaving it on the isolated Git.
    if (!blocker && usesEvalTrialCapsule(run.engineState?.evalExperiment?.blind)) {
      const { restoreFinishedBlindTrialGit } = await import('../../evals/blind-trial.js');
      blocker = await timePhase('blindRestore', () => restoreFinishedBlindTrialGit(run));
      if (blocker) await recordSlotTeardownSkipped(run, blocker);
    }
    const retainedCandidate = Boolean(run.engineState?.evalExperiment?.blind?.firstOutput);
    const returnsToIdle =
      run.status === 'done' || retainedCandidate || parksOnRelease || preWorkerFailure;
    if (!blocker && returnsToIdle) {
      const before = await readSlotRow(slotId);
      const { ownsRunSlotCleanup, updateSlotStatusIf } = await import('../../core/index.js');
      const { reuseSafeIdleSlot } = await import('../../run-lifecycle/safe-idle-slot.js');
      // Worker/resource shutdown is confirmed; keep the named owner through safe recovery.
      const idle = await updateSlotStatusIf(
        slotId,
        (row) =>
          ownsRunSlotCleanup(row, run.id) &&
          row.slot_epoch === before?.slot_epoch &&
          row.phase !== 'releasing' &&
          (!row.cleanup_run_id || (preWorkerFailure && row.cleanup_run_id === run.id)) &&
          !row.handoff_run_id,
        {
          agent: 'idle',
          // Re-enter safe recovery under the same terminal owner and epoch.
          // A held cleanup retry must not publish ready before Git returns.
          ...(preWorkerFailure && before?.cleanup_run_id === run.id
            ? {
                current_run_id: run.id,
                cleanup_run_id: null,
                lifecycle: 'busy',
                phase: null,
                held_reason: null,
              }
            : {}),
        },
      );
      if (idle) {
        const { broadcastEvent } = await import('../../server.js');
        const result = await timePhase('idleReset', () =>
          reuseSafeIdleSlot(slotId, broadcastEvent, {
            epoch: Number(before?.slot_epoch) || 0,
            runId: run.id,
            recordRunId: run.id,
            retainedCandidate,
          }),
        );
        if (result.kind === 'ready') return { released: true };
        checkoutHasLocalWork = result.kind === 'local-work';
        await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
        if ((await readSlotRow(slotId))?.workspace_recovery)
          return { released: false, skipped: result.reason };
        if (preWorkerFailure) blocker = `Pre-worker checkout return failed: ${result.reason}`;
      }
    }
    fence = await fenceRunSlotCleanup(run, blocker);
    const { broadcastEvent } = await import('../../server.js');
    const released = await timePhase('ownership', () =>
      releaseRunSlotOwnership(run, fence, blocker, {
        collectRecipes: returnsToIdle && !checkoutHasLocalWork,
        stopUnconfirmed: !workerBlocker && unconfirmedStops.length > 0,
      }),
    );
    if (released && returnsToIdle && !checkoutHasLocalWork) {
      const { reuseSafeIdleSlot } = await import('../../run-lifecycle/safe-idle-slot.js');
      const result = await timePhase('idleReset', () =>
        reuseSafeIdleSlot(slotId, broadcastEvent, {
          epoch: Number(fence.before?.slot_epoch) || 0,
          runId: null,
          recordRunId: run.id,
          retainedCandidate,
        }),
      );
      // The first attempt's note is stale once the checkout is back at idle.
      if (result.kind === 'ready') await clearCheckoutRetainedNote(run);
      else await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
    }
    const { loadFleetStatus } = await import('../../fleet/state.js');
    broadcastEvent(Events.FLEET_UPDATED, {
      fleet: await timePhase('fleetBroadcast', () => loadFleetStatus()),
    });
    return { released, ...(blocker ? { skipped: `Workspace cleanup deferred: ${blocker}` } : {}) };
  } catch (error) {
    // A failed effect must not strand our releasing fence or publish readiness.
    // Record a held outcome, then retain the original unexpected failure.
    const reason = await settleFailedRunSlotCleanup(run, fence, error);
    if (!(error instanceof RunOwnedResourceCleanupError)) throw error;
    return { released: false, skipped: `Workspace cleanup deferred: ${reason}` };
  }
}

/** Publication only; the lifecycle router owns ordered backlog and graph settlement. */
export async function publishCompletedRun(run: Run, broadcast?: Emit): Promise<Run> {
  const emit = broadcast ?? (await import('../../server.js')).broadcastEvent;
  emit(Events.RUN_UPDATED, { run });
  emit(Events.RUN_COMPLETED, { run });
  const { routeEventToAutoRecovery } = await import('../../auto-recovery/watcher.js');
  const { routeEventToObserver } = await import('../../chat/copilot-observer.js');
  routeEventToAutoRecovery(Events.RUN_UPDATED, { run });
  routeEventToObserver(Events.RUN_COMPLETED, { run });
  return getRun(run.id) ?? run;
}

export async function runPause(params: RunPauseParams, emit: Emit): Promise<RunPauseResult> {
  return withRunTransition(params.runId, () => runPauseTransitionLocked(params, emit));
}

export interface RunPauseTransitionOptions {
  /** Machine workflow holds the coordinator and owns the active park record. */
  machineParkingPause?: boolean;
}

export async function runPauseTransitionLocked(
  params: RunPauseParams,
  emit: Emit,
  options: RunPauseTransitionOptions = {},
): Promise<RunPauseResult> {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  if (existing.reviewWorkspaceTarget) {
    throw new Error(
      'Workspace review pause is unavailable; cancel the review to stop its owned worker',
    );
  }
  if (!options.machineParkingPause) assertNotMachineParkManaged(existing);

  // A gate park (ADR-054 `free-slot`, amending ADR-038) is its own branch, not a
  // widening of the pausable statuses. The run is ALREADY durably waiting on an
  // operator decision: there is no monitor loop to abort, and moving it to
  // `paused` would clobber the `blocked`/`human-gating` status its pending gate
  // is published under. The park record is the durable hold; the gate stays
  // answerable while the slot is freed.
  if (options.machineParkingPause && isGateParkPause(existing)) {
    console.log(
      `[run] gate-park hold for run ${params.runId.slice(0, 8)} (status ${existing.status} preserved)`,
    );
    return { run: existing };
  }

  // Can only pause runs that are actively monitoring/watching
  const pausableStatuses = new Set(['monitoring', 'ci-watching']);
  if (!pausableStatuses.has(existing.status)) {
    throw new Error(`Run ${params.runId} cannot be paused in status: ${existing.status}`);
  }

  // Abort the active monitor/ci-watch thread (user can Ctrl+C worker manually from terminal)
  cancelRunEngine(params.runId);

  const run = updateRun(params.runId, { status: 'paused' });
  emit(Events.RUN_UPDATED, { run });
  console.log(`[run] paused run ${params.runId.slice(0, 8)} (was ${existing.status})`);
  return { run };
}

export async function runResume(params: RunResumeParams, emit: Emit): Promise<RunResumeResult> {
  const result = await withRunTransition(params.runId, () =>
    runResumeTransitionLocked(params, emit),
  );
  return { run: result.run };
}

export interface RunResumeAcknowledgement {
  run: Run;
  previousGeneration: number;
  generation: number;
  stepName: string;
  /**
   * Where the run ended up. An ordinary resume re-enters its monitor or
   * ci-watch loop; a gate-park restore keeps the status the park preserved, so
   * this is the run's own gate status rather than one of those two.
   */
  status: RunStatus;
  acknowledgedAt: string;
  /**
   * Set only by the gate-park branch: the run was never `paused` and nothing
   * was re-driven, so the generation is unchanged by design. Callers that check
   * an ordinary resume advanced the generation must not apply that rule here.
   */
  gateParkHold?: true;
  /**
   * Set when the gate loop had already exited and restore had to re-present the
   * gate. The generation DOES advance here, unlike `gateParkHold`: there was no
   * live loop left to fence out, and the replay has to take ownership.
   */
  gateParkReplayed?: true;
}

export interface RunResumeTransitionOptions {
  /** Release restore already delivered an exact continuation prompt. */
  suppressMonitorNudge?: boolean;
  /** Machine workflow holds the coordinator and owns the active park record. */
  machineParkingRestore?: boolean;
}

export interface RunResumeTransitionDependencies {
  prepareIdleDevServers?(slotId: string, runId: string): Promise<void>;
  resumeBlockedDecision?(runId: string, decisionId: string, emit: Emit): Promise<void>;
  nudgeMonitor(run: Run, emit: Emit): Promise<void>;
  redrive(runId: string, expectedGeneration: number): Promise<RunEngineStepStartAcknowledgement>;
  /** Re-present a gate whose engine loop exited before the park was restored. */
  replayGate(runId: string, stepName: string): Promise<void>;
  /** Whether a blocked run's worker finished after the block (see replay-step). */
  blockedRunResumableSignal?(run: Run): Promise<BlockedRunResumeCheck>;
  /** Replay the monitor; returns the run as the replay left it. */
  replayMonitor?(runId: string): Promise<Run>;
}

/**
 * Who a gate replay is attributed to. `operator`, not `auto-recovery`: a
 * machine restore is an operator action, and recording it as auto-recovery
 * would charge the replay against the automatic attempt budget and misreport
 * its provenance in the recovery audit.
 */
export const GATE_PARK_REPLAY_TRIGGER = 'operator' as const;

const DEFAULT_RUN_RESUME_DEPS: RunResumeTransitionDependencies = {
  prepareIdleDevServers: async (slotId, runId) => {
    const { ensureWorkerContinuationReady } = await import('../../runners/continuation-ready.js');
    await ensureWorkerContinuationReady(slotId, runId);
  },
  nudgeMonitor: nudgeResumedMonitor,
  redrive: startRunWithStepAcknowledgement,
  replayGate: async (runId, stepName) => {
    // replay-step imports the orchestrator, so keep this lazy.
    const { runReplayStep } = await import('./replay-step.js');
    await runReplayStep({ runId, stepName, triggeredBy: GATE_PARK_REPLAY_TRIGGER }, () => {});
  },
  blockedRunResumableSignal: async (run) => {
    const { blockedRunResumableSignal } = await import('./replay-step.js');
    return blockedRunResumableSignal(run);
  },
  replayMonitor: async (runId) => {
    const { runReplayStep } = await import('./replay-step.js');
    return (await runReplayStep({ runId, stepName: 'monitor', triggeredBy: 'operator' }, () => {}))
      .run;
  },
};

export async function runResumeTransitionLocked(
  params: RunResumeParams,
  emit: Emit,
  options: RunResumeTransitionOptions = {},
  deps: RunResumeTransitionDependencies = DEFAULT_RUN_RESUME_DEPS,
): Promise<RunResumeAcknowledgement> {
  const existing = getRun(params.runId);
  if (!existing) throw new Error(`Run not found: ${params.runId}`);

  // The restore re-binds the slot BEFORE it reaches this transition, and
  // `isSlotFreedByPark` keys on that rebind — so a resume that still reads the
  // slot as freed means the rebind never landed. Resuming there would drive the
  // run against a slot it does not hold, so it fails closed rather than
  // trusting the caller's ordering. (`slotFreedAt` itself survives until the
  // whole restore completes; it is the obligation, not the occupancy.)
  if (isSlotFreedByPark(existing)) {
    throw new Error(
      `Run ${params.runId} is gate-parked with its slot still freed ` +
        `(${MachineParkEligibilityCodes.freedSlotRestoreRequired}); ` +
        'the restore must re-bind the slot before the run can resume',
    );
  }
  if (existing.slotId) {
    await deps.prepareIdleDevServers?.(existing.slotId, existing.id);
  }
  // The counterpart to `isGateParkPause` on the pause side, and it has to
  // exist: that branch deliberately never moved the run to `paused` and never
  // aborted an engine loop, so none of the machinery below applies. The run is
  // still sitting at its publication gate with a pending decision; what the
  // park took away was its worker, and `restoreOne` has already reloaded that
  // by the time this runs. So there is nothing to re-drive — settling the
  // record here is what lifts the fence and makes the gate answerable again.
  //
  // Bumping the generation would be actively wrong: the gate's engine loop was
  // never cancelled, and a bump makes live loops bail.
  const gateParkPlan = options.machineParkingRestore ? gateParkRestorePlan(existing) : null;
  if (gateParkPlan?.kind === 'hold') {
    console.log(
      `[run] gate-park restore for run ${params.runId.slice(0, 8)} (status ${existing.status} preserved)`,
    );
    // The gate the operator is about to answer must not re-park the run on the
    // way out. A wait boundary with no explicit choice inherits the run's stored
    // one, and the stored one is the `free-slot` that parked it — so answering
    // the restored gate would immediately hand the slot away again, before the
    // operator saw any of the outcome. Suppressed for exactly this generation,
    // the one the hold preserved; choosing `free-slot` again is still available,
    // it just has to be chosen rather than inherited.
    suppressInheritedGateChoice(params.runId, existing, existing.engineState?.generation ?? 0);
    const held = getRun(params.runId)!;
    emit(Events.RUN_UPDATED, { run: held });
    return gateParkResumeAcknowledgement(held, () => new Date().toISOString())!;
  }
  if (gateParkPlan?.kind === 'replay') {
    // Resolution raced the park: the ready-gate fence threw, the gate step was
    // marked done and the rest skipped, and the loop exited. Re-presenting the
    // gate is the only way this run becomes answerable again — without it the
    // record is admitted by the preview and then stranded here.
    const previousGeneration = existing.engineState?.generation ?? 0;
    console.log(
      `[run] gate-park restore replaying '${gateParkPlan.stepName}' for run ${params.runId.slice(0, 8)} (its gate loop had exited)`,
    );
    await deps.replayGate(params.runId, gateParkPlan.stepName);
    const replayed = getRun(params.runId)!;
    const generation = replayed.engineState?.generation ?? previousGeneration;
    // Bound to the generation the replay took ownership at, so it cannot
    // outlive the gate it was set for: the replay is fire-and-forget, and a
    // bare flag would swallow the operator's choice at some unrelated later
    // wait if this gate never reached a boundary at all.
    suppressInheritedGateChoice(params.runId, replayed, generation);
    if (generation <= previousGeneration) {
      throw new Error(
        `Run ${params.runId} gate replay did not take ownership (generation ${generation})`,
      );
    }
    emit(Events.RUN_UPDATED, { run: replayed });
    return {
      run: replayed,
      previousGeneration,
      generation,
      stepName: gateParkPlan.stepName,
      status: replayed.status,
      acknowledgedAt: new Date().toISOString(),
      gateParkReplayed: true,
    };
  }
  if (existing.status !== 'paused') {
    const { NATIVE_WORKER_RESUME_ACTION, runRecoveryHints } = await import('@farmslot/protocol');
    const recovery =
      existing.status === 'blocked' && existing.transport === 'native'
        ? existing.decisions.filter(
            (decision) =>
              !decision.resolvedAt &&
              decision.type === 'monitor_interactive_handoff' &&
              decision.actions.some((action) => action.id === NATIVE_WORKER_RESUME_ACTION),
          )
        : [];
    if (recovery.length === 1) {
      const previousGeneration = existing.engineState?.generation ?? 0;
      try {
        if (params.confirmStopped === true) {
          const { confirmNativeWorkerStopped } =
            await import('../../runners/native/worker-control.js');
          await confirmNativeWorkerStopped(existing.id);
        }
        if (deps.resumeBlockedDecision)
          await deps.resumeBlockedDecision(existing.id, recovery[0].id, emit);
        else {
          const { resolveRunDecision } = await import('../run.js');
          await resolveRunDecision(
            {
              runId: existing.id,
              decisionId: recovery[0].id,
              actionId: NATIVE_WORKER_RESUME_ACTION,
            },
            emit,
          );
        }
      } catch (error) {
        throw new Error(
          `${(error as Error).message}. ${runRecoveryHints(getRun(existing.id)!).join(' ')}`,
          { cause: error },
        );
      }
      const current = getRun(existing.id)!;
      const generation = current.engineState?.generation ?? 0;
      return {
        run: current,
        previousGeneration,
        generation,
        stepName: 'monitor',
        status: current.status,
        acknowledgedAt: new Date().toISOString(),
      };
    }
    // A worker that marked blocked and then finished (a later attempt, or the
    // same one without `./mark start`) left a signal the run never read:
    // replay the monitor on it, through the normal artifact checks.
    const check =
      existing.status === 'blocked' && deps.blockedRunResumableSignal
        ? await deps.blockedRunResumableSignal(existing)
        : null;
    if (check?.signal && (check.stepName === 'review' || deps.replayMonitor)) {
      const previousGeneration = existing.engineState?.generation ?? 0;
      console.log(
        `[run] resume of blocked run ${params.runId.slice(0, 8)}: worker attempt ${check.signal.attemptId} reported ${check.signal.status} after the block; replaying ${check.stepName ?? 'monitor'}`,
      );
      let replayed: Run;
      if (check.stepName === 'review') {
        await deps.replayGate(existing.id, 'review');
        replayed = getRun(existing.id)!;
      } else {
        replayed = await deps.replayMonitor!(existing.id);
      }
      emit(Events.RUN_UPDATED, { run: replayed });
      return {
        run: replayed,
        previousGeneration,
        generation: replayed.engineState?.generation ?? previousGeneration,
        // The replay can start earlier than the monitor (an eval run reinstalls
        // its harness at prepare): report the step it actually starts at.
        stepName:
          replayed.steps.find((step) => step.status === 'running' || step.status === 'pending')
            ?.name ?? 'monitor',
        status: replayed.status,
        acknowledgedAt: new Date().toISOString(),
      };
    }
    // Name what SIGNAL.json said, so an unreachable slot or a rejected artifact
    // is not mistaken for a worker that never finished.
    const signalNote = check ? ` Worker signal: ${check.probe.code}: ${check.probe.message}.` : '';
    throw new Error(
      `Run ${params.runId} is not paused (status=${existing.status}).${signalNote} ${runRecoveryHints(existing).join(' ')}`.trim(),
    );
  }
  if (!options.machineParkingRestore) assertNotMachineParkManaged(existing);

  // Find the step that was running when paused
  const currentStep = existing.steps.find((s) => s.status === 'running');

  if (!currentStep) {
    throw new Error(`Run ${params.runId} has no running step to resume`);
  }
  if (currentStep.name !== 'monitor' && currentStep.name !== 'ci-watch') {
    throw new Error(`Run ${params.runId} cannot resume non-idempotent step: ${currentStep.name}`);
  }
  if (
    currentStep.name === 'monitor' &&
    currentStep.outputs?.awaitingOperator === true &&
    currentStep.outputs?.reason === 'interactive-completion-operator-owned'
  ) {
    throw new Error(
      `Run ${params.runId} is waiting for an interactive completion action, not Resume`,
    );
  }
  if (currentStep.name === 'monitor' && !options.suppressMonitorNudge) {
    if (params.confirmStopped === true) {
      if (existing.transport !== 'native')
        throw new Error('Stop confirmation requires a native worker');
      const { confirmNativeWorkerStopped } = await import('../../runners/native/worker-control.js');
      await confirmNativeWorkerStopped(existing.id);
    }
    await deps.nudgeMonitor(existing, emit);
  }

  const status = currentStep.name === 'ci-watch' ? 'ci-watching' : 'monitoring';
  updateRun(params.runId, { status });
  // Take ownership from any stale pre-pause loop still unwinding (e.g. a
  // push-verification wait that saw the abort after this resume): the bumped
  // generation makes the old loop bail instead of racing the new one.
  const previousGeneration = existing.engineState?.generation ?? 0;
  const generation = bumpRunGeneration(params.runId);
  let proof: RunEngineStepStartAcknowledgement;
  try {
    proof = await deps.redrive(params.runId, generation);
  } catch (error) {
    updateRun(params.runId, { status: 'paused' });
    throw error;
  }
  if (
    proof.runId !== params.runId ||
    proof.generation !== generation ||
    proof.stepName !== currentStep.name ||
    proof.status !== status
  ) {
    updateRun(params.runId, { status: 'paused' });
    throw new Error(
      `Run ${params.runId} resume acknowledgement did not match generation ${generation}/${currentStep.name}`,
    );
  }

  const run = getRun(params.runId)!;
  emit(Events.RUN_UPDATED, { run });
  console.log(`[run] resumed run ${params.runId.slice(0, 8)}`);
  return {
    run,
    previousGeneration,
    generation,
    stepName: currentStep.name,
    status,
    acknowledgedAt: proof.acknowledgedAt,
  };
}

async function nudgeResumedMonitor(existing: Run, emit: Emit): Promise<void> {
  if (!existing.slotId) return;
  if (existing.transport === 'native') {
    const { resumeNativeWorker } = await import('../../runners/native/worker-recovery.js');
    await resumeNativeWorker(existing.id);
    return;
  }
  const runner = normalizeRunner(existing.metrics.runner);
  const nudge = runnerContinueCommand(runner);
  if (!nudge) return;
  const retainedSession = resolveRunRetainedSessionBinding(
    existing,
    selectAgentContext(existing, { role: 'primary' }),
  );
  if (!retainedSession.binding)
    throw new Error(
      `Run ${existing.id} has no verified worker session binding; restore its bound worker before resuming`,
    );
  try {
    const { loadSlotVars } = await import('../../core/config.js');
    const vars = await loadSlotVars(existing.slotId);
    // Input remains bound to the run's saved worker, including an already live process.
    const target = await resolveTmuxSession(existing.slotId, vars);
    const { stdout } = await execOnSlot(
      vars,
      tmuxShellSnippet(`capture-pane -t ${shellQuote(target)} -p -S '-5'`),
    );
    const clean = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/[^\x20-\x7E\n❯⏵⏸]/g, '');
    const lines = clean
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (isRunnerPaneRetired(runner) || runnerPaneLooksIdle(lines, runner)) {
      const sent = await sendRunnerInstructionSafely(
        vars,
        target,
        runner,
        nudge,
        'run-resume',
        undefined,
        {
          recovery: { runId: existing.id, emit },
          ...retainedSessionSendOption(retainedSession),
        },
      );
      console.log(
        `[run] worker idle at prompt — ${sent ? 'submitted' : 'failed to submit'} resume instruction`,
      );
    } else {
      console.log(`[run] worker still active — no nudge needed`);
    }
  } catch (error) {
    console.warn(`[run] resume nudge check failed: ${(error as Error).message}`);
  }
}

/**
 * The acknowledgement a gate-park restore produces, or null when this is an
 * ordinary resume that must go through the paused/monitor path.
 *
 * Pure and exported so the machine-parking test double resumes through the SAME
 * decision the production transition uses. A double that re-implements this is
 * how the resume side and the restore side drifted apart unnoticed: restore was
 * admitted for a gate park while resume still demanded `paused`.
 */
/**
 * How a gate park has to be brought back, or null when this is an ordinary
 * resume that must go through the paused/monitor path.
 *
 * Two shapes, because the park's own gate loop may or may not have survived:
 *
 *   - `hold` — the gate step is still `running`, so the loop is still awaiting
 *     the operator. Nothing needs re-driving and the generation must NOT move:
 *     it is a fencing token, and bumping it makes that live loop bail.
 *   - `replay` — resolution raced the park. The ready-gate fence threw, which
 *     marked the gate step `done` and the rest `skipped`, and the loop exited.
 *     Re-arming the step is not enough on its own: nothing would be driving it,
 *     so the run would sit blocked on a running step forever. The gate has to be
 *     replayed, which is also why an advancing generation is correct HERE — there
 *     is no live loop left to fence out.
 */
export type GateParkRestorePlan =
  | { kind: 'hold'; stepName: string }
  | { kind: 'replay'; stepName: string };

export function gateParkRestorePlan(run: Run): GateParkRestorePlan | null {
  if (!isGateParkPause(run)) return null;
  const running = run.steps.find((step) => step.status === 'running');
  if (running) return { kind: 'hold', stepName: running.name };
  // Non-human-gate operator waits (`needs-decision` / `blocked`) can sit with no
  // running step (e.g. a failed review held for decision). Nothing needs
  // re-driving: restoring the slot + workspace + worker makes the pending
  // decision answerable again without advancing generation.
  if (
    run.park?.prePauseCurrentStep?.name !== 'human-gate' &&
    (run.park?.prePauseStatus === 'needs-decision' || run.park?.prePauseStatus === 'blocked')
  ) {
    return { kind: 'hold', stepName: run.park.prePauseCurrentStep?.name ?? '' };
  }
  // No running step: the park's record still names the step the run was held
  // on, and that is what has to come back.
  const parkedStep = run.park?.prePauseCurrentStep?.name;
  const recorded = parkedStep ? run.steps.find((step) => step.name === parkedStep) : undefined;
  if (!recorded || (recorded.status !== 'done' && recorded.status !== 'skipped')) {
    throw new Error(
      `Run ${run.id} has no running step and no settled '${parkedStep ?? 'unknown'}' step to restore its gate park onto`,
    );
  }
  return { kind: 'replay', stepName: recorded.name };
}

export function gateParkResumeAcknowledgement(
  run: Run,
  now: () => string,
): RunResumeAcknowledgement | null {
  const plan = gateParkRestorePlan(run);
  if (!plan || plan.kind !== 'hold') return null;
  // Unchanged by design: nothing was re-driven, and the gate's engine loop was
  // never cancelled, so a bump would only make a live loop bail.
  const generation = run.engineState?.generation ?? 0;
  return {
    run,
    previousGeneration: generation,
    generation,
    stepName: plan.stepName,
    status: run.status,
    acknowledgedAt: now(),
    gateParkHold: true,
  };
}

/**
 * Stop a restored gate from inheriting the `free-slot` choice that parked the
 * run, for exactly one wait boundary.
 *
 * Bound to the generation the restore settled at so it cannot outlive the gate
 * it was set for: a bare flag would sit on the run and silently swallow the
 * operator's choice at some unrelated later wait if this gate never reached a
 * boundary at all.
 */
function suppressInheritedGateChoice(runId: string, run: Run, generation: number): void {
  const autoFreeSlot =
    run.resourcePosture?.gateChoice === 'free-slot' ||
    run.waitPolicy === 'free-slot' ||
    run.resourcePosture?.posture === 'parked';
  if (!autoFreeSlot) return;
  const basePosture = run.resourcePosture ?? {
    posture: 'operator-wait' as const,
    policySource: 'framework-default' as const,
    capabilities: [],
    workerRetained: true,
    updatedAt: new Date().toISOString(),
  };
  updateRun(runId, {
    resourcePosture: {
      ...basePosture,
      gateChoiceSuppressedForGeneration: generation,
    },
  });
}

/**
 * A park whose record declares it frees the slot, taken at an operator wait
 * boundary (publication gate, `needs-decision`, or `blocked` hold). The record
 * is written before this runs, so the intent is already durable.
 */
function isGateParkPause(run: Run): boolean {
  return (
    run.park?.mode === 'release' &&
    run.park.slotDisposition === 'freed' &&
    (run.park.prePauseCurrentStep?.name === 'human-gate' ||
      run.park.prePauseStatus === 'needs-decision' ||
      run.park.prePauseStatus === 'blocked')
  );
}

function assertNotMachineParkManaged(run: Run): void {
  if (run.park && run.park.phase !== 'restored' && run.park.phase !== 'cancelled') {
    throw new Error(
      `Run ${run.id} is managed by machine pause phase '${run.park.phase}'; use machine restore or cancel`,
    );
  }
}
