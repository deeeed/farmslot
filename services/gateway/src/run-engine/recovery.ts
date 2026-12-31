// run-engine/recovery.ts — restart recovery and orphan slot reconciliation.

import {
  type AgentContext,
  type ArtifactRef,
  contextIdFor,
  Events,
  type FlowType,
  isCompletionPrerequisiteFailure,
  isGateParkInFlightOrFreed,
  isHeldForResultDecision,
  isSettledBlockedRun,
  isSettledCompletionFailure,
  isStaleReceiptSendBackHold,
  pendingResultDecision,
  PipelineSteps,
  pipelineStepsForRun,
  refusedCompletionStep,
  type ReviewGatePayload,
  type Run,
  type RunArtifactBundleRef,
  type RunCreateParams,
  type RunStep,
  type SubStepRecord,
  workerRoleForFlow,
} from '@farmslot/protocol';

import type { ProjectVars, RawProjectJson, SlotVars } from '../core/config.js';
import {
  currentReleaseGatewayInstance,
  type FarmStatusSlotRow,
  RUN_CLEANUP_TOKEN_PREFIX,
  type RunCleanupIntent,
  runCleanupTokenIntent,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASE_GATEWAY_INSTANCE,
  SLOT_RELEASING_SINCE,
} from '../core/state.js';
import {
  activeRunSlotIds,
  isActiveSlotHolder,
  slotPinIsRequestOnly,
} from '../dispatch/slot-scoring.js';
import { onNodeConnected } from '../fleet/machine-registry.js';
import { prepareIsPinned } from '../projects/pinned-prepare-policy.js';
import { isWorkspaceExecutionRun } from '../review-workspaces/admission.js';
import { STEP_TO_STATUS } from '../run-lifecycle/step-status.js';
import {
  runnerNeedsPostLaunchPrompt,
  runnerResolvesPreTaskLaunchBlockers,
} from '../runners/registry.js';
import { runDecisionWaitingStatus, type RunProgressObservation } from '../runners/run-progress.js';
import { runnerSessionContextPatch } from '../runners/session-record.js';
import { isLeakedGatewayTestRun } from '../runs/test-run-leak.js';
import { runWithSystemOriginator } from '../security/work-originator.js';
import { withSourcePlanning } from '../sources/runtime.js';

import { pendingDecisionForRun } from './decision-projection.js';
import { pendingReviewContinuation } from './gate-policy.js';
import { leadCloseInterrupted } from './lead-driven-state.js';
import * as orphanHold from './orphan-owner-hold.js';
import { REFUSED_TRIAL_CLEANUP_OWED } from './orphan-owner-hold.js';
import { logOrphanReset, resetOrphanedSlot } from './orphan-slot-reset.js';
import { pinnedDispatchRefusal } from './pinned-prepare.js';
import {
  publicationFinalizationAction,
  shouldResumePublicationGate,
} from './publication-finalization.js';
import { requiresPublicationApproval } from './publication-policy.js';
import {
  publicationReviewRecoveryNeedsReplay,
  type PublicationReviewRecoveryResult,
  reviewerContextNeedsRecovery,
} from './recover-inflight-reviews.js';
import { restartReentersReviewFix } from './review-fix-wait.js';
import { reviewPostingActions } from './review-gate.js';
import { recoveryReviewPlanForActiveFix } from './review-plan.js';
import { runSupersededSince } from './run-generation.js';
import {
  holdRunOnWorkerLeftRunningCard,
  REPLAY_STEP_ACTION,
  WORKER_LEFT_RUNNING_DECISION,
} from './worker-left-running.js';

const S = PipelineSteps;
const RECONCILE_INTERVAL_MS = 60_000; // 60s
let orphanReconcileInFlight: Promise<void> | undefined;

type PublicationReviewRecoveryState = NonNullable<
  NonNullable<Run['engineState']>['publishGate']
>['reviewRecovery'];

interface FleetSlotSnapshot {
  slot: string;
  lifecycle: string;
  phase?: string | null;
  agent?: string;
  slotEpoch?: number;
  currentRunId?: string | null;
  cleanupRunId?: string | null;
}

interface FleetSnapshot {
  slots: FleetSlotSnapshot[];
}

interface ChainedRunSpec {
  flowType: FlowType;
  createParams: RunCreateParams;
  updateFields: Partial<Run>;
  engineFlags: { skipPrepare?: true; warmSessionReuse?: true };
}

interface ReviewArtifactsSnapshot {
  recommendation: string;
  hasReview: boolean;
  reviewMd: string;
  lineComments: Array<{ path: string; line: number; body: string; severity: string }>;
}

/**
 * What resuming an interrupted cancel did. `busy`: a transition or teardown holds it now, so the
 * fence waits for a later pass. `refused`: the run or the fence moved. `not-finished`: the finish
 * settled the cleanup hold the live cancel settles on failure, which the occupied-slot retry then
 * retries (a replay intent loses its replay hold there, as the live cancel's would).
 */
export type InterruptedCancelResult =
  | { kind: 'finished' }
  | { kind: 'busy' | 'refused' | 'not-finished'; reason: string };

/** A cancel's run-cleanup fence a previous gateway left, as reconcile observed it. */
export interface InterruptedCancelFence {
  intent: RunCleanupIntent;
  token: string;
  instance: string;
  releasingSince: unknown;
  slotEpoch: number;
}

export interface RunRecoveryCollaborators {
  observeRunProgress?: (run: Run) => Promise<RunProgressObservation>;
  listRuns: (params: { active: true }) => { runs: Run[] };
  loadFleetStatus: (force?: boolean) => Promise<FleetSnapshot>;
  /**
   * Whether a terminal run's teardown currently owns this slot's lifecycle.
   *
   * Injected so the reconciler stays testable, and so a validation gateway that
   * runs no engine can answer `false` for every slot.
   */
  isTerminalTeardownInFlight: (slotId: string) => boolean;
  readSlotRow?: (slotId: string) => Promise<Readonly<FarmStatusSlotRow> | null>;
  /** Raw slot-row read, for teardown bookkeeping the fleet contract omits. */
  readSlotField: (slotId: string, field: string) => Promise<unknown>;
  getRun: (runId: string) => Run | undefined;
  updateRun: (runId: string, fields: Partial<Run>) => void;
  /**
   * Stop a run's own tmux workers, as cancel's teardown does; null once none is
   * left alive, else why one may still be (live, or liveness unknown).
   */
  stopRunOwnedWorkers: (run: Run) => Promise<string | null>;
  updateRunStep: (runId: string, stepName: string, fields: Partial<RunStep>) => void;
  broadcast: (event: string, payload: unknown) => void;
  copyWorkerArtifacts: (runId: string) => Promise<void>;
  readReviewArtifacts: (runId: string) => Promise<ReviewArtifactsSnapshot>;
  loadProjectVarsOrNull: (
    project: string,
    context: string,
    runId?: string,
  ) => Promise<ProjectVars | null>;
  retainedRunArtifactManifest: (run: Run) => Promise<ArtifactRef[]>;
  readTaskArtifactText: (
    taskFile: string | null | undefined,
    filename: string,
  ) => Promise<string | undefined>;
  setPrHealthOverlay: (
    slotId: string,
    overlay: {
      pr: number;
      conflict: boolean;
      ciPassed: number;
      ciFailed: number;
      ciPending: number;
      ciTotal: number;
      updatedAt: string;
    },
  ) => void;
  buildCIWatchChainedRunParams: (
    run: Run,
    dispatchAction: string | null | undefined,
    ciRepo?: string | null,
  ) => ChainedRunSpec | null;
  createRun: (params: RunCreateParams) => Run;
  applyChainedRunEngineFlags: (
    runId: string,
    flags: { skipPrepare?: true; warmSessionReuse?: true },
  ) => void;
  startRun: (runId: string) => Promise<void>;
  reconstructStepOutputs: (run: Run, stepName: string) => Record<string, unknown> | null;
  loadSlotVars: (slotId: string) => Promise<SlotVars>;
  getProjectFieldRaw: (projectJson: RawProjectJson, field: string) => unknown;
  expandTemplate: (template: string, slotVars: SlotVars, projectVars?: ProjectVars) => string;
  clearStalePrepareProcess: (
    slotVars: SlotVars,
    pidPath: string,
    context: string,
    cleanupPatterns: string[],
  ) => Promise<boolean>;
  expandHook: (
    hookName: string,
    projectJson: RawProjectJson,
    slotVars: SlotVars,
    projectVars: ProjectVars,
  ) => string;
  execOnSlot: (
    slotVars: SlotVars,
    command: string,
  ) => Promise<{ exitCode: number; stdout: string }>;
  getProjectField: (projectJson: RawProjectJson, field: string) => string;
  setRunFlags: (runId: string, flags: { warmRecovery?: true }) => void;
  resetSlot: (slotId: string) => Promise<void>;
  retryOccupiedRunSlot: (slotId: string) => Promise<boolean>;
  /** Start a refused trial's owed slot teardown again; it reports its own failure. */
  finishRefusedTrialCleanup?: (run: Run) => void;
  /**
   * The reconciler's pass over an occupied hold: reclaim it when its run is terminal or
   * gone, else retry its cleanup. Absent, the pass only retries the cleanup.
   */
  reconcileOccupiedHold?: (slotId: string) => Promise<boolean>;
  /**
   * Run a workspace recovery that a restart interrupted once more, from fresh workspace evidence.
   * Settles in the background: startup does not wait for the slot's git work.
   */
  resumeInterruptedRecovery: (slotId: string) => void;
  /**
   * Conditional reset: `predicate` runs INSIDE the serialized slot write, so
   * the check and the write cannot be split by a concurrent release. The
   * orphan reconciler uses this only when no release owns the row. An
   * interrupted release is held until real checkout cleanup is verified.
   */
  resetSlotIf: (
    slotId: string,
    predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
  ) => Promise<boolean>;
  /**
   * Restore Git a blind trial left isolated on `slotId` while `stillOwned` holds, before the
   * orphan reset publishes it ready, finishing any restore `released` runs left unfinished.
   * False keeps the slot as it is. The orphan pass runs it behind the slot's releasing fence
   * and does not wait for it. Rejects when the node admitted the restore command but its outcome
   * is unknown: the fence stays, and once it is stale the reconcile pass (or a restart) turns it
   * into a hold with cleanup marked unconfirmed, never a ready slot.
   */
  restoreLeftoverBlindTrialGit?: (
    slotId: string,
    stillOwned: (slot: Readonly<Record<string, unknown>>) => boolean,
    released: readonly unknown[],
  ) => Promise<boolean>;
  /** Conditional field write, for stamping a releasing fence that carries no age. */
  updateSlotStatusIf: (
    slotId: string,
    predicate: (slot: Readonly<Record<string, unknown>>) => boolean,
    fields: Record<string, unknown>,
  ) => Promise<boolean>;
  quarantineLeakedRun: (run: Run) => Promise<unknown>;
  reconcileRunAgentRuntime?: (run: Run) => Promise<void>;
  /** The runner's own evidence that an interrupted DISPATCH's task prompt was accepted. */
  dispatchPromptAccepted?: (run: Run, worker: AgentContext) => Promise<boolean>;
  /** The node this slot's commands need when it isn't connected, else null. */
  absentExecutionNode?: (slotId: string) => Promise<string | null>;
  /**
   * Read-only census of an interrupted release's checkout on `slotId`: what is still live
   * there, else null. Refuses when the run is no longer bound to that slot.
   */
  releaseFenceBlocker?: (run: Run, slotId: string) => Promise<string | null>;
  /**
   * Ownership check for a cancel's replay fence a restart interrupted. A replay hold keeps the
   * checkout and its survivors, as the cancel itself did, so it needs no quiescence census.
   */
  cancelledReplayBlocker?: (run: Run, slotId: string) => Promise<string | null>;
  /**
   * Finish a cancel's slot cleanup that a gateway restart interrupted, while the row still holds
   * exactly the fence observed here.
   */
  resumeInterruptedCancel?: (
    run: Run,
    slotId: string,
    fence: InterruptedCancelFence,
  ) => Promise<InterruptedCancelResult>;
  /** Settles when the node connects, or rejects when its reconnect wait runs out. */
  waitForExecutionNode?: (machine: string) => Promise<void>;
  /** Clear a run error that only settled native workers carry, from recorded state. */
  clearSettledWorkerError?: (runId: string) => void;
  /** Finish the engine's own stale-receipt send-back; reports its own failures. */
  resumeStaleReceiptHold: (run: Run) => Promise<void>;
  rearmHandoffAutoRecovery: (run: Run) => (() => void) | undefined;
  rearmPublicationReviewRecovery: (
    run: Run,
    options?: { replayPending?: boolean },
  ) => (() => void) | undefined;
  recoverInflightPublicationReviews: (
    runId: string,
    slotId: string,
  ) => Promise<PublicationReviewRecoveryResult>;
  replayHumanGate: (runId: string) => Promise<void>;
  resumeHeldPublicationGate: (runId: string) => Promise<void>;
}

export async function markTerminalReviewArtifactOperatorRequired(
  deps: Pick<RunRecoveryCollaborators, 'updateRun' | 'getRun' | 'observeRunProgress'>,
  run: Run,
  message: string,
  recoveryForensics?: PublicationReviewRecoveryState,
): Promise<void> {
  const generation = run.engineState?.generation ?? 0;
  const progress = await (deps.observeRunProgress?.(run) ??
    Promise.resolve({ kind: 'unproven' as const }));
  const current = deps.getRun(run.id);
  if (runSupersededSince(current, generation)) return;
  const now = new Date().toISOString();
  const previous = recoveryForensics ?? current!.engineState?.publishGate?.reviewRecovery;
  const engineState = {
    ...current!.engineState,
    publishGate: {
      ...current!.engineState?.publishGate,
      reviewRecovery: {
        status: 'operator-required' as const,
        attempts: Math.max(1, previous?.attempts ?? 0),
        startedAt: previous?.startedAt ?? now,
        updatedAt: now,
        lastError: message.slice(0, 200),
      },
    },
  };
  deps.updateRun(run.id, {
    status: runDecisionWaitingStatus({ ...current!, engineState }, progress, 'review_artifact'),
    engineState,
  });
}

function terminalReviewRecoveryMessage(result: PublicationReviewRecoveryResult): string {
  return result.terminalErrors.map((error) => error.message).join('; ');
}

function readCiRepo(projectJson: RawProjectJson | undefined): string | undefined {
  const ci = projectJson?.ci;
  if (!ci || typeof ci !== 'object') return undefined;
  const repo = (ci as { repo?: unknown }).repo;
  return typeof repo === 'string' ? repo : undefined;
}

export function recoveryHealthIsReady(
  result: { exitCode: number; stdout: string },
  readyIndicator?: string | null,
): boolean {
  if (result.exitCode !== 0) return false;
  const value = result.stdout.trim();
  if (!value) return false;
  return readyIndicator ? value === readyIndicator : true;
}

export function isPublicationReviewRecoveryHeld(run: Run): boolean {
  if (run.status === 'human-gating') return true;
  if (
    !['blocked', 'review-failed', 'reconciling', 'fixing', 'reviewing', 'monitoring'].includes(
      run.status,
    )
  )
    return false;
  if (run.engineState?.publishGate?.reviewRecovery?.status === 'operator-required') return true;
  // A review request consumes its decision while HUMAN_GATE still owns the await.
  // Restart must keep observing that reviewer even before another decision exists.
  if (run.steps.some((step) => step.name === S.HUMAN_GATE && step.status === 'running'))
    return true;
  return run.decisions.some(
    (decision) => decision.type === 'engine_human_gate' && !decision.resolvedAt,
  );
}

export function hasRecoverablePublicationReviewer(run: Run): boolean {
  const reviews = run.engineState?.publishGate?.reviews ?? [];
  return (run.agentContexts ?? []).some((context) =>
    reviewerContextNeedsRecovery(context, reviews, { includeFailed: true, includeBlocked: true }),
  );
}

export function hasPendingPublicationReviewContinuation(run: Run): boolean {
  return pendingReviewContinuation(run.engineState?.publishGate?.reviews ?? []) !== undefined;
}

/**
 * Whether a prepare step's recorded sub-steps show prepare ran to completion.
 *
 * Every prepare that finishes its configured phases ends with a terminal
 * `health` sub-step — either a resolved value (`Health check — OK`) or a
 * profile skip (`Health check skipped …`). A prepare interrupted mid-flight
 * leaves the last sub-step as an earlier phase (`preflight`, `deps`, …) or an
 * in-progress health detail (`Verifying health…`, `Trying unlock…`), none of
 * which start with `Health check`.
 *
 * Recovery only trusts a post-restart health check when this returns true: a
 * live artifact health probe on a slot whose preflight never completed is not
 * evidence the slot was actually prepared (browser/webpack may be dead while a
 * stale artifact still satisfies a weak health hook).
 */
export function prepareSubstepsShowCompletion(prepareStep: RunStep | undefined): boolean {
  const outputs = prepareStep?.outputs as { subSteps?: SubStepRecord[] } | undefined;
  const subSteps = outputs?.subSteps;
  if (!Array.isArray(subSteps) || subSteps.length === 0) return false;
  const last = subSteps[subSteps.length - 1];
  return last.name === 'health' && (last.detail?.startsWith('Health check') ?? false);
}

/**
 * What startup recovery does with an active run. A held result decision is only re-presented: a
 * restart never resumes its engine or runtime (ADR-065 Amendment 7). The hold behind the engine's
 * own send-back continues it. A retained refused completion or interrupted lead close is never
 * re-entered; a failed one is re-projected when it delivered. Any other failed run has ended.
 */
export function restartDisposition(
  run: Run,
): 'recover' | 'present-decision' | 'resume-send-back' | 'retain' {
  if (isStaleReceiptSendBackHold(run)) return 'resume-send-back';
  if (isHeldForResultDecision(run)) return 'present-decision';
  if (isCompletionPrerequisiteFailure(run))
    return run.status === 'failed' ? 'present-decision' : 'retain';
  return run.status === 'failed' || leadCloseInterrupted(run) ? 'retain' : 'recover';
}

/**
 * Re-present each held run's result decision, and re-project a retained refused
 * completion that delivered a result with the same predicate (ADR-065 Amendment 7).
 */
export async function representResultDecisions(runs: Run[]): Promise<void> {
  const { holdRunForResultDecision, representResultDecision, runDeliveredResult } =
    await import('../run-completion/result-decision.js');
  for (const run of runs) {
    try {
      const refused = refusedCompletionStep(run);
      const stoppedAt = refused?.name === PipelineSteps.FINALIZE ? 'finalize' : 'complete';
      const reason = refused?.detail ?? run.error ?? 'A completion prerequisite was refused.';
      if (isHeldForResultDecision(run)) {
        // A completion send-back cut short by the restart left no decision: hold it again.
        if (!pendingResultDecision(run) && refused)
          await holdRunForResultDecision(run.id, stoppedAt, reason);
        else await representResultDecision(run.id);
        continue;
      }
      if (!refused || isSettledCompletionFailure(run) || !runDeliveredResult(run)) continue;
      const emitted = Boolean(run.analyticsEmittedAt);
      const held = await holdRunForResultDecision(run.id, stoppedAt, reason, {
        settlingStatus: 'failed',
        // The run's next terminal record is emitted again.
        patch: { analyticsEmittedAt: undefined },
      });
      if (held && emitted) {
        const { recordHeldResultAnalytics } = await import('../runs/analytics.js');
        await recordHeldResultAnalytics(held);
      }
    } catch (error) {
      console.warn(
        `[run-engine] result decision for ${run.id.slice(0, 8)} not re-presented: ${(error as Error).message}`,
      );
    }
  }
}

/**
 * The worker of a DISPATCH a restart interrupted after its task may have left the gateway. The
 * step writes `promptDeliveryStartedAt` durably just before the launch or keys that hand it over,
 * and a stamp older than the step belongs to an earlier attempt. No worker: the task was not sent.
 */
function workerWithPromptSent(run: Run): AgentContext | undefined {
  const dispatch = run.steps.find((step) => step.name === S.DISPATCH);
  const workerRole = workerRoleForFlow(run.flowType);
  const worker = workerRole
    ? run.agentContexts?.find((context) => context.id === contextIdFor(workerRole))
    : undefined;
  return dispatch?.status === 'running' &&
    dispatch.startedAt &&
    worker?.promptDeliveryStartedAt &&
    worker.promptDeliveryStartedAt >= dispatch.startedAt
    ? worker
    : undefined;
}

/**
 * How far an interrupted DISPATCH got with its task, read after runtime reconciliation (which
 * promotes a live `launching` worker to `working`). The step records `promptDeliveryVerifiedAt`
 * on its outputs once delivery is verified: a fleet refresh rewrites the slot's agent but not that,
 * and a record older than this attempt's marker belongs to an earlier attempt.
 */
async function interruptedDispatchDelivery(
  deps: Pick<RunRecoveryCollaborators, 'dispatchPromptAccepted'>,
  run: Run,
  worker: AgentContext | undefined,
  slotAgent: string | undefined,
  reconcileFailed: boolean,
): Promise<'unsent' | 'delivered' | 'uncertain'> {
  // A warm handoff or branch nudge has no dispatchExecute record: its claim's `working` decides.
  // One that fell back to a cold dispatch has the record, and that claim proves nothing.
  const flags = run.engineState?.flags;
  if (
    slotAgent === 'working' &&
    (flags?.nudgeReuse || (flags?.warmSessionReuse && flags.warmHandoffSucceeded !== false))
  )
    return 'delivered';
  if (!worker) return 'unsent';
  const dispatch = run.steps.find((step) => step.name === S.DISPATCH);
  const verifiedAt = dispatch?.outputs?.promptDeliveryVerifiedAt;
  if (
    typeof verifiedAt === 'string' &&
    worker.promptDeliveryStartedAt &&
    verifiedAt >= worker.promptDeliveryStartedAt
  )
    return 'delivered';
  if (reconcileFailed) return 'uncertain';
  if (
    worker.status === 'working' &&
    !runnerNeedsPostLaunchPrompt(worker.runner) &&
    !runnerResolvesPreTaskLaunchBlockers(worker.runner)
  )
    return 'delivered';
  try {
    if (await deps.dispatchPromptAccepted?.(run, worker)) return 'delivered';
  } catch (err) {
    console.warn(
      `[run-engine] prompt handoff probe failed for ${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
    );
    return 'uncertain';
  }
  // Reconciliation found no runner and it left no signal: nothing to double-deliver to.
  return worker.status === 'blocked' || worker.status === 'failed' ? 'unsent' : 'uncertain';
}

/** A DISPATCH that recovery completes leaves its worker as the step's own end would. */
function adoptedWorkerContexts(run: Run): AgentContext[] | undefined {
  const workerRole = workerRoleForFlow(run.flowType);
  return run.agentContexts?.map((context) =>
    workerRole && context.id === contextIdFor(workerRole)
      ? {
          ...context,
          status: context.status === 'launching' ? 'working' : context.status,
          ...(context.runnerSessionCapturedAt
            ? {}
            : runnerSessionContextPatch(
                {
                  runnerSessionId: context.runnerSessionId ?? null,
                  runnerSessionPath: context.runnerSessionPath ?? null,
                },
                'dispatch adoption',
              )),
        }
      : context,
  );
}

/** Recovery's first action for this run is a command on its execution node. */
const recoveryNeedsNode = (run: Run): boolean =>
  (run.status === 'dispatching' &&
    run.transport !== 'native' &&
    Boolean(workerWithPromptSent(run))) ||
  restartReentersReviewFix(run);

/**
 * The order recovery takes runs in. An interrupted delivery or review-fix wait on an absent node
 * waits for it, but only after every other run has recovered: REVIEW itself gives a node 15 s, then
 * fails while the worker is still fixing. Each node's runs share one wait and no node waits on
 * another. `waitErrors` keeps why a node never came back, by run.
 */
async function* runsInRecoveryOrder(
  deps: RunRecoveryCollaborators,
  runs: Run[],
  waitErrors: Map<string, string>,
): AsyncGenerator<Run> {
  const byNode = new Map<string, Array<{ run: Run; status: Run['status']; generation: number }>>();
  for (const run of runs) {
    const machine =
      run.slotId && recoveryNeedsNode(run) && deps.waitForExecutionNode
        ? await deps.absentExecutionNode?.(run.slotId)
        : null;
    if (machine) {
      const held = { run, status: run.status, generation: run.engineState?.generation ?? 0 };
      byNode.set(machine, [...(byNode.get(machine) ?? []), held]);
    } else yield run;
  }
  const waits = new Map(
    [...byNode.keys()].map((machine) => [
      machine,
      deps.waitForExecutionNode!(machine).then(
        () => ({ machine, error: undefined }),
        (err: Error) => ({ machine, error: err.message.slice(0, 200) }),
      ),
    ]),
  );
  while (waits.size > 0) {
    const { machine, error } = await Promise.race(waits.values());
    waits.delete(machine);
    for (const { run, status, generation } of byNode.get(machine) ?? []) {
      // The wait can outlast an operator's cancel, pause or replay.
      const current = deps.getRun(run.id);
      if (current?.status !== status || runSupersededSince(current, generation)) continue;
      if (error) waitErrors.set(run.id, error);
      yield current;
    }
  }
}

/** A held run waits for a person, unless the engine was still sending it back by itself. */
async function recoverHeldRuns(deps: RunRecoveryCollaborators, active: Run[]): Promise<void> {
  const held = active.filter((run) => restartDisposition(run) === 'present-decision');
  for (const run of active)
    if (restartDisposition(run) === 'resume-send-back') void deps.resumeStaleReceiptHold(run);
  if (held.length) await representResultDecisions(held);
}

export async function recoverActiveRuns(deps: RunRecoveryCollaborators): Promise<void> {
  const { runs: active } = deps.listRuns({ active: true });
  if (active.length === 0) {
    await reconcileOrphanedSlots(deps);
    return;
  }

  const recoverable: Run[] = [];
  for (const run of active) {
    if (restartDisposition(run) !== 'recover') continue;
    if (isLeakedGatewayTestRun(run)) {
      console.warn(
        `[run-engine] skipping recovery for leaked gateway test run ${run.id.slice(0, 8)}`,
      );
      await deps.quarantineLeakedRun(run);
    } else {
      recoverable.push(run);
    }
  }
  await recoverHeldRuns(deps, active);
  if (recoverable.length === 0) {
    await reconcileOrphanedSlots(deps);
    return;
  }

  const fleet = await deps.loadFleetStatus();
  const deferSlotBoundRecovery = fleet.slots.length === 0 && recoverable.some((run) => run.slotId);
  if (deferSlotBoundRecovery) {
    console.warn('[run-engine] deferring slot-bound recovery: fleet snapshot is empty');
  }
  console.log(`[run-engine] recovering ${recoverable.length} active run(s)`);

  const nodeWaitErrors = new Map<string, string>();
  const ordered = runsInRecoveryOrder(
    deps,
    recoverable.filter((run) => !deferSlotBoundRecovery || !run.slotId),
    nodeWaitErrors,
  );
  for await (const run of ordered) {
    if (
      run.engineState?.publishGate?.reviewRecovery?.status === 'watching' &&
      !isPublicationReviewRecoveryHeld(run)
    ) {
      run.engineState = {
        ...run.engineState,
        publishGate: {
          ...run.engineState.publishGate,
          reviewRecovery: undefined,
        },
      };
      deps.updateRun(run.id, { engineState: run.engineState });
    }
    const expectedSteps = pipelineStepsForRun(run);
    if (expectedSteps) {
      const existingNames = new Set(run.steps.map((s) => s.name));
      for (const stepName of expectedSteps) {
        if (!existingNames.has(stepName)) {
          const idx = expectedSteps.indexOf(stepName);
          const insertAt = Math.min(idx, run.steps.length);
          run.steps.splice(insertAt, 0, { name: stepName, status: 'pending' });
          console.log(`[run-engine] backfilled step '${stepName}' for run ${run.id.slice(0, 8)}`);
        }
      }
      deps.updateRun(run.id, { steps: run.steps });
    }
    // Before any branch below can skip runtime reconciliation, and without the execution node.
    deps.clearSettledWorkerError?.(run.id);

    if (run.status === 'paused') {
      console.log(`[run-engine] run ${run.id.slice(0, 8)} — paused, skipping recovery`);
      continue;
    }
    // Restart never retries a dispatch whose owning transport has not confirmed
    // delivery. Retain the marker and lease until explicit reconciliation.
    if (
      run.steps.some(
        (step) =>
          step.outputs?.promptDeliveryUncertain || step.outputs?.nativeWorkerOperationUncertain,
      ) &&
      // Its card is the explicit reconciliation: re-present that below.
      !run.decisions.some((d) => !d.resolvedAt && d.type === WORKER_LEFT_RUNNING_DECISION)
    )
      continue;
    if (
      run.engineState?.publishGate?.reviewRecovery?.status === 'operator-required' &&
      !shouldResumePublicationGate(run) &&
      !run.decisions.some((decision) => !decision.resolvedAt)
    )
      continue;

    // A block can coexist with a progressing worker. Its pipeline is exhausted,
    // but that does not grant restart permission to complete or redeliver it.
    if (
      ['monitoring', 'reviewing', 'fixing', 'reconciling'].includes(run.status) &&
      run.metrics.outcome === 'partial' &&
      run.error &&
      run.steps.every((step) => step.status === 'done' || step.status === 'skipped')
    )
      continue;
    if (isWorkspaceExecutionRun(run)) {
      if (run.status === 'blocked') continue;
      // Native command/lease identities and workspace manifests reconcile inside the
      // resource-specific pipeline. Slot watchers cannot observe this execution.
      deps.startRun(run.id).catch((error) => {
        console.error(
          `[run-engine] workspace review recovery failed for ${run.id}: ${String(error)}`,
        );
      });
      continue;
    }

    // ADR-054 `free-slot`: the park published this run's slot for dispatch and
    // another run may already own it. Every slot-bound recovery below would act
    // on that foreign slot — reconciling agent runtime against its worker,
    // replaying the human gate on it, or re-arming publication-review recovery
    // there. A gate park is a durable wait like `paused`, so it is skipped the
    // same way. The pending decision is still re-broadcast, which touches no
    // slot, so clients keep showing the run waiting; resolving it stays refused
    // until a restore puts the run back on a slot.
    //
    // The in-flight predicate, not the occupancy one: a park interrupted after
    // its write-ahead record but before `slotFreedAt` stopped the worker on the
    // way down, and `run.resolveDecision` refuses that run for exactly as long.
    // Recovering it here would re-drive a gate the operator cannot answer.
    // `reconcileMachineParking` runs first (index.ts), so a free-slot intent
    // whose release did land is already finished by the time this reads it.
    if (isGateParkInFlightOrFreed(run)) {
      for (const decision of run.decisions.filter((candidate) => !candidate.resolvedAt)) {
        deps.broadcast(Events.RUN_DECISION_NEW, {
          runId: run.id,
          decision: pendingDecisionForRun(run, decision),
          slotId: run.slotId,
        });
      }
      console.log(
        `[run-engine] run ${run.id.slice(0, 8)} — gate-parked (slot freed for dispatch), skipping slot recovery`,
      );
      continue;
    }

    // Neither a held nor an accepted approval is a review/fix continuation.
    // Reattach the engine to its running HUMAN_GATE without replaying steps or
    // deleting task artifacts, ahead of every automatic review recovery branch.
    if (
      requiresPublicationApproval(run) &&
      shouldResumePublicationGate(run) &&
      run.steps.some((step) => step.name === S.HUMAN_GATE && step.status === 'running')
    ) {
      await deps.resumeHeldPublicationGate(run.id);
      continue;
    }

    // An active fix pass only exists while the latest extra-review has open
    // findings, so re-arming here is the in-flight loop resuming, not leftover
    // findings being resent. A run parked at the cap has no active fix
    // context and skips this branch.
    const recoveredFixPlan = recoveryReviewPlanForActiveFix(run);
    if (run.slotId && isPublicationReviewRecoveryHeld(run) && recoveredFixPlan) {
      const reviewSequence = run.engineState?.publishGate?.reviewSequence ?? [];
      const recoveredRun =
        reviewSequence.length > 0
          ? run
          : {
              ...run,
              engineState: {
                ...run.engineState,
                publishGate: {
                  ...run.engineState?.publishGate,
                  reviewSequence: recoveredFixPlan.sequence,
                  reviewSequenceContext: recoveredFixPlan.context,
                  reviewSequenceRequestedAt: new Date().toISOString(),
                },
              },
            };
      if (reviewSequence.length === 0) {
        deps.updateRun(run.id, { engineState: recoveredRun.engineState });
        if (recoveredFixPlan.note)
          deps.updateRunStep(run.id, S.HUMAN_GATE, {
            detail: recoveredFixPlan.note,
            outputs: {
              ...run.steps.find((step) => step.name === S.HUMAN_GATE)?.outputs,
              reviewRecoveryNote: recoveredFixPlan.note,
            },
          });
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — restored publication review plan for active fix pass${recoveredFixPlan.note ? `: ${recoveredFixPlan.note}` : ''}`,
        );
      }
      deps.rearmPublicationReviewRecovery(recoveredRun, { replayPending: true });
      continue;
    }

    // The original review verdict may have been persisted before the process
    // died, while the authorized fix/re-review continuation had not started.
    // There is no reviewer artifact left to ingest in that state: replay the
    // gate immediately so it resumes the persisted continuation itself.
    if (
      run.slotId &&
      isPublicationReviewRecoveryHeld(run) &&
      hasPendingPublicationReviewContinuation(run)
    ) {
      try {
        await deps.replayHumanGate(run.id);
      } catch (err) {
        console.warn(
          `[run-engine] run ${run.id.slice(0, 8)} — pending review continuation replay failed; re-arming: ${(err as Error).message.slice(0, 200)}`,
        );
        deps.rearmPublicationReviewRecovery(run, { replayPending: true });
      }
      continue;
    }

    // A gate-held reviewer survives a gateway restart in tmux, but the await
    // that owned it does not. Recover or re-arm that reviewer BEFORE generic
    // runtime reconciliation: reconciliation can otherwise observe a terminal
    // reviewer before the publish-gate await persists its result, after which
    // the stale human gate is rebroadcast and the completed review is never
    // ingested.
    if (
      run.slotId &&
      isPublicationReviewRecoveryHeld(run) &&
      hasRecoverablePublicationReviewer(run)
    ) {
      const recoveryForensics = run.engineState?.publishGate?.reviewRecovery
        ? { ...run.engineState.publishGate.reviewRecovery }
        : undefined;
      let recoveryResult: PublicationReviewRecoveryResult;
      try {
        recoveryResult = await deps.recoverInflightPublicationReviews(run.id, run.slotId);
      } catch (err) {
        console.warn(
          `[run-engine] run ${run.id.slice(0, 8)} — startup publication-review recovery failed: ${(err as Error).message.slice(0, 200)}`,
        );
        deps.rearmPublicationReviewRecovery(run);
        continue;
      }

      if (
        publicationReviewRecoveryNeedsReplay(recoveryResult, undefined, deps.getRun(run.id) ?? run)
      ) {
        try {
          await deps.replayHumanGate(run.id);
        } catch (err) {
          if (recoveryResult.terminalErrors.length > 0) {
            await markTerminalReviewArtifactOperatorRequired(
              deps,
              deps.getRun(run.id) ?? run,
              `${terminalReviewRecoveryMessage(recoveryResult)}; gate replay failed: ${(err as Error).message}`,
              recoveryForensics,
            );
            continue;
          }
          console.warn(
            `[run-engine] run ${run.id.slice(0, 8)} — recovered review gate replay failed; re-arming: ${(err as Error).message.slice(0, 200)}`,
          );
          deps.rearmPublicationReviewRecovery(run, { replayPending: true });
        }
        if (recoveryResult.terminalErrors.length > 0) {
          await markTerminalReviewArtifactOperatorRequired(
            deps,
            deps.getRun(run.id) ?? run,
            terminalReviewRecoveryMessage(recoveryResult),
            recoveryForensics,
          );
        }
        continue;
      }

      if (recoveryResult.terminalErrors.length > 0) {
        await markTerminalReviewArtifactOperatorRequired(
          deps,
          deps.getRun(run.id) ?? run,
          terminalReviewRecoveryMessage(recoveryResult),
          recoveryForensics,
        );
        continue;
      }

      if (deps.rearmPublicationReviewRecovery(run)) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — re-armed publication-review recovery`,
        );
      }
      continue;
    }

    // The review step owns its worker-fix await. Re-enter that same step so it
    // can consume the retained fix signal or re-arm its wait after a restart.
    // Treating `fixing` as a blocked decision state loses that continuation.
    // A drain lets the gateway exit during that wait on this same predicate.
    if (restartReentersReviewFix(run) && fleet.slots.some((slot) => slot.slot === run.slotId)) {
      deps.startRun(run.id).catch((err) => {
        console.error(
          `[run-engine] review-fix recovery failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
        );
      });
      continue;
    }

    let reconcileError = nodeWaitErrors.get(run.id);
    if (!reconcileError && deps.reconcileRunAgentRuntime && run.slotId) {
      try {
        await deps.reconcileRunAgentRuntime(run);
      } catch (err) {
        reconcileError = (err as Error).message.slice(0, 200);
        console.warn(
          `[run-engine] agent runtime reconciliation failed for ${run.id.slice(0, 8)}: ${reconcileError}`,
        );
      }
    }

    if (
      ['blocked', 'fixing', 'review-failed', 'reconciling', 'human-gating'].includes(run.status)
    ) {
      const unresolved = run.decisions.filter((d) => !d.resolvedAt);
      // A monitor that a step error parked only observes, so restart watches again (F328).
      const parked =
        unresolved.length === 1 && unresolved[0].type === WORKER_LEFT_RUNNING_DECISION
          ? unresolved[0]
          : undefined;
      const parkedMonitor = run.steps.find((s) => s.name === S.MONITOR);
      if (
        parked?.context?.step === S.MONITOR &&
        parkedMonitor?.status === 'failed' &&
        !parkedMonitor.outputs?.promptDeliveryUncertain &&
        !parkedMonitor.outputs?.nativeWorkerOperationUncertain
      ) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — re-entering the monitor a step error parked`,
        );
        deps.updateRunStep(run.id, S.MONITOR, { status: 'pending', detail: undefined });
        deps.updateRun(run.id, {
          status: 'monitoring',
          decisions: run.decisions.map((d) =>
            d.id === parked.id
              ? { ...d, resolvedAt: new Date().toISOString(), resolvedAction: REPLAY_STEP_ACTION }
              : d,
          ),
        });
        deps.startRun(run.id).catch((err) => {
          console.error(
            `[run-engine] parked monitor re-entry failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
          );
        });
        continue;
      }
      if (unresolved.length > 0) {
        for (const d of unresolved) {
          if (d.type === 'engine_review_posting' && run.taskFile) {
            try {
              await deps.copyWorkerArtifacts(run.id);
              const review = await deps.readReviewArtifacts(run.id);
              if (review.hasReview) {
                const pv = await deps.loadProjectVarsOrNull(run.project, 'run recovery', run.id);
                const ciRepo = readCiRepo(pv?.projectJson) ?? null;
                let recoveryArtifactManifest: ArtifactRef[] = [];
                let recoveryArtifactBundle: RunArtifactBundleRef | undefined;
                if (run.taskFile) {
                  try {
                    const retained = deps.getRun(run.id) ?? run;
                    recoveryArtifactManifest = await deps.retainedRunArtifactManifest(retained);
                    recoveryArtifactBundle =
                      retained.artifactBundle ?? retained.output?.artifactBundle;
                  } catch (err) {
                    console.warn(
                      `[run-engine] recovery artifact scan failed for ${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
                    );
                  }
                }

                const existingPayload = d.payload as ReviewGatePayload | undefined;
                const recoveredPayload: ReviewGatePayload = {
                  ...existingPayload,
                  kind: 'review',
                  prNumber: run.prNumber ?? null,
                  repo: ciRepo,
                  recommendation: review.recommendation,
                  reviewMd: review.reviewMd,
                  lineComments: review.lineComments,
                  artifactManifest:
                    recoveryArtifactManifest.length > 0 ? recoveryArtifactManifest : undefined,
                  // The manifest and the capture it was read from move together.
                  artifactBundle: recoveryArtifactBundle,
                  recipeJson: await deps.readTaskArtifactText(run.taskFile, 'recipe.json'),
                };
                const recoveredDecisions = run.decisions.map((decision) =>
                  decision.id === d.id
                    ? {
                        ...decision,
                        payload: recoveredPayload,
                        actions: reviewPostingActions(review.reviewMd),
                      }
                    : decision,
                );
                deps.updateRun(run.id, { decisions: recoveredDecisions });
                console.log(`[run-engine] backfilled review payload for ${run.id.slice(0, 8)}`);
              }
            } catch (err) {
              console.warn(
                `[run-engine] failed to backfill blocked review payload for ${run.id.slice(0, 8)}: ${(err as Error).message.slice(0, 200)}`,
              );
            }
          }
        }
        // The gate loop that owned a pending human-gate decision died with the
        // previous process. Ingest reviewer results that finished while nobody
        // was watching; when that changed the gate's inputs — or a replay
        // already stacked a duplicate pending gate decision — re-enter the
        // gate so it presents ONE live decision reflecting current state. A
        // lone stale decision with nothing recovered is left in place:
        // loop-less resolution via runResolveDecision's restart fallback
        // handles it without re-presenting every gate on every restart.
        const gateDecisions = unresolved.filter((d) => d.type === 'engine_human_gate');
        if (gateDecisions.length > 0 && run.slotId) {
          const recoveryForensics = run.engineState?.publishGate?.reviewRecovery
            ? { ...run.engineState.publishGate.reviewRecovery }
            : undefined;
          let recoveryResult: PublicationReviewRecoveryResult = {
            recoveredIds: [],
            terminalErrors: [],
          };
          try {
            recoveryResult = await deps.recoverInflightPublicationReviews(run.id, run.slotId);
          } catch (err) {
            // A failed ingestion must not abort recovery of the remaining
            // runs; the gate stays pending and the operator path still works.
            console.warn(
              `[run-engine] run ${run.id.slice(0, 8)} — startup review ingestion failed: ${(err as Error).message.slice(0, 200)}`,
            );
          }
          const recoveredReviews = recoveryResult.recoveredIds.length;
          const repairedReviews = recoveryResult.repairedIds?.length ?? 0;
          const relaunchedReviews = recoveryResult.relaunchIds?.length ?? 0;
          if (publicationReviewRecoveryNeedsReplay(recoveryResult) || gateDecisions.length > 1) {
            console.log(
              `[run-engine] run ${run.id.slice(0, 8)} — re-entering human gate after restart (${recoveredReviews} recovered review(s), ${repairedReviews} repaired review(s), ${relaunchedReviews} review(s) needing relaunch, ${gateDecisions.length} pending gate decision(s))`,
            );
            try {
              // Awaited: skip the stale rebroadcast only once the replay has
              // actually taken gate ownership (it supersedes the pending
              // decisions before presenting a fresh one; the engine resume it
              // schedules is detached, so this stays bounded).
              await deps.replayHumanGate(run.id);
              if (recoveryResult.terminalErrors.length > 0) {
                await markTerminalReviewArtifactOperatorRequired(
                  deps,
                  deps.getRun(run.id) ?? run,
                  terminalReviewRecoveryMessage(recoveryResult),
                  recoveryForensics,
                );
              }
              continue;
            } catch (err) {
              if (recoveryResult.terminalErrors.length > 0) {
                await markTerminalReviewArtifactOperatorRequired(
                  deps,
                  deps.getRun(run.id) ?? run,
                  `${terminalReviewRecoveryMessage(recoveryResult)}; gate replay failed: ${(err as Error).message}`,
                  recoveryForensics,
                );
                continue;
              }
              // Re-entry failed before establishing ownership — fall through
              // so whatever is STILL unresolved gets re-presented; suppressing
              // it would leave the operator with no actionable decision.
              console.warn(
                `[run-engine] run ${run.id.slice(0, 8)} — human-gate re-entry failed: ${(err as Error).message.slice(0, 200)}`,
              );
            }
          }
          if (recoveryResult.terminalErrors.length > 0) {
            await markTerminalReviewArtifactOperatorRequired(
              deps,
              deps.getRun(run.id) ?? run,
              terminalReviewRecoveryMessage(recoveryResult),
              recoveryForensics,
            );
            continue;
          }
        }
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — blocked with ${unresolved.length} unresolved decision(s), re-presenting`,
        );
        const runningStep = run.steps.find((s) => s.status === 'running');
        if (runningStep?.detail && runningStep.name === S.HUMAN_GATE) {
          deps.updateRunStep(run.id, runningStep.name, {
            detail: 'Waiting for operator decision',
          });
        }
        for (const d of unresolved) {
          // Re-check at broadcast time: a replay that failed partway may have
          // superseded some of these before dying.
          if (d.resolvedAt) continue;
          deps.broadcast(Events.RUN_DECISION_NEW, {
            runId: run.id,
            decision: pendingDecisionForRun(run, d),
            slotId: run.slotId,
          });
        }
        // The auto-recovery watcher for a pending interactive handoff lived
        // inside the previous process's engine promise; without re-arming it,
        // a terminal signal written after the restart would sit unnoticed
        // until an operator round-trip.
        if (unresolved.some((d) => d.type === 'monitor_interactive_handoff')) {
          if (deps.rearmHandoffAutoRecovery(run)) {
            console.log(
              `[run-engine] run ${run.id.slice(0, 8)} — re-armed interactive-handoff auto-recovery`,
            );
          }
        }
        if (run.slotId && run.prNumber) {
          const hasConflict = unresolved.some((d) => d.type === 'ci_merge_conflict');
          const hasCIFail = unresolved.some((d) => d.type === 'ci_ci_failed');
          const hasCITimeout = unresolved.some((d) => d.type === 'ci_ci_timeout');
          const hasBlockedFix = unresolved.some((d) => d.type === 'ci_inline_fix_blocked');
          if (hasConflict || hasCIFail || hasCITimeout || hasBlockedFix) {
            deps.setPrHealthOverlay(run.slotId, {
              pr: run.prNumber,
              conflict: hasConflict,
              ciPassed: 0,
              ciFailed: hasCIFail || hasBlockedFix ? 1 : 0,
              ciPending: hasCITimeout ? 1 : 0,
              ciTotal: 0,
              updatedAt: new Date().toISOString(),
            });
            console.log(
              `[run-engine] restored prHealth overlay for ${run.slotId} (conflict=${hasConflict})`,
            );
          }
        }
        continue;
      }

      const runningStepName = run.steps.find((s) => s.status === 'running')?.name;
      // A gate still preparing its decision when the process stopped has none yet, and only
      // re-entering it presents one (F311: ba397e2c sat at "Preparing operator decision"). The
      // gate's own reviews leave the status at fixing or reconciling, so the running step decides.
      const gateNeverPresented =
        run.decisions.length === 0 && run.status !== 'blocked' && runningStepName === S.HUMAN_GATE;
      if (run.decisions.length === 0 && !gateNeverPresented) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — blocked terminal state with no decisions; keeping blocked`,
        );
        continue;
      }
      const latestResolvedGateDecision = [...run.decisions]
        .reverse()
        .find(
          (decision) =>
            (decision.type === 'engine_human_gate' || decision.type === 'engine_review_posting') &&
            !!decision.resolvedAt,
        );
      const resolvedGateRequiresReentry =
        runningStepName === S.HUMAN_GATE &&
        (latestResolvedGateDecision?.resolvedAction === 'superseded' ||
          (requiresPublicationApproval(run) && !publicationFinalizationAction(run)));
      if (gateNeverPresented || resolvedGateRequiresReentry) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — ${gateNeverPresented ? 'the human gate never presented a decision' : 'resolved decision has not fulfilled the gate'}, re-entering human gate`,
        );
        try {
          await deps.replayHumanGate(run.id);
        } catch (err) {
          // A slot's node that hasn't reconnected yet refuses the replay; the publication-review
          // watcher retries it with backoff before handing the gate to the operator.
          if (deps.rearmPublicationReviewRecovery(run, { replayPending: true })) {
            console.warn(
              `[run-engine] run ${run.id.slice(0, 8)} — human-gate re-entry failed; re-arming: ${(err as Error).message.slice(0, 200)}`,
            );
            continue;
          }
          const message = `Human-gate recovery needs an operator retry: ${(err as Error).message.slice(0, 160)}`;
          const current = deps.getRun(run.id) ?? run;
          await markTerminalReviewArtifactOperatorRequired(deps, current, message);
          deps.updateRunStep(run.id, S.HUMAN_GATE, {
            detail: 'Review recovery failed — retry this gate to continue',
          });
          deps.broadcast(Events.RUN_UPDATED, {
            run: deps.getRun(run.id) ?? current,
          });
          console.error(`[run-engine] run ${run.id.slice(0, 8)} — ${message}`);
        }
        continue;
      }
      if (runningStepName === S.CI_WATCH) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — blocked at terminal ci-watch step; keeping blocked`,
        );
        continue;
      }

      const runningStep = run.steps.find((s) => s.status === 'running');
      if (runningStep?.name === S.MONITOR) {
        // Resolving a monitor wait continues observation, not the worker's task.
        // The monitor owns terminal SIGNAL validation, including after restart.
        deps.updateRun(run.id, { status: 'monitoring' });
      } else if (runningStep) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — blocked with 0 unresolved decisions, advancing past ${runningStep.name}`,
        );
        const stepOutputs = deps.reconstructStepOutputs(run, runningStep.name);
        deps.updateRunStep(run.id, runningStep.name, {
          status: 'done',
          completedAt: new Date().toISOString(),
          ...(stepOutputs ? { outputs: stepOutputs } : {}),
        });

        if (runningStep.name === S.CI_WATCH && run.slotId) {
          const chainDecision = run.decisions.find(
            (d) =>
              d.resolvedAt &&
              (d.resolvedAction === 'dispatch-update-branch' ||
                d.resolvedAction === 'dispatch-pr-complete'),
          );
          if (chainDecision) {
            const pv = await deps.loadProjectVarsOrNull(run.project, 'run recovery', run.id);
            const chainSpec = deps.buildCIWatchChainedRunParams(
              run,
              chainDecision.resolvedAction,
              readCiRepo(pv?.projectJson),
            );
            if (!chainSpec) continue;
            console.log(
              `[run-engine] run ${run.id.slice(0, 8)} — chaining ${chainSpec.flowType} on slot ${run.slotId} (recovery)`,
            );
            deps.updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
            const chainRun = await withSourcePlanning(chainSpec.createParams.project, async () =>
              deps.createRun(chainSpec.createParams),
            );
            deps.applyChainedRunEngineFlags(chainRun.id, chainSpec.engineFlags);
            if (Object.keys(chainSpec.updateFields).length)
              deps.updateRun(chainRun.id, chainSpec.updateFields);
            deps.broadcast(Events.RUN_UPDATED, { run: deps.getRun(chainRun.id) ?? chainRun });
            deps.startRun(chainRun.id).catch((err) => {
              console.error(
                `[run-engine] chained ${chainSpec.flowType} run failed: ${(err as Error).message}`,
              );
            });
            continue;
          }
        }

        const nextStep = run.steps.find((s) => s.status === 'pending');
        // The engine owns terminal publication. Recovery may restore the last
        // step, but must not label the run done before its completion checks.
        const restoredStatus = nextStep
          ? (STEP_TO_STATUS[nextStep.name] ?? 'created')
          : 'completing';
        deps.updateRun(run.id, { status: restoredStatus });
      } else {
        // Nothing to advance. A worker-signal or engine block already skipped
        // the remaining steps, and an uncertain prompt delivery holds the slot
        // for operator reconciliation. Its resolved decisions are history, not
        // a wait that ended while the process was down; marking the run done
        // here used to re-enter the engine at the first skipped step.
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — blocked with no running step; keeping blocked`,
        );
        continue;
      }
    }

    if (run.slotId) {
      const slot = fleet.slots.find((s) => s.slot === run.slotId);
      if (!slot) {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — slot ${run.slotId} gone, marking blocked`,
        );
        deps.updateRun(run.id, {
          status: 'blocked',
          error: 'Slot disappeared during gateway restart',
        });
        continue;
      }

      if (run.status === 'ci-watching') {
        const resolvedChain = run.decisions.find(
          (d) =>
            d.resolvedAt &&
            (d.resolvedAction === 'dispatch-update-branch' ||
              d.resolvedAction === 'dispatch-pr-complete'),
        );
        const ciStep = run.steps.find((s) => s.name === 'ci-watch');
        const alreadyChained =
          ciStep?.outputs && typeof ciStep.outputs === 'object'
            ? (ciStep.outputs as { chainedRunId?: unknown }).chainedRunId
            : undefined;
        if (resolvedChain && alreadyChained) {
          console.log(
            `[run-engine] run ${run.id.slice(0, 8)} — already chained to ${alreadyChained}, marking done`,
          );
          deps.updateRunStep(run.id, S.CI_WATCH, {
            status: 'done',
            completedAt: new Date().toISOString(),
          });
          deps.updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
          continue;
        }
        console.log(`[run-engine] run ${run.id.slice(0, 8)} — resuming CI monitoring`);
        deps.startRun(run.id).catch((err) => {
          console.error(
            `[run-engine] recovery failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
          );
        });
        continue;
      }

      if (run.status === 'monitoring') {
        console.log(
          `[run-engine] run ${run.id.slice(0, 8)} — resuming monitor (slot agent=${slot.agent ?? 'unknown'})`,
        );
        deps.startRun(run.id).catch((err) => {
          console.error(
            `[run-engine] recovery failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
          );
        });
        continue;
      }

      if (run.transport !== 'native' && run.status === 'dispatching') {
        const current = deps.getRun(run.id) ?? run;
        const worker = workerWithPromptSent(current);
        const delivery = await interruptedDispatchDelivery(
          deps,
          current,
          worker,
          slot.agent,
          reconcileError !== undefined,
        );
        // The marker lets the card's Replay adopt a signal the worker writes meanwhile.
        const holdOnCard = (reason: string) => {
          console.warn(
            `[run-engine] run ${run.id.slice(0, 8)} — ${reason} Preserving the claimed slot and runner`,
          );
          holdRunOnWorkerLeftRunningCard(
            deps,
            current,
            S.DISPATCH,
            reason,
            [worker?.id ?? workerRoleForFlow(run.flowType) ?? 'worker'],
            { promptDeliveryUncertain: true },
          );
        };
        if (delivery === 'uncertain') {
          holdOnCard(
            reconcileError
              ? `A gateway restart interrupted dispatch and its worker could not be checked: ${reconcileError}.`
              : 'A gateway restart interrupted dispatch while the task prompt was being delivered.',
          );
          continue;
        }
        if (delivery === 'delivered') {
          console.log(
            `[run-engine] run ${run.id.slice(0, 8)} — worker already has its task, advancing to monitoring`,
          );
          const owned = await deps.updateSlotStatusIf(
            run.slotId,
            (row) => row.current_run_id === run.id,
            { lifecycle: 'busy', phase: 'working', agent: 'working' },
          );
          if (!owned) {
            holdOnCard(
              `A gateway restart interrupted dispatch and slot ${run.slotId} no longer records this run as its owner.`,
            );
            continue;
          }
          deps.updateRunStep(run.id, S.DISPATCH, {
            status: 'done',
            completedAt: new Date().toISOString(),
          });
          deps.updateRun(run.id, {
            status: 'monitoring',
            activeTaskFile: current.taskFile ?? undefined,
            agentContexts: adoptedWorkerContexts(deps.getRun(run.id) ?? current),
          });
          deps.updateRunStep(run.id, S.MONITOR, {
            status: 'running',
            startedAt: new Date().toISOString(),
          });
        }
      }

      if (run.status === 'preparing') {
        const prepareStep = run.steps.find((s) => s.name === 'prepare');
        if (prepareStep?.status === 'running') {
          try {
            const vars = await deps.loadSlotVars(run.slotId);
            const pv = await deps.loadProjectVarsOrNull(run.project, 'run recovery', run.id);
            const runtimeDir = pv?.runtimeDir || '.agent';
            const pidPath = `${vars.remoteRepo}/${runtimeDir}/preflight.pid`;
            const rawPatterns = deps.getProjectFieldRaw(pv?.projectJson ?? {}, 'cleanup_patterns');
            const cleanupPatterns = Array.isArray(rawPatterns)
              ? rawPatterns
                  .map((p) => deps.expandTemplate(String(p), vars, pv ?? undefined))
                  .filter(Boolean)
              : [];
            // If cleanup terminates a live in-flight prepare process, the slot is
            // no longer in a trustworthy state: the killed preflight was mid-way
            // through refreshing exactly the artifacts a health check inspects.
            let killedPrepareProcess = false;
            try {
              killedPrepareProcess = await deps.clearStalePrepareProcess(
                vars,
                pidPath,
                'recovery',
                cleanupPatterns,
              );
            } catch (cleanupErr) {
              console.warn(
                `[run-engine] run ${run.id.slice(0, 8)} — stale process cleanup failed: ${(cleanupErr as Error).message}, orphaned processes may still be running`,
              );
            }
            // The warm-recovery skip is only sound when nothing was killed AND
            // the recorded sub-steps prove prepare finished its phases. Either a
            // kill or incomplete sub-steps means a passing health probe can only
            // reflect stale artifacts, not a genuinely prepared slot.
            const substepsComplete = prepareSubstepsShowCompletion(prepareStep);
            // A healthy app proves nothing about which build it is: a pinned run
            // whose prepare recorded no matching build prepares again.
            const pinnedBuildMissing =
              prepareIsPinned(run, pv?.projectJson) &&
              pinnedDispatchRefusal(deps.getRun(run.id) ?? run) !== undefined;
            const canTrustHealth = !killedPrepareProcess && substepsComplete && !pinnedBuildMissing;
            if (!canTrustHealth) {
              console.log(
                `[run-engine] run ${run.id.slice(0, 8)} — not trusting recovery health ` +
                  `(killedPrepareProcess=${killedPrepareProcess}, substepsComplete=${substepsComplete}, pinnedBuildMissing=${pinnedBuildMissing}), re-running prepare (warm)`,
              );
            }
            const healthHook =
              canTrustHealth && pv
                ? deps.expandHook('health_check', pv.projectJson, vars, pv)
                : null;
            if (healthHook) {
              let healthTimer: ReturnType<typeof setTimeout> | undefined;
              const hr = await Promise.race([
                deps.execOnSlot(vars, `cd '${vars.remoteRepo}' && ${healthHook} 2>/dev/null`),
                new Promise<never>((_, reject) => {
                  healthTimer = setTimeout(
                    () => reject(new Error('health check timeout (10s)')),
                    10000,
                  );
                }),
              ]).finally(() => {
                if (healthTimer) clearTimeout(healthTimer);
              });
              console.log(
                `[run-engine] run ${run.id.slice(0, 8)} — recovery health check: exit=${hr.exitCode} value="${hr.stdout.trim().slice(0, 80)}"`,
              );
              const readyIndicator = pv
                ? deps.getProjectField(pv.projectJson, 'health.ready_indicator')
                : '';
              if (recoveryHealthIsReady(hr, readyIndicator)) {
                console.log(
                  `[run-engine] run ${run.id.slice(0, 8)} — slot healthy after recovery, advancing past prepare`,
                );
                // Sub-steps already showed a completed prepare (canTrustHealth
                // gate), so leaving outputs intact keeps the record coherent with
                // the done state — the existing subSteps still end at `health`.
                deps.updateRunStep(run.id, 'prepare', {
                  status: 'done',
                  completedAt: new Date().toISOString(),
                  detail: 'Recovered (slot healthy)',
                });
                deps.updateRun(run.id, { status: 'dispatching' });
                deps.startRun(run.id).catch((err) => {
                  console.error(
                    `[run-engine] recovery failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
                  );
                });
                continue;
              }
            }
          } catch (err) {
            console.log(
              `[run-engine] run ${run.id.slice(0, 8)} — prepare recovery failed: ${(err as Error).message}`,
            );
          }
          console.log(
            `[run-engine] run ${run.id.slice(0, 8)} — slot not healthy, re-running prepare (warm)`,
          );
          deps.updateRunStep(run.id, 'prepare', {
            status: 'pending',
            detail: undefined,
            startedAt: undefined,
            completedAt: undefined,
          });
          deps.setRunFlags(run.id, { warmRecovery: true });
        }
      }
    }

    deps.startRun(run.id).catch((err) => {
      console.error(
        `[run-engine] recovery failed for ${run.id.slice(0, 8)}: ${(err as Error).message}`,
      );
    });
  }

  await reconcileOrphanedSlots(deps);
}

export function startOrphanReconciler(deps: RunRecoveryCollaborators): () => void {
  const reconcile = () => {
    reconcileOrphanedSlots(deps).catch((err) => {
      console.error(`[run-engine] orphan reconcile error: ${(err as Error).message}`);
    });
  };
  const unsubscribe = onNodeConnected(reconcile);
  const { absentExecutionNode } = deps;
  const returnSlots = () => {
    // Without a node presence check these passes cannot tell a flapping node from a present one.
    if (!absentExecutionNode) return;
    import('../run-lifecycle/slot-return-passes.js')
      .then((passes) => passes.runSlotReturnPasses(absentExecutionNode))
      .catch((err) => {
        console.error(`[run-engine] slot return pass error: ${(err as Error).message}`);
      });
  };
  const timer = setInterval(() => {
    reconcile();
    // Not on node connect: a flapping node must stay present for whole intervals first.
    returnSlots();
  }, RECONCILE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
}

/**
 * How long a `releasing` fence may stand before the reconciler treats it as
 * abandoned rather than in progress.
 *
 * Generous on purpose: a real teardown kills tmux windows, stops providers, and
 * resets a worktree, and on a loaded node that is minutes rather than seconds.
 * Reclaiming a live teardown is the worse error of the two, so this sits well
 * past the slowest one observed and the reconciler is the only thing that ever
 * shortens the wait.
 */
export const STALE_RELEASE_RECLAIM_MS = 30 * 60 * 1000;

/** Named on a cancelled run while its interrupted cleanup waits for the slot's node. */
const CANCEL_NODE_WAIT_NOTE = 'Cancel cleanup interrupted by a gateway restart waits for node ';
const escapedNodeWaitNote = CANCEL_NODE_WAIT_NOTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CANCEL_NODE_WAIT = new RegExp(`(?:^|; )${escapedNodeWaitNote}[^;]*$`);

/**
 * How long a releasing fence has been standing, or null when it carries no
 * usable stamp.
 *
 * Null means a fence written before the stamp existed, or one whose stamp a
 * fleet refresh dropped before refresh carried it. Unknown age is NOT treated
 * as stale: the reconciler stamps the fence instead, so it keeps the full
 * bound from the moment it was first seen orphaned.
 */
function releasingFenceAgeMs(since: unknown, nowMs: number): number | null {
  if (typeof since !== 'string') return null;
  const at = Date.parse(since);
  if (Number.isNaN(at)) return null;
  return Math.max(0, nowMs - at);
}

/**
 * The settled blocked run a restart-interrupted release left on a `releasing`
 * slot (an archive, which releases the slot of a blocked run it keeps). The run
 * counts as active, which hid the fence from the stale-release reclaim forever;
 * nothing can advance a settled blocked run, so its fence is reclaimable.
 */
async function interruptedBlockedReleaseOwner(
  deps: OrphanRecoveryCollaborators,
  slotId: string,
  active: Run[],
): Promise<Run | undefined> {
  const ownerId = await deps.readSlotField(slotId, 'current_run_id');
  const owner = active.find((run) => run.id === ownerId);
  if (!owner || owner.slotId !== slotId || !isSettledBlockedRun(owner)) return undefined;
  // Native worker liveness is not provable from here, so that fence stays.
  if (owner.transport === 'native') return undefined;
  return activeRunSlotIds(active, owner.id).has(slotId) ? undefined : owner;
}

type OrphanRecoveryCollaborators = Pick<
  RunRecoveryCollaborators,
  | 'listRuns'
  | 'loadFleetStatus'
  | 'isTerminalTeardownInFlight'
  | 'readSlotRow'
  | 'readSlotField'
  | 'getRun'
  | 'updateRun'
  | 'resetSlot'
  | 'resetSlotIf'
  | 'restoreLeftoverBlindTrialGit'
  | 'updateSlotStatusIf'
  | 'broadcast'
  | 'retryOccupiedRunSlot'
  | 'finishRefusedTrialCleanup'
  | 'reconcileOccupiedHold'
  | 'resumeInterruptedRecovery'
  | 'absentExecutionNode'
  | 'releaseFenceBlocker'
  | 'cancelledReplayBlocker'
  | 'resumeInterruptedCancel'
>;

export function reconcileOrphanedSlots(deps: OrphanRecoveryCollaborators): Promise<void> {
  // Startup, reconnect and interval triggers share one pass and the same slot fences. A reconnect
  // arrives in the node's own session; the pass acts for the gateway, never for that node.
  const pass = () => reconcileOrphanedSlotsOnce(deps);
  orphanReconcileInFlight ??= runWithSystemOriginator(pass).finally(() => {
    orphanReconcileInFlight = undefined;
  });
  return orphanReconcileInFlight;
}

async function reconcileOrphanedSlotsOnce(deps: OrphanRecoveryCollaborators): Promise<void> {
  const { runs: active } = deps.listRuns({ active: true });
  // The shared occupancy predicate, not an inline status filter. A run whose
  // park freed its slot (ADR-054 `free-slot`) keeps `slotId` as its restore
  // target but is no longer the occupant, so counting it here would mask a
  // genuinely orphaned `busy`/`held` slot from reclamation forever. Sharing the
  // helper with dispatch and fleet refresh also stops the terminal-status list
  // from drifting — the inline version missed `cancelled`.
  const activeSlotIds = activeRunSlotIds(active);
  // A held slot whose only active runs are pins that have not claimed it yet: they wait for
  // this pass to retry the previous run's cleanup, so they must not stop it. Slot teardown
  // ignores them by the same rule (`findOtherActiveRunOnSlot`).
  const heldOnlyForPendingPins = async (slot: FleetSlotSnapshot) => {
    const heldForCleanup = slot.lifecycle === 'held' && slot.phase === 'occupied';
    // A run cleanup a previous gateway fenced: a pin waiting for the slot must not stop it either.
    const fenceInstance =
      slot.phase === SLOT_PHASE_RELEASING
        ? await deps.readSlotField(slot.slot, SLOT_RELEASE_GATEWAY_INSTANCE)
        : undefined;
    const interruptedRunCleanup =
      typeof fenceInstance === 'string' &&
      fenceInstance !== '' &&
      fenceInstance !== currentReleaseGatewayInstance() &&
      String((await deps.readSlotField(slot.slot, 'cleanup_release_token')) ?? '').startsWith(
        RUN_CLEANUP_TOKEN_PREFIX,
      );
    if (!heldForCleanup && !interruptedRunCleanup) return false;
    const handoff = await deps.readSlotField(slot.slot, 'handoff_run_id');
    const row = { current_run_id: slot.currentRunId ?? null, handoff_run_id: handoff ?? null };
    return !active.some(
      (run) =>
        run.slotId === slot.slot && isActiveSlotHolder(run) && !slotPinIsRequestOnly(run, row),
    );
  };
  const freshFleet = await deps.loadFleetStatus(true);
  for (const slot of freshFleet.slots) {
    if (!['busy', 'held'].includes(slot.lifecycle)) continue;
    const blockedOwner =
      activeSlotIds.has(slot.slot) && slot.phase === SLOT_PHASE_RELEASING
        ? await interruptedBlockedReleaseOwner(deps, slot.slot, active)
        : undefined;
    if (activeSlotIds.has(slot.slot) && !blockedOwner && !(await heldOnlyForPendingPins(slot)))
      continue;
    if (await orphanHold.foreignWorkerOnSlot(deps, slot.slot)) continue;
    const workspaceRecovery = await deps.readSlotField(slot.slot, 'workspace_recovery');
    if (workspaceRecovery && typeof workspaceRecovery === 'object') {
      // Restart turns a live recovery fence into a failed hold and never advertises an
      // unverified checkout as ready. It then runs the recovery once more: that re-inspects
      // the workspace and refuses unverified or local work, so nobody has to retry a release
      // a deploy interrupted (F316). A failed recovery stays held for the operator.
      if (!deps.isTerminalTeardownInFlight(slot.slot) && slot.phase === SLOT_PHASE_RELEASING) {
        // Keep the release fence retryable until its node can inspect the workspace.
        // Startup can precede reconnect by longer than the workspace transport timeout.
        if (await deps.absentExecutionNode?.(slot.slot)) continue;
        const held = await deps.updateSlotStatusIf(
          slot.slot,
          (row) =>
            row.workspace_recovery !== null &&
            row.workspace_recovery !== undefined &&
            row.phase === SLOT_PHASE_RELEASING,
          {
            lifecycle: 'held',
            phase: 'occupied',
            held_reason: 'Workspace recovery interrupted; retry Release and update to main',
            releasing_since: null,
          },
        );
        if (held) deps.resumeInterruptedRecovery(slot.slot);
      }
      continue;
    }
    if (slot.lifecycle === 'held' && slot.phase === 'occupied') {
      await orphanHold.retryUnlessForeign(slot.slot, deps, true);
      continue;
    }
    // A terminal run's slot is NOT orphaned while its teardown is still
    // running. ADR-053 publishes the terminal status before the teardown, and
    // `activeRunSlotIds` counts only non-terminal runs, so for that window the
    // slot looks abandoned to this loop. Resetting it there republishes a slot
    // whose tmux windows are still being killed and whose worktree is still
    // being reset, straight into dispatch.
    if (deps.isTerminalTeardownInFlight(slot.slot)) {
      console.log(`[run-engine] reconcile: ${slot.slot} left alone; a terminal teardown owns it`);
      continue;
    }
    // Same reason, for a release this process did not start: the releasing
    // fence is the marker every other teardown path already respects.
    //
    // Owner-bound retry can finish a previous gateway's stamped release. The age
    // backstop only turns abandoned fences into holds; elapsed time cannot prove
    // that the checkout was reset or its workers stopped.
    if (slot.phase === SLOT_PHASE_RELEASING) {
      // Read from the slot row, not the fleet snapshot: the stamp is teardown
      // bookkeeping and does not belong on the client-facing slot contract.
      const observedSince = await deps.readSlotField(slot.slot, SLOT_RELEASING_SINCE);
      const stalledFor = releasingFenceAgeMs(observedSince, Date.now());
      if (stalledFor === null) {
        // Skipping an unstamped fence forever is the strand the stamp exists
        // to prevent. Start its clock now, under the same conditions as the
        // reclaim below, and let the bound run from here.
        const stamped = await deps.updateSlotStatusIf(
          slot.slot,
          (row) =>
            row.phase === SLOT_PHASE_RELEASING &&
            releasingFenceAgeMs(row[SLOT_RELEASING_SINCE], Date.now()) === null &&
            !deps.isTerminalTeardownInFlight(slot.slot),
          { [SLOT_RELEASING_SINCE]: new Date().toISOString() },
        );
        console.log(
          stamped
            ? `[run-engine] reconcile: ${slot.slot} fenced 'releasing' with no stamp; stamped, reclaim after ${STALE_RELEASE_RECLAIM_MS / 60_000}m`
            : `[run-engine] reconcile: ${slot.slot} release fence moved while stamping; left alone`,
        );
        continue;
      }
      const instance = await deps.readSlotField(slot.slot, SLOT_RELEASE_GATEWAY_INSTANCE);
      const token = await deps.readSlotField(slot.slot, 'cleanup_release_token');
      const ownerId =
        (await deps.readSlotField(slot.slot, 'current_run_id')) ??
        (await deps.readSlotField(slot.slot, 'cleanup_run_id'));
      const owner = typeof ownerId === 'string' ? deps.getRun(ownerId) : undefined;
      // A cancel's own fence names what it settles on, so a restarted gateway can finish it
      // instead of leaving the slot to an operator: the replay hold, or a released slot.
      const cancelIntent = runCleanupTokenIntent(token);
      if (
        cancelIntent &&
        deps.resumeInterruptedCancel &&
        typeof token === 'string' &&
        typeof instance === 'string' &&
        instance &&
        instance !== currentReleaseGatewayInstance() &&
        owner &&
        owner.status === 'cancelled' &&
        owner.slotId === slot.slot &&
        owner.transport !== 'native' &&
        !isCompletionPrerequisiteFailure(owner) &&
        // The replay hold is written for the slot's owner: a cleanup-only row would lose it.
        (cancelIntent === 'release' ||
          (await deps.readSlotField(slot.slot, 'current_run_id')) === owner.id) &&
        (await deps.readSlotField(slot.slot, SLOT_CLEANUP_STOP_UNCONFIRMED)) !== true &&
        !(await deps.readSlotField(slot.slot, 'handoff_run_id')) &&
        !(await deps.readSlotField(slot.slot, 'workspace_recovery'))
      ) {
        // Until its node is back nothing can be checked, and expiring into the manual hold
        // would undo the point of carrying the intent: wait for the reconnect pass, and say so
        // on the run, since a node that never returns leaves the slot to an operator.
        // The note sits after any reason the cancel recorded (its survivors), and goes as soon as
        // the node is back: it means exactly that the node is absent.
        const noteWait = (node: string | null) => {
          const current = deps.getRun(owner.id)?.slotTeardownSkipped;
          const kept = current?.replace(CANCEL_NODE_WAIT, '') || undefined;
          const next = node
            ? [kept, `${CANCEL_NODE_WAIT_NOTE}${node}`].filter(Boolean).join('; ')
            : kept;
          if (next === current) return;
          deps.updateRun(owner.id, { slotTeardownSkipped: next });
          deps.broadcast(Events.RUN_UPDATED, { run: deps.getRun(owner.id) ?? owner });
        };
        const absentNode = await deps.absentExecutionNode?.(slot.slot);
        if (absentNode) {
          noteWait(absentNode);
          console.log(`[run-engine] reconcile: ${slot.slot} ${CANCEL_NODE_WAIT_NOTE}${absentNode}`);
          continue;
        }
        noteWait(null);
        const gate =
          cancelIntent === 'release' ? deps.releaseFenceBlocker : deps.cancelledReplayBlocker;
        const blocker = gate
          ? await gate(owner, slot.slot).catch(
              (error: unknown) =>
                `interrupted cancel check failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          : 'no check is available for this intent';
        const outcome: InterruptedCancelResult | { kind: 'blocked'; reason: string } = blocker
          ? { kind: 'blocked', reason: blocker }
          : // One slot's failure must not stop the pass for the slots after it.
            await deps
              .resumeInterruptedCancel(owner, slot.slot, {
                intent: cancelIntent,
                token,
                instance,
                releasingSince: observedSince,
                slotEpoch: slot.slotEpoch ?? 0,
              })
              .catch((error: unknown) => ({
                kind: 'not-finished' as const,
                reason: error instanceof Error ? error.message : String(error),
              }));
        console.log(
          outcome.kind === 'finished'
            ? `[run-engine] reconcile: ${slot.slot} finished the cancel a gateway restart interrupted (${cancelIntent})`
            : `[run-engine] reconcile: ${slot.slot} interrupted cancel ${outcome.kind}: ${outcome.reason}`,
        );
        // Still fenced past the bound: the backstop below holds it for an operator, as before.
        // Its write needs the fence it observed, so a finish that settled the slot is left alone.
        // A transition or teardown busy right now is no verdict: wait for the next pass.
        if (
          outcome.kind === 'finished' ||
          outcome.kind === 'busy' ||
          stalledFor < STALE_RELEASE_RECLAIM_MS
        )
          continue;
      }
      // A done or failed run's own cleanup fence (fenceRunSlotCleanup's run-cleanup token)
      // that a previous gateway raised has no owner left. Once the read-only census finds
      // nothing still live in the checkout, reopen it as the hold that cleanup settles on
      // failure and let the occupied-slot retry redo the same terminal cleanup. A cancel's
      // fence with an intent is finished above instead. A release retry's token, a native
      // owner and an expired fence keep the wait and the backstop: their quiescence is not
      // provable here.
      const cancelledCleanupHold =
        owner?.status === 'cancelled' &&
        !cancelIntent &&
        !(await deps.readSlotField(slot.slot, 'current_run_id')) &&
        (await deps.readSlotField(slot.slot, 'cleanup_run_id')) === owner.id;
      if (
        stalledFor < STALE_RELEASE_RECLAIM_MS &&
        deps.releaseFenceBlocker &&
        typeof instance === 'string' &&
        instance &&
        instance !== currentReleaseGatewayInstance() &&
        typeof token === 'string' &&
        token.startsWith(RUN_CLEANUP_TOKEN_PREFIX) &&
        owner &&
        owner.slotId === slot.slot &&
        // A cancelled run's own cleanup hold (no longer the slot owner) retries like a finished one.
        (owner.status === 'done' || owner.status === 'failed' || cancelledCleanupHold) &&
        // The occupied-slot retry refuses these; reopening them would only relabel the hold.
        !isCompletionPrerequisiteFailure(owner) &&
        owner.transport !== 'native'
      ) {
        // An absent node or a failed census defers this slot alone, never the whole pass.
        const census = deps.releaseFenceBlocker;
        // A replay can rebind the owner while this pass awaits; the census and the write
        // both act only while it is still bound to this slot.
        const stillBound = () => deps.getRun(owner.id)?.slotId === slot.slot;
        const blocker =
          (await deps
            .absentExecutionNode?.(slot.slot)
            .then((node) => (node ? `node ${node} is not connected` : null))) ??
          (await census(owner, slot.slot).catch(
            (error: unknown) =>
              `release fence census failed: ${error instanceof Error ? error.message : String(error)}`,
          ));
        if (blocker) {
          console.log(
            `[run-engine] reconcile: ${slot.slot} interrupted run cleanup stays fenced: ${blocker}`,
          );
          continue;
        }
        const reopened = await deps.updateSlotStatusIf(
          slot.slot,
          (row) =>
            row.phase === SLOT_PHASE_RELEASING &&
            row[SLOT_RELEASING_SINCE] === observedSince &&
            row[SLOT_RELEASE_GATEWAY_INSTANCE] === instance &&
            row.cleanup_release_token === token &&
            // A census that outlasted the bound leaves the fence to the backstop.
            (releasingFenceAgeMs(row[SLOT_RELEASING_SINCE], Date.now()) ?? Infinity) <
              STALE_RELEASE_RECLAIM_MS &&
            (row.current_run_id ?? row.cleanup_run_id ?? null) === owner.id &&
            row[SLOT_CLEANUP_STOP_UNCONFIRMED] !== true &&
            stillBound() &&
            (Number(row.slot_epoch) || 0) === (slot.slotEpoch ?? 0) &&
            !row.handoff_run_id &&
            !row.workspace_recovery &&
            !deps.isTerminalTeardownInFlight(slot.slot),
          {
            lifecycle: 'held',
            phase: 'occupied',
            held_reason: 'Run cleanup was interrupted by a gateway restart; retrying it.',
            [SLOT_RELEASING_SINCE]: null,
            [SLOT_RELEASE_GATEWAY_INSTANCE]: null,
            cleanup_release_token: null,
          },
        );
        console.log(
          reopened
            ? `[run-engine] reconcile: ${slot.slot} run cleanup interrupted by a gateway restart; retrying it`
            : `[run-engine] reconcile: ${slot.slot} release fence moved while reopening; left alone`,
        );
        if (reopened) await orphanHold.retryUnlessForeign(slot.slot, deps);
        continue;
      }
      if (stalledFor < STALE_RELEASE_RECLAIM_MS) {
        console.log(`[run-engine] reconcile: ${slot.slot} left alone; a release owns it`);
        continue;
      }
      // NOT `resetSlot`: that one refuses every releasing slot, so routing the
      // reclaim through it left the stranded slot exactly as stranded. The
      // reclaim is its own conditional write, and the condition is the whole
      // observation this decision rested on — the same fence stamp is still on
      // the row, the slot is still releasing, and no teardown registered
      // itself in the meantime. A release that landed, or a new one that
      // re-fenced, changes the stamp and the predicate refuses.
      // Losing an in-memory release owner proves no Git cleanup. Preserve the workspace
      // and its identity in a retryable hold instead of advertising a dirty checkout as ready.
      const observedInstance = await deps.readSlotField(slot.slot, SLOT_RELEASE_GATEWAY_INSTANCE);
      const reclaimed = await deps.updateSlotStatusIf(
        slot.slot,
        (row) =>
          row.phase === SLOT_PHASE_RELEASING &&
          row[SLOT_RELEASING_SINCE] === observedSince &&
          row[SLOT_RELEASE_GATEWAY_INSTANCE] === observedInstance &&
          (row.cleanup_run_id ?? null) === (slot.cleanupRunId ?? null) &&
          (Number(row.slot_epoch) || 0) === (slot.slotEpoch ?? 0) &&
          (row.current_run_id ?? null) === (slot.currentRunId ?? null) &&
          !row.handoff_run_id &&
          !deps.isTerminalTeardownInFlight(slot.slot),
        {
          lifecycle: 'held',
          phase: 'occupied',
          held_reason:
            'Release interrupted; checkout cleanup is unverified. Retry the owner-bound release.',
          [SLOT_RELEASING_SINCE]: null,
          [SLOT_RELEASE_GATEWAY_INSTANCE]: null,
          cleanup_release_token: null,
          [SLOT_CLEANUP_STOP_UNCONFIRMED]: true,
        },
      );
      console.log(
        reclaimed
          ? `[run-engine] reconcile: ${slot.slot} interrupted release retained for verified cleanup`
          : `[run-engine] reconcile: ${slot.slot} release fence moved while holding; left alone`,
      );
      continue;
    }
    // A closed output run retains ownership until explicit cleanup succeeds.
    // This persisted guard also survives restart, unlike the in-flight registry.
    // Releasing fences above still use their existing bounded recovery path.
    const { ownerId, owner, hold } = await orphanHold.resolveOrphanSlotHold(deps, slot.slot);
    if (hold) {
      console.log(`[run-engine] reconcile: ${slot.slot} ${hold}`);
      if (owner && hold === REFUSED_TRIAL_CLEANUP_OWED) deps.finishRefusedTrialCleanup?.(owner);
      continue;
    }
    logOrphanReset(slot, await resetOrphanedSlot(deps, slot, ownerId));
  }
}
