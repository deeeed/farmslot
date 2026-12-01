// run-engine.ts — Workflow state machine for Runs
// Drives a Run through its lifecycle steps, calling existing gateway methods.

import {
  Events,
  type EvidenceManifestEntry,
  type FlowType,
  humanGateEnabled,
  isCompletionPrerequisiteFailure,
  isGateParkInFlightOrFreed,
  isTerminalRunStatus,
  PipelineSteps,
  pipelineStepsForRun,
  type Run,
  type RunDecisionPayload,
  runDispatchQueueWaitMs,
  type RunStatus,
  type RunStep,
  type SlotReleaseParams,
} from '@farmslot/protocol';

import {
  dispatchPromptHandoffProven,
  reconcileRunAgentRuntime,
} from '../agents/runtime-recovery.js';
import { markBacklogRunObserved } from '../backlog/store.js';
import { withoutCleanupSignal } from '../core/cleanup-scope.js';
import {
  getProjectField,
  getProjectFieldRaw,
  loadProjectVars,
  loadSlotVars,
} from '../core/config.js';
import { execOnSlot, isLocal } from '../core/exec.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { expandHook, expandTemplate } from '../core/hooks.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  readSlotField,
  resetSlot,
  resetSlotIf,
  SLOT_PHASE_RELEASING,
  slotReleasingFenceFields,
  updateSlotStatusIf,
} from '../core/state.js';
import { completedRunOutcome } from '../evals/blocked-first-output.js';
import {
  isNodeConnected,
  waitForNode,
  withNodeReconnectWait,
  withoutNodeReconnectWait,
} from '../fleet/node-rpc.js';
import { loadFleetStatus, setPrHealthOverlay } from '../fleet/state.js';
import { failedRunSlotCleanup, isSlotClaimRefusedError } from '../methods/dispatch/slot-scoring.js';
import {
  clearStalePrepareProcess,
  prepareIdentityPath,
  reapSlotPrepareScope,
} from '../methods/slot.js';
import type { PrepareCommandError } from '../methods/slot/shared.js';
import {
  findUncertainReviewerOperation,
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isReviewerCapacityError,
} from '../review/terminal-result.js';
import {
  executeReviewWorkspaceStep,
  reconcileReviewWorkspaceCleanup,
  reconcileReviewWorkspaceStartup,
  teardownReviewWorkspace,
} from '../review-workspaces/pipeline.js';
import { PublishPackageRefusedError } from '../run-completion/publish-package-refused.js';
import {
  announcePendingResultDecision,
  holdRunForResultDecision,
  ResultDecisionHoldError,
  runDeliveredResult,
  sendBackStaleReceiptOnce,
  staleReceiptSendBackDue,
} from '../run-completion/result-decision.js';
import {
  reserveRunArtifactMetadata,
  retainedRunArtifactManifest,
} from '../run-completion/retained-artifacts.js';
import { retainFailedStepLogs } from '../run-lifecycle/failed-step-log.js';
import { STEP_TO_STATUS } from '../run-lifecycle/step-status.js';
import {
  routeTerminalRunTransition,
  type TerminalTransitionCollaborators,
  type TerminalTransitionRequest,
} from '../run-lifecycle/terminal-transition.js';
import type { RunTransitionResult } from '../run-lifecycle/transition-router.js';
import { captureSessionAtEnd } from '../run-traces/session-capture.js';
import { clearSettledWorkerError } from '../runners/native/worker-control.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';
import { readRunProgress, runDecisionWaitingStatus } from '../runners/run-progress.js';
import {
  createRun,
  getRun,
  listRuns,
  quarantineLeakedRun,
  updateRun,
  updateRunStep,
} from '../runs/store.js';
import { withRunSessionUsageContext } from '../runtime/run-session-usage-context.js';
import { captureRunSourceOwnerFence } from '../sources/run-fence.js';
import { SourceAdmissionRefusal, SourcePlanRestart, withRunSources } from '../sources/runtime.js';
import { isNoCodeTerminalDisposition, releasedNoChangeChecks } from '../tasks/worker-signals.js';
import { DeterministicGateBlockedError } from '../tasks/worker-terminal-contract.js';
import { schedulerTick } from '../work-graph/store.js';

import { retainedMaintenanceStepOutputs } from './branch-maintenance.js';
import { buildCIWatchChainedRunParams } from './ci-watch-chain.js';
import { executeCIWatchStep } from './ci-watch-step.js';
import { latestResolvedHumanGateDecision, requiresCollisionPrecheck } from './decision-replay.js';
import { DeferredSlotReleases } from './deferred-slot-release.js';
import { executeDispatchStep, executePrepareStep } from './dispatch-lifecycle-steps.js';
import {
  buildDispatchPreviewParamsForRun,
  determineSelectionMethodForRun,
  resolveCIWatchTerminalPatch,
  resolveRunDispatchRunnerModel,
} from './dispatch-policy.js';
import {
  createEngineDecision,
  handleCollisionDecision,
  hasEngineDecisionWaiter,
  RedirectedError,
  setEngineDecisionRuntime,
} from './engine-decisions.js';
import { BlockedRunError, RETAINED_SESSION_HANDOFF_HOLD } from './errors.js';
import { executeEvalHarnessLifecycle } from './eval-harness-lifecycle.js';
import { normalizeEvalReplayForTaskWrite } from './eval-replay-normalization.js';
import { executeFinalizeStep } from './finalize-step.js';
import { executeFindSlotStep } from './find-slot-step.js';
import { teardownGateHeldAgentsIfNeeded } from './gate-held-lifecycle.js';
import {
  buildNoChangeGateInputs,
  hasValidPrNumber,
  noChangeDispositionLabel,
  noChangeRejectionMessage,
} from './gate-policy.js';
import {
  executeCompleteStep,
  executeHumanGateStep,
  executeMonitorStep,
  executeReviewStep,
} from './post-dispatch-steps.js';
import { loadProjectVarsOrNull } from './project-vars.js';
import {
  assertPublicationFinalization,
  shouldResumePublicationGate,
} from './publication-finalization.js';
import { setPublishPackageRefreshBroadcast } from './publish-package-refresh.js';
import {
  executePublishGateReviewPlan,
  executeReadyGate,
  readPreparedPackage,
} from './ready-gate.js';
import {
  isTerminalReviewArtifactError,
  publicationReviewRecoveryNeedsReplay,
  recoverInflightPublicationReviews,
} from './recover-inflight-reviews.js';
import {
  hasRecoverablePublicationReviewer,
  isPublicationReviewRecoveryHeld,
  markTerminalReviewArtifactOperatorRequired,
  recoverActiveRuns as recoverActiveRunsImpl,
  type RunRecoveryCollaborators,
  startOrphanReconciler as startOrphanReconcilerImpl,
} from './recovery.js';
import { copyWorkerArtifacts, readReviewArtifacts } from './review-artifacts.js';
import { executeReviewGate, setReviewGateBroadcast } from './review-gate.js';
import { runSupersededSince } from './run-generation.js';
import { refreshRunLinks } from './run-links.js';
import { rearmInteractiveHandoffAutoRecovery } from './run-monitor.js';
import { getDiffStat, readTaskArtifactText, readWorkerReport } from './task-artifacts.js';
import { executeGradeStep, executeWriteTaskStep } from './task-steps.js';
import {
  beginTerminalTeardown,
  endTerminalTeardown,
  isTerminalTeardownInFlight,
} from './terminal-teardown-registry.js';
import { agentsWithoutExitEvidence } from './worker-exit-evidence.js';
import { holdRunOnWorkerLeftRunningCard } from './worker-left-running.js';
type BroadcastFn = (event: string, payload: unknown) => void;
let broadcastFn: BroadcastFn = () => {};
let settledBroadcastFn: BroadcastFn = () => {};
function interactiveLightweightSkipOutputs(step: string): StepIO {
  return {
    inputs: { enabled: false, policy: 'interactive-lightweight', step },
    outputs: {
      skipped: true,
      reason: 'interactive-lightweight-policy',
      source: 'operator-policy',
    },
  };
}
/**
 * Thrown by MONITOR (or any future step) when a worker self-signals a terminal status
 * (`blocked` / `failed`) without the step itself failing. Carries the step's I/O so the
 * outer catch can mark the step `done` (it actually completed) and the run terminal in a
 * single typed branch — keeping all "step succeeded but run is over" routing exception-driven
 * instead of relying on the post-step status sniff in startRun (which remains as a
 * defensive backstop only).
 */
class MonitorTerminalError extends Error {
  readonly status: 'failed' | 'blocked';
  readonly outcome: 'partial' | 'failure';
  readonly stepInputs: Record<string, unknown>;
  readonly stepOutputs: Record<string, unknown>;
  constructor(opts: {
    status: 'failed' | 'blocked';
    outcome: 'partial' | 'failure';
    reason: string;
    stepInputs: Record<string, unknown>;
    stepOutputs: Record<string, unknown>;
  }) {
    super(opts.reason);
    this.name = 'MonitorTerminalError';
    this.status = opts.status;
    this.outcome = opts.outcome;
    this.stepInputs = opts.stepInputs;
    this.stepOutputs = opts.stepOutputs;
  }
}
const S = PipelineSteps;

/**
 * A terminal run may reset only a slot it OWNS — and even then a pending
 * foreign handoff reservation survives (the incoming nudge's delivery is
 * mid-flight; see failedRunSlotCleanup). A run that merely held a
 * reservation clears just that reservation — the prior owner's worker is
 * still running and must not be marked ready — and a run named nowhere on
 * the slot touches nothing.
 *
 * Classification and the matching write happen in ONE serialized transition:
 * a per-plan CAS cascade let a rival write shift the plan between attempts
 * and strand the slot. The full-reset branch first fences the slot as
 * `releasing` (every claim path refuses it), runs the caller's destructive
 * process/agent teardown behind that fence — never on an unfenced slot a
 * rival could claim or reserve mid-kill — then applies the final reset
 * guarded on the fence epoch, mirroring slotRelease. A slot already
 * mid-release is left to the release that owns the teardown.
 */
export async function cleanupSlotAfterRunFailure(
  slotId: string,
  runId: string,
  reason: string,
  destructiveCleanup?: () => Promise<void>,
  // Injected only so the escalated branch is reachable from a test without
  // mocking a module; production always takes the lazy import below.
  teardownWorker?: (slotId: string) => Promise<void>,
  options: { preserveRetainedWorker?: boolean } = {},
): Promise<void> {
  const failed = getRun(runId);
  if (failed?.status === 'failed') {
    const { ownsRunSlotCleanup, readSlotRow } = await import('../core/index.js');
    if (ownsRunSlotCleanup(await readSlotRow(slotId), runId)) {
      // Resetting the row alone loses the cleanup authority while detached
      // workers, dev servers and devices remain alive on the slot.
      const { releaseCompletedRunSlot } = await import('../methods/run/lifecycle-control.js');
      await releaseCompletedRunSlot(failed);
      return;
    }
  }
  const { slotOwnershipReleaseFields, transitionSlotStatus } = await import('../core/index.js');
  // Object holder rather than a `let`: assignments inside the decide closure
  // are invisible to control-flow narrowing on a plain local.
  const planRef: {
    value: ReturnType<typeof failedRunSlotCleanup> | 'already-releasing';
    escalated: boolean;
  } = { value: 'none', escalated: false };
  const transition = await transitionSlotStatus(slotId, (slot) => {
    if (slot.phase === SLOT_PHASE_RELEASING) {
      planRef.value = 'already-releasing';
      return null;
    }
    const plan = failedRunSlotCleanup(slot, runId, getRun, options);
    planRef.value = plan;
    // Escalated: this run merely held the reservation and the recorded owner
    // is dead — the reset also owns physical worker teardown (below).
    planRef.escalated = plan === 'reset' && slot.current_run_id !== runId;
    switch (plan) {
      case 'reset':
        return { fields: slotReleasingFenceFields() };
      case 'release-keep-handoff':
        return { fields: slotOwnershipReleaseFields(), endsOwnership: true };
      case 'clear-reservation':
        return { fields: { handoff_run_id: null } };
      default:
        return null;
    }
  });
  if (planRef.value === 'reset' && transition.applied) {
    if (planRef.escalated) {
      // The dead owner's worker may still be writing in the worktree (fresh
      // reuse escalates here precisely when its kill threw mid-teardown), so
      // it must be dead before the slot is published ready — otherwise the
      // next PREPARE races a live worker in the same checkout. A failed kill
      // leaves the releasing fence up: non-dispatchable and visible to the
      // operator, instead of a dispatchable row hiding a live worker.
      try {
        const kill =
          teardownWorker ?? (await import('../methods/dispatch/nudge.js')).teardownWorkerOnSlot;
        await kill(slotId);
      } catch (err) {
        // The fence deliberately stays up and the slot is NOT published ready —
        // a dispatchable row hiding a live worker is the worse outcome. What
        // changed is that this is no longer only logged: returning quietly
        // reported a clean teardown for a slot left fenced with a worker that
        // may still be writing, so the transition recorded success for it.
        const detail = (err as Error).message.slice(0, 200);
        console.warn(
          `[run-engine] worker kill failed for ${slotId} after ${reason}; leaving the releasing fence up: ${detail}`,
        );
        throw new Error(
          `worker kill failed for ${slotId} after ${reason}; slot left fenced as releasing: ${detail}`,
        );
      }
    }
    let destructiveFailure: Error | undefined;
    if (destructiveCleanup) {
      try {
        await destructiveCleanup();
      } catch (err) {
        // The fence must not strand the slot in `releasing`, so the reset below
        // still runs. What changed is that the failure is no longer only
        // logged: it is rethrown after the reset, so the terminal transition
        // records an advisory failure instead of reporting a clean teardown for
        // a slot whose processes may still be alive.
        destructiveFailure = err as Error;
      }
    }
    await resetSlotIf(
      slotId,
      (slot) => (Number(slot.slot_epoch) || 0) === (transition.epoch ?? -1),
    );
    if (destructiveFailure) {
      console.warn(
        `[run-engine] destructive cleanup for ${slotId} after ${reason}: ${destructiveFailure.message.slice(0, 200)}`,
      );
      throw new Error(
        `destructive cleanup for ${slotId} after ${reason} failed: ${destructiveFailure.message.slice(0, 200)}`,
      );
    }
    console.log(`[run-engine] slot ${slotId} reset to ready/idle after ${reason}`);
    return;
  }
  if (planRef.value === 'release-keep-handoff' && transition.applied) {
    console.log(
      `[run-engine] slot ${slotId} ownership released after ${reason}; pending handoff reservation preserved`,
    );
    return;
  }
  if (planRef.value === 'clear-reservation' && transition.applied) {
    console.log(`[run-engine] cleared handoff reservation on ${slotId} after ${reason}`);
    return;
  }
  console.log(
    `[run-engine] slot ${slotId} cleanup after ${reason}: ${planRef.value === 'already-releasing' ? 'in-flight release owns the teardown' : 'not owned by terminal run'}; left untouched`,
  );
}

// Active monitor abort controllers — keyed by runId
const activeMonitors = new Map<string, AbortController>();
// ADR-027 Phase 2: runtime flags + replay generation counter persist on Run.engineState
// so warm-recovery hints and stale-loop guards survive gateway restart.
export function setRunFlags(
  runId: string,
  flags: {
    skipPrepare?: true;
    warmRecovery?: true;
    nudgeReuse?: true;
    freshReuse?: true;
    /** Opt-in integrate-main during review-pr prepare (merge commit, soft-fail). */
    mergeMain?: true;
    /** CI-watch chain: attempt warm worker handoff at DISPATCH. */
    warmSessionReuse?: true;
  },
): void {
  const run = getRun(runId);
  if (!run) return;
  const currentFlags = run.engineState?.flags ?? {};
  updateRun(runId, {
    engineState: { ...(run.engineState ?? {}), flags: { ...currentFlags, ...flags } },
  });
}
function getRunFlags(runId: string):
  | {
      skipPrepare?: true;
      warmRecovery?: true;
      nudgeReuse?: true;
      freshReuse?: true;
      mergeMain?: true;
      warmSessionReuse?: true;
    }
  | undefined {
  const flags = getRun(runId)?.engineState?.flags;
  if (!flags) return undefined;
  return {
    ...(flags.skipPrepare ? { skipPrepare: true as const } : {}),
    ...(flags.warmRecovery ? { warmRecovery: true as const } : {}),
    ...(flags.nudgeReuse ? { nudgeReuse: true as const } : {}),
    ...(flags.freshReuse ? { freshReuse: true as const } : {}),
    ...(flags.mergeMain ? { mergeMain: true as const } : {}),
    ...(flags.warmSessionReuse ? { warmSessionReuse: true as const } : {}),
  };
}
// Partial I/O stash — steps store their partial inputs/outputs before throwing,
// so the catch block in startRun() can persist them on failure.
const stepPartialIO = new Map<string, StepIO>();
/**
 * Slot releases a terminal step asked the engine to run AFTER the run publishes.
 *
 * Bound to the producing generation: a retiring loop cannot replace or consume
 * its successor's release. A gateway that dies between the
 * terminal publish and the release leaves a `busy`/`held` slot with no active
 * run, which `reconcileOrphanedSlots` already reclaims.
 */
const pendingTerminalSlotRelease = new DeferredSlotReleases(
  (runId, generation) => Boolean(getRun(runId)) && getRunGeneration(runId) === generation,
);

function deferTerminalSlotRelease(
  runId: string,
  generation: number,
  params: SlotReleaseParams,
): void {
  pendingTerminalSlotRelease.defer(runId, generation, params);
}

function takePendingTerminalSlotRelease(
  runId: string,
  generation: number,
): SlotReleaseParams | undefined {
  return pendingTerminalSlotRelease.take(runId, generation);
}

/**
 * Report the advisory effects a terminal transition could not complete.
 *
 * It does NOT write `backlogReconcilePending` any more: `terminalPlan` writes
 * that marker write-ahead, inside the same mutation as the terminal status, the
 * way cancel always has (ADR-053 parity). Writing it here as well was both
 * redundant and too late — a crash between the publish and the settle never
 * reached this line, which is the exact case the marker exists for.
 * `markBacklogRunObserved` clears it only after its own durable write, so a
 * failed settle simply leaves it standing.
 */
function recordTerminalTransitionEffects(runId: string, result: RunTransitionResult | null): void {
  if (!result) return;
  const failed = result.effects.filter((effect) => effect.status === 'failed');
  if (failed.length === 0) return;
  console.warn(
    `[run-engine] terminal transition for ${runId.slice(0, 8)} applied with ${failed.length} failed effect(s): ${failed
      .map((effect) => `${effect.name} (${effect.detail ?? 'no detail'})`)
      .join('; ')}`,
  );
}

/**
 * Route a terminal transition, hold its slot against reclamation, and record
 * what its after-effects reported.
 *
 * The hold spans the whole transition, not just the slot effect: the publish
 * happens first and the backlog settle and work-graph tick run in between, so
 * the run is already terminal — and its slot already looks orphaned — well
 * before the teardown itself begins.
 */
async function routeAndRecordTerminalTransition(request: TerminalTransitionRequest): Promise<void> {
  const slotId = getRun(request.runId)?.slotId ?? null;
  if (slotId) beginTerminalTeardown(slotId);
  try {
    recordTerminalTransitionEffects(request.runId, await routeTerminalRunTransition(request));
  } finally {
    if (slotId) endTerminalTeardown(slotId);
  }
}

async function runDeferredSlotRelease(release: SlotReleaseParams): Promise<void> {
  const run = release.expectedRunId ? getRun(release.expectedRunId) : null;
  if (!run || run.slotId !== release.slotId) return;
  const { releaseCompletedRunSlot } = await import('../methods/run/lifecycle-control.js');
  await releaseCompletedRunSlot(run);
}

/** Refused completion retains its workers and slot until supported recovery. */
async function retainCompletionPrerequisiteFailure(
  runId: string,
  generation: number,
  stepName: typeof S.COMPLETE | typeof S.FINALIZE,
  error: GatewayMethodError | PublishPackageRefusedError | DeterministicGateBlockedError,
): Promise<void> {
  const current = getRun(runId);
  if (runSupersededSince(current, generation)) return;
  updateRunStep(runId, stepName, {
    status: 'failed',
    detail: error.message,
    outputs: {
      gatePrerequisiteRefusal:
        error instanceof GatewayMethodError
          ? (error.details ?? {})
          : error instanceof DeterministicGateBlockedError
            ? { readiness: { reasons: error.reasons } }
            : {},
    },
  });
  const steps = pipelineStepsForRun(current!);
  for (const next of steps.slice(steps.indexOf(stepName) + 1)) {
    updateRunStep(runId, next, { status: 'skipped' });
  }
  // A delivered result waits for a person instead of failing (ADR-065
  // Amendment 7); without one the refusal stays Amendment 6's `failed`.
  if (runDeliveredResult(getRun(runId)!)) {
    // Only a refusal the engine sends back at once holds without a card first.
    const sendBackDue = stepName === S.COMPLETE && staleReceiptSendBackDue(getRun(runId)!);
    let held: Run | null | undefined;
    try {
      held = await holdRunForResultDecision(
        runId,
        stepName === S.COMPLETE ? 'complete' : 'finalize',
        error.message,
        {
          patch: { metrics: { ...current!.metrics, outcome: 'partial' } },
          announce: !sendBackDue,
        },
      );
    } catch (holdError) {
      // Never left `completing`: an unrecorded hold falls back to Amendment 6.
      console.error(
        `[run-engine] run ${runId.slice(0, 8)} could not be held for a decision; failing it: ${(holdError as Error).message}`,
      );
    }
    if (held !== undefined) {
      // The run is held: a failed announcement never fails it.
      if (held && sendBackDue && !(await sendBackStaleReceiptOnce(held)))
        await announcePendingResultDecision(runId).catch((announceError: unknown) =>
          console.warn(
            `[run-engine] run ${runId.slice(0, 8)} held, but its decision was not announced: ${(announceError as Error).message}`,
          ),
        );
      return;
    }
  }
  const collaborators = terminalCollaborators(Events.RUN_UPDATED, null);
  await routeAndRecordTerminalTransition({
    runId,
    kind: 'fail',
    actor: 'engine',
    patch: {
      status: 'failed',
      completedAt: new Date().toISOString(),
      error: error.message,
      metrics: {
        ...current!.metrics,
        outcome: error instanceof PublishPackageRefusedError ? 'failure' : 'partial',
      },
    },
    collaborators: { ...collaborators, cleanupEvalHarness: null, cleanupWorkspace: null },
  });
}

/**
 * Slot teardown for a run going terminal by a FAILURE route that may still owe
 * the release a step recorded.
 *
 * A CI-watch step whose outcome is `blocked` defers its release and then leaves
 * the run terminal, so the engine routes it through the non-thrown backstop
 * rather than the completion tail. Taking the release only in that tail dropped
 * it: the keep-work and keep-warm handoff was lost, the ADR-054 terminal
 * reconcile that lives inside `slotRelease` never ran, and the failure cleanup
 * hard-reset the slot instead.
 *
 * Both run, in that order and independently of each other's failure, which is
 * what the step body did before the release moved out of it: the release first,
 * then the ownership-checked cleanup, which finds the slot already unowned and
 * no-ops when the release landed.
 */
export function terminalSlotCleanup(
  release: SlotReleaseParams | undefined,
  failureCleanup: (run: Run) => Promise<void>,
  runRelease: (params: SlotReleaseParams) => Promise<void> = runDeferredSlotRelease,
): (run: Run) => Promise<void> {
  if (!release) return failureCleanup;
  return async (run) => {
    const failures: string[] = [];
    try {
      await runRelease(release);
    } catch (err) {
      failures.push(`deferred release: ${(err as Error).message.slice(0, 200)}`);
    }
    try {
      await failureCleanup(run);
    } catch (err) {
      failures.push((err as Error).message.slice(0, 200));
    }
    if (failures.length > 0) throw new Error(failures.join('; '));
  };
}

/**
 * The engine's collaborators for one terminal transition (ADR-053).
 *
 * `cleanupSlot` is the only part that varies: complete releases the slot the
 * step asked for, fail and block run the ownership-checked failure cleanup, and
 * a transition that owes no teardown passes null.
 */
function terminalCollaborators(
  event: string,
  cleanupSlot: ((run: Run) => Promise<void>) | null,
): TerminalTransitionCollaborators {
  return {
    settleBacklog: (run) => markBacklogRunObserved(run),
    tickWorkGraph: (graphId) => schedulerTick({ graphId }),
    cleanupEvalHarness: (run) => cleanupEvalHarnessForTerminalRun(run),
    cleanupSlot,
    cleanupWorkspace: (run) => teardownReviewWorkspace(run.id, { preserveInvalidOutput: true }),
    emit: (run) => {
      // Not `broadcastFn`: that one also kicks off its own backlog settle and
      // scheduler tick, racing the awaited ones this transition is about to run.
      settledBroadcastFn(event, { run });
    },
  };
}
export function bumpRunGeneration(runId: string): number {
  const run = getRun(runId);
  if (!run) return 0;
  const gen = (run.engineState?.generation ?? 0) + 1;
  updateRun(runId, { engineState: { ...(run.engineState ?? {}), generation: gen } });
  return gen;
}
function getRunGeneration(runId: string): number {
  return getRun(runId)?.engineState?.generation ?? 0;
}
export function initRunEngine(broadcast: BroadcastFn, settledBroadcast?: BroadcastFn): void {
  broadcastFn = broadcast;
  // Router-owned terminal publishes go out on this one. Defaults to the same
  // broadcaster so a caller that does not distinguish them still works; the
  // production wiring passes the variant without the backlog/work-graph lane.
  settledBroadcastFn = settledBroadcast ?? broadcast;
  setEngineDecisionRuntime({ broadcast, stepToStatus: STEP_TO_STATUS });
  setPublishPackageRefreshBroadcast(broadcast);
  setReviewGateBroadcast(broadcast);
}
export function applyChainedRunEngineFlags(
  runId: string,
  flags: { skipPrepare?: true; warmSessionReuse?: true },
): void {
  if (flags.skipPrepare || flags.warmSessionReuse) {
    setRunFlags(runId, {
      ...(flags.skipPrepare ? { skipPrepare: true as const } : {}),
      ...(flags.warmSessionReuse ? { warmSessionReuse: true as const } : {}),
    });
  }
}
// ─── Start / drive a run ───
export async function cleanupEvalHarnessForTerminalRun(
  run: Run,
  runLifecycle: typeof executeEvalHarnessLifecycle = executeEvalHarnessLifecycle,
): Promise<void> {
  if (!run.slotId || !run.engineState?.evalExperiment) return;
  // Not wrapped: this runs as an ADVISORY after-effect of the terminal
  // transition, which records the failure on the transition result and logs it.
  // The terminal run state is already published and authoritative either way,
  // so a cleanup error can be reported instead of being swallowed here.
  //
  // `throwOnFailure: false` keeps a failed hook from throwing, so the RETURNED
  // status is the only place the failure appears. Reading it is what stops a
  // failed harness cleanup from being recorded as a clean one.
  const outcome = await runLifecycle(run, 'cleanup', { throwOnFailure: false });
  if (outcome.status === 'failed') {
    throw new Error(
      `eval harness cleanup failed for ${run.id.slice(0, 8)}${outcome.logPath ? ` (log: ${outcome.logPath})` : ''}`,
    );
  }
}

/**
 * Slot teardown for a failed or blocked run, as a terminal-transition effect.
 *
 * Both calls always run: the step-scoped cleanup and the safety net answer
 * different questions (stale prepare processes versus gate-held agents on a slot
 * a later step may have re-held), and letting the first one's failure skip the
 * second is how a slot gets left in `releasing`. Failures are aggregated and
 * rethrown so the router records them, rather than logged and dropped.
 */
function failedRunSlotCleanupEffect(
  reason: string,
  destructive?: (run: Run) => Promise<void>,
  extra?: { reason: string; destructive?: (run: Run) => Promise<void> },
  options: { preserveRetainedWorker?: boolean } = {},
): (run: Run) => Promise<void> {
  return async (run) => {
    if (!run.slotId) return;
    const slotId = run.slotId;
    const failures: string[] = [];
    const attempt = async (
      stage: string,
      destructiveCleanup?: (run: Run) => Promise<void>,
    ): Promise<void> => {
      try {
        await cleanupSlotAfterRunFailure(
          slotId,
          run.id,
          stage,
          destructiveCleanup ? () => destructiveCleanup(run) : undefined,
          undefined,
          options,
        );
      } catch (err) {
        failures.push(`${stage}: ${(err as Error).message.slice(0, 200)}`);
      }
    };
    await attempt(reason, destructive);
    if (extra) await attempt(extra.reason, extra.destructive);
    if (failures.length > 0) throw new Error(failures.join('; '));
  };
}

/**
 * A failing run whose agents may still be running waits, blocked on a card, instead of failing:
 * its failure teardown would release the slot and stop them on nothing but a step error (F328).
 * The card's Replay step resumes the run at the failed step. True when the run was held, or
 * another action took it meanwhile.
 */
async function holdRunForRunningAgents(
  runId: string,
  generation: number,
  stepName: string,
  reason: string,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run?.slotId) return false;
  const running = await agentsWithoutExitEvidence(run);
  const current = getRun(runId);
  if (!current || runSupersededSince(current, generation)) return true;
  if (!running.length) return false;
  console.warn(
    `[run-engine] run ${runId.slice(0, 8)} — ${running.join(', ')} may still be running after ${stepName} error; blocked for an operator instead of failing`,
  );
  holdRunOnWorkerLeftRunningCard(
    { updateRunStep, updateRun, getRun, broadcast: broadcastFn },
    current,
    stepName,
    reason,
    running,
  );
  return true;
}

// Defensive backstop for any step that mutates run.status without throwing. As of the
// MonitorTerminalError refactor, MONITOR routes through the exception-driven catch and is
// no longer the primary trigger here — this remains in case a future contributor adds a new
// step that flips status via updateRun() instead of throwing a typed terminal error.
// Callers that take this branch *after* a step's success path must pass `currentIdx = i + 1`
// so the completed step keeps its 'done' record; the pre-step entry passes `currentIdx = i`
// so the pending step that observed the flip is correctly marked skipped.
async function finalizeNonThrownTerminalRun(
  runId: string,
  currentIdx: number,
  steps: readonly string[],
  generation: number,
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  if (isCompletionPrerequisiteFailure(run)) return;
  // Defensive: cancelled/paused runs go through different cleanup paths; treat as a no-op
  // here so a misrouted call can't accidentally stomp the cancellation record.
  if (run.status !== 'failed' && run.status !== 'blocked') {
    console.warn(
      `[run-engine] finalizeNonThrownTerminalRun called with non-terminal status ${run.status} for ${runId.slice(0, 8)} — skipping`,
    );
    return;
  }
  const heldStep = steps[currentIdx] ?? steps[steps.length - 1];
  if (
    heldStep &&
    (await holdRunForRunningAgents(runId, generation, heldStep, run.error ?? `Run ${run.status}`))
  )
    return;
  for (let j = currentIdx; j < steps.length; j++) {
    const step = run.steps.find((s) => s.name === steps[j]);
    if (!step || step.status === 'pending' || step.status === 'running') {
      updateRunStep(runId, steps[j], { status: 'skipped' });
    }
  }
  // Default outcome only when whoever flipped the status didn't already record one.
  // MONITOR is no longer expected to take this branch (it now throws MonitorTerminalError
  // which sets `outcome` in its catch); any future step that flips status without throwing
  // would land here and `metrics.outcome ??` ensures we don't clobber an already-set value.
  const inferredOutcome: 'partial' | 'failure' = run.status === 'blocked' ? 'partial' : 'failure';
  const completionPatch: Partial<Run> = run.completedAt
    ? {}
    : {
        completedAt: new Date().toISOString(),
        metrics: {
          ...run.metrics,
          durationMs: Date.now() - new Date(run.createdAt).getTime(),
          outcome: run.metrics.outcome ?? inferredOutcome,
        },
      };
  // ADR-053: the terminal status is already on the run (a step flipped it), so
  // this transition only SETTLES it — completion stamp, then the teardown as
  // published-first after-effects. Destructive teardown (stale
  // worker/browser/webpack kill + gate-held agents) runs INSIDE the cleanup
  // helper, behind its releasing fence and only when this run still owns the
  // slot exclusively — an incoming nudge's reserved worker must never be killed
  // by the dying owner. cleanupSlotProcesses is idempotent: it signals a prepare
  // group only when its opaque scope still matches a live member, while missing
  // or stale identities are removed without signalling. Calling it on flows
  // where prepare did not run is therefore a no-op.
  await routeAndRecordTerminalTransition({
    runId,
    kind: run.status === 'blocked' ? 'block' : 'fail',
    actor: 'engine',
    settlingStatus: run.status,
    patch: completionPatch,
    collaborators: terminalCollaborators(
      Events.RUN_UPDATED,
      terminalSlotCleanup(
        takePendingTerminalSlotRelease(runId, generation),
        failedRunSlotCleanupEffect(`non-thrown ${run.status}`, async (currentRun) => {
          await cleanupSlotProcesses(currentRun.slotId!);
          await teardownGateHeldAgentsIfNeeded(currentRun);
        }),
      ),
    ),
  });
}
export interface RunEngineStepStartAcknowledgement {
  runId: string;
  generation: number;
  stepName: string;
  status: RunStatus;
  acknowledgedAt: string;
}

export interface StartRunOptions {
  /** Fail closed when the caller's generation ownership changed before start. */
  expectedGeneration?: number;
  /** Fires after the generation check and durable running-step/status writes. */
  onStepStarted?: (proof: RunEngineStepStartAcknowledgement) => void;
}

/** The generation each run's live loop drives; one loop per generation. */
const drivenGenerations = new Map<string, number>();

export async function startRun(runId: string, options: StartRunOptions = {}): Promise<void> {
  if (isGatewayShuttingDown()) return;
  return withoutCleanupSignal(() => startRunGeneration(runId, options));
}

async function startRunGeneration(runId: string, options: StartRunOptions): Promise<void> {
  const generation = options.expectedGeneration ?? getRunGeneration(runId);
  // A second loop on the same generation passes every stale-loop check: both
  // monitors see the worker's signal, and the one whose monitor was replaced
  // advances the run past it. Takeovers bump the generation first.
  if (drivenGenerations.get(runId) === generation) {
    console.log(
      `[run-engine] run ${runId.slice(0, 8)} — generation ${generation} is already driven, not starting another loop`,
    );
    return;
  }
  drivenGenerations.set(runId, generation);
  try {
    await driveRun(runId, { ...options, expectedGeneration: generation });
  } finally {
    if (drivenGenerations.get(runId) === generation) drivenGenerations.delete(runId);
    // Every exit, not just the completion tail: a run that deferred a release
    // and then cancelled, paused, bailed on a generation bump, or ended through
    // a failure route used to leave its entry behind until the next `startRun`
    // for the same run — which for a terminal run never comes.
    takePendingTerminalSlotRelease(runId, generation);
  }
}

/**
 * Queue and progress timing a step (re-)entry starts from. Both reset with
 * `startedAt`, like `durationMs`, so a re-entered step never reports waits from
 * an attempt its duration no longer covers. The first step takes the
 * dispatch-queue wait again: it happened before the run existed, on every entry.
 */
export function stepEntryTiming(
  run: Pick<Run, 'queuedAt' | 'createdAt' | 'steps'>,
  stepName: string,
): Pick<RunStep, 'queuedMs' | 'queuedSince' | 'lastProgressAt'> {
  return {
    queuedMs: run.steps[0]?.name === stepName ? runDispatchQueueWaitMs(run) : undefined,
    queuedSince: undefined,
    lastProgressAt: undefined,
  };
}

async function driveRun(runId: string, options: StartRunOptions): Promise<void> {
  const initialRun = getRun(runId);
  if (!initialRun) throw new Error(`Run not found: ${runId}`);
  // Eval replay task normalization is intentionally repeated here and again at
  // WRITE_TASK/PREPARE. startRun covers restart recovery, while the later gates
  // cover explicit reruns after reference metadata changes; the helper is
  // idempotent and returns early when no rewrite is needed.
  const run = await normalizeEvalReplayForTaskWrite(runId, initialRun);

  const steps = pipelineStepsForRun(run);
  if (!steps) throw new Error(`Unknown flow type: ${run.flowType}`);

  // Capture generation — if a replay bumps it mid-loop, this loop should bail
  const myGen = getRunGeneration(runId);
  if (options.expectedGeneration !== undefined && options.expectedGeneration !== myGen) {
    throw new Error(
      `Run ${runId} generation changed before engine start: expected ${options.expectedGeneration}, found ${myGen}`,
    );
  }

  const startIdx = findStartStep(run, steps);
  console.log(
    `[run-engine] starting run ${runId.slice(0, 8)} from step ${startIdx}/${steps.length} (${steps[startIdx] ?? 'done'}) gen=${myGen}`,
  );

  for (let i = startIdx; i < steps.length; i++) {
    const stepName = steps[i];
    const current = getRun(runId);
    if (
      isGatewayShuttingDown() ||
      !current ||
      current.status === 'cancelled' ||
      current.status === 'paused'
    )
      return;
    // Stale loop: a replay bumped the generation — bail so the new startRun takes over
    if (getRunGeneration(runId) !== myGen) {
      console.log(
        `[run-engine] run ${runId.slice(0, 8)} — stale loop (gen ${myGen} != ${getRunGeneration(runId)}), bailing`,
      );
      return;
    }
    if (current.status === 'failed' || current.status === 'blocked') {
      // A step's success path flipped the run to a terminal state without throwing
      // (e.g. MONITOR observed workerSignal.status='blocked'). The exception-driven
      // catch below — the only place that runs resetSlot + skip-remaining — never fires
      // on this path, so the slot would otherwise rot in busy/{phase}/idle forever.
      await finalizeNonThrownTerminalRun(runId, i, steps, myGen);
      return;
    }

    // Mark step running + update run status
    const status = STEP_TO_STATUS[stepName];
    const acknowledgedAt = new Date().toISOString();
    const previousOutputs = current.steps.find((step) => step.name === stepName)?.outputs;
    // Keep the consumed finding across Resume so the monitor waits for a newer signal.
    const resumedWorkerFinding =
      stepName === S.MONITOR && previousOutputs?.reason === 'interactive-worker-operator-owned';
    updateRunStep(runId, stepName, {
      status: 'running',
      startedAt: acknowledgedAt,
      detail: undefined,
      outputs: resumedWorkerFinding
        ? { ...previousOutputs, awaitingOperator: false }
        : stepName === S.COMPLETE &&
            previousOutputs?.slotDisposition === 'no-change-release-pending'
          ? previousOutputs
          : retainedMaintenanceStepOutputs(stepName, previousOutputs),
      completedAt: undefined,
      durationMs: undefined,
      ...stepEntryTiming(current, stepName),
    });
    updateRun(runId, { status });
    broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
    options.onStepStarted?.({
      runId,
      generation: myGen,
      stepName,
      status,
      acknowledgedAt,
    });

    try {
      if (i === startIdx) {
        await reserveRunArtifactMetadata(current);
        if (runSupersededSince(getRun(runId), myGen)) return;
      }
      const stepIO = await executeStep(runId, stepName, myGen);

      // Re-check cancellation/pause after async step
      const after = getRun(runId);
      if (
        isGatewayShuttingDown() ||
        !after ||
        after.status === 'cancelled' ||
        after.status === 'paused'
      )
        return;
      // A replay/resume that bumped the generation mid-step owns the run now —
      // the stale loop must not mark this step done or advance concurrently.
      if (getRunGeneration(runId) !== myGen) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} — stale loop after step ${stepName} (gen ${myGen} != ${getRunGeneration(runId)}), bailing`,
        );
        return;
      }

      // Mark step done with I/O data BEFORE checking for terminal flip — executeStep returned
      // normally, so this step itself completed. A blocked/failed run-level status flipped by
      // MONITOR observing workerSignal is the *worker* outcome, not a step failure. Recording
      // the step as 'done' preserves an accurate timeline for the operator.
      const now = new Date().toISOString();
      const step = after.steps.find((s) => s.name === stepName);
      const durationMs = step?.startedAt
        ? Date.now() - new Date(step.startedAt).getTime()
        : undefined;
      updateRunStep(runId, stepName, {
        status: 'done',
        completedAt: now,
        durationMs,
        detail: undefined,
        inputs: stepIO.inputs,
        outputs: stepIO.outputs,
      });
      broadcastFn(Events.RUN_STEP_COMPLETED, { runId, step: stepName });
      broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
      // ADR-039 Amendment 10: the worker session ends with its terminal signal.
      if (stepName === S.MONITOR) captureSessionAtEnd({ runId });

      if (after.status === 'failed' || after.status === 'blocked') {
        // Step `i` is now correctly marked done; finalize only needs to skip steps i+1..end.
        await finalizeNonThrownTerminalRun(runId, i + 1, steps, myGen);
        return;
      }
    } catch (err) {
      const msg = (err as Error).message;
      if (isGatewayShuttingDown()) {
        // A deploy can stop the node before this gateway exits. Keep the durable
        // running step for startup recovery, never turn its interruption into a refusal.
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} interrupted by gateway shutdown: ${msg}`,
        );
        return;
      }

      // Intentional redirect (collision → comparison-lane fork): the current run
      // was already cancelled with redirectedToRunId set before throwing. Mark
      // the step skipped, leave run status alone, and stop the pipeline. Without
      // this branch the outer logic would mark the run failed and overwrite the
      // clean cancelled+redirected state with a misleading error.
      if (err instanceof RedirectedError) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} redirected → ${err.successorRunId.slice(0, 8)}`,
        );
        updateRunStep(runId, stepName, {
          status: 'skipped',
          detail: 'Redirected to comparison lane',
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
        return;
      }

      // An operator may cancel while an asynchronous step is failing. The
      // operator-owned terminal state wins over the late exception.
      const interruptedRun = getRun(runId);
      if (!interruptedRun || runSupersededSince(interruptedRun, myGen)) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} threw after ${interruptedRun?.status ?? 'deletion'}; preserving operator state`,
        );
        return;
      }

      const uncertainOperation = findUncertainReviewerOperation(err);
      const reviewRecoveryHold =
        stepName === S.REVIEW &&
        !uncertainOperation &&
        !(err instanceof ResultDecisionHoldError) &&
        (isReviewerCapacityError(err) ||
          isRecoverableReviewInfrastructureError(err) ||
          isRecoverableReviewStartupError(err));
      if (isTerminalReviewArtifactError(err) || reviewRecoveryHold) {
        console.warn(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} requires operator review: ${msg}`,
        );
        const progress = await readRunProgress(interruptedRun);
        const current = getRun(runId);
        if (runSupersededSince(current, myGen)) return;
        await markTerminalReviewArtifactOperatorRequired(
          { updateRun, getRun, observeRunProgress: async () => progress },
          current!,
          msg,
        );
        if (runSupersededSince(getRun(runId), myGen)) return;
        const partialIO = stepPartialIO.get(runId);
        stepPartialIO.delete(runId);
        updateRunStep(runId, stepName, {
          status: reviewRecoveryHold ? 'failed' : 'done',
          detail: msg,
          inputs: partialIO?.inputs,
          outputs: partialIO?.outputs,
          completedAt: new Date().toISOString(),
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        updateRun(runId, {
          status: reviewRecoveryHold
            ? 'review-failed'
            : runDecisionWaitingStatus(getRun(runId)!, progress, 'review_artifact'),
          error: msg,
        });
        broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
        return;
      }

      if (err instanceof SourceAdmissionRefusal) {
        // Source refusal is not worker completion. Keep ownership while an operator
        // restores the exact admitted inputs, even when the worker is still active.
        updateRunStep(runId, stepName, {
          status: 'failed',
          detail: msg,
          outputs: { sourceAdmissionRefused: true },
        });
        updateRun(runId, { status: 'reconciling', error: msg });
        broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
        return;
      }

      if (uncertainOperation) {
        const nativeOperation =
          uncertainOperation instanceof NativeWorkerOperationUncertainError
            ? uncertainOperation.operation
            : undefined;
        const uncertainContextId =
          uncertainOperation instanceof NativeWorkerOperationUncertainError
            ? uncertainOperation.contextId
            : undefined;
        const uncertainLeaseId =
          uncertainOperation instanceof NativeWorkerOperationUncertainError
            ? uncertainOperation.leaseId
            : undefined;
        console.warn(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} has uncertain ${nativeOperation ?? 'prompt delivery'}; preserving the claimed slot and runner`,
        );
        const partialIO = stepPartialIO.get(runId);
        stepPartialIO.delete(runId);
        updateRunStep(runId, stepName, {
          status: 'failed',
          detail: msg,
          inputs: partialIO?.inputs,
          // Structured marker for recovery: replay must not have to read the
          // runner layer's failure prose to know the prompt may be executing.
          outputs: {
            ...(partialIO?.outputs ?? {}),
            ...(nativeOperation ? { nativeWorkerOperationUncertain: nativeOperation } : {}),
            ...(uncertainContextId
              ? { nativeWorkerOperationUncertainContextId: uncertainContextId }
              : {}),
            ...(uncertainLeaseId
              ? { nativeWorkerOperationUncertainLeaseId: uncertainLeaseId }
              : {}),
            ...(!nativeOperation || nativeOperation === 'delivery'
              ? { promptDeliveryUncertain: true }
              : {}),
          },
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        const blockedRun = getRun(runId)!;
        updateRun(runId, {
          status: 'reconciling',
          error: nativeOperation
            ? `${msg}\n\nThe native session reservation and slot claim remain owned until this operation is reconciled.`
            : `${msg}\n\nThe runner and claimed slot were preserved because the prompt may already be executing.`,
          metrics: {
            ...blockedRun.metrics,
            outcome: 'partial',
            durationMs: Date.now() - new Date(blockedRun.createdAt).getTime(),
          },
        });
        broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
        return;
      }

      // COMPLETE or FINALIZE could not build the publish package from the
      // run's evidence, or a declared CI check has no current passing receipt.
      // Both delivered and failed captures retain the original worker for
      // recovery under ADR-065 Amendments 6 and 7.
      if (
        (err instanceof PublishPackageRefusedError ||
          err instanceof DeterministicGateBlockedError) &&
        (stepName === S.COMPLETE || stepName === S.FINALIZE)
      ) {
        stepPartialIO.delete(runId);
        await retainCompletionPrerequisiteFailure(runId, myGen, stepName, err);
        return;
      }

      if (err instanceof GatewayMethodError && err.code === 'RUN_GATE_NOT_READY') {
        const progress = await readRunProgress(interruptedRun);
        if (runSupersededSince(getRun(runId), myGen)) return;
        if (stepName === S.COMPLETE || stepName === S.FINALIZE) {
          await retainCompletionPrerequisiteFailure(runId, myGen, stepName, err);
          return;
        }
        updateRunStep(runId, stepName, {
          status: 'failed',
          detail: err.message,
          outputs: { gatePrerequisiteRefusal: err.details ?? {} },
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        const current = getRun(runId)!;
        updateRun(runId, {
          status: runDecisionWaitingStatus(current, progress, 'blocked'),
          error: err.message,
          metrics: { ...current.metrics, outcome: 'partial' },
        });
        broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
        return;
      }

      if (err instanceof BlockedRunError) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} blocked without failure: ${err.message}`,
        );
        updateRunStep(runId, stepName, {
          status: 'done',
          detail: err.detail,
          completedAt: new Date().toISOString(),
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        const blockedRun = getRun(runId)!;
        const progress = await readRunProgress(blockedRun);
        if (runSupersededSince(getRun(runId), myGen)) return;
        const observedStatus = runDecisionWaitingStatus(getRun(runId)!, progress, 'blocked');
        if (observedStatus !== 'blocked') {
          updateRun(runId, {
            status: observedStatus,
            error: err.message,
            metrics: { ...getRun(runId)!.metrics, outcome: 'partial' },
          });
          broadcastFn(Events.RUN_UPDATED, { run: getRun(runId) });
          return;
        }
        if (
          err.detail !== RETAINED_SESSION_HANDOFF_HOLD &&
          (await holdRunForRunningAgents(runId, myGen, stepName, err.message))
        )
          return;
        await routeAndRecordTerminalTransition({
          runId,
          kind: 'block',
          actor: 'engine',
          patch: {
            status: 'blocked',
            completedAt: new Date().toISOString(),
            error: err.message,
            metrics: {
              ...blockedRun.metrics,
              outcome: 'partial',
              durationMs: Date.now() - new Date(blockedRun.createdAt).getTime(),
            },
          },
          collaborators: terminalCollaborators(
            Events.RUN_UPDATED,
            terminalSlotCleanup(
              takePendingTerminalSlotRelease(runId, myGen),
              failedRunSlotCleanupEffect(
                'blocked run',
                (run) => teardownGateHeldAgentsIfNeeded(run),
                undefined,
                // A retained-session handoff hold blocked precisely to keep the
                // slot's live worker for the operator; the cleanup must not
                // tear it down on the way out.
                { preserveRetainedWorker: err.detail === RETAINED_SESSION_HANDOFF_HOLD },
              ),
            ),
          ),
        });
        return;
      }

      if (err instanceof ResultDecisionHoldError) {
        // The step stopped with findings it can no longer fix; the delivered
        // result waits for a person (ADR-065 Amendment 7). Later steps stay
        // pending so Send back can resume. A hold that cannot be recorded
        // fails the run below instead of leaving it reviewing.
        updateRunStep(runId, stepName, {
          status: 'failed',
          detail: err.message,
          inputs: err.stepInputs,
          outputs: err.stepOutputs,
        });
        try {
          await holdRunForResultDecision(runId, 'review', err.message);
          stepPartialIO.delete(runId);
          return;
        } catch (holdError) {
          console.error(
            `[run-engine] run ${runId.slice(0, 8)} could not be held for a decision; failing it: ${(holdError as Error).message}`,
          );
        }
      }

      if (err instanceof MonitorTerminalError) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} step ${stepName} ${err.status} via worker signal: ${err.message}`,
        );
        const completedAtIso = new Date().toISOString();
        const stepEntry = getRun(runId)?.steps.find((s) => s.name === stepName);
        const durationMs = stepEntry?.startedAt
          ? Date.now() - new Date(stepEntry.startedAt).getTime()
          : undefined;
        // Step actually completed — record `done` with full I/O so the run timeline reflects
        // what MONITOR observed, not a fake step failure.
        updateRunStep(runId, stepName, {
          status: 'done',
          completedAt: completedAtIso,
          durationMs,
          inputs: err.stepInputs,
          outputs: err.stepOutputs,
        });
        for (let j = i + 1; j < steps.length; j++) {
          updateRunStep(runId, steps[j], { status: 'skipped' });
        }
        const monitorRun = getRun(runId)!;
        // The step itself completed, so its completion event is independent of
        // the run's terminal transition and is published first.
        broadcastFn(Events.RUN_STEP_COMPLETED, { runId, step: stepName });
        await routeAndRecordTerminalTransition({
          runId,
          kind: err.status === 'blocked' ? 'block' : 'fail',
          actor: 'engine',
          patch: {
            status: err.status,
            completedAt: completedAtIso,
            error: err.message,
            metrics: {
              ...monitorRun.metrics,
              outcome: err.outcome,
              durationMs: Date.now() - new Date(monitorRun.createdAt).getTime(),
            },
          },
          collaborators: terminalCollaborators(
            Events.RUN_UPDATED,
            terminalSlotCleanup(
              takePendingTerminalSlotRelease(runId, myGen),
              failedRunSlotCleanupEffect(`monitor-terminal ${err.status}`, (run) =>
                cleanupSlotProcesses(run.slotId!),
              ),
            ),
          ),
        });
        // ADR-039 Amendment 10: a blocked or failed worker's session, after the transition.
        captureSessionAtEnd({ runId });
        return;
      }

      console.error(`[run-engine] run ${runId.slice(0, 8)} step ${stepName} failed: ${msg}`);

      // The run keeps its own copy of the failed logs before the slot's next prepare reuses
      // them. Copied before the generation check below: nothing awaits between that check and
      // the writes it guards, and a copy taken by a stale loop is harmless.
      const failure: PrepareCommandError = err instanceof Error ? err : new Error(msg);
      const {
        failedLogPath,
        relatedLogs,
        message: failureMessage,
      } = await retainFailedStepLogs(runId, failure, msg);

      // Stale loop — a replay started a new generation, don't overwrite its state
      if (getRunGeneration(runId) !== myGen) {
        console.log(
          `[run-engine] run ${runId.slice(0, 8)} — stale loop in catch (gen ${myGen}), not marking failed`,
        );
        return;
      }

      // Persist partial I/O even on failure — valuable for debugging and fine-tuning
      const partialIO = stepPartialIO.get(runId);
      stepPartialIO.delete(runId);
      const { failedCommand, failedPhase, failureKind } = failure;
      const failureOutputs = {
        ...partialIO?.outputs,
        ...(failedCommand ? { failedCommand } : {}),
        ...(failedLogPath ? { failedLogPath } : {}),
        ...(failedPhase ? { failedPhase } : {}),
        ...(failureKind ? { failureKind } : {}),
        ...(relatedLogs?.length ? { relatedLogs } : {}),
      };
      updateRunStep(runId, stepName, {
        status: 'failed',
        detail: failureMessage,
        inputs: partialIO?.inputs,
        outputs: failureOutputs,
      });
      // A refused claim is the one exception to slot teardown: this run never
      // owned the slot (an in-flight release or rival claim does), so resetting
      // it here would clear the actual owner's lifecycle fence mid-teardown.
      const claimRefused = isSlotClaimRefusedError(err);
      if (!claimRefused && (await holdRunForRunningAgents(runId, myGen, stepName, failureMessage)))
        return;
      // Skip remaining steps
      for (let j = i + 1; j < steps.length; j++) {
        updateRunStep(runId, steps[j], { status: 'skipped' });
      }

      const failedRun = getRun(runId)!;

      if (claimRefused && failedRun.slotId) {
        console.log(
          `[run-engine] slot ${failedRun.slotId} left untouched after refused claim (${stepName})`,
        );
      }
      // Pre-worker failures (find-slot/write-task/prepare/dispatch) also kill the
      // stale processes a failed prepare leaves behind (browser, webpack,
      // launcher), behind the cleanup fence and owner-only. The safety net runs
      // after it either way: individual steps may already have reset the slot,
      // but when they did not — or threw before reaching their cleanup — it is
      // what stops stale busy/held state.
      const preWorkerFailure =
        stepName === S.PREPARE ||
        stepName === S.DISPATCH ||
        stepName === S.WRITE_TASK ||
        stepName === S.FIND_SLOT;
      // This run never owned the slot, so it owes no teardown — and a release a
      // step recorded is not its to perform either. Dropped explicitly so it
      // cannot leak to a later generation.
      if (claimRefused) takePendingTerminalSlotRelease(runId, myGen);
      const failureCleanup = claimRefused
        ? null
        : terminalSlotCleanup(
            takePendingTerminalSlotRelease(runId, myGen),
            preWorkerFailure
              ? failedRunSlotCleanupEffect(
                  `${stepName} failure`,
                  stepName === S.PREPARE ? (run) => cleanupSlotProcesses(run.slotId!) : undefined,
                  {
                    reason: 'terminal safety net',
                    destructive: (run) => teardownGateHeldAgentsIfNeeded(run),
                  },
                )
              : failedRunSlotCleanupEffect('terminal safety net', (run) =>
                  teardownGateHeldAgentsIfNeeded(run),
                ),
          );
      await routeAndRecordTerminalTransition({
        runId,
        kind: 'fail',
        actor: 'engine',
        patch: {
          status: 'failed',
          error: failureMessage,
          completedAt: new Date().toISOString(),
          metrics: {
            ...failedRun.metrics,
            outcome: 'failure',
            durationMs: Date.now() - new Date(failedRun.createdAt).getTime(),
          },
        },
        collaborators: terminalCollaborators(Events.RUN_UPDATED, failureCleanup),
      });
      return;
    }
  }

  // All steps completed
  const finalRun = getRun(runId);
  if (
    finalRun &&
    !runSupersededSince(finalRun, myGen) &&
    finalRun.status !== 'failed' &&
    finalRun.status !== 'blocked'
  ) {
    // Historical recovery may have marked refused steps done. Do not turn
    // those flags into publication authority or consume their deferred release.
    try {
      assertPublicationFinalization(finalRun, 'complete');
    } catch (error) {
      if (!(error instanceof GatewayMethodError) || error.code !== 'RUN_GATE_NOT_READY')
        throw error;
      await retainCompletionPrerequisiteFailure(runId, myGen, S.FINALIZE, error);
      return;
    }
    const durationMs = Date.now() - new Date(finalRun.createdAt).getTime();
    // The last step recorded the release it wanted rather than performing it, so
    // `done` is published first and tmux teardown follows as an after-effect. A
    // step that handed the slot on — a CI-watch chain, a publication gate hold —
    // defers nothing, and this transition then owes no teardown.
    const release = takePendingTerminalSlotRelease(runId, myGen);
    await routeAndRecordTerminalTransition({
      runId,
      kind: 'complete',
      actor: 'engine',
      patch: {
        status: 'done',
        completedAt: new Date().toISOString(),
        metrics: { ...finalRun.metrics, outcome: completedRunOutcome(finalRun), durationMs },
      },
      collaborators: terminalCollaborators(
        Events.RUN_COMPLETED,
        release
          ? () => runDeferredSlotRelease(release)
          : async (run) => {
              // A successful CI end without a successor still ends the slot's
              // runtime, even when its final step did not defer a release.
              const { releaseCompletedRunSlot } =
                await import('../methods/run/lifecycle-control.js');
              await releaseCompletedRunSlot(run);
            },
      ),
    });
  }
}

type StartRunDriver = (runId: string, options?: StartRunOptions) => Promise<void>;

/**
 * Start a generation in the background but resolve only after the engine has
 * durably claimed its first running step. A pre-ack rejection, stale return, or
 * no-step completion rejects the caller instead of reporting a false resume.
 */
export function startRunWithStepAcknowledgement(
  runId: string,
  expectedGeneration: number,
  drive: StartRunDriver = startRun,
): Promise<RunEngineStepStartAcknowledgement> {
  return new Promise((resolve, reject) => {
    let acknowledged = false;
    void drive(runId, {
      expectedGeneration,
      onStepStarted: (proof) => {
        if (acknowledged) return;
        acknowledged = true;
        resolve(proof);
      },
    }).then(
      () => {
        if (!acknowledged) {
          reject(
            new Error(
              `Run ${runId} engine returned before acknowledging generation ${expectedGeneration}`,
            ),
          );
        }
      },
      (error) => {
        if (!acknowledged) {
          reject(error);
          return;
        }
        console.error(
          `[run-engine] generation ${expectedGeneration} failed after resume acknowledgement for ${runId.slice(0, 8)}: ${(error as Error).message}`,
        );
      },
    );
  });
}

// ─── Cancel a running engine ───

export function cancelRunEngine(runId: string): void {
  const controller = activeMonitors.get(runId);
  if (controller) controller.abort();
}

/**
 * An engine loop drives the run's current generation and is not parked on an open decision, i.e.
 * it is working the gate (the operator's answer resumed it). A loop parked on its own decision
 * still needs a replay to re-present the gate with what recovery ingested.
 */
function engineWorksCurrentGeneration(run: Run): boolean {
  return (
    drivenGenerations.get(run.id) === (run.engineState?.generation ?? 0) &&
    !run.decisions.some((decision) => !decision.resolvedAt && hasEngineDecisionWaiter(decision.id))
  );
}

/** True while an engine loop drives the run (any generation). */
export function isRunEngineDriven(runId: string): boolean {
  return drivenGenerations.has(runId);
}

// ─── Recover active runs on startup ───

const PUBLICATION_REVIEW_RECOVERY_POLL_MS = 10_000;
const PUBLICATION_REVIEW_RECOVERY_MAX_POLL_MS = 5 * 60_000;
const PUBLICATION_REVIEW_RECOVERY_MAX_DURATION_MS = 6 * 60 * 60_000;
const PUBLICATION_REVIEW_RECOVERY_MAX_FAILURES = 8;
const publicationReviewRecoveryWatchers = new Map<
  string,
  {
    cleanup: () => void;
    replayPending: boolean;
    /** The generation a pending gate replay was owed for; a newer one owns the gate. */
    replayGeneration: number;
  }
>();

async function resumeHeldPublicationGate(runId: string): Promise<void> {
  const run = getRun(runId);
  if (
    !run ||
    !shouldResumePublicationGate(run) ||
    isGateParkInFlightOrFreed(run) ||
    run.status === 'paused' ||
    isTerminalRunStatus(run.status) ||
    !run.steps.some((step) => step.name === S.HUMAN_GATE && step.status === 'running') ||
    run.steps.some(
      (step) =>
        step.outputs?.promptDeliveryUncertain || step.outputs?.nativeWorkerOperationUncertain,
    )
  )
    return;
  if (
    run.decisions.some((decision) => !decision.resolvedAt && hasEngineDecisionWaiter(decision.id))
  )
    return;
  // HUMAN_GATE stays running and FINALIZE stays pending. Only the existing
  // driver may complete them after a new valid decision.
  updateRun(runId, { status: 'human-gating' });
  await startRunWithStepAcknowledgement(runId, getRunGeneration(runId));
}

async function replayHumanGateForRecovery(runId: string): Promise<void> {
  const run = getRun(runId);
  if (run && shouldResumePublicationGate(run)) {
    await resumeHeldPublicationGate(runId);
    return;
  }
  // replay-step.ts imports this module (startRun), so import lazily.
  const { runReplayStep } = await import('../methods/run/replay-step.js');
  await runReplayStep(
    { runId, stepName: S.HUMAN_GATE, triggeredBy: 'auto-recovery' },
    (event, payload) => broadcastFn(event, payload),
  );
}

function rearmPublicationReviewRecovery(
  run: Run,
  options?: { replayPending?: boolean },
): (() => void) | undefined {
  if (!run.slotId || !isPublicationReviewRecoveryHeld(run)) return undefined;

  const existing = publicationReviewRecoveryWatchers.get(run.id);
  if (existing) {
    if (options?.replayPending) {
      existing.replayPending = true;
      existing.replayGeneration = run.engineState?.generation ?? 0;
    }
    return existing.cleanup;
  }

  let settled = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const storedRecovery = run.engineState?.publishGate?.reviewRecovery;
  // Only a still-active watcher belongs to this episode. Recovered and
  // operator-required records describe a closed episode; a later interrupted
  // reviewer must get a fresh budget and clock.
  const previousRecovery = storedRecovery?.status === 'watching' ? storedRecovery : undefined;
  let attempts = previousRecovery?.attempts ?? 0;
  let failures = 0;
  const persistedStartedAtMs = Date.parse(previousRecovery?.startedAt ?? '');
  const startedAtMs = Number.isFinite(persistedStartedAtMs) ? persistedStartedAtMs : Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const state = {
    replayPending: options?.replayPending ?? false,
    replayGeneration: run.engineState?.generation ?? 0,
    cleanup: (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (publicationReviewRecoveryWatchers.get(run.id) === state) {
        publicationReviewRecoveryWatchers.delete(run.id);
      }
    },
  };

  const persistRecovery = (
    latest: Run,
    status: 'watching' | 'recovered' | 'operator-required',
    fields: { nextRetryAt?: string; lastError?: string } = {},
  ): void => {
    const current = getRun(latest.id) ?? latest;
    updateRun(current.id, {
      engineState: {
        ...current.engineState,
        publishGate: {
          ...current.engineState?.publishGate,
          reviewRecovery: {
            status,
            attempts,
            startedAt,
            updatedAt: new Date().toISOString(),
            ...fields,
          },
        },
      },
    });
  };

  const clearRecovery = (latest: Run): void => {
    const current = getRun(latest.id) ?? latest;
    updateRun(current.id, {
      engineState: {
        ...current.engineState,
        publishGate: {
          ...current.engineState?.publishGate,
          reviewRecovery: undefined,
        },
      },
    });
  };

  const schedule = (latest: Run): void => {
    const delayMs = Math.min(
      PUBLICATION_REVIEW_RECOVERY_MAX_POLL_MS,
      PUBLICATION_REVIEW_RECOVERY_POLL_MS * 2 ** Math.min(attempts, 5),
    );
    const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    persistRecovery(latest, 'watching', { nextRetryAt });
    timer = setTimeout(() => {
      void poll();
    }, delayMs);
    timer.unref();
  };

  const poll = async (): Promise<void> => {
    if (settled || inFlight) return;
    const latest = getRun(run.id);
    if (!latest) {
      state.cleanup();
      return;
    }
    if (!latest.slotId || !isPublicationReviewRecoveryHeld(latest)) {
      clearRecovery(latest);
      state.cleanup();
      return;
    }
    if (!state.replayPending && !hasRecoverablePublicationReviewer(latest)) {
      clearRecovery(latest);
      state.cleanup();
      return;
    }
    // Another replay (an operator's, or a later recovery) took the gate since this one was owed:
    // replaying again would supersede the gate it presents.
    if (state.replayPending && (latest.engineState?.generation ?? 0) !== state.replayGeneration) {
      clearRecovery(latest);
      state.cleanup();
      return;
    }
    // An engine already works this generation, e.g. the operator answered the gate during startup
    // and that answer resumed HUMAN_GATE: a replay would take the gate and abort that work. An
    // answer whose resume failed leaves no driver, so the replay still runs as its retry.
    if (state.replayPending && engineWorksCurrentGeneration(latest)) {
      clearRecovery(latest);
      state.cleanup();
      return;
    }

    inFlight = true;
    attempts += 1;
    try {
      if (Date.now() - startedAtMs >= PUBLICATION_REVIEW_RECOVERY_MAX_DURATION_MS) {
        persistRecovery(latest, 'operator-required', {
          lastError: 'Publication reviewer recovery exceeded the six-hour watcher budget.',
        });
        state.cleanup();
        return;
      }
      if (!state.replayPending) {
        const recoveryResult = await recoverInflightPublicationReviews(latest.id, latest.slotId, {
          shouldAbort: () => settled,
        });
        if (settled) return;
        const afterRecovery = getRun(latest.id) ?? latest;
        state.replayPending = publicationReviewRecoveryNeedsReplay(
          recoveryResult,
          afterRecovery.engineState?.publishGate?.reviews,
          afterRecovery,
        );
        state.replayGeneration = getRun(latest.id)?.engineState?.generation ?? 0;
        if (!state.replayPending && recoveryResult.terminalErrors.length === 0) {
          failures = 0;
          schedule(latest);
          return;
        }
        if (recoveryResult.terminalErrors.length > 0) {
          const terminalMessage = recoveryResult.terminalErrors
            .map((error) => error.message)
            .join('; ');
          if (state.replayPending) {
            try {
              await replayHumanGateForRecovery(latest.id);
            } catch (error) {
              persistRecovery(getRun(latest.id) ?? latest, 'operator-required', {
                lastError:
                  `${terminalMessage}; gate replay failed: ${(error as Error).message}`.slice(
                    0,
                    200,
                  ),
              });
              state.cleanup();
              return;
            }
          }
          persistRecovery(getRun(latest.id) ?? latest, 'operator-required', {
            lastError: terminalMessage.slice(0, 200),
          });
          state.cleanup();
          return;
        }
      }
      const current = getRun(latest.id) ?? latest;
      if (engineWorksCurrentGeneration(current)) {
        clearRecovery(current);
        state.cleanup();
        return;
      }
      await replayHumanGateForRecovery(latest.id);
      if (settled) return;
      persistRecovery(getRun(latest.id) ?? latest, 'recovered');
      state.cleanup();
    } catch (err) {
      failures += 1;
      const message = (err as Error).message.slice(0, 200);
      console.warn(
        `[run-engine] run ${run.id.slice(0, 8)} — publication-review recovery poll failed: ${message}`,
      );
      if (failures >= PUBLICATION_REVIEW_RECOVERY_MAX_FAILURES) {
        persistRecovery(getRun(latest.id) ?? latest, 'operator-required', {
          lastError: message,
        });
        state.cleanup();
        return;
      }
      // A refused replay of its own may have moved the generation; only another replay ends it.
      state.replayGeneration = getRun(latest.id)?.engineState?.generation ?? 0;
      schedule(getRun(latest.id) ?? latest);
    } finally {
      inFlight = false;
    }
  };

  publicationReviewRecoveryWatchers.set(run.id, state);
  schedule(run);
  return state.cleanup;
}

export function rearmPublicationReviewRecoveryForRun(
  runId: string,
  options?: { replayPending?: boolean },
): boolean {
  const run = getRun(runId);
  publicationReviewRecoveryWatchers.get(runId)?.cleanup();
  return !!run && rearmPublicationReviewRecovery(run, options) !== undefined;
}

export function suspendPublicationReviewRecoveryForRun(runId: string): boolean {
  const watcher = publicationReviewRecoveryWatchers.get(runId);
  watcher?.cleanup();
  return watcher !== undefined;
}

function buildRecoveryDeps(): RunRecoveryCollaborators {
  return {
    observeRunProgress: readRunProgress,
    listRuns,
    loadFleetStatus,
    getRun,
    updateRun,
    updateRunStep,
    broadcast: (event: string, payload: unknown) => broadcastFn(event, payload),
    copyWorkerArtifacts,
    readReviewArtifacts,
    loadProjectVarsOrNull,
    retainedRunArtifactManifest,
    readTaskArtifactText,
    setPrHealthOverlay,
    buildCIWatchChainedRunParams,
    createRun,
    applyChainedRunEngineFlags,
    startRun,
    reconstructStepOutputs,
    loadSlotVars,
    getProjectFieldRaw,
    expandTemplate,
    clearStalePrepareProcess,
    expandHook,
    execOnSlot,
    getProjectField,
    setRunFlags,
    resetSlot,
    resetSlotIf,
    updateSlotStatusIf,
    isTerminalTeardownInFlight,
    readSlotField,
    retryOccupiedRunSlot: async (slotId) => {
      const { retryOccupiedRunSlot } = await import('../run-lifecycle/slot-teardown.js');
      return retryOccupiedRunSlot(slotId);
    },
    reconcileOccupiedHold: async (slotId) => {
      const { reconcileOccupiedHold } = await import('../run-lifecycle/stale-hold-reclaim.js');
      return reconcileOccupiedHold(slotId);
    },
    resumeInterruptedRecovery: (slotId) => {
      void (async () => {
        const { reuseSafeIdleSlot } = await import('../run-lifecycle/safe-idle-slot.js');
        const result = await reuseSafeIdleSlot(slotId, (event, payload) =>
          broadcastFn(event, payload),
        );
        console.log(
          result.kind === 'ready'
            ? `[run-engine] reconcile: resumed the interrupted recovery of ${slotId}; slot is ready`
            : `[run-engine] reconcile: interrupted recovery of ${slotId} stays held: ${result.reason}`,
        );
      })().catch((error) =>
        console.warn(
          `[run-engine] reconcile: resuming the interrupted recovery of ${slotId} failed: ${(error as Error).message}`,
        ),
      );
    },
    releaseFenceBlocker: async (run, slotId) => {
      const { releaseFenceCensus } = await import('./release-fence-census.js');
      return releaseFenceCensus(run, slotId);
    },
    cancelledReplayBlocker: async (run, slotId) => {
      if (run.slotId !== slotId) return `Run ${run.id} is no longer bound to ${slotId}`;
      const { fencedSlotOwnershipBlocker } = await import('../run-lifecycle/slot-teardown.js');
      return fencedSlotOwnershipBlocker(run);
    },
    resumeInterruptedCancel: async (run, slotId, fence) => {
      const { resumeInterruptedCancelCleanup } =
        await import('../run-lifecycle/cancel-transition.js');
      return resumeInterruptedCancelCleanup(run, slotId, fence);
    },
    quarantineLeakedRun,
    stopRunOwnedWorkers: async (run) => {
      const { stopRunOwnedTmuxWorkers } = await import('../runners/owned-stop.js');
      return stopRunOwnedTmuxWorkers(run);
    },
    reconcileRunAgentRuntime: async (run) => {
      await reconcileRunAgentRuntime(run);
    },
    dispatchPromptAccepted: dispatchPromptHandoffProven,
    absentExecutionNode: async (slotId) => {
      // An unloadable slot has no node to wait for: reconciliation hits the same error, then the card.
      const vars = await loadSlotVars(slotId).catch(() => null);
      return vars && !isLocal(vars.host, vars.machine) && !isNodeConnected(vars.machine)
        ? vars.machine
        : null;
    },
    waitForExecutionNode: async (machine) => {
      await waitForNode(machine, 120_000);
    },
    clearSettledWorkerError,
    rearmHandoffAutoRecovery: (run) =>
      rearmInteractiveHandoffAutoRecovery(run, async (runId, decisionId, actionId) => {
        // methods/run.ts imports this module, so a static import here would
        // be circular; resolve through the public path lazily instead.
        const { runResolveDecision } = await import('../methods/run.js');
        await runResolveDecision({ runId, decisionId, actionId }, (event, payload) =>
          broadcastFn(event, payload),
        );
      }),
    rearmPublicationReviewRecovery,
    recoverInflightPublicationReviews,
    replayHumanGate: replayHumanGateForRecovery,
    resumeHeldPublicationGate,
  };
}

export async function recoverActiveRuns(): Promise<void> {
  await Promise.all([
    reconcileWorkspaceReviewerStartup(),
    reconcileReviewWorkspaceCleanup(broadcastFn),
    recoverActiveRunsImpl(buildRecoveryDeps()),
  ]);
}

let workspaceCleanupTimer: ReturnType<typeof setInterval> | undefined;
function reconcileWorkspaceReviewerStartup(): Promise<void> {
  return reconcileReviewWorkspaceStartup(broadcastFn, (runId) => {
    startRun(runId).catch((error) => {
      console.error(`[run-engine] late reviewer observation failed for ${runId}: ${String(error)}`);
    });
  });
}

export function startOrphanReconciler(): void {
  startOrphanReconcilerImpl(buildRecoveryDeps());
  if (!workspaceCleanupTimer) {
    workspaceCleanupTimer = setInterval(() => {
      Promise.all([
        reconcileWorkspaceReviewerStartup(),
        reconcileReviewWorkspaceCleanup(broadcastFn),
      ]).catch((error) => {
        console.error(`[run-engine] workspace reconciliation failed: ${String(error)}`);
      });
    }, 30_000);
    workspaceCleanupTimer.unref();
  }
}

// ─── Step execution ───

interface StepIO {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
}

async function executeStep(runId: string, step: string, generation: number): Promise<StepIO> {
  return withRunSessionUsageContext(runId, step, () =>
    executeStepWithUsage(runId, step, generation),
  );
}

async function executeStepWithUsage(
  runId: string,
  step: string,
  generation: number,
): Promise<StepIO> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const run = getRun(runId)!;
    const requestedSlotId = run.slotId;
    const current = captureRunSourceOwnerFence(
      run,
      getRun,
      'Run ownership changed before source selection could restart',
    );
    try {
      const operation = () =>
        withRunSources(
          run,
          () =>
            step === S.MONITOR
              ? withoutNodeReconnectWait(() => executeSourcedStep(runId, step, generation))
              : executeSourcedStep(runId, step, generation),
          {
            planning: step === S.FIND_SLOT && !run.reviewWorkspaceTarget,
          },
        );
      if (
        step === S.WRITE_TASK ||
        step === S.PREPARE ||
        step === S.DISPATCH ||
        step === S.MONITOR ||
        step === S.COMPLETE ||
        step === S.FINALIZE ||
        step === S.HUMAN_GATE
      ) {
        return await withNodeReconnectWait(operation, () => {
          const live = current();
          if (
            isGatewayShuttingDown() ||
            ['blocked', 'done', 'failed', 'cancelled', 'paused'].includes(live.status)
          )
            throw new Error('Run stopped while awaiting its execution node');
        });
      }
      return await operation();
    } catch (error) {
      if (!(error instanceof SourcePlanRestart)) throw error;
      if (step === S.FIND_SLOT) {
        if (current().sourceProvenance) throw error;
        // A provisional candidate is not a caller-selected slot. Leave the
        // decision reachable so Fresh/reset/nudge intent is replayed on retry.
        updateRun(runId, { slotId: requestedSlotId });
      }
    }
  }
  throw new SourceAdmissionRefusal('Source placement kept changing before any slot claim');
}

async function executeSourcedStep(
  runId: string,
  step: string,
  generation: number,
): Promise<StepIO> {
  const run = getRun(runId)!;
  if (run.reviewWorkspaceTarget && run.flowType === 'review-pr') {
    return executeReviewWorkspaceStep(runId, step, generation, broadcastFn);
  }

  switch (step) {
    case S.GRADE:
      return executeGradeStep(runId, run, stepPartialIO);

    case S.WRITE_TASK:
      return executeWriteTaskStep(runId, run, { broadcastFn, stepPartialIO });

    case S.FIND_SLOT:
      return executeFindSlotStep(runId, run, generation, {
        broadcastFn,
        buildDispatchPreviewParamsForRun,
        createEngineDecision,
        determineSelectionMethodForRun,
        handleCollisionDecision,
        requiresCollisionPrecheck,
        resolveRunDispatchRunnerModel,
        setRunFlags,
      });
    case S.PREPARE:
      return executePrepareStep(runId, {
        activeMonitors,
        broadcastFn,
        getRunFlags,
        normalizeEvalReplayForTaskWrite,
        stepPartialIO,
      });
    case S.DISPATCH:
      return executeDispatchStep(runId, {
        stepPartialIO,
        blockedRunError: (message, reason) => new BlockedRunError(message, reason),
      });
    case S.MONITOR:
      return executeMonitorStep(runId, {
        activeMonitors,
        blockedRunError: (message, reason) => new BlockedRunError(message, reason),
        broadcastFn,
        createEngineDecision,
        executeNoChangeGate,
        executePublishGateReviewPlan,
        executeReadyGate,
        executeReviewGate,
        getDiffStat,
        interactiveLightweightSkipOutputs,
        isHumanGateEnabled,
        monitorTerminalError: (args) => new MonitorTerminalError(args),
        refreshRunLinks,
        stepPartialIO,
        deferTerminalSlotRelease: (params) => deferTerminalSlotRelease(runId, generation, params),
      });
    case S.REVIEW:
      return executeReviewStep(runId, {
        activeMonitors,
        blockedRunError: (message, reason) => new BlockedRunError(message, reason),
        broadcastFn,
        createEngineDecision,
        executeNoChangeGate,
        executePublishGateReviewPlan,
        executeReadyGate,
        executeReviewGate,
        getDiffStat,
        interactiveLightweightSkipOutputs,
        isHumanGateEnabled,
        monitorTerminalError: (args) => new MonitorTerminalError(args),
        refreshRunLinks,
        stepPartialIO,
        deferTerminalSlotRelease: (params) => deferTerminalSlotRelease(runId, generation, params),
      });
    case S.HUMAN_GATE:
      return executeHumanGateStep(runId, {
        activeMonitors,
        blockedRunError: (message, reason) => new BlockedRunError(message, reason),
        broadcastFn,
        createEngineDecision,
        executeNoChangeGate,
        executePublishGateReviewPlan,
        executeReadyGate,
        executeReviewGate,
        getDiffStat,
        interactiveLightweightSkipOutputs,
        isHumanGateEnabled,
        monitorTerminalError: (args) => new MonitorTerminalError(args),
        refreshRunLinks,
        stepPartialIO,
        deferTerminalSlotRelease: (params) => deferTerminalSlotRelease(runId, generation, params),
      });
    case S.COMPLETE:
      return executeCompleteStep(runId, {
        activeMonitors,
        blockedRunError: (message, reason) => new BlockedRunError(message, reason),
        broadcastFn,
        createEngineDecision,
        executeNoChangeGate,
        executePublishGateReviewPlan,
        executeReadyGate,
        executeReviewGate,
        getDiffStat,
        interactiveLightweightSkipOutputs,
        isHumanGateEnabled,
        monitorTerminalError: (args) => new MonitorTerminalError(args),
        refreshRunLinks,
        stepPartialIO,
        deferTerminalSlotRelease: (params) => deferTerminalSlotRelease(runId, generation, params),
      });
    case S.CI_WATCH:
      return executeCIWatchStep(runId, {
        activeMonitors,
        applyChainedRunEngineFlags,
        broadcastFn,
        buildCIWatchChainedRunParams,
        hasValidPrNumber,
        loadProjectVarsOrNull,
        resolveCIWatchTerminalPatch,
        startRun,
        deferTerminalSlotRelease: (params) => deferTerminalSlotRelease(runId, generation, params),
      });
    case S.FINALIZE:
      return executeFinalizeStep(runId, {
        broadcastFn,
        latestResolvedHumanGateDecision,
        loadProjectVarsOrNull,
        readPreparedPackage,
        refreshRunLinks,
        stepPartialIO,
      });
    default:
      throw new Error(`Unknown step: ${step}`);
  }
}

// ─── Slot process cleanup on prepare failure ───

export async function cleanupSlotProcesses(slotId: string): Promise<void> {
  const vars = await loadSlotVars(slotId);
  let runtimeDir = '.agent';
  try {
    const pv = await loadProjectVars(vars.projectName);
    runtimeDir = pv.runtimeDir;
  } catch (err) {
    // Legacy project metadata may be absent while failure cleanup still needs
    // to target the default agent runtime directory.
    console.warn(
      `[run-engine] cleanup using default runtime dir for ${slotId}: ${(err as Error).message.slice(0, 200)}`,
    );
  }
  const rd = `${vars.remoteRepo}/${runtimeDir}`;
  const port = vars.resourceVars.port;

  // The shared prepare-scope reap verifies the recorded identity, so stale or
  // recycled identities cannot signal an unrelated process group. Its failure
  // must not skip the pidfile and port kills below; both are reported.
  const reapError = await reapSlotPrepareScope(vars, {
    identityPath: prepareIdentityPath(vars.remoteRepo, runtimeDir),
  }).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  const killCmd = [
    'set -u',
    // Kill later process-specific identities when their pidfiles exist.
    `for pf in launcher.pid browser.pid chromium.pid webpack.pid; do`,
    `  pidfile="${rd}/$pf";`,
    `  if [ -f "$pidfile" ]; then`,
    `    p=$(cat "$pidfile");`,
    `    if [ -n "$p" ] && kill "$p" 2>/dev/null; then echo "killed $pf ($p)"; fi;`,
    `  fi;`,
    `done`,
    // Kill webpack by dev-server port
    port
      ? `if pids=$(lsof -ti ":${port}" 2>/dev/null); then if [ -n "$pids" ]; then kill $pids; fi; else rc=$?; if [ "$rc" -ne 1 ]; then exit "$rc"; fi; fi`
      : ':',
    // Clean pid files
    `rm -f "${rd}/browser.pid" "${rd}/chromium.pid" "${rd}/extension.id" "${rd}/launcher.pid" "${rd}/preflight.pgid" "${rd}/webpack.pid"`,
  ].join('\n');

  const result = await execOnSlot(vars, killCmd);
  const killError =
    result.exitCode !== 0
      ? result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`
      : null;
  if (reapError || killError) {
    throw new Error(
      `slot cleanup failed for ${slotId}: ${[reapError, killError].filter(Boolean).join('; ')}`,
    );
  }
  console.log(`[run-engine] cleaned up slot processes for ${slotId}`);
}

// ─── Helpers ───

function findStartStep(run: Run, steps: string[]): number {
  for (let i = 0; i < steps.length; i++) {
    const step = run.steps.find((s) => s.name === steps[i]);
    if (!step || step.status !== 'done') return i;
  }
  return steps.length;
}

async function isHumanGateEnabled(
  project: string,
  flowType: FlowType,
  mode?: 'interactive' | 'autonomous' | 'validation',
): Promise<boolean> {
  const pv =
    mode === undefined && flowType !== 'fix-bug'
      ? await loadProjectVarsOrNull(project, 'human gate config')
      : null;
  return humanGateEnabled(flowType, mode, pv?.projectJson);
}

async function executeNoChangeGate(runId: string): Promise<void> {
  const current = getRun(runId)!;
  const disposition = current.metrics.disposition;
  if (!isNoCodeTerminalDisposition(disposition)) return;
  const noChangeDisposition: 'already_fixed' | 'not_reproducible' = disposition;

  const report = await readWorkerReport(runId);
  const monitorSignal = current.steps.find((step) => step.name === S.MONITOR)?.outputs
    ?.workerSignal as { reason?: string } | undefined;
  let artifactManifest: EvidenceManifestEntry[] | undefined;
  if (current.taskFile) {
    try {
      artifactManifest = await retainedRunArtifactManifest(getRun(runId)!);
    } catch (err) {
      console.warn(
        `[run-engine] no-change gate artifact scan failed for ${runId.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
      );
    }
  }

  const { desc, payload } = buildNoChangeGateInputs({
    disposition: noChangeDisposition,
    ticketOrPr: current.ticketOrPr,
    monitorReason: monitorSignal?.reason,
    evidence: current.metrics.terminalEvidence,
    report,
    artifactManifest,
    skippedLocalCheck: releasedNoChangeChecks(current)?.some((check) => check.status === 'missing'),
  });

  const actionId = await createEngineDecision(
    runId,
    'no_change',
    desc,
    [
      {
        id: 'accept-no-change',
        label: `Accept — ${noChangeDispositionLabel(noChangeDisposition)}`,
        style: 'primary',
      },
      { id: 'reject-retry', label: 'Reject — retry reproduction', style: 'secondary' },
      { id: 'mark-blocked', label: 'Mark blocked — insufficient evidence', style: 'danger' },
    ],
    payload,
  );

  if (actionId === 'accept-no-change') {
    updateRunStep(runId, S.HUMAN_GATE, {
      detail: `Accepted no-change result: ${noChangeDisposition}`,
    });
    console.log(
      `[run-engine] run ${runId.slice(0, 8)} — accepted no-change disposition ${noChangeDisposition}`,
    );
    return;
  }

  const latest = getRun(runId)!;
  const message = noChangeRejectionMessage(
    actionId as 'reject-retry' | 'mark-blocked',
    current.ticketOrPr,
  );
  updateRun(runId, {
    error: message,
    metrics: { ...latest.metrics, outcome: 'partial' },
  });
  throw new BlockedRunError(message, actionId);
}

function payloadKind(payload: RunDecisionPayload | null | undefined): string {
  if (!payload || typeof payload !== 'object') return 'unknown';
  const kind = (payload as { kind?: unknown }).kind;
  return typeof kind === 'string' && kind.trim() ? kind : 'unknown';
}

/** Reconstruct step outputs from decision data when recovery skips a step. */
function reconstructStepOutputs(run: Run, stepName: string): Record<string, unknown> | null {
  if (stepName === S.HUMAN_GATE) {
    const gateDecision = [...run.decisions]
      .reverse()
      .find(
        (d) =>
          (d.type === 'engine_human_gate' || d.type === 'engine_review_posting') && d.resolvedAt,
      );
    if (!gateDecision || gateDecision.resolvedAction === 'superseded') return null;
    const waitMs =
      gateDecision.resolvedAt && gateDecision.createdAt
        ? new Date(gateDecision.resolvedAt).getTime() - new Date(gateDecision.createdAt).getTime()
        : undefined;
    return {
      resolvedAction: gateDecision.resolvedAction ?? null,
      waitDurationMs: waitMs,
      gatePayloadSummary: payloadKind(gateDecision.payload),
      recoveredFromRestart: true,
    };
  }
  return null;
}
