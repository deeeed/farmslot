import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readTaskProvenance } from '@farmslot/agent-runtime';
import {
  type AgentContext,
  blockedWorkerRecoveryStep,
  DEFAULT_TASK_DIR,
  Events,
  type FlowType,
  isCompletionPrerequisiteFailure,
  isInteractiveDevRun,
  isTerminalRunStatus,
  PipelineSteps as PS,
  pipelineStepsForRun,
  PR_BOUND_FLOW_TYPES,
  primaryRoleForFlow,
  type QueueClaim,
  RecordedEvidenceReadError,
  resolveRunSlotId,
  retainedWorkerLifetimeSessions,
  type Run,
  type RunDecision,
  type RunEngineState,
  type RunnerSessionUsage,
  type RunProbeWorkerSignalResult,
  type RunReplayStepParams,
  type RunReplayStepResult,
  type RunStatus,
  type RuntimeCapabilityStatusResult,
  START_REFUSED_WORKER_SIGNAL_STATUS,
  staticReviewReplayBlock,
  supersedePendingResultDecisions,
  taskDirRelPath,
  WORKER_TERMINAL_CONTRACT_INPUT,
  type WorkerSignal,
} from '@farmslot/protocol';
import { parseReviewSelection, pipelineReviewReceipts } from '@farmslot/review-dispatch';

import { selectAgentContext } from '../../agents/contexts.js';
import {
  claimQueueItemForReplay,
  getQueueSnapshot,
  persistQueueNow,
  releaseQueueClaim,
  removeQueueItemInternal,
  renewQueueClaim,
} from '../../backlog/dispatch-queue.js';
import { assertPRRunActivation } from '../../backlog/pr-admission.js';
import { supersededMultiPrRunReplayRefusal } from '../../backlog/store.js';
import { execOnSlot, isDisconnectedRemote } from '../../core/exec.js';
import { readSlotRow, SLOT_PHASE_RELEASING } from '../../core/index.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { shellQuote } from '../../core/tmux.js';
import { isFollowUpFlow } from '../../family-observability/context.js';
import { PINNED_SKIP_PREPARE_REFUSAL } from '../../projects/pinned-prepare-policy.js';
import {
  canRecoverReviewFixPass,
  pipelineReviewSelection,
  resolveReviewRunnerModel,
  reviewSessionForReplay,
} from '../../review/orchestrator.js';
import { lineageContextForRun } from '../../review/session-mode.js';
import { getReviewConfig } from '../../review/templates.js';
import { useReviewWorkspaceStorage } from '../../review-workspaces/storage-use.js';
import { captureRunOutput } from '../../run-completion/output.js';
import { markPreparedPackageStale } from '../../run-completion/prepared-package-stale.js';
import { readRetainedRunText } from '../../run-completion/retained-artifacts.js';
import { retainedMaintenanceStepOutputs } from '../../run-engine/branch-maintenance.js';
import { pendingDecisionForRun } from '../../run-engine/decision-projection.js';
import { resolveEngineDecision } from '../../run-engine/engine-decisions.js';
import {
  hasValidPrNumber,
  isGateDecision,
  reopenSupersededGateDecisions,
  supersedeStaleHumanGateDecisions,
} from '../../run-engine/gate-policy.js';
import {
  bumpRunGeneration,
  cancelRunEngine,
  isRunEngineDriven,
  setRunFlags,
  startRun,
} from '../../run-engine/orchestrator.js';
import {
  replayResumesNativeWorker,
  runPrepareIsPinned,
  shouldReroutePinnedReplayToPrepare,
} from '../../run-engine/pinned-prepare.js';
import { requiresPublicationApproval } from '../../run-engine/publication-policy.js';
import {
  probeWorkerSignalForRun,
  signalMatchesMonitorContext,
} from '../../run-engine/run-monitor.js';
import { replaySlotCapabilityRequirements } from '../../run-engine/slot-capability-requirements.js';
import { isTerminalTeardownInFlight } from '../../run-engine/terminal-teardown-registry.js';
import { answerWorkerLeftRunningCards } from '../../run-engine/worker-left-running.js';
import { assertRunNotArchiving, isRunArchivingRefusal } from '../../run-lifecycle/archive-fence.js';
import { cancelledSlotReplayRefusal } from '../../run-lifecycle/cancelled-slot-reclaim.js';
import { checkoutBeforeIdleReturn } from '../../run-lifecycle/safe-idle-slot.js';
import {
  acquireRunTransition,
  withRunTransition,
} from '../../run-lifecycle/transition-coordinator.js';
import { recordReplayedFailures } from '../../run-traces/output.js';
import { captureSessionBeforeReplay } from '../../run-traces/session-capture.js';
import {
  assertNativeRunner,
  assertSupportedRunnerSpelling,
  normalizeRunner,
  runnerDefaultModel,
  runnerSupportsModel,
} from '../../runners/registry.js';
import { clearedRunnerSessionContextPatch } from '../../runners/session-record.js';
import { requestedRunSlotId } from '../../runs/slot-pin.js';
import { getAllRuns, getRun, persistRunNow, updateRun, updateRunStep } from '../../runs/store.js';
import { mergeRunSessionReceipts } from '../../runtime/agent-session-rows.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { runWithSystemOriginator } from '../../security/work-originator.js';
import { withRunSources } from '../../sources/runtime.js';
import { resolveContextFilePath } from '../../tasks/watcher.js';
import { normalizeWorkerSignal, parseStrictIsoMs } from '../../tasks/worker-signals.js';
import { readFrozenWorkerTerminalContractForRun } from '../../tasks/worker-terminal-contract.js';
import { writeTextFileOnSlot } from '../dispatch/slot-file-write.js';
import { validateTicketRef } from '../dispatch/ticket-ref.js';
import { rebindRunSlot } from '../fleet.js';
import { runtimeCapabilityStatus } from '../runtime-capabilities.js';
import { assertReleaseRunGuards, slotReleasePreflight } from '../slot/release.js';

import {
  completedTaskReplayAnchor,
  readCompletedTaskReplayBinding,
} from './completed-task-replay.js';
import { retainedDispatchSignal } from './retained-dispatch-signal.js';
import {
  isInternalArtifactOnlyEvalTicket,
  isLocalDevRef,
  isStoredManualBacklogRun,
} from './ticket-policy.js';

type Emit = (event: string, payload: unknown) => void;

/** Undo only this replay's epoch-pinned reclaim, without terminally fencing its live run. */
export function rollbackReclaimedSlotReleaseOptions(
  status: Run['status'],
  runId: string,
  epoch: number,
): { restartRunId?: string; expectedSlotEpoch: number } {
  return {
    ...(isTerminalRunStatus(status) ? {} : { restartRunId: runId }),
    expectedSlotEpoch: epoch,
  };
}

export interface RunReplayStepHooks {
  /** Slot activation reuses this run's original before-evidence baseline after preparation. */
  preserveDispatchBaseline?: boolean;
  /** Test-only: pause after the replay-owned generation bump. */
  afterGenerationBump?(): Promise<void>;
  /**
   * Test-only: pause between deciding which worker signals are finished and
   * deleting them, which is the window a worker can write `running` into.
   */
  beforeWorkerSignalDelete?(): Promise<void>;
  /** Test-only: pause after reading device requirements, while the engine still runs. */
  afterSlotPlanning?(): Promise<void>;
  /** Test-only: retain a controlled engine observer without starting workers. */
  startEngine?(runId: string): Promise<void>;
  /** Test-only: whether an engine loop drives the run when the replay cancels it. */
  engineDriven?(runId: string): boolean;
  /** Test-only: an already validated task-signal probe, without starting a runner. */
  probeTaskSignal?: typeof readAdoptableTaskSignal;
  /** Test-only: the worker mirror refresh a human-gate replay runs before rebuilding the gate. */
  captureOutput?: typeof captureRunOutput;
  /**
   * A blocked monitor accepts the blocked attempt running again as live
   * (resumeBlockedRunWhoseWorkerContinued), not only finished.
   */
  acceptRunningBlockedAttempt?: boolean;
}

function shouldInjectReplayClaimFailure(runId: string): boolean {
  return (
    process.env.NODE_TEST_CONTEXT === '1' &&
    (process.env.FARMSLOT_TEST_REPLAY_FAIL_AFTER_CLAIM_RUN_IDS?.split(',').includes(runId) ?? false)
  );
}

export function freshDispatchEngineStateForReplay(
  engineState: RunEngineState | undefined,
  freshDispatch: boolean | undefined,
): RunEngineState | undefined {
  if (!freshDispatch) return engineState;
  const flags = { ...engineState?.flags };
  delete flags.warmSessionReuse;
  delete flags.warmHandoffSucceeded;
  // A fresh dispatch starts a new task identity, so its own dispatch opens the evidence window.
  const { taskExecution: _resumedTask, ...rest } = engineState ?? {};
  return { ...rest, flags };
}

export function partitionReplayGateDecisions(
  decisions: RunDecision[],
  superseded: readonly RunDecision[],
  keep: ((decision: RunDecision) => boolean) | undefined,
): { retained: RunDecision[]; retiringGates: RunDecision[] } {
  if (!keep) return { retained: decisions, retiringGates: [...superseded] };
  const supersededIds = new Set(superseded.map(({ id }) => id));
  const retained: RunDecision[] = [];
  const retiringGates: RunDecision[] = [];
  for (const decision of decisions) {
    const audited = supersededIds.has(decision.id);
    const kept = audited || keep(decision);
    if (kept) retained.push(decision);
    if (decision.payload?.kind === 'ready' && (audited || !kept)) retiringGates.push(decision);
  }
  return { retained, retiringGates };
}

function replayGateReceipts(
  runId: string,
  retiringGates: readonly RunDecision[],
): RunnerSessionUsage[] {
  const receipts: RunnerSessionUsage[] = [];
  for (const decision of retiringGates) {
    if (decision.payload?.kind !== 'ready') continue;
    for (const review of decision.payload.reviews ?? []) {
      const observations = [
        { usage: review.usage, trace: review.session, sessionId: review.reviewerSessionId },
        ...(review.attempts ?? []).map(({ usage, session }) => ({
          usage,
          trace: session,
          sessionId: session?.sessionId,
        })),
      ];
      for (const { usage, trace, sessionId } of observations) {
        if (!usage) continue;
        receipts.push({
          ...usage,
          role: 'review',
          runner: usage.runner ?? trace?.runner ?? review.runner,
          runnerSessionId: usage.runnerSessionId ?? trace?.sessionId ?? sessionId,
          includesPriorRunLifetime:
            usage.includesPriorRunLifetime ||
            (trace?.priorRunId && trace.priorRunId !== runId ? true : undefined),
        });
      }
    }
  }
  return receipts;
}

export function retainReplayLifetimeUsage(
  run: Run,
  inherited = retainedWorkerLifetimeSessions(run),
): Run['sessionUsage'] {
  const rows = run.sessionUsage;
  if (!inherited.size || !rows) return rows;
  const needsRetention = (row: RunnerSessionUsage) =>
    row.scope !== 'run-delta' &&
    !row.includesPriorRunLifetime &&
    Boolean(row.runnerSessionId && inherited.has(row.runnerSessionId));
  return rows.some(needsRetention)
    ? rows.map((row) => (needsRetention(row) ? { ...row, includesPriorRunLifetime: true } : row))
    : rows;
}

function assertReplayOutsideTerminalCleanup(run: Run): void {
  if (run.slotId && isTerminalTeardownInFlight(run.slotId))
    throw new Error('Run is finishing terminal cleanup; retry replay after cleanup settles');
}

function assertReplayOwnsRun(
  runId: string,
  ownedGeneration: number,
  startedFromDone: boolean,
): void {
  const live = getRun(runId);
  if (!live) throw new Error(`Run not found: ${runId}`);
  assertRunNotArchiving(runId);
  if (live.engineState?.operatorForceCompleted) {
    throw new Error(`Run ${runId} was force-completed and cannot be replayed`);
  }
  if (live.status !== 'done') return;
  // Ordinary done replay: this call started on `done` and still owns its bump.
  // Any other `done` means force-complete won while this replay was in flight.
  if (!startedFromDone || (live.engineState?.generation ?? 0) !== ownedGeneration) {
    throw new Error(`Run ${runId} was force-completed and cannot be replayed`);
  }
}

function isReplayOwnershipError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.includes('was force-completed and cannot be replayed') ||
      isRunArchivingRefusal(err))
  );
}

const REPLAY_STEP_TO_ACTIVE_STATUS: Partial<Record<string, RunStatus>> = {
  [PS.GRADE]: 'grading',
  [PS.WRITE_TASK]: 'writing-task',
  [PS.FIND_SLOT]: 'slot-finding',
  [PS.PREPARE]: 'preparing',
  [PS.DISPATCH]: 'dispatching',
  [PS.MONITOR]: 'monitoring',
  [PS.REVIEW]: 'reviewing',
  [PS.HUMAN_GATE]: 'human-gating',
  [PS.FINALIZE]: 'completing',
  [PS.COMPLETE]: 'completing',
  [PS.CI_WATCH]: 'ci-watching',
};

function activeStatusForReplayStep(stepName: string): RunStatus {
  return REPLAY_STEP_TO_ACTIVE_STATUS[stepName] ?? 'created';
}

function hasActiveReviewFix(run: Pick<Run, 'agentContexts'>): boolean {
  return activeReviewFixTaskFile(run) !== undefined;
}

/** A fix pass its worker blocked, which the review step still holds for delivery. */
export function blockedReviewFixTaskFile(
  run: Pick<Run, 'agentContexts' | 'steps'>,
): string | undefined {
  const review = run.steps.find((step) => step.name === PS.REVIEW);
  if (
    review?.outputs?.verdict !== 'blocked' ||
    (review.outputs.recoveryContinuationPending !== true && review.outputs.feedbackSent !== true)
  )
    return undefined;
  return (
    (run.agentContexts ?? []).find(
      (context) =>
        context.role === 'review-fix' && context.status === 'blocked' && context.taskFile?.trim(),
    )?.taskFile ?? undefined
  );
}

function activeReviewFixTaskFile(run: Pick<Run, 'agentContexts'>): string | undefined {
  return (
    (run.agentContexts ?? [])
      .filter(
        (context) =>
          context.role === 'review-fix' &&
          (context.status === 'launching' ||
            context.status === 'working' ||
            context.status === 'waiting') &&
          Boolean(context.taskFile?.trim()),
      )
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]?.taskFile ??
    undefined
  );
}

// Which queue row, if any, replaced this run when it was cancelled?
//
// Graph and node identity alone is not enough to answer that. Launch-plan
// comparison rows are deliberately built with the baseline's workGraphId and
// workNodeId, so a graph/node match can select a sibling candidate's work.
// Removing that row would delete required comparison work, and the candidate
// projection keeps the dead queue id so it never rematerializes.
//
// Candidate ids are scoped to their plan — see `launchCandidateKey`, which keys
// on [backlogItemId, launchPlanId, candidateId]. A replacement plan may reuse a
// candidate id, so the plan must match too, or replaying a run from a superseded
// plan would delete the current plan's work. Plain runs have none of these on
// either side.
function isReplacementFor(
  item: {
    workGraphId?: string;
    workNodeId?: string;
    launchPlanId?: string;
    launchCandidateId?: string;
  },
  run: NonNullable<ReturnType<typeof getRun>>,
): boolean {
  return (
    item.workGraphId === run.workGraphId &&
    item.workNodeId === run.workNodeId &&
    item.launchPlanId === run.launchPlanId &&
    item.launchCandidateId === run.launchCandidateId
  );
}

/**
 * Refuse cancelled-run reclaim when another live Run already owns the node
 * (queue row may already be gone after handoff) or the replacement row has a
 * stamped live runId. Must run before any replay mutation.
 */
function assertCancelledReplayNodeAvailable(
  existing: NonNullable<ReturnType<typeof getRun>>,
  runId: string,
): void {
  const liveOwner = getAllRuns().find(
    (run) =>
      run.id !== runId &&
      !isTerminalRunStatus(run.status) &&
      isReplacementFor(
        {
          workGraphId: run.workGraphId,
          workNodeId: run.workNodeId,
          launchPlanId: run.launchPlanId,
          launchCandidateId: run.launchCandidateId,
        },
        existing,
      ),
  );
  if (liveOwner) {
    throw new Error(
      `Run ${runId.slice(0, 8)} could not be replayed: its node is already owned by ` +
        `live run ${liveOwner.id.slice(0, 8)}. The cancelled run is left cancelled. ` +
        'Next: follow the live run for this node.',
    );
  }
  const replacement = getQueueSnapshot().find((item) => isReplacementFor(item, existing));
  if (replacement?.runId) {
    const handedOff = getRun(replacement.runId);
    if (handedOff && !isTerminalRunStatus(handedOff.status)) {
      throw new Error(
        `Run ${runId.slice(0, 8)} could not be replayed: its node was redispatched ` +
          `to run ${replacement.runId.slice(0, 8)} (queue item ${replacement.id.slice(0, 8)}). ` +
          'The cancelled run is left cancelled. Next: follow the new run for this node.',
      );
    }
  }
}

export function resetPublishGateApprovalForReplay(
  engineState: RunEngineState | undefined,
  preservePendingReviewPlan = false,
): RunEngineState | undefined {
  if (!engineState?.publishGate) return engineState;
  const {
    approvedAt: _approvedAt,
    approvedPackageHash: _approvedPackageHash,
    reviewRecovery: _reviewRecovery,
    reviewSequence,
    reviewSequenceRequestedAt,
    reviewSequenceContext,
    ...publishGateWithoutApproval
  } = engineState.publishGate;
  return {
    ...engineState,
    publishGate: {
      ...publishGateWithoutApproval,
      ...(preservePendingReviewPlan
        ? { reviewSequence, reviewSequenceRequestedAt, reviewSequenceContext }
        : {}),
      publicationStatus: 'not_published',
    },
  };
}

export function normalizeReplayPrerequisites(
  runId: string,
  existing: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
  replayStepName: string,
  deferredStepName?: string,
): void {
  if (!flowSteps || targetIdx <= 0) return;
  const now = new Date().toISOString();
  for (let i = 0; i < targetIdx; i++) {
    const stepName = flowSteps[i];
    // A deferred prerequisite is owned by a later write that only lands once the
    // replay has actually claimed its slot; normalizing it here would persist a
    // completed step for a replay that can still be refused.
    if (stepName === deferredStepName) continue;
    const prior = existing.steps.find((candidate) => candidate.name === stepName);
    if (!prior || prior.status === 'done' || prior.status === 'pending') continue;
    updateRunStep(runId, stepName, {
      status: 'done',
      completedAt: prior.completedAt ?? now,
      detail: `Normalized stale ${prior.status} prerequisite before replay from ${replayStepName}`,
      outputs: {
        ...(prior.outputs ?? {}),
        replayPrerequisiteNormalized: true,
        normalizedFromStatus: prior.status,
        normalizedForReplayStep: replayStepName,
      },
    });
  }
}

/**
 * Eval replays normally restart from prepare so the eval harness is
 * reinstalled. An adopted task signal proves the original worker is live and
 * already running on a prepared slot; rerouting it to prepare would reset the
 * dispatch step and launch a second worker over it. Adoption therefore wins.
 */
export function shouldRerouteEvalReplayToPrepare(input: {
  evalExperiment: boolean;
  adoptedLiveWorker: boolean;
  targetIdx: number;
  prepareIdx: number;
  monitorIdx: number;
}): boolean {
  if (!input.evalExperiment || input.adoptedLiveWorker) return false;
  return (
    input.targetIdx >= 0 &&
    input.prepareIdx >= 0 &&
    input.monitorIdx >= 0 &&
    input.targetIdx > input.prepareIdx &&
    input.targetIdx <= input.monitorIdx
  );
}

export function canAdoptTaskSignalAfterUncertainDispatch(
  run: Pick<Run, 'steps'>,
  signal: unknown,
): signal is WorkerSignal {
  const dispatch = run.steps.find((step) => step.name === PS.DISPATCH);
  if (dispatch?.status !== 'failed') return false;
  // Structured evidence only: the run engine stamps `promptDeliveryUncertain`
  // when the runner layer throws PromptDeliveryUncertainError. A run failed
  // before that marker existed is simply not adoptable and takes the ordinary
  // fresh-dispatch replay path.
  if (dispatch.outputs?.promptDeliveryUncertain !== true) return false;

  const normalized = normalizeWorkerSignal(signal);
  if (!normalized.ok || !normalized.signal.attemptId) return false;
  const signalAt = parseStrictIsoMs(normalized.signal.timestamp);
  const dispatchStartedAt = parseStrictIsoMs(dispatch.startedAt);
  return signalAt !== null && dispatchStartedAt !== null && signalAt >= dispatchStartedAt;
}

/**
 * Clear the worker signals in `files` whose run finished, and leave every other
 * one exactly as it was.
 *
 * One remote script owns the whole decision, because every split between
 * deciding and acting is a window a worker can write into: `mark` publishes a
 * signal by renaming over the path (mark-io.cjs), so a name read as finished
 * can be live by the time anything acts on it.
 *
 * Per file: a signal that does not read as finished is skipped and never moved,
 * because the path is missing for an instant while a snapshot is held. One that
 * does is moved aside with one rename, judged again on only the bytes that
 * moved, and then either removed or put back. Putting back uses `link`, which
 * refuses an existing destination, so a worker that wrote while this was
 * deciding keeps its newer file and the snapshot is dropped.
 *
 * A clear that dies between the rename and the decision leaves the only copy
 * under the aside name, where the worker never looks. Every candidate name is
 * swept for such leftovers first - including names whose original is absent,
 * which is exactly the state that interruption leaves behind.
 *
 * Returns the files it removed, and every name it touched - moved aside or
 * swept - whose path is still missing when it returns. A failure that ends with
 * the signal back in place is not a loss and is not reported as one, and a name
 * that never had a signal is not touched and so is never reported.
 */
async function clearStartRefusedSignals(
  vars: Awaited<ReturnType<typeof import('../../core/config.js').loadSlotVars>>,
  workerTaskDir: string,
  files: readonly string[],
  refusedStatus: string,
): Promise<{ removed: string[]; lost: string[] }> {
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const [refusedStatus, ...files] = process.argv.slice(1);
const removed = [];
const moved = [];
const swept = [];

const statusOf = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).status;
  } catch {
    return null;
  }
};

// Put a snapshot back without overwriting anything: link refuses an existing
// destination, where rename would replace a signal written since.
const restore = (aside, file) => {
  try {
    fs.linkSync(aside, file);
  } catch (error) {
    if (error.code !== 'EEXIST') return;
  }
  try {
    fs.rmSync(aside);
  } catch {}
};

// Recover what an interrupted clear left behind, before anything else and for
// every name, including one whose signal is otherwise missing - which is the
// state interruption leaves.
for (const file of files) {
  const prefix = path.basename(file) + '.replay-clear.';
  let entries = [];
  try {
    entries = fs.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith(prefix));
  } catch {}
  if (entries.length === 0) continue;
  // A recovery that cannot put the only copy back leaves the path missing, and
  // the loop below then skips that name because it reads as nothing. Record the
  // name here so the final state covers it.
  swept.push(file);
  for (const entry of entries) restore(path.join(path.dirname(file), entry), file);
}

for (const file of files) {
  // A live signal is never moved. Taking one aside leaves the path missing for
  // an instant, and a worker's own mark reads an absent signal as {} and
  // republishes it without its attempt id, metadata or timing - history this
  // clear has no business touching. Only a signal that reads as finished is a
  // candidate, and the bytes that move are judged again below in case it
  // changed in between.
  if (statusOf(file) !== refusedStatus) continue;
  const aside = file + '.replay-clear.' + process.pid;
  try {
    fs.renameSync(file, aside);
  } catch {
    continue;
  }
  moved.push(file);
  if (statusOf(aside) === refusedStatus) {
    try {
      fs.rmSync(aside);
      removed.push(file);
    } catch {}
    continue;
  }
  restore(aside, file);
}

// Final state, and only for names this clear actually touched - moved aside or
// swept for leftovers. A role signal that never existed is neither, so it is
// not a loss. A name another clear removed in the meantime can still land here:
// from inside this process that is indistinguishable from a snapshot that never
// came back, and reporting it is the safe way round.
const lost = [...new Set([...moved, ...swept])].filter(
  (file) => !removed.includes(file) && !fs.existsSync(file),
);
process.stdout.write(JSON.stringify({ removed, lost }));
`;

  const result = await execOnSlot(
    vars,
    `node -e ${shellQuote(script)} ${shellQuote(refusedStatus)} ${files
      .map((file) => shellQuote(`${workerTaskDir}/${file}`))
      .join(' ')}`,
    vars.remoteRepo,
  );
  const relative = (file: unknown): string => String(file).slice(`${workerTaskDir}/`.length);
  if (result.exitCode !== 0) {
    console.warn(
      `[run] worker signal cleanup failed in ${workerTaskDir} (exit ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim() || 'no output'})`,
    );
    return { removed: [], lost: [] };
  }
  try {
    const parsed = JSON.parse(result.stdout.trim() || '{}') as {
      removed?: unknown;
      lost?: unknown;
    };
    return {
      removed: Array.isArray(parsed.removed) ? parsed.removed.map(relative) : [],
      lost: Array.isArray(parsed.lost) ? parsed.lost.map(relative) : [],
    };
  } catch {
    console.warn(`[run] worker signal cleanup returned no readable result in ${workerTaskDir}`);
    return { removed: [], lost: [] };
  }
}

/** The `blocked` signal a blocked run's monitor stopped on, or null. */
function blockedMonitorSignal(run: Pick<Run, 'status' | 'steps'>): Record<string, unknown> | null {
  const monitor = blockedWorkerRecoveryStep(run);
  const signal = monitor?.outputs?.workerSignal;
  return monitor?.name === PS.MONITOR && signal && typeof signal === 'object'
    ? (signal as Record<string, unknown>)
    : null;
}

function blockedWorkerSignal(
  run: Pick<Run, 'status' | 'steps'>,
  context?: Pick<AgentContext, 'id' | 'role'> | null,
): Record<string, unknown> | null {
  const review = blockedWorkerRecoveryStep(run);
  if (review?.name !== PS.REVIEW) return blockedMonitorSignal(run);
  // A primary completion must never stand in for the held fix's signal.
  return context?.role === 'review-fix' ? { timestamp: review.completedAt } : null;
}

type BlockedWorkerContext = Pick<AgentContext, 'id' | 'role'> &
  Partial<Pick<AgentContext, 'status' | 'signalAttemptId'>>;

function signalNewerThan(signal: WorkerSignal, previousSignal: Record<string, unknown>): boolean {
  const signalAt = parseStrictIsoMs(signal.timestamp);
  const previousAt = parseStrictIsoMs(
    typeof previousSignal.timestamp === 'string' ? previousSignal.timestamp : undefined,
  );
  return signalAt !== null && previousAt !== null && signalAt > previousAt;
}

export function freshBlockedWorkerAttempt(
  run: Pick<Run, 'status' | 'steps'>,
  probe: RunProbeWorkerSignalResult,
  context?: BlockedWorkerContext | null,
  options: Pick<RunReplayStepHooks, 'acceptRunningBlockedAttempt'> = {},
): WorkerSignal | null {
  const previousSignal = blockedWorkerSignal(run, context);
  const signal = probe.signal;
  if (
    !previousSignal ||
    !signal ||
    !signal.attemptId ||
    // A still-blocked fix is recoverable only after its own reopened attempt
    // finishes. A running attempt is first adopted by the context watcher.
    (blockedWorkerRecoveryStep(run)?.name === PS.REVIEW &&
      context?.status === 'blocked' &&
      (signal.status === 'running' || signal.attemptId === context.signalAttemptId)) ||
    // The same attempt counts when it finished: a worker that marked blocked
    // and later completed without `./mark start` (ledger F44). The automatic
    // resume also accepts it running again (TAT-4034).
    (signal.attemptId === previousSignal.attemptId &&
      !['done', 'complete'].includes(signal.status) &&
      !(options.acceptRunningBlockedAttempt && signal.status === 'running')) ||
    !['ready', 'non_terminal'].includes(probe.code) ||
    !['running', 'done', 'complete'].includes(signal.status) ||
    !signalMatchesMonitorContext(signal, context)
  )
    return null;
  return signalNewerThan(signal, previousSignal) ? signal : null;
}

/**
 * The worker of a blocked run working again after the block: a fresh
 * `./mark start` attempt, or the blocked attempt itself marking a later step
 * without one (TAT-4034). A finished worker is left to `run resume`.
 */
export function blockedRunWorkerRunningAgain(
  run: Pick<Run, 'status' | 'steps'>,
  probe: RunProbeWorkerSignalResult,
  context?: BlockedWorkerContext | null,
): WorkerSignal | null {
  const signal = freshBlockedWorkerAttempt(run, probe, context, {
    acceptRunningBlockedAttempt: true,
  });
  return signal?.status === 'running' ? signal : null;
}

/**
 * The agent context whose SIGNAL.json a blocked run's monitor reads: the
 * monitor's own selection, so resume never accepts a signal it won't consume.
 */
export function blockedWorkerContext(run: Run): AgentContext | null {
  return selectAgentContext(run, {
    role:
      blockedWorkerRecoveryStep(run)?.name === PS.REVIEW
        ? 'review-fix'
        : primaryRoleForFlow(run.flowType),
  });
}

export interface BlockedRunResumeCheck {
  /** The existing engine step that consumes this worker role. */
  stepName?: 'monitor' | 'review';
  /** The later signal that lets the run resume monitoring, or null. */
  signal: WorkerSignal | null;
  /** What reading SIGNAL.json returned, for a refusal to name. */
  probe: RunProbeWorkerSignalResult;
}

/**
 * Whether a blocked run can resume monitoring: a later attempt finished, or
 * the blocked attempt itself did. `run resume` replays the monitor on it;
 * `run.probeWorkerSignal` reports it as `resumable` for sweeps.
 */
export async function blockedRunResumableSignal(run: Run): Promise<BlockedRunResumeCheck> {
  const context = blockedWorkerContext(run);
  const probe = await probeWorkerSignalForRun(run.id, run.slotId, context);
  return {
    signal: freshBlockedWorkerAttempt(run, probe, context, {
      acceptRunningBlockedAttempt: blockedWorkerRecoveryStep(run)?.name === PS.REVIEW,
    }),
    probe,
    stepName: blockedWorkerRecoveryStep(run)?.name === PS.REVIEW ? PS.REVIEW : PS.MONITOR,
  };
}

export interface BlockedWorkerContinuedDependencies {
  /** The blocked run's worker signal when it is running again, or null. */
  runningWorkerSignal(run: Run): Promise<WorkerSignal | null>;
  /** Replay the monitor; returns the run as the replay left it. */
  replayWorkerStep(runId: string, stepName: 'monitor' | 'review'): Promise<Run>;
}

const DEFAULT_BLOCKED_WORKER_CONTINUED_DEPS: BlockedWorkerContinuedDependencies = {
  runningWorkerSignal: async (run) => {
    const context = blockedWorkerContext(run);
    return blockedRunWorkerRunningAgain(
      run,
      await probeWorkerSignalForRun(run.id, run.slotId, context),
      context,
    );
  },
  // `auto-recovery`, the only automatic trigger; an `operator` replay would
  // mark auto-recovery manual-in-progress for the rest of the run. Budget: the
  // replay is recorded as an automatic monitor attempt, so it counts toward
  // the auto-recovery watcher's per-step limit. That limit does not gate this
  // resume (the watcher's classifier is not consulted), so a resume still
  // happens once the budget is spent, and each one can leave a later monitor
  // failure unrepaired, skipped as `max_attempts_per_step`.
  replayWorkerStep: async (runId, stepName) =>
    (
      await runReplayStep({ runId, stepName, triggeredBy: 'auto-recovery' }, () => {}, {
        acceptRunningBlockedAttempt: true,
      })
    ).run,
};

/**
 * A blocked run whose worker is working again resumes without an operator:
 * the monitor is replayed on its running signal, the same path `run resume`
 * takes, and SIGNAL.json is never written. Called on every running signal the
 * slot watcher sees; does nothing unless the run is still blocked, so a
 * repeat, a cancelled run or one already monitoring is left alone, and so is
 * a run whose released slot another run now holds. A refused
 * replay is logged and recorded nowhere, so the worker's next signal retries,
 * as does a signal that arrives while the block's slot teardown is running.
 * Eval runs are skipped: their replay can restart at prepare under a live
 * worker. The resume is recorded on the dispatch step, which a monitor
 * restart does not reset.
 */
export async function resumeBlockedRunWhoseWorkerContinued(
  runId: string,
  emit: Emit,
  deps: BlockedWorkerContinuedDependencies = DEFAULT_BLOCKED_WORKER_CONTINUED_DEPS,
): Promise<Run | null> {
  const waiting = (): Run | null => {
    const run = getRun(runId);
    return run?.slotId &&
      !run.reviewWorkspaceTarget &&
      !run.engineState?.evalExperiment &&
      // The block's terminal effects end with a slot cleanup that resets a slot
      // its run still owns. A run is published blocked inside that teardown's
      // bracket, so once none is in flight they have all finished and cannot
      // reset the slot under the resumed worker; until then a later signal
      // retries.
      !isTerminalTeardownInFlight(run.slotId) &&
      blockedWorkerSignal(run, blockedWorkerContext(run))
      ? run
      : null;
  };
  if (!waiting()) return null;
  return withRunTransition(runId, async () => {
    const run = waiting();
    const signal = run ? await deps.runningWorkerSignal(run) : null;
    if (!run || !signal?.attemptId || !waiting()) return null;
    const blockedAttemptId = blockedWorkerSignal(run, blockedWorkerContext(run))?.attemptId ?? null;
    const stepName = blockedWorkerRecoveryStep(run)?.name === PS.REVIEW ? PS.REVIEW : PS.MONITOR;
    const id = runId.slice(0, 8);
    // The block's cleanup resets a slot its run owns. The worker running again
    // proves the workspace is still this run's, so a slot left free is re-bound
    // here, as a fleet refresh would; one another run holds is not taken back.
    if (!blockedMonitorOwnsSlot(await readSlotRow(run.slotId!), runId)) {
      const holder = await rebindReleasedSlot(run);
      if (holder) {
        console.warn(
          `[run] blocked run ${id}: worker resumed (attempt ${signal.attemptId}, step ${signal.step ?? '?'}) but slot ${run.slotId} now belongs to ${holder}; staying blocked`,
        );
        return null;
      }
    }
    const slot = await readSlotRow(run.slotId!);
    if (!blockedMonitorOwnsSlot(slot, runId)) {
      console.warn(
        `[run] blocked run ${id}: worker attempt ${signal.attemptId} is running again at step ${signal.step ?? '?'}, but slot ${run.slotId} is not held by this run (owner ${String(slot?.current_run_id ?? 'none')}, ${String(slot?.lifecycle ?? 'missing')}); staying blocked`,
      );
      return null;
    }
    let replayed: Run;
    try {
      replayed = await deps.replayWorkerStep(runId, stepName);
    } catch (error) {
      console.warn(
        `[run] blocked run ${id}: worker attempt ${signal.attemptId} is running again at step ${signal.step ?? '?'}, but the ${stepName} replay was refused: ${(error as Error).message}`,
      );
      return null;
    }
    const dispatch = getRun(runId)?.steps.find((step) => step.name === PS.DISPATCH);
    if (dispatch) {
      const prior = dispatch.outputs?.workerResumedAfterBlocked;
      updateRunStep(runId, PS.DISPATCH, {
        outputs: {
          ...dispatch.outputs,
          workerResumedAfterBlocked: [
            ...(Array.isArray(prior) ? prior : []),
            {
              blockedAttemptId,
              attemptId: signal.attemptId,
              step: signal.step ?? null,
              ...(stepName === PS.REVIEW ? { pipelineStep: stepName, role: 'review-fix' } : {}),
              at: new Date().toISOString(),
            },
          ],
        },
      });
    }
    console.log(
      `[run] blocked run ${id}: worker resumed after blocked at step ${signal.step ?? '?'} (attempt ${blockedAttemptId} -> ${signal.attemptId}); ${stepName} re-attached`,
    );
    const current = getRun(runId) ?? replayed;
    emit(Events.RUN_UPDATED, { run: current });
    return current;
  });
}

/** A blocked run's released slot, re-bound to it (see rebindRunSlot). */
export function rebindReleasedSlot(run: Run): Promise<string | null> {
  return rebindRunSlot(run);
}

export function blockedMonitorProofReady(run: Run, status: RuntimeCapabilityStatusResult): boolean {
  const plan = status.proofPlans[run.id];
  // Blocked before planning, it holds no proof resources that could be stale,
  // whatever the slot's catalog offers.
  if (!plan && !status.leases.some((lease) => lease.owner.runId === run.id)) return true;
  const blockedAt = parseStrictIsoMs(
    run.steps.find((step) => step.name === PS.MONITOR)?.completedAt,
  );
  return (
    !!plan &&
    plan.slotId === run.slotId &&
    plan.ownerRunId === run.id &&
    blockedAt !== null &&
    plan.requirements.every((requirement) =>
      status.leases.some((lease) => {
        const checkedAt = parseStrictIsoMs(lease.health.checkedAt);
        return (
          lease.capabilityId === requirement.capabilityId &&
          lease.owner.runId === run.id &&
          lease.state === 'acquired' &&
          lease.health.state === 'healthy' &&
          checkedAt !== null &&
          checkedAt > blockedAt
        );
      }),
    )
  );
}

/**
 * The adoption probe could not reach the slot, so replay cannot tell whether a
 * worker is already executing the prompt this replay would resend.
 */
export class ReplayTaskSignalProbeError extends Error {
  override name = 'ReplayTaskSignalProbeError';
}

export async function readAdoptableTaskSignal(
  run: Run,
  opts: { freshDispatch: boolean },
): Promise<WorkerSignal | null> {
  const slotId = resolveRunSlotId(run);
  const context =
    run.agentContexts?.find((candidate) => candidate.role === primaryRoleForFlow(run.flowType)) ??
    run.agentContexts?.[0];
  if (!slotId || !context?.signalFile) return null;
  // An explicit fresh dispatch is the operator abandoning the old worker: a
  // readable signal must not be adopted either, or the request is silently
  // ignored and the run resumes the session it was told to leave behind.
  if (opts.freshDispatch) return null;

  try {
    const { loadSlotVars } = await import('../../core/config.js');
    const vars = await loadSlotVars(slotId);
    const signalPath = resolveContextFilePath(
      vars.remoteRepo,
      context.signalFile,
      `${vars.remoteRepo}/${context.signalFile}`,
    );
    const result = await execOnSlot(
      vars,
      `cat ${shellQuote(signalPath)} 2>/dev/null`,
      vars.remoteRepo,
    );
    // Absent file or unreadable path: `cat` exits non-zero, which is the
    // expected "worker never wrote a signal" case, not an error.
    if (result.exitCode !== 0 || !result.stdout.trim())
      return await retainedDispatchSignal(run, context, vars, undefined);
    let signal: unknown;
    try {
      signal = JSON.parse(result.stdout);
    } catch (error) {
      // A partially written signal file is expected while a worker is mid-write.
      console.warn(
        `[run] replay signal probe for ${run.id.slice(0, 8)} read malformed JSON from ${slotId}: ${(error as Error).message}`,
      );
      return await retainedDispatchSignal(run, context, vars, undefined);
    }
    if (!canAdoptTaskSignalAfterUncertainDispatch(run, signal))
      return await retainedDispatchSignal(run, context, vars, signal);
    return normalizeWorkerSignal(signal).ok ? (signal as WorkerSignal) : null;
  } catch (error) {
    const message = (error as Error).message;
    // Fail closed. The dispatch it would replay had uncertain delivery, so a
    // worker may be executing the prompt right now. Redispatching on a guess
    // would send it a second time.
    throw new ReplayTaskSignalProbeError(
      `Run ${run.id.slice(0, 8)} could not be replayed: the worker signal on slot ${slotId} ` +
        `and its original session could not be confirmed (${message}); no replacement was authorized. ` +
        'Retry after restoring slot reachability and the original session/signal, or explicitly ' +
        'replay from find-slot to select a fresh worker.',
    );
  }
}

/**
 * The slot a replay must re-claim before it runs, for every target after
 * find-slot, or prepare onward in a flow without one. A run that failed before prepare
 * keeps its slotId after cleanup freed the slot, so the binding is stale until
 * re-claimed.
 */
function recoverReplaySlotId(
  existing: NonNullable<ReturnType<typeof getRun>>,
  targetIdx: number,
  findSlotIdx: number,
  prepareIdx: number,
): string | null {
  if (targetIdx < 0) return null;
  const afterSelection =
    (findSlotIdx >= 0 && targetIdx > findSlotIdx) || (prepareIdx >= 0 && targetIdx >= prepareIdx);
  return afterSelection ? resolveRunSlotId(existing) : null;
}

/**
 * A later-step retry would normalize the refused COMPLETE/FINALIZE to done, and
 * the run would stop retaining its slot even when the retry fails. Retry the
 * refused step itself, or an earlier one.
 */
function assertReplayKeepsCompletionRefusal(
  run: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
): void {
  if (!flowSteps) return;
  // Normalization marks every flow step before the target done; the refusal
  // must still hold on the steps it leaves alone.
  const untouched = run.steps.filter((step) => {
    const idx = flowSteps.indexOf(step.name);
    return idx < 0 || idx >= targetIdx;
  });
  if (!isCompletionPrerequisiteFailure({ status: run.status, steps: untouched }))
    throw new Error(
      `Cannot replay ${flowSteps[targetIdx]}: run ${run.id} retains its slot for a refused completion prerequisite — replay from the refused step or earlier`,
    );
}

/**
 * Only the named discard may release a retained completion slot, so a replay
 * that selects a fresh slot cannot settle the claim the run still holds.
 */
function assertReselectionKeepsRetainedSlot(
  run: NonNullable<ReturnType<typeof getRun>>,
  slot: Readonly<Record<string, unknown>> | null,
  stepName: string,
): void {
  if (slot?.current_run_id !== run.id) return;
  throw new Error(
    `Cannot replay ${stepName}: run ${run.id} retains slot ${run.slotId} for a refused completion prerequisite; a fresh slot selection would abandon it. Replay a step after ${PS.FIND_SLOT} to keep its checkout, or discard it first through slot.release RPC with forceReset:true and expectedRunId:${run.id}`,
  );
}

/**
 * Release must confirm the old worker stopped on the slot's machine, so an
 * offline machine keeps the slot held: neither a retry nor the discard can
 * finish until it returns.
 */
function unreleasedPriorSlotError(
  slotId: string,
  runId: string,
  cause: string,
  origin?: unknown,
): Error {
  return new Error(
    `Slot ${slotId} could not be released before restarting this run (${cause}). ` +
      `If its machine is offline, bring it back first; then replay again, or discard the workspace through slot.release RPC with forceReset:true and expectedRunId:${runId}`,
    origin === undefined ? undefined : { cause: origin },
  );
}

function assertReplayAfterDispatchAllowed(
  existing: NonNullable<ReturnType<typeof getRun>>,
  flowSteps: readonly string[] | undefined,
  targetIdx: number,
  replayStepName: string,
  dispatchAdopted = false,
): void {
  const workerLifecycleSteps = new Set<string>([PS.MONITOR, PS.REVIEW]);
  if (!workerLifecycleSteps.has(replayStepName)) return;
  if (!flowSteps || targetIdx < 0) return;
  const dispatchIdx = flowSteps.indexOf(PS.DISPATCH);
  if (dispatchIdx < 0 || targetIdx <= dispatchIdx) return;
  // Adoption already proved delivery from the worker's own fresh signal; the
  // step itself is only marked done once the slot reclaim succeeds.
  if (dispatchAdopted) return;

  const dispatchStep = existing.steps.find((candidate) => candidate.name === PS.DISPATCH);
  if (!dispatchStep) {
    throw new Error(
      `Cannot replay ${replayStepName}: dispatch has not completed — replay from dispatch instead`,
    );
  }
  if (dispatchStep.status === 'done') return;
  if (dispatchStep.status === 'failed') {
    throw new Error(
      `Cannot replay ${replayStepName}: dispatch failed — replay from dispatch instead`,
    );
  }
  throw new Error(
    `Cannot replay ${replayStepName}: dispatch has not completed — replay from dispatch instead`,
  );
}

type SlotReclaimCheck =
  | { ok: true }
  | { ok: false; reason: 'owned-by-other'; owner: string }
  | { ok: false; reason: 'not-reclaimable'; lifecycle: string };

export function blockedMonitorOwnsSlot(
  slot: Readonly<Record<string, unknown>> | null,
  runId: string,
): boolean {
  return Boolean(
    slot &&
    slot.current_run_id === runId &&
    ['busy', 'held'].includes(String(slot.lifecycle)) &&
    slot.phase !== SLOT_PHASE_RELEASING,
  );
}

export function replaySlotReclaimCheck(
  slot: Readonly<Record<string, unknown>>,
  runId: string,
  options?: { ownerRunExists?: (ownerId: string) => boolean },
): SlotReclaimCheck {
  // A slot mid-release must never be reclaimed — even by the same run id
  // (the release is tearing that very claim down and would kill/reset
  // whatever lands here). This closes the same-run-id ABA on the owner check.
  if (slot.phase === SLOT_PHASE_RELEASING) {
    return { ok: false, reason: 'not-reclaimable', lifecycle: 'busy/releasing' };
  }
  // A pending handoff reservation for another run blocks reclaim the same
  // way a release fence does — the reserved run's delivery is in flight.
  const reserved = typeof slot.handoff_run_id === 'string' ? slot.handoff_run_id : '';
  if (reserved && reserved !== runId) {
    return { ok: false, reason: 'owned-by-other', owner: reserved };
  }
  const owner = typeof slot.current_run_id === 'string' ? slot.current_run_id : '';
  if (owner && owner !== runId) {
    const ownerStillActive = options?.ownerRunExists?.(owner) ?? true;
    if (ownerStillActive) return { ok: false, reason: 'owned-by-other', owner };
    return { ok: true };
  }

  const lifecycle = typeof slot.lifecycle === 'string' ? slot.lifecycle : '';
  if (owner === runId) return { ok: true };
  if (lifecycle === '' || lifecycle === 'ready' || lifecycle === 'released') return { ok: true };
  return { ok: false, reason: 'not-reclaimable', lifecycle };
}

// Index of the pipeline step that produces a given decision, using the
// DecisionType prefix convention (monitor_* → MONITOR, ci_* → CI_WATCH) and the
// cards HUMAN_GATE presents (gate and no-change decisions). Returns -1 for types
// whose ownership is not step-scoped; the completion/gate clearing branches
// handle those. A replay re-runs every step from its target onward, so a
// still-open decision owned by one of those re-run steps is stale and must be
// dropped — otherwise a monitor handoff from a prior generation lingers after a
// replay from prepare and re-blocks the reset run, and an open gate card's
// readiness refresh moves the replayed run to blocked (F324).
function decisionOwningStepIndex(
  type: RunDecision['type'],
  flowSteps: readonly string[] | undefined,
): number {
  if (!flowSteps) return -1;
  if (type.startsWith('monitor_')) return flowSteps.indexOf(PS.MONITOR);
  if (type.startsWith('ci_')) return flowSteps.indexOf(PS.CI_WATCH);
  if (isGateDecision({ type }) || type === 'engine_no_change')
    return flowSteps.indexOf(PS.HUMAN_GATE);
  return -1;
}

interface ReviewReplayFlight {
  generation: number;
  driver?: Promise<void>;
}

// Persisted fixing state can outlive its observer after a gateway restart.
// Coalesce only a replay whose preflight or engine driver is still here.
const pendingReviewReplays = new Map<
  string,
  { flight: ReviewReplayFlight; result: Promise<RunReplayStepResult> }
>();

/**
 * Gate decisions superseded by replays of a run that are still in flight. The last of
 * those replays to finish reopens them when none revived the run, so overlapping
 * replays cannot strand them (TAT-4158 4237202e, 2026-10-20).
 */
const gateReentries = new Map<string, GateReentry>();

/**
 * Overlapping replays of one run share this: the last to finish decides for all of them, at the
 * newest generation any of them took, and resumes the gate only if one of them cancelled a live
 * engine there.
 */
interface GateReentry {
  decisionIds: Set<string>;
  inFlight: number;
  revived: boolean;
  generation?: number;
  cancelledEngine?: boolean;
}

export async function runReplayStep(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks = {},
): Promise<RunReplayStepResult> {
  return useReviewWorkspaceStorage(() => replayStepWithStorage(params, emit, hooks));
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
        assertRunNotArchiving(current.id);
        assertReplayOutsideTerminalCleanup(current);
        if (current.transport === 'native') assertNativeRunOwner(current);
        const expectedTask = current.taskFile;
        const expectedGeneration = current.engineState?.generation;
        const expectedBundle = current.artifactBundle ? { ...current.artifactBundle } : undefined;
        const binding = await readCompletedTaskReplayBinding(current, params.stepName, {
          taskRoot: async (run) => {
            const { getOrchestratorTaskRoot, loadProjectVars } =
              await import('../../core/config.js');
            return getOrchestratorTaskRoot(
              run.project,
              (await loadProjectVars(run.project)).projectJson,
            );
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
        if (binding) {
          const latest = getRun(current.id);
          if (
            !latest ||
            latest.taskFile !== expectedTask ||
            latest.engineState?.generation !== expectedGeneration ||
            completedTaskReplayAnchor(latest, params.stepName) !== binding.taskFile ||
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
      }
      return replayRunStepCoalesced(params, emit, hooks, true);
    });
  return replayRunStepCoalesced(params, emit, hooks);
}

/** Internal proof continuation keeps validation, acknowledgement and replay serialized. */
export async function continuePRCompletionStep(
  runId: string,
  stepName: 'monitor' | 'review' | 'complete',
  emit: Emit,
  acknowledge: () => Promise<boolean>,
): Promise<RunReplayStepResult & { continued: boolean }> {
  return withRunTransition(runId, async () => {
    if (!(await acknowledge())) return { run: getRun(runId)!, continued: false };
    const result = await replayRunStepCoalesced(
      { runId, stepName, triggeredBy: 'operator' },
      emit,
      {},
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
    return replayRunStep(params, emit, hooks, undefined, machineTransitionHeld);
  const pending = pendingReviewReplays.get(params.runId);
  if (
    pending &&
    pending.flight.generation === (run?.engineState?.generation ?? 0) &&
    (!pending.flight.driver ||
      (run &&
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
  const result = replayRunStep(params, emit, hooks, flight, machineTransitionHeld);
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

async function replayRunStep(
  params: RunReplayStepParams,
  emit: Emit,
  hooks: RunReplayStepHooks = {},
  reviewFlight?: ReviewReplayFlight,
  machineTransitionHeld = false,
): Promise<RunReplayStepResult> {
  if (params.freshDispatch !== undefined && typeof params.freshDispatch !== 'boolean')
    throw new Error('freshDispatch must be a boolean');
  if (
    params.triggeredBy !== undefined &&
    params.triggeredBy !== 'auto-recovery' &&
    params.triggeredBy !== 'operator'
  ) {
    throw new Error(`Invalid runReplayStep triggeredBy: ${String(params.triggeredBy)}`);
  }
  const existing = getRun(params.runId);
  if (existing) {
    const reclaimed = cancelledSlotReplayRefusal(existing);
    if (reclaimed) throw new Error(reclaimed);
  }
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  const superseded = supersededMultiPrRunReplayRefusal(existing);
  if (superseded) throw new Error(superseded);
  if (existing.reviewWorkspaceTarget) assertNativeRunOwner(existing);
  const reviewBlock = staticReviewReplayBlock(existing, params);
  if (reviewBlock)
    throw new GatewayMethodError('REVIEW_RESTART_REQUIRED', reviewBlock, {
      userAction:
        'Open the PR and choose Request review / QA to select a runner for a new review round. Cancel a still-active old attempt first.',
      details: { runId: existing.id, ticketOrPr: existing.ticketOrPr, action: 'request-review' },
    });
  const initialNativeStatus = existing.transport === 'native' ? existing.status : undefined;
  const hasRunnerOverride = params.runner !== undefined || params.model !== undefined;
  const hasReviewerOverride = hasRunnerOverride && params.stepName === PS.REVIEW;
  const hasWorkerRunnerOverride = hasRunnerOverride && !hasReviewerOverride;
  if (existing.transport === 'native' && hasWorkerRunnerOverride && params.stepName !== PS.DISPATCH)
    throw new Error('Change a native worker runner/model through dispatch replay');
  if (existing.transport === 'native' && hasWorkerRunnerOverride && params.runner !== undefined)
    assertNativeRunner(normalizeRunner(params.runner));
  if (
    hasRunnerOverride &&
    params.stepName !== PS.DISPATCH &&
    params.stepName !== PS.MONITOR &&
    params.stepName !== PS.REVIEW
  ) {
    throw new Error(
      'runner/model override is valid only when replaying dispatch, monitor, or review',
    );
  }
  assertSupportedRunnerSpelling(params.runner);
  const priorReviewSelection =
    params.stepName === PS.REVIEW ? pipelineReviewSelection(existing) : undefined;
  const reviewOverride = hasReviewerOverride
    ? resolveReviewRunnerModel(await getReviewConfig(existing.project), {
        reviewRunner: params.runner ?? priorReviewSelection?.runner,
        model:
          params.model ?? (params.runner ? undefined : (priorReviewSelection?.model ?? undefined)),
      })
    : undefined;
  const replayRunner = params.runner
    ? normalizeRunner(params.runner)
    : normalizeRunner(existing.metrics.runner);
  const replayModel =
    params.model ?? (params.runner ? runnerDefaultModel(replayRunner) : existing.metrics.model);
  if (hasWorkerRunnerOverride && replayModel && !runnerSupportsModel(replayRunner, replayModel)) {
    throw new Error(
      `runner '${replayRunner}' does not support model '${replayModel}' — pick a compatible replay override`,
    );
  }
  const replaySession =
    params.stepName === PS.REVIEW && !hasReviewerOverride
      ? reviewSessionForReplay(existing, priorReviewSelection)
      : undefined;
  const recoveredFix = replaySession
    ? existing.agentContexts?.find((context) =>
        canRecoverReviewFixPass(context, replaySession.taskDir, replaySession.artifactScope, true),
      )
    : undefined;
  const replayReviewSelection = reviewOverride
    ? parseReviewSelection({
        runner: reviewOverride.reviewRunner,
        model: reviewOverride.model,
        effort: null,
        mode: 'cold',
      })
    : replaySession
      ? parseReviewSelection({
          runner: replaySession.runner,
          model: replaySession.model,
          effort: replaySession.effort,
          mode: 'warm',
        })
      : priorReviewSelection;
  const startedFromDone = existing.status === 'done';
  if (existing.output?.closedAt)
    throw new Error(
      'Execution was closed after output review; start a fresh run for further validation',
    );
  if (existing.engineState?.operatorForceCompleted) {
    throw new Error(`Run ${params.runId} was force-completed and cannot be replayed`);
  }
  assertRunNotArchiving(params.runId);
  assertReplayOutsideTerminalCleanup(existing);
  if (existing.readOnly) {
    throw new Error(
      `Run ${params.runId.slice(0, 8)} is a read-only imported reference and cannot be replayed`,
    );
  }
  if (params.freshDispatch) {
    if (params.stepName !== PS.DISPATCH) {
      throw new Error('freshDispatch is valid only when replaying dispatch');
    }
    if (existing.transport !== 'native' && !existing.engineState?.flags?.warmSessionReuse) {
      throw new Error('freshDispatch requires a retained-session handoff run');
    }
  }
  // Replaying a cancelled run is supported (e.g. resuming ci-watch on an
  // update-branch run). Cancelling released the node, so the graph may have
  // re-queued its work. Claim-aware reclaim (below) revokes any exclusive queue
  // claim before the run goes live, so a dispatcher that loses the claim stops
  // before createRun rather than racing a revived run. No entry-time refuse on
  // `dispatching` — claims replaced that weaker status-flag guard.
  const triggeredBy = params.triggeredBy ?? 'operator';

  const flowSteps = pipelineStepsForRun(existing);
  const writeTaskIdx = flowSteps ? flowSteps.indexOf(PS.WRITE_TASK) : -1;
  const replayTargetIdx = flowSteps
    ? flowSteps.indexOf(params.stepName as (typeof flowSteps)[number])
    : -1;
  const replayWouldRegenerateTask =
    writeTaskIdx >= 0 && replayTargetIdx >= 0 && replayTargetIdx <= writeTaskIdx;

  // Pre-flight validation: if the stored ticketOrPr doesn't match the flow's expected
  // shape, retrying will hit the same error every time. Fail loudly at the entry so
  // the user understands the run is unrecoverable and needs to be recreated with a
  // correct reference (rather than seeing the same deep "write-task" error repeatedly).
  // Chained follow-ups (update-branch, pr-complete) keep the Jira key in ticketOrPr
  // while prNumber holds the linked PR — same split fetchPRData uses at runtime.
  // Only skip validation for post-write-task replays: write-task still derives PR vars
  // from ticketOrPr and would mis-hydrate tasks if we bypassed on earlier steps.
  const chainedPrReplay =
    PR_BOUND_FLOW_TYPES.has(existing.flowType as FlowType) &&
    hasValidPrNumber(existing) &&
    !replayWouldRegenerateTask;
  if (
    !isInternalArtifactOnlyEvalTicket(existing) &&
    !(isInteractiveDevRun(existing) && isLocalDevRef(existing.ticketOrPr)) &&
    !chainedPrReplay &&
    !isStoredManualBacklogRun(existing)
  ) {
    try {
      validateTicketRef(existing.ticketOrPr, existing.flowType);
    } catch (err) {
      throw new Error(
        `Cannot replay run: ${(err as Error).message}. ` +
          `The stored ticketOrPr is invalid for this flow — delete this run and create a new one with a correct reference.`,
      );
    }
  }

  let replayStepName = params.stepName;
  let targetIdx = replayTargetIdx;
  const findSlotIdx = flowSteps ? flowSteps.indexOf(PS.FIND_SLOT) : -1;
  const prepareIdx = flowSteps ? flowSteps.indexOf(PS.PREPARE) : -1;
  const dispatchIdx = flowSteps ? flowSteps.indexOf(PS.DISPATCH) : -1;
  const monitorIdx = flowSteps ? flowSteps.indexOf(PS.MONITOR) : -1;
  const reviewIdx = flowSteps ? flowSteps.indexOf(PS.REVIEW) : -1;
  const completeIdx = flowSteps ? flowSteps.indexOf(PS.COMPLETE) : -1;
  const humanGateIdx = flowSteps ? flowSteps.indexOf(PS.HUMAN_GATE) : -1;
  const probedTaskSignal =
    replayStepName === PS.DISPATCH ||
    (replayStepName === PS.MONITOR &&
      existing.steps.some((step) => step.name === PS.DISPATCH && step.status === 'failed'))
      ? await (hooks.probeTaskSignal ?? readAdoptableTaskSignal)(existing, {
          freshDispatch: Boolean(params.freshDispatch || hasWorkerRunnerOverride),
        })
      : null;
  const adoptedTaskSignal = probedTaskSignal && monitorIdx >= 0 ? probedTaskSignal : null;
  if (adoptedTaskSignal) {
    // Route this replay at monitor, but do NOT record dispatch as delivered yet:
    // the ownership checks and slot reclaim below can still refuse the replay,
    // and a persisted "prompt acknowledged" step would outlive that rejection.
    replayStepName = PS.MONITOR;
    targetIdx = monitorIdx;
    console.log(
      `[run] replay from dispatch — adopted fresh task signal and resumed ${params.runId.slice(0, 8)} at monitor`,
    );
  }
  const previousMonitorSignal = existing.steps.find((step) => step.name === PS.MONITOR)?.outputs
    ?.workerSignal;
  const needsBlockedAttempt =
    !existing.reviewWorkspaceTarget &&
    params.stepName === PS.MONITOR &&
    replayStepName === PS.MONITOR &&
    existing.status === 'blocked' &&
    previousMonitorSignal &&
    typeof previousMonitorSignal === 'object' &&
    'status' in previousMonitorSignal &&
    previousMonitorSignal.status === 'blocked';
  const evalCanRestartFromPrepare = shouldRerouteEvalReplayToPrepare({
    evalExperiment: Boolean(existing.engineState?.evalExperiment),
    adoptedLiveWorker: Boolean(adoptedTaskSignal),
    targetIdx,
    prepareIdx,
    monitorIdx,
  });
  if (needsBlockedAttempt) {
    const slotId = existing.slotId;
    const nextAction =
      findSlotIdx >= 0 ? 'Restart from find-slot' : `Start a new ${existing.flowType} run`;
    const slot = slotId ? await readSlotRow(slotId) : null;
    let blocker: string | null = null;
    if (!slotId) blocker = `This run has no slot. ${nextAction} instead.`;
    else if (!blockedMonitorOwnsSlot(slot, existing.id))
      blocker = `This run no longer owns its slot. ${nextAction} instead.`;
    else {
      const status = await runtimeCapabilityStatus({ slotId });
      if (!blockedMonitorProofReady(existing, status)) {
        blocker =
          status.catalog?.length && !status.proofPlans[existing.id]
            ? `No proof plan is recorded. ${nextAction} instead.`
            : `Proof resources are not healthy after the block. ${nextAction} instead.`;
      }
    }
    if (blocker) {
      if (
        !evalCanRestartFromPrepare ||
        (!blockedMonitorOwnsSlot(slot, existing.id) && findSlotIdx < 0)
      ) {
        throw new Error(blocker);
      }
      if (!blockedMonitorOwnsSlot(slot, existing.id) && findSlotIdx >= 0) {
        replayStepName = PS.FIND_SLOT;
        targetIdx = findSlotIdx;
      } else {
        replayStepName = PS.PREPARE;
        targetIdx = prepareIdx;
      }
    }
  }
  const probeBlockedMonitor = needsBlockedAttempt && replayStepName === PS.MONITOR;
  const monitorContext = probeBlockedMonitor
    ? selectAgentContext(existing, { role: primaryRoleForFlow(existing.flowType) })
    : null;
  const probe = probeBlockedMonitor
    ? await probeWorkerSignalForRun(existing.id, existing.slotId, monitorContext)
    : null;
  const blockedAttempt = probe
    ? freshBlockedWorkerAttempt(existing, probe, monitorContext, hooks)
    : null;
  if (
    replayStepName !== PS.FIND_SLOT &&
    shouldRerouteEvalReplayToPrepare({
      evalExperiment: Boolean(existing.engineState?.evalExperiment),
      adoptedLiveWorker: Boolean(adoptedTaskSignal || blockedAttempt),
      targetIdx,
      prepareIdx,
      monitorIdx,
    })
  ) {
    replayStepName = PS.PREPARE;
    targetIdx = prepareIdx;
    console.log(
      `[run] replay from ${params.stepName} — starting at prepare so eval harness is reinstalled`,
    );
  }
  // A pinned run restarts from prepare when the replay would re-dispatch, so the
  // slot gets its build again; an eval experiment already took the branch above.
  const pinnedRun = !existing.engineState?.evalExperiment && (await runPrepareIsPinned(existing));
  if (
    replayStepName !== PS.FIND_SLOT &&
    shouldReroutePinnedReplayToPrepare({
      pinned: pinnedRun,
      liveNativeWorker:
        pinnedRun &&
        replayResumesNativeWorker(existing, {
          freshDispatch: params.freshDispatch,
          workerRunnerOverride: hasWorkerRunnerOverride,
        }),
      targetIdx,
      prepareIdx,
      dispatchIdx,
    })
  ) {
    replayStepName = PS.PREPARE;
    targetIdx = prepareIdx;
    console.log(
      `[run] replay from ${params.stepName} — starting at prepare so the pinned build is installed again`,
    );
  }
  if (params.skipPrepare && pinnedRun && targetIdx >= 0 && targetIdx <= dispatchIdx)
    throw new Error(PINNED_SKIP_PREPARE_REFUSAL);
  if (replayStepName === PS.MONITOR && probeBlockedMonitor && !blockedAttempt) {
    if (
      probe?.signal?.attemptId &&
      previousMonitorSignal &&
      typeof previousMonitorSignal === 'object' &&
      'attemptId' in previousMonitorSignal &&
      probe.signal.attemptId === previousMonitorSignal.attemptId
    ) {
      throw new Error(
        'This worker attempt is still blocked. Start a new attempt with ./mark start before resuming monitoring.',
      );
    }
    throw new Error(
      probe?.message || 'A newer worker signal is required before replaying this blocked monitor',
    );
  }

  const nativeFreshRestart =
    existing.transport === 'native' &&
    targetIdx >= 0 &&
    (params.freshDispatch === true ||
      hasWorkerRunnerOverride ||
      targetIdx < dispatchIdx ||
      (prepareIdx >= 0 && targetIdx <= prepareIdx));
  if (
    nativeFreshRestart &&
    existing.agentContexts?.some(
      (context) =>
        context.nativeSession?.recovery &&
        !(context.role === 'review' && Boolean(context.nativeSession.stopUnconfirmedAt)),
    )
  )
    throw new Error('Reconcile the pending native recovery before restarting its task');
  const step = existing.steps.find((s) => s.name === replayStepName);
  if (!step) throw new Error(`Step not found: ${params.stepName}`);

  // Ownership refuse before any mutation. Sync repair/normalize run next (no
  // await). Durable soft-lock is taken immediately before the first long await
  // (engine cancel / slot reclaim) so concurrent claim cannot win mid-replay.
  if (existing.status === 'cancelled' && existing.workGraphId && existing.workNodeId) {
    assertCancelledReplayNodeAvailable(existing, params.runId);
  }
  // The final status write re-checks PR ownership, but only after the steps are
  // reset; a refusal there would already have erased the run's history.
  if (isTerminalRunStatus(existing.status))
    assertPRRunActivation(
      { ...existing, status: activeStatusForReplayStep(replayStepName) },
      getAllRuns(),
    );

  // A replay from find-slot or earlier settles the prior claim before selecting again.
  const reselectsSlot = targetIdx >= 0 && targetIdx <= findSlotIdx;
  const requestedSlotId = requestedRunSlotId(existing);
  const priorSlotId = reselectsSlot ? existing.slotId : null;
  const priorSlotRow = priorSlotId ? await readSlotRow(priorSlotId) : null;
  // The release that settles it runs after the engine is cancelled, so its
  // guards (gate hold, park record, native owner) refuse before that, leaving
  // the run driven: here, and again with no await before the cancel.
  const priorRelease =
    priorSlotId && priorSlotRow?.current_run_id === params.runId
      ? { slotId: priorSlotId, keepWork: true, expectedRunId: params.runId }
      : null;
  if (priorRelease && !isCompletionPrerequisiteFailure(getRun(params.runId) ?? existing)) {
    const preflight = await slotReleasePreflight(priorRelease, { restartRunId: params.runId });
    // Remote commands wait for a disconnected node, then fail and leave the slot held.
    const vars = preflight?.vars;
    if (vars && isDisconnectedRemote(vars))
      throw unreleasedPriorSlotError(
        priorRelease.slotId,
        params.runId,
        `machine ${vars.machine} is not connected`,
      );
  }
  // A gate replay reads the worker's artifacts from its slot before the engine
  // starts, outside the engine's wait for a reconnecting node. Refuse while that
  // node is offline, before the open decision is superseded, so the run stays
  // held and restart recovery retries the replay once the node reconnects.
  if (replayStepName === PS.HUMAN_GATE && !hasActiveReviewFix(existing)) {
    const gateSlotId = recoverReplaySlotId(existing, targetIdx, findSlotIdx, prepareIdx);
    const { loadSlotVars, SlotConfigError } = await import('../../core/config.js');
    // A slot with no pool entry has no machine to check; every other error refuses.
    const vars = gateSlotId
      ? await loadSlotVars(gateSlotId).catch((error: unknown) => {
          if (error instanceof SlotConfigError && error.code === 'SLOT_NOT_FOUND') return null;
          throw error;
        })
      : null;
    if (vars && isDisconnectedRemote(vars))
      throw new Error(
        `Cannot replay ${PS.HUMAN_GATE} yet: machine ${vars.machine} for slot ${gateSlotId} is not connected. Replay again once the node reconnects.`,
      );
  }
  const idleCheckout =
    targetIdx > prepareIdx && prepareIdx >= 0 ? checkoutBeforeIdleReturn(existing) : undefined;
  if (idleCheckout && (await readSlotRow(idleCheckout.slotId))?.current_run_id !== existing.id) {
    const { loadSlotVars } = await import('../../core/config.js');
    const vars = await loadSlotVars(idleCheckout.slotId);
    const git = `git -C ${shellQuote(vars.remoteRepo)}`;
    const { execOnSlot: readCheckout } = await import('../../core/exec.js');
    const actual = await readCheckout(
      vars,
      `${git} rev-parse --abbrev-ref HEAD && ${git} rev-parse HEAD`,
    );
    const [branch, head] = actual.stdout.trim().split('\n');
    if (actual.exitCode !== 0 || branch !== idleCheckout.branch || head !== idleCheckout.headSha)
      throw new Error(
        `Cannot replay ${replayStepName}: slot ${idleCheckout.slotId} no longer has this run's retained checkout; replay from prepare or earlier`,
      );
  }
  const replaySnapshot = getRun(params.runId) ?? existing;
  const retainsCompletionSlot = isCompletionPrerequisiteFailure(replaySnapshot);
  if (retainsCompletionSlot) {
    assertReplayKeepsCompletionRefusal(replaySnapshot, flowSteps, targetIdx);
    if (reselectsSlot)
      assertReselectionKeepsRetainedSlot(replaySnapshot, priorSlotRow, replayStepName);
  }
  assertReplayAfterDispatchAllowed(
    replaySnapshot,
    flowSteps,
    targetIdx,
    replayStepName,
    Boolean(adoptedTaskSignal),
  );
  const reviewStepIdxForGuard = replaySnapshot.steps.findIndex(
    (candidate) => candidate.name === PS.REVIEW,
  );
  const hasPersistedUnconfirmedReviewStop = (candidateRun: Run): boolean =>
    (candidateRun.agentContexts ?? []).some(
      (ctx) =>
        ctx.role === 'review' &&
        Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
        !ctx.nativeSession?.releasedAt,
    );
  const hasReviewStepUncertainStop =
    reviewStepIdxForGuard >= 0 &&
    replaySnapshot.steps[reviewStepIdxForGuard]?.outputs?.nativeWorkerOperationUncertain === 'stop';
  // A publication-gate reviewer records `stopUnconfirmedAt` while `REVIEW` is already `done`.
  // Allow `HUMAN_GATE` replay to enter and reconcile its own reviewer lease below, while still
  // blocking any step after `HUMAN_GATE` or any replay that would bypass a `REVIEW` stop hold.
  const allowsHumanGateStopReconciliation =
    replayStepName === PS.HUMAN_GATE &&
    !hasReviewStepUncertainStop &&
    reviewStepIdxForGuard >= 0 &&
    replaySnapshot.steps[reviewStepIdxForGuard]?.status === 'done';
  if (
    reviewStepIdxForGuard >= 0 &&
    targetIdx > reviewStepIdxForGuard &&
    !allowsHumanGateStopReconciliation &&
    (hasReviewStepUncertainStop || hasPersistedUnconfirmedReviewStop(replaySnapshot))
  ) {
    throw new Error(
      `Cannot replay ${replayStepName}: reviewer process stop is still unconfirmed; replay ${PS.REVIEW} or earlier to confirm stop first`,
    );
  }
  normalizeReplayPrerequisites(
    params.runId,
    replaySnapshot,
    flowSteps,
    targetIdx,
    replayStepName,
    adoptedTaskSignal ? PS.DISPATCH : undefined,
  );

  // Exclusive soft-lock via claim API (revoke-and-take) so replay shares the
  // same invariants as dispatch and UI gets queue.updated on claim/release.
  let softLock: QueueClaim | undefined;
  const releaseSoftLockIfHeld = async (): Promise<void> => {
    if (!softLock) return;
    if (releaseQueueClaim(softLock)) {
      await persistQueueNow();
    }
  };
  if (existing.status === 'cancelled' && existing.workGraphId && existing.workNodeId) {
    // Re-check after sync prep, then durable soft-lock before any further await.
    assertCancelledReplayNodeAvailable(existing, params.runId);
    const replacement = getQueueSnapshot().find((item) => isReplacementFor(item, existing));
    if (replacement) {
      const holder = `replay:${params.runId}:${randomUUID()}`;
      // Soft-lock claim is recorded before await so a persist failure still
      // releases in-memory claim fields (failure cleanup cannot race assignment).
      const claim = claimQueueItemForReplay(replacement.id, holder, { ttlMs: 120_000 });
      if (!claim) {
        throw new Error(
          `Run ${params.runId.slice(0, 8)} could not be replayed: could not soft-lock ` +
            `replacement queue item ${replacement.id.slice(0, 8)}.`,
        );
      }
      softLock = claim;
      try {
        await persistQueueNow();
      } catch (err) {
        await releaseSoftLockIfHeld();
        softLock = undefined;
        throw err;
      }
    }
  }

  let reclaimedSlotId: string | null = null;
  let reclaimedSlotEpoch: number | null = null;
  let releaseClaimTransition: (() => Promise<void>) | undefined;
  let priorOwnedSlotFields: Record<string, unknown> | null = null;
  const priorRunSlotId = existing.slotId ?? null;
  const selectionGeneration = existing.engineState?.generation;
  let revived = false;
  let nativeReplayGeneration: number | undefined;
  const entryStatus = existing.status;
  let gateReentry: GateReentry | undefined;
  let cancelledEngine = false;
  // A replay that fails before any replay revives the run leaves the run as it found
  // it, so the gate decisions superseded meanwhile open again. Otherwise a blocked run
  // is left with nothing to resolve. A status change since means another action owns
  // the run; then they stay superseded.
  const reopenGateDecisions = async (
    decisionIds: Set<string>,
    error: unknown,
  ): Promise<boolean> => {
    const current = getRun(params.runId);
    if (!current || current.status !== entryStatus) return false;
    const { decisions, reopened } = reopenSupersededGateDecisions(current.decisions, decisionIds);
    if (!reopened.length) return false;
    // Their engine loop was cancelled at a generation the replay since bumped: woken, it
    // returns 'abort'. Retiring it routes the reopened card through the lost-engine
    // continuation instead of a waiter that would swallow the person's choice.
    for (const decision of reopened) resolveEngineDecision(decision.id, 'superseded');
    const run = updateRun(params.runId, { decisions });
    if (run.steps.some((step) => step.name === PS.HUMAN_GATE && step.status === 'running'))
      updateRunStep(params.runId, PS.HUMAN_GATE, { detail: 'Waiting for operator decision' });
    await persistRunNow(run, 'replay-rollback-decisions');
    emit(Events.RUN_UPDATED, { run });
    for (const decision of reopened)
      emit(Events.RUN_DECISION_NEW, {
        runId: run.id,
        decision: pendingDecisionForRun(run, decision),
        slotId: run.slotId,
      });
    console.log(
      `[run] replay of ${params.runId.slice(0, 8)} failed (${error instanceof Error ? error.message : String(error)}); reopened ${reopened.length} superseded gate decision(s)`,
    );
    return true;
  };
  // Re-drive the engine under the run's stored ownership, not as the caller whose request or event
  // started this replay. Test contexts can disable the start (the same switch runCreate honors).
  const startReplayEngine = (expectedGeneration?: number): Promise<void> | undefined => {
    if (
      !hooks.startEngine &&
      process.env.NODE_TEST_CONTEXT === '1' &&
      process.env.FARMSLOT_DISABLE_RUN_ENGINE_START === '1'
    )
      return undefined;
    return runWithSystemOriginator(() =>
      hooks.startEngine
        ? hooks.startEngine(params.runId)
        : startRun(params.runId, expectedGeneration === undefined ? {} : { expectedGeneration }),
    ).catch((err: unknown) => {
      console.error(`[run] replay failed: ${(err as Error).message}`);
    });
  };
  // A replay that cancelled the gate's live engine gives it back, and that engine presents its
  // own card. Reopening the superseded card instead leaves it with no engine, and a gate action
  // resumes the run only while it reads blocked or human-gating (ba397e2c read monitoring while
  // its worker worked). Runs no engine was driving (a recovery holding the gate), and runs with
  // any other open decision, get their cards reopened for their owner instead.
  const resumeGateEngine = async (entry: GateReentry, error: unknown): Promise<boolean> => {
    const current = getRun(params.runId);
    if (
      replayStepName !== PS.HUMAN_GATE ||
      !entry.cancelledEngine ||
      !current ||
      current.status !== entryStatus ||
      current.engineState?.generation !== entry.generation ||
      current.decisions.some((decision) => !decision.resolvedAt) ||
      !current.steps.some((step) => step.name === PS.HUMAN_GATE && step.status === 'running')
    )
      return false;
    console.warn(
      `[run] replay of ${params.runId.slice(0, 8)} from ${replayStepName} failed (${error instanceof Error ? error.message : String(error)}); resuming its gate`,
    );
    // The cancelled loop's waiters on the superseded cards return 'abort'.
    for (const decisionId of entry.decisionIds) resolveEngineDecision(decisionId, 'superseded');
    // The engine finalizes a blocked run as terminal on entry; the gate it resumes is waiting.
    try {
      if (current.status !== 'human-gating')
        await persistRunNow(
          updateRun(params.runId, { status: 'human-gating' }),
          'replay-resume-gate',
        );
    } finally {
      // Only this replay's generation: a replay that took the run meanwhile owns its gate.
      if (getRun(params.runId)?.engineState?.generation === entry.generation)
        void startReplayEngine(entry.generation);
    }
    return true;
  };
  const leaveGateReentry = async (failed: boolean, error?: unknown) => {
    const entry = gateReentry;
    if (!entry) return;
    gateReentry = undefined;
    entry.inFlight -= 1;
    if (entry.inFlight > 0) return;
    gateReentries.delete(params.runId);
    if (!failed || entry.revived) return;
    if (!(await resumeGateEngine(entry, error)))
      await reopenGateDecisions(entry.decisionIds, error);
  };
  const rollBackReclaimedSlot = async (err: unknown) => {
    if (
      reclaimedSlotId &&
      !revived &&
      (initialNativeStatus === undefined ||
        (getRun(params.runId)?.engineState?.generation === nativeReplayGeneration &&
          getRun(params.runId)?.status === initialNativeStatus))
    ) {
      try {
        if (priorOwnedSlotFields) {
          const { markSlotStatusIf } = await import('../../core/index.js');
          const restored = await markSlotStatusIf(
            reclaimedSlotId,
            (slot) =>
              slot.current_run_id === params.runId &&
              slot.slot_epoch === reclaimedSlotEpoch &&
              slot.phase !== SLOT_PHASE_RELEASING,
            priorOwnedSlotFields,
          );
          if (restored.applied) {
            const restoredSlotId =
              priorRunSlotId === reclaimedSlotId &&
              (priorOwnedSlotFields as Record<string, unknown>).current_run_id !== params.runId
                ? null
                : priorRunSlotId;
            if (getRun(params.runId)?.slotId !== restoredSlotId) {
              const run = updateRun(params.runId, { slotId: restoredSlotId });
              await persistRunNow(run, 'replay-rollback-slot');
              emit(Events.RUN_UPDATED, { run });
            }
          }
        } else {
          if (reclaimedSlotEpoch === null)
            throw new Error(
              `Cannot undo replay reclaim of ${reclaimedSlotId} without its claim epoch`,
            );
          const { slotRelease } = await import('../slot.js');
          const release = await slotRelease(
            { slotId: reclaimedSlotId, keepWork: true, expectedRunId: params.runId },
            () => {},
            {
              ...rollbackReclaimedSlotReleaseOptions(
                existing.status,
                params.runId,
                reclaimedSlotEpoch,
              ),
              machineTransitionHeld,
            },
          );
          if (!release.released) {
            const current = await readSlotRow(reclaimedSlotId);
            if (
              current?.current_run_id === params.runId &&
              current.slot_epoch === reclaimedSlotEpoch &&
              current.phase !== SLOT_PHASE_RELEASING
            ) {
              throw new Error('slot release refused while replay still owns the reclaimed slot');
            }
            if (
              current?.current_run_id !== params.runId &&
              getRun(params.runId)?.slotId === reclaimedSlotId
            ) {
              const run = updateRun(params.runId, { slotId: null, requestedSlotId });
              await persistRunNow(run, 'replay-rollback-slot');
              emit(Events.RUN_UPDATED, { run });
            }
          }
        }
      } catch (releaseErr) {
        const replayMessage = err instanceof Error ? err.message : String(err);
        const rollbackMessage =
          releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        throw new AggregateError(
          [err, releaseErr],
          `Replay failed: ${replayMessage}; rollback of reclaimed slot ${reclaimedSlotId} failed: ${rollbackMessage}`,
        );
      }
    }
  };
  try {
    const slotCapabilities = reselectsSlot
      ? await withRunSources(existing, () => replaySlotCapabilityRequirements(existing), {
          planning: true,
        })
      : undefined;
    if (hooks.afterSlotPlanning) await hooks.afterSlotPlanning();
    const planned = getRun(params.runId);
    if (planned) assertReplayOutsideTerminalCleanup(planned);
    if (
      planned?.slotId !== priorRunSlotId ||
      planned?.engineState?.generation !== selectionGeneration ||
      // The engine still runs here and may have failed COMPLETE/FINALIZE.
      (planned && isCompletionPrerequisiteFailure(planned) !== retainsCompletionSlot)
    )
      throw new Error('Run changed while reading replay device requirements');
    // The engine ran on through planning and may have reached a publication gate.
    if (priorRelease) assertReleaseRunGuards(priorRelease, params.runId);
    // Invalidate any in-flight engine loop so it bails instead of overwriting our state.
    // Do this only after replay entry validation so rejected replays do not leave a
    // synthetic in-progress recovery lane behind.
    cancelledEngine = (hooks.engineDriven ?? isRunEngineDriven)(params.runId);
    cancelRunEngine(params.runId);
    // Capture immediately: sampling generation after later awaits reads a
    // force-complete bump and makes the fence compare equal to itself.
    const ownedGeneration = bumpRunGeneration(params.runId);
    if (reviewFlight) reviewFlight.generation = ownedGeneration;
    nativeReplayGeneration = ownedGeneration;
    const assertNativeReplayCurrent = () => {
      if (initialNativeStatus === undefined) return;
      const current = getRun(params.runId);
      if (
        !current ||
        current.engineState?.generation !== ownedGeneration ||
        current.status !== initialNativeStatus
      )
        throw new Error('Native replay was superseded by another run action');
    };
    assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
    assertNativeReplayCurrent();

    const replaysCompletionOrGate =
      targetIdx >= 0 &&
      completeIdx >= 0 &&
      humanGateIdx >= 0 &&
      targetIdx >= completeIdx &&
      targetIdx <= humanGateIdx;
    const replaysPostGate = targetIdx >= 0 && humanGateIdx >= 0 && targetIdx > humanGateIdx;
    const replaysTaskGeneration = targetIdx >= 0 && writeTaskIdx >= 0 && targetIdx <= writeTaskIdx;
    // A replay from the gate or any step before it reaches the gate again, which
    // presents a fresh decision.
    const replaysThroughGate = targetIdx >= 0 && humanGateIdx >= 0 && targetIdx <= humanGateIdx;
    // Supersede pending human-gate decisions NOW, before any awaited work: the
    // engine loop was just cancelled, so a stale decision resolving during the
    // slot/artifact awaits below would trigger runResolveDecision's restart
    // fallback and start a competing engine loop at this replay's generation.
    // Persisting the supersession synchronously closes that window — the
    // resolver rejects already-resolved decisions from here on. Retained (not
    // deleted) for audit; 'superseded' is not an approval action so
    // decision-replay can never mistake it for an operator verdict. Scoped to
    // replays that run the gate again — a no-human-gate finalize retry must keep
    // its pending decisions actionable. Left open, the old gate's card re-blocks
    // the replayed run: its readiness projection moves the run to blocked
    // mid-dispatch, which stops the step (F324: 4c0038bd failed with "Run stopped
    // while awaiting its execution node").
    const supersededGateAudit =
      replaysTaskGeneration || replaysThroughGate
        ? existing.decisions.filter(
            (d) =>
              (d.type === 'engine_human_gate' || d.type === 'engine_review_posting') &&
              !d.resolvedAt,
          )
        : [];
    if (supersedeStaleHumanGateDecisions(supersededGateAudit) > 0) {
      updateRun(params.runId, { decisions: existing.decisions });
    }
    if (replayStepName === PS.HUMAN_GATE)
      updateRunStep(params.runId, PS.HUMAN_GATE, {
        detail: 'Preparing operator decision: replaying gate',
      });
    gateReentry = gateReentries.get(params.runId) ?? {
      decisionIds: new Set(),
      inFlight: 0,
      revived: false,
    };
    for (const decision of supersededGateAudit) gateReentry.decisionIds.add(decision.id);
    gateReentry.inFlight += 1;
    gateReentry.generation = ownedGeneration;
    gateReentry.cancelledEngine ||= cancelledEngine;
    gateReentries.set(params.runId, gateReentry);

    // Test-only pause after sync supersession. Do not `await` a missing hook:
    // that still yields and reopens the decision-resolver race this block closes.
    if (hooks.afterGenerationBump) await hooks.afterGenerationBump();
    assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
    assertNativeReplayCurrent();

    // Reconcile any unconfirmed reviewer stop BEFORE slot release or fresh-dispatch worker
    // restart so a warm handoff destination lease is cancelled before stored-order cleanup
    // can touch an older source lease. Consult BOTH the review step output and the durable
    // nativeSession.stopUnconfirmedAt marker so a crash before step output write still
    // requires stop confirmation before replay proceeds.
    const reviewStepIdx = existing.steps.findIndex((candidate) => candidate.name === PS.REVIEW);
    const reviewStepHasUncertainStop =
      reviewStepIdx >= 0 &&
      targetIdx >= 0 &&
      targetIdx <= reviewStepIdx &&
      existing.steps[reviewStepIdx]?.outputs?.nativeWorkerOperationUncertain === 'stop';
    const currentRunForReviewStop = getRun(params.runId) ?? existing;
    const durableUnconfirmedReviewContexts = [
      ...(currentRunForReviewStop.agentContexts ?? []).filter(
        (ctx) =>
          ctx.role === 'review' &&
          Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
          !ctx.nativeSession?.releasedAt,
      ),
    ].reverse();
    // Require any unresolved review snapshot write fence on this slot to settle before
    // replaying into the same artifact directory or releasing the slot.
    if (
      existing.slotId &&
      (reselectsSlot || (reviewStepIdx >= 0 && targetIdx >= 0 && targetIdx <= reviewStepIdx))
    ) {
      const { reconcileSlotSnapshotWriteFences } =
        await import('../../review/snapshot-write-fence.js');
      await reconcileSlotSnapshotWriteFences(existing.slotId);
    }
    if (reviewStepHasUncertainStop || durableUnconfirmedReviewContexts.length > 0) {
      const { cancelNativeWorkerContext } = await import('../../runners/native/worker.js');
      const { clearNativeWorkerStopUnconfirmed } =
        await import('../../runners/native/stop-unconfirmed.js');
      const { reviewContextRoundId, settleReviewRoundNoVerdict } =
        await import('../../review/review-round-budget.js');
      const reviewStepOutputs = reviewStepHasUncertainStop
        ? existing.steps[reviewStepIdx]?.outputs
        : undefined;
      const targetContextId =
        typeof reviewStepOutputs?.nativeWorkerOperationUncertainContextId === 'string'
          ? reviewStepOutputs.nativeWorkerOperationUncertainContextId
          : undefined;
      const targetLeaseId =
        typeof reviewStepOutputs?.nativeWorkerOperationUncertainLeaseId === 'string'
          ? reviewStepOutputs.nativeWorkerOperationUncertainLeaseId
          : undefined;
      const allReviewContexts = (getRun(params.runId)?.agentContexts ?? []).filter(
        (ctx) => ctx.role === 'review',
      );
      const stepMatchedContexts = reviewStepHasUncertainStop
        ? targetContextId
          ? allReviewContexts.filter(
              (ctx) =>
                ctx.id === targetContextId &&
                (!targetLeaseId || ctx.nativeSession?.leaseId === targetLeaseId),
            )
          : // Pre-upgrade holds without a persisted target context: reconcile newest binding first
            // so a warm handoff destination is cancelled before any older source lease.
            [...allReviewContexts].reverse()
        : [];
      const seenContextIds = new Set<string>();
      const reviewContexts = [...durableUnconfirmedReviewContexts, ...stepMatchedContexts].filter(
        (ctx) => {
          if (seenContextIds.has(ctx.id)) return false;
          seenContextIds.add(ctx.id);
          return true;
        },
      );
      for (const reviewCtx of reviewContexts) {
        const expectedStopIntent = reviewCtx.nativeSession?.stopUnconfirmedAt
          ? {
              sessionId: reviewCtx.nativeSession.sessionId,
              leaseId: reviewCtx.nativeSession.leaseId,
              generation: reviewCtx.nativeSession.generation,
              stopUnconfirmedAt: reviewCtx.nativeSession.stopUnconfirmedAt,
            }
          : undefined;
        let cancelResult: { confirmed: boolean; generation?: string } | undefined;
        if (
          reviewCtx.nativeSession &&
          !reviewCtx.nativeSession.releasedAt &&
          (reviewCtx.nativeSession.stopUnconfirmedAt ||
            !reviewCtx.nativeSession.closedAt ||
            reviewCtx.nativeSession.recovery ||
            (reviewCtx.nativeSession.handoffFrom &&
              !reviewCtx.nativeSession.handoffCompletedAt &&
              !reviewCtx.nativeSession.handoffSourceReleasedAt))
        ) {
          cancelResult = await cancelNativeWorkerContext(params.runId, reviewCtx, {
            machineTransitionHeld,
            keepStopUnconfirmedMarker: true,
            ...(expectedStopIntent ? { expectedStopIntent } : {}),
          });
          assertNativeReplayCurrent();
        }
        const postCancelSession = getRun(params.runId)?.agentContexts?.find(
          (entry) => entry.id === reviewCtx.id,
        )?.nativeSession;
        const confirmedGeneration =
          cancelResult === undefined
            ? postCancelSession?.generation
            : cancelResult.confirmed
              ? cancelResult.generation
              : undefined;
        if (expectedStopIntent) {
          if (!confirmedGeneration) {
            if (
              postCancelSession &&
              postCancelSession.sessionId === expectedStopIntent.sessionId &&
              postCancelSession.leaseId === expectedStopIntent.leaseId &&
              postCancelSession.stopUnconfirmedAt === expectedStopIntent.stopUnconfirmedAt
            ) {
              throw new Error(
                `Cannot replay while prior reviewer ${reviewCtx.id} stop is still unconfirmed after generation transition`,
              );
            }
            continue;
          }
          if (
            !postCancelSession ||
            postCancelSession.sessionId !== expectedStopIntent.sessionId ||
            postCancelSession.leaseId !== expectedStopIntent.leaseId ||
            postCancelSession.generation !== confirmedGeneration ||
            postCancelSession.stopUnconfirmedAt !== expectedStopIntent.stopUnconfirmedAt
          ) {
            continue;
          }
        }
        // Settle any still-pending round receipt even if closedAt was already persisted
        // before a crash between cancelNativeWorkerContext and settleReviewRoundNoVerdict.
        const roundId = reviewContextRoundId(reviewCtx);
        if (
          roundId &&
          getRun(params.runId)?.reviewRoundSettlements?.[roundId]?.kind === 'pending'
        ) {
          await settleReviewRoundNoVerdict(
            params.runId,
            roundId,
            'reviewer process stop confirmed on replay',
          );
        }
        if (expectedStopIntent && confirmedGeneration) {
          await clearNativeWorkerStopUnconfirmed(params.runId, reviewCtx, {
            expectedIntent: {
              sessionId: expectedStopIntent.sessionId,
              leaseId: expectedStopIntent.leaseId,
              generation: confirmedGeneration,
              stopUnconfirmedAt: expectedStopIntent.stopUnconfirmedAt,
            },
            markFailedIfNonTerminal: true,
          });
        }
      }
    }
    if (
      nativeFreshRestart &&
      getRun(params.runId)?.agentContexts?.some((context) => context.nativeSession?.recovery)
    ) {
      throw new Error('Reconcile the pending native recovery before restarting its task');
    }

    // Release the claim whatever the run's status: once the run stops naming
    // this slot, nothing else frees it.
    if (reselectsSlot && existing.slotId) {
      const slot = await readSlotRow(existing.slotId);
      if (slot?.current_run_id === params.runId) {
        const { slotRelease } = await import('../slot.js');
        let released: boolean;
        try {
          ({ released } = await slotRelease(
            { slotId: existing.slotId, keepWork: true, expectedRunId: params.runId },
            emit,
            { restartRunId: params.runId, machineTransitionHeld },
          ));
        } catch (error) {
          throw unreleasedPriorSlotError(
            existing.slotId,
            params.runId,
            error instanceof Error ? error.message : String(error),
            error,
          );
        }
        // A release this one queued behind (the run's own teardown) may have freed it.
        if (!released && (await readSlotRow(existing.slotId))?.current_run_id === params.runId) {
          throw unreleasedPriorSlotError(
            existing.slotId,
            params.runId,
            'it is still being released or another release holds it',
          );
        }
        assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
        assertNativeReplayCurrent();
      }
    }

    if (nativeFreshRestart) {
      const { restartNativeWorkerContexts } =
        await import('../../runners/native/worker-restart.js');
      await restartNativeWorkerContexts(params.runId, assertNativeReplayCurrent, {
        machineTransitionHeld,
      });
      assertNativeReplayCurrent();
    }
    let replayTaskFile = existing.taskFile ?? null;
    // Captured before the replay resets the review step's outputs below.
    let blockedFixTaskFile: string | undefined;
    let effectiveSlotId = existing.slotId;

    if (targetIdx >= 0 && writeTaskIdx >= 0 && targetIdx > writeTaskIdx && !replayTaskFile) {
      const writeTaskStep = existing.steps.find((candidate) => candidate.name === PS.WRITE_TASK);
      const taskFile = writeTaskStep?.outputs?.taskFile;
      if (typeof taskFile === 'string' && taskFile.trim()) {
        replayTaskFile = taskFile;
        console.log(
          `[run] replay from ${replayStepName} — restored taskFile from write-task output`,
        );
      }
    }

    // Re-select engine placement while retaining the caller's explicit pin.
    if (reselectsSlot) {
      replayTaskFile = null;
      effectiveSlotId = requestedSlotId;
      updateRun(params.runId, {
        slotId: requestedSlotId,
        requestedSlotId,
        taskFile: null,
        ...(slotCapabilities
          ? {
              engineState: {
                ...getRun(params.runId)!.engineState,
                slotCapabilityRequirements: slotCapabilities,
              },
            }
          : {}),
      });
      console.log(
        `[run] replay from ${replayStepName} — reset placement + taskFile for re-selection`,
      );
    } else {
      const replaySlotId = recoverReplaySlotId(replaySnapshot, targetIdx, findSlotIdx, prepareIdx);
      if (replaySlotId) {
        if (!machineTransitionHeld && isTerminalRunStatus(existing.status)) {
          releaseClaimTransition = await acquireRunTransition(params.runId);
          machineTransitionHeld = true;
        }
        // Re-claim only when the slot is free or still owned by this run. A released run
        // can keep stale agentContext.slotId history after its slot is reassigned; blindly
        // writing slot status here would steal that physical worker from the new run.
        try {
          assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
          assertNativeReplayCurrent();
          // Claim-type write: bumps the ownership epoch so a teardown racing this
          // reclaim aborts its remaining writes instead of clobbering it.
          const { claimSlotStatusIf } = await import('../../core/index.js');
          let holder = '';
          const { claimed, epoch } = await claimSlotStatusIf(
            replaySlotId,
            (slot) => {
              const live = getRun(params.runId);
              if (live?.engineState?.operatorForceCompleted) return false;
              // A blocked monitor adopts a signal from the current worker. It may
              // only claim that same worker; an intervening release or reassignment
              // must not turn this into a generic free-slot reclaim.
              if (probeBlockedMonitor && !blockedMonitorOwnsSlot(slot, params.runId)) return false;
              const reclaim = replaySlotReclaimCheck(slot, params.runId, {
                ownerRunExists: (ownerId) => Boolean(getRun(ownerId)),
              });
              if (!reclaim.ok)
                holder =
                  reclaim.reason === 'owned-by-other'
                    ? ` (run ${reclaim.owner} holds it)`
                    : ` (it is ${reclaim.lifecycle})`;
              // A retained completion failure, and a cancelled run's kept slot
              // (ADR-054, 2026-10-19), still own their checkout; rollback
              // restores that claim instead of releasing it.
              if (
                reclaim.ok &&
                (existing.status === 'blocked' ||
                  existing.status === 'cancelled' ||
                  retainsCompletionSlot) &&
                blockedMonitorOwnsSlot(slot, params.runId)
              ) {
                priorOwnedSlotFields = {
                  lifecycle: slot.lifecycle,
                  phase: slot.phase,
                  agent: slot.agent,
                  current_run_id: slot.current_run_id,
                };
              }
              if (reclaim.ok && slot.handoff_run_id === params.runId) {
                priorOwnedSlotFields = {
                  lifecycle: slot.lifecycle,
                  phase: slot.phase,
                  agent: slot.agent,
                  current_run_id: slot.current_run_id ?? null,
                  current_flow_type: slot.current_flow_type,
                  current_ticket_or_pr: slot.current_ticket_or_pr,
                  current_mode: slot.current_mode,
                  current_family_id: slot.current_family_id,
                  current_lane: slot.current_lane,
                  current_variant: slot.current_variant,
                };
              }
              return reclaim.ok;
            },
            {
              lifecycle: 'busy',
              phase: adoptedTaskSignal || blockedAttempt ? 'working' : 'preparing',
              agent: adoptedTaskSignal || blockedAttempt ? 'working' : 'orchestrator',
              current_run_id: params.runId,
              current_flow_type: existing.flowType || null,
              current_ticket_or_pr: existing.ticketOrPr,
              current_mode: existing.mode ?? null,
              current_family_id: existing.familyId ?? null,
              current_lane: existing.lane ?? null,
              current_variant: existing.variant ?? null,
            },
          );
          if (!claimed) {
            throw new Error(
              `slot ${replaySlotId} is no longer safely reclaimable${holder}; replay from find-slot to select a fresh worker`,
            );
          }
          reclaimedSlotId = replaySlotId;
          reclaimedSlotEpoch = epoch;
          if (
            blockedAttempt &&
            !blockedMonitorProofReady(
              existing,
              await runtimeCapabilityStatus({ slotId: replaySlotId }),
            )
          ) {
            throw new Error(
              'Proof resources changed during replay. Refresh their health before resuming monitoring.',
            );
          }
          assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
          assertNativeReplayCurrent();
          effectiveSlotId = replaySlotId;
          updateRun(params.runId, { slotId: replaySlotId });
          // The disposable gateway recipe injects a failure after a real claim.
          if (shouldInjectReplayClaimFailure(params.runId)) {
            if (
              process.env.FARMSLOT_TEST_REPLAY_TRANSFER_AFTER_CLAIM_RUN_IDS?.split(',').includes(
                params.runId,
              )
            ) {
              await claimSlotStatusIf(
                replaySlotId,
                (slot) => slot.current_run_id === params.runId && slot.slot_epoch === epoch,
                { current_run_id: randomUUID() },
              );
            }
            if (
              process.env.FARMSLOT_TEST_REPLAY_RELEASING_AFTER_CLAIM_RUN_IDS?.split(',').includes(
                params.runId,
              )
            ) {
              const { markSlotStatusIf } = await import('../../core/index.js');
              await markSlotStatusIf(
                replaySlotId,
                (slot) => slot.current_run_id === params.runId && slot.slot_epoch === epoch,
                { phase: SLOT_PHASE_RELEASING },
              );
            }
            throw new Error('Injected replay failure after claim');
          }
          console.log(`[run] replay from ${replayStepName} — re-claimed slot ${replaySlotId}`);
        } catch (err) {
          console.warn(`[run] slot re-claim failed (${(err as Error).message})`);
          throw err;
        }
      }
      if (targetIdx >= 0 && targetIdx <= writeTaskIdx) {
        // Replaying from write-task: clear taskFile so it regenerates with current slot
        replayTaskFile = null;
        updateRun(params.runId, { taskFile: null });
        console.log(`[run] replay from ${replayStepName} — cleared taskFile for regeneration`);
      }
    }

    // Ownership is settled and the slot is ours: only now is it true that this
    // run owns the worker whose signal we adopted, so record the delivery.
    if (adoptedTaskSignal) {
      assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
      assertNativeReplayCurrent();
      const dispatchStep = existing.steps.find((candidate) => candidate.name === PS.DISPATCH);
      updateRunStep(params.runId, PS.DISPATCH, {
        status: 'done',
        completedAt: new Date().toISOString(),
        detail: 'Recovered dispatch from its task-local worker signal',
        outputs: {
          ...(dispatchStep?.outputs ?? {}),
          // Answered: a restart skips a run still marked, so the mark must not outlive this.
          promptDeliveryUncertain: false,
          acknowledgement: 'task-signal',
          signalAttemptId: adoptedTaskSignal.attemptId,
          recoveredAt: new Date().toISOString(),
        },
      });
    }

    // A worker can continue refining evidence after the original gate was built.
    // Replaying only the human gate must therefore refresh the worker-owned mirror
    // first; otherwise the new decision faithfully republishes stale report text.
    const runBeforeGateReplay = getRun(params.runId) ?? existing;
    // A failed capture leaves no retained output and a recorded captureError that
    // every completion prerequisite reads. Replaying COMPLETE without recapturing
    // re-reads that same failure and refuses again, however long ago the operator
    // fixed its cause (run 062f6a94: the bundle volume was remounted, and only a
    // separate run.refreshMirror let the next replay pass).
    const recaptureForComplete =
      replayStepName === PS.COMPLETE && Boolean(runBeforeGateReplay.output?.captureError);
    if (
      (replayStepName === PS.HUMAN_GATE || recaptureForComplete) &&
      effectiveSlotId &&
      replayTaskFile &&
      !hasActiveReviewFix(runBeforeGateReplay)
    ) {
      assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
      assertNativeReplayCurrent();
      updateRunStep(params.runId, recaptureForComplete ? PS.COMPLETE : PS.HUMAN_GATE, {
        detail: recaptureForComplete
          ? 'Retrying the failed artifact capture before re-reading the result'
          : 'Preparing operator decision: collecting worker artifacts',
      });
      // `assertReplayOwnsRun` only compares generations for a `done` run, and
      // `assertNativeReplayCurrent` skips tmux, so neither fences the failed tmux
      // run this fix is for. This does, and it is loaded before the capture so the
      // check and the write that follows it have no await between them: a slow
      // capture must not record its rejection on a newer replay's generation.
      const assertOwnedGeneration = () => {
        const live = getRun(params.runId);
        if ((live?.engineState?.generation ?? 0) !== ownedGeneration)
          throw new Error(
            `Run ${params.runId} is owned by a newer replay (generation ${live?.engineState?.generation ?? 0} is not ${ownedGeneration})`,
          );
      };
      const recordCaptureFailure = recaptureForComplete
        ? (await import('../../run-completion/output.js')).failRunOutputCapture
        : undefined;
      try {
        const copied = await (hooks.captureOutput ?? captureRunOutput)(params.runId, true, false, {
          forPublication: requiresPublicationApproval(runBeforeGateReplay),
        });
        // Same fence on the success path: the gate that follows must be the one
        // this replay owns, not a newer replay's.
        if (recaptureForComplete) {
          assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
          assertNativeReplayCurrent();
          assertOwnedGeneration();
        }
        console.log(
          `[run] replay from ${replayStepName} — refreshed ${copied} worker artifact(s) before rebuilding the gate`,
        );
      } catch (error) {
        // A recapture that fails again is the completion gate's to report, not the
        // replay's to die on: record the fresh failure so the refusal names the
        // current cause instead of the one the operator already fixed.
        if (recaptureForComplete) {
          // A capture rejects an attempt whose generation moved on, and a second
          // replay may own the run by now. Recording this rejection on that newer
          // generation would describe a capture it never asked for.
          assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
          assertNativeReplayCurrent();
          assertOwnedGeneration();
          recordCaptureFailure!(params.runId, error);
          console.warn(
            `[run] replay from ${replayStepName} — artifact capture failed again; the gate presents it: ${error instanceof Error ? error.message : String(error)}`,
          );
        } else {
          // Refused publication evidence is the gate's to show: its own package refresh refuses
          // it the same way and presents the reason with an engine waiting. Failing the replay
          // here left ba397e2c's gate with no engine.
          if (!(error instanceof RecordedEvidenceReadError)) throw error;
          // The package prepared before it no longer describes the worker's evidence.
          await markPreparedPackageStale(params.runId);
          console.warn(
            `[run] replay from ${replayStepName} — publication evidence refused; the gate presents it: ${error.message}`,
          );
        }
      }
    } else if (replayStepName === PS.HUMAN_GATE && hasActiveReviewFix(runBeforeGateReplay)) {
      console.log(
        `[run] replay from ${replayStepName} — active review fix will be resumed before the package mirror`,
      );
    }

    // Drop branch-affinity nudge hints on any replay. The flags were set at run.create time
    // against a slot snapshot that's now stale — the re-claim above flips agent to
    // 'orchestrator', which fails `verifyBranchAffinityNudgeStillEligible`'s `agent==='working'`
    // gate. Retrying with the same nudge hint hits the same dead end. Engine routes through
    // fresh `dispatchExecute` instead, which is what replay semantics actually want: rebuild
    // the slot from a known state rather than rely on the original busy-worker assumption.
    // Regression introduced by PR #41 (d2442088, 2026-05-01); replays of pre-PR runs always
    // worked because every DISPATCH was fresh.
    //
    // CI-watch chained follow-ups (parentRunId + pr-complete/review-pr/update-branch) set
    // skipPrepare because the parent just finished on a keep-warm slot. Clearing that flag
    // on write-task replay forces a full PREPARE and tears down the hot workspace the chain
    // was meant to reuse. Explicit preparation or profile requests override the retained skip.
    const isChainedFollowUp = Boolean(existing.parentRunId) && isFollowUpFlow(existing.flowType);
    const willRerunPrepare = targetIdx >= 0 && prepareIdx >= 0 && targetIdx <= prepareIdx;
    const keepHotSlotSkipPrepare =
      params.skipPrepare !== false &&
      !params.prepareProfile &&
      isChainedFollowUp &&
      Boolean(effectiveSlotId);
    assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
    assertNativeReplayCurrent();
    if (existing.engineState?.flags?.nudgeReuse || existing.engineState?.flags?.skipPrepare) {
      const newFlags = { ...existing.engineState.flags };
      delete newFlags.nudgeReuse;
      if (!keepHotSlotSkipPrepare) {
        delete newFlags.skipPrepare;
      }
      const current = getRun(params.runId) ?? existing;
      const currentEngineState = current.engineState ?? existing.engineState;
      const retainedUsage = retainReplayLifetimeUsage(current);
      updateRun(params.runId, {
        ...(retainedUsage !== current.sessionUsage ? { sessionUsage: retainedUsage } : {}),
        engineState: { ...currentEngineState, flags: newFlags },
      });
      console.log(
        keepHotSlotSkipPrepare
          ? `[run] replay from ${replayStepName} — cleared nudgeReuse; preserved skipPrepare (CI-watch chained follow-up)`
          : `[run] replay from ${replayStepName} — cleared nudgeReuse/skipPrepare flags (fresh dispatch)`,
      );
    } else if (keepHotSlotSkipPrepare && willRerunPrepare) {
      // Prior replay may have already cleared skipPrepare — restore hot-slot semantics.
      setRunFlags(params.runId, { skipPrepare: true });
      console.log(
        `[run] replay from ${replayStepName} — restored skipPrepare (CI-watch chained follow-up)`,
      );
    }

    // Restore the dispatch contract before resuming a retained worker. Role cleanup
    // may have stripped its gateway policy; skipped downstream steps are not policy.
    if (
      effectiveSlotId &&
      existing.taskFile &&
      targetIdx >= 0 &&
      monitorIdx >= 0 &&
      targetIdx >= monitorIdx
    ) {
      assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
      assertNativeReplayCurrent();
      const frozenWorkerContract = await readFrozenWorkerTerminalContractForRun(existing);
      let contractRestored = !frozenWorkerContract;
      try {
        const {
          loadSlotVars,
          loadProjectVars,
          getOrchestratorTaskRoot,
          resolveProjectTaskDirName,
          resolveTaskRelDir,
        } = await import('../../core/config.js');
        const vars = await loadSlotVars(effectiveSlotId);
        const pv = await loadProjectVars(existing.project).catch(() => null);
        const taskRelDir = resolveTaskRelDir(
          existing.taskFile,
          getOrchestratorTaskRoot(existing.project, pv?.projectJson ?? null),
        );
        if (frozenWorkerContract && taskRelDir === null) {
          throw new Error('The retained worker task is outside this project task root.');
        }
        if (taskRelDir !== null) {
          const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
          const taskDirRel = `${taskDirName}/${taskRelDir}`;
          const workerTaskDir = `${vars.remoteRepo}/${taskDirRel}`;
          if (frozenWorkerContract) {
            assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
            assertNativeReplayCurrent();
            await writeTextFileOnSlot(
              vars,
              taskDirRelPath(taskDirRel, WORKER_TERMINAL_CONTRACT_INPUT),
              frozenWorkerContract,
            );
            assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
            assertNativeReplayCurrent();
          }
          contractRestored = true;
          // Only restarting review invalidates its role artifacts. Later gate
          // and publication replays still need completed fix signals and CI receipts.
          if (reviewIdx >= 0 && targetIdx === reviewIdx) {
            const runForReviewFix = getRun(params.runId) ?? existing;
            // A replayed review adopts a fix pass its worker blocked and later finished.
            blockedFixTaskFile =
              blockedReviewFixTaskFile(runForReviewFix) ?? recoveredFix?.taskFile ?? undefined;
            const preserveReviewFix =
              hasActiveReviewFix(runForReviewFix) || blockedFixTaskFile !== undefined;
            const {
              CHECKLIST_TARGET_BY_AGENT_ROLE,
              restoreWorkerChecklistTargetFromSlot,
              syncChecklistTargetForRole,
            } = await import('../../tasks/checklist-target.js');
            const reviewTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review'];
            const reviewFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review-fix'];
            const ciFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['ci-fix'];
            const nestedFiles = [
              `${workerTaskDir}/${reviewTarget.checklist}`,
              `${workerTaskDir}/${reviewTarget.signal}`,
              ...(preserveReviewFix
                ? []
                : [
                    `${workerTaskDir}/${reviewFixTarget.checklist}`,
                    `${workerTaskDir}/${reviewFixTarget.signal}`,
                  ]),
              `${workerTaskDir}/${ciFixTarget.checklist}`,
              `${workerTaskDir}/${ciFixTarget.signal}`,
            ];
            assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
            assertNativeReplayCurrent();
            await execOnSlot(
              vars,
              `rm -f ${nestedFiles.map(shellQuote).join(' ')} 2>/dev/null`,
              vars.remoteRepo,
            );
            assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
            assertNativeReplayCurrent();
            if (preserveReviewFix) {
              await syncChecklistTargetForRole(vars, taskDirRel, 'review-fix', {
                ciBaseRef: selectAgentContext(runForReviewFix, { role: 'review-fix' })
                  ?.deliveryBaselineRef,
              });
            } else {
              await restoreWorkerChecklistTargetFromSlot(vars, taskDirRel, {
                flowType: existing.flowType,
                mode: existing.mode ?? undefined,
              });
            }
            console.log(
              `[run] replay from ${replayStepName} — cleared nested-loop task artifacts in ${workerTaskDir}${preserveReviewFix ? ' (preserved active review-fix)' : ''}`,
            );
          }
        }
      } catch (err) {
        if (!contractRestored || isReplayOwnershipError(err)) throw err;
        console.warn(`[run] nested-loop cleanup failed (${(err as Error).message})`);
      }
    }

    const replaysWorkerLaunch =
      targetIdx >= 0 &&
      prepareIdx >= 0 &&
      dispatchIdx >= 0 &&
      targetIdx >= prepareIdx &&
      targetIdx <= dispatchIdx;

    // A replayed worker calls `mark start`, which refuses to re-open a finished
    // signal. Clearing ran only for a native fresh restart, so on tmux the new
    // worker met the finished signal of the attempt it replaces and had no way
    // past it.
    //
    // The rule is any replay that ends in a worker launch: a target at or
    // before dispatch. `replaysWorkerLaunch` is not that rule - it also demands
    // a prepare step, so an `update-branch` run (which has none) dispatched a
    // worker onto the old signal. It keeps its own meaning for the metrics
    // reset below. A replay at or before write-task is safe for its own reason:
    // the task regenerates into a new directory, so the old signal is
    // unreachable whatever this does.
    //
    // On every transport but native, only the status `start` refuses goes: a
    // `running` signal belongs to a worker that may still be alive and is
    // preserved until admission replaces it, and `blocked` stays because
    // `start` resumes it and keeps the checked boxes. A native fresh restart
    // removes all of them, because it has already established that no worker of
    // the previous attempt survives.
    const relaunchesWorker = targetIdx >= 0 && dispatchIdx >= 0 && targetIdx <= dispatchIdx;
    // One narrowed value, so the block below does not re-derive either half:
    // the slot to clear on, and the task file whose directory names the signals.
    const clearing =
      relaunchesWorker &&
      existing.taskFile !== null &&
      existing.taskFile !== undefined &&
      effectiveSlotId !== null &&
      (existing.transport === 'native' ? nativeFreshRestart : true)
        ? { slotId: effectiveSlotId, taskFile: existing.taskFile }
        : null;
    // ADR-039 Amendment 10: archive the worker session this replay replaces, synchronously and
    // bounded, before the relaunch clears its binding.
    if (relaunchesWorker && effectiveSlotId !== null) {
      const { loadSlotVars } = await import('../../core/config.js');
      const vars = await loadSlotVars(effectiveSlotId).catch((error: unknown) => {
        console.warn(
          `[session-archive] pre-replay capture: slot ${effectiveSlotId} unavailable: ${(error as Error).message}`,
        );
        return undefined;
      });
      if (vars) await captureSessionBeforeReplay({ runId: params.runId, vars });
    }
    if (clearing) {
      try {
        const {
          loadSlotVars,
          loadProjectVars,
          getOrchestratorTaskRoot,
          resolveProjectTaskDirName,
          resolveTaskRelDir,
        } = await import('../../core/config.js');
        const vars = await loadSlotVars(clearing.slotId);
        const pv = await loadProjectVars(existing.project).catch(() => null);
        const taskRelDir = resolveTaskRelDir(
          clearing.taskFile,
          getOrchestratorTaskRoot(existing.project, pv?.projectJson ?? null),
        );
        if (taskRelDir !== null) {
          const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
          const workerTaskDir = `${vars.remoteRepo}/${taskDirName}/${taskRelDir}`;
          const { CHECKLIST_TARGET_BY_AGENT_ROLE, WORKER_SIGNAL_FILE } =
            await import('../../tasks/checklist-target.js');
          const reviewTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review'];
          const reviewFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['review-fix'];
          const ciFixTarget = CHECKLIST_TARGET_BY_AGENT_ROLE['ci-fix'];
          const signalFiles = [
            WORKER_SIGNAL_FILE,
            reviewTarget.signal,
            reviewFixTarget.signal,
            ciFixTarget.signal,
          ];
          // A native fresh restart has already established that no worker of
          // the previous attempt survives, so it clears whatever is there. Any
          // other transport reads each signal first and removes only the ones
          // that ended, so a live attempt's running signal is left alone.
          // Nothing is deleted until the replay is certainly ours: an `rm`
          // that lands and is then followed by a thrown ownership assertion
          // leaves a run short of a signal with no step reset behind it.
          assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
          assertNativeReplayCurrent();
          if (existing.transport === 'native') {
            // A native fresh restart has already established that no worker of
            // the previous attempt survives, so every listed signal goes.
            await execOnSlot(
              vars,
              `rm -f ${signalFiles
                .map((file) => shellQuote(`${workerTaskDir}/${file}`))
                .join(' ')} 2>/dev/null`,
              vars.remoteRepo,
            );
            console.log(
              `[run] replay from ${replayStepName} — cleared worker signals in ${workerTaskDir}`,
            );
          } else {
            assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
            assertNativeReplayCurrent();
            if (hooks.beforeWorkerSignalDelete) await hooks.beforeWorkerSignalDelete();
            const { removed, lost } = await clearStartRefusedSignals(
              vars,
              workerTaskDir,
              signalFiles,
              START_REFUSED_WORKER_SIGNAL_STATUS,
            );
            if (removed.length > 0)
              console.log(
                `[run] replay from ${replayStepName} — cleared finished worker signals in ${workerTaskDir} (${removed.join(', ')})`,
              );
            if (lost.length > 0)
              console.warn(
                `[run] replay from ${replayStepName} — ${lost.join(', ')} is missing from ${workerTaskDir}; a worker may have lost its signal`,
              );
          }
        }
      } catch (err) {
        if (isReplayOwnershipError(err)) throw err;
        console.warn(`[run] worker signal cleanup failed (${(err as Error).message})`);
      }
    }

    assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
    assertNativeReplayCurrent();

    // The old step outputs identify the retained worker and may hold the only review receipt.
    const stepIdx = existing.steps.indexOf(step);
    const beforeReset = getRun(params.runId) ?? existing;
    const resetSteps = beforeReset.steps.slice(stepIdx);
    const replayLifetimeSessions = resetSteps.some(({ name }) => name === PS.DISPATCH)
      ? retainedWorkerLifetimeSessions(beforeReset)
      : undefined;
    const beforeResetUsage = replayLifetimeSessions
      ? retainReplayLifetimeUsage(beforeReset, replayLifetimeSessions)
      : beforeReset.sessionUsage;
    const replayReviewReceipts = pipelineReviewReceipts({ id: beforeReset.id, steps: resetSteps });
    if (replayReviewReceipts.length || beforeResetUsage !== beforeReset.sessionUsage)
      updateRun(params.runId, {
        sessionUsage: replayReviewReceipts.length
          ? mergeRunSessionReceipts(beforeResetUsage ?? [], replayReviewReceipts)
          : beforeResetUsage,
      });

    // Reset this step and all subsequent steps to pending
    for (let i = stepIdx; i < existing.steps.length; i++) {
      updateRunStep(params.runId, existing.steps[i].name, {
        status: 'pending',
        startedAt: undefined,
        completedAt: undefined,
        durationMs: undefined,
        inputs:
          existing.steps[i].name === PS.REVIEW && replayReviewSelection
            ? { reviewSelection: replayReviewSelection }
            : undefined,
        outputs: retainedMaintenanceStepOutputs(existing.steps[i].name, existing.steps[i].outputs),
        detail: undefined,
      });
    }

    // This generation's pending dispatch owns the activation intent. Ordinary
    // replay clears step inputs above, so preservation cannot leak into a new prepare.
    if (hooks.preserveDispatchBaseline && existing.worktreeHeadAtDispatch)
      updateRunStep(params.runId, PS.DISPATCH, {
        inputs: { activationDispatchBaseline: existing.worktreeHeadAtDispatch },
      });

    // Clear decisions when replaying the completion/gate path so stale CI/review
    // decisions do not short-circuit or re-block it. Preserve resolved human-gate
    // approvals when replaying post-gate steps (finalize/ci-watch): those replays
    // are publish retries for an already-approved package, and clearing the
    // approval makes recovery impossible without forcing a redundant re-review.
    // Flows without a human gate keep the default behavior below: preserve only
    // unresolved decisions rather than inventing a gate boundary they do not have.
    // The supersession itself already happened synchronously right after the
    // generation bump (before the first awaited operation); this just selects
    // which decisions the reset below carries forward.
    // A completion replay keeps the output review: it records the capture COMPLETE
    // reads, not a gate verdict. A task-generation replay recaptures, so it drops it.
    // Match by id: an output recapture during the replay clones the decision list.
    const { retained: clearedDecisions, retiringGates } = partitionReplayGateDecisions(
      existing.decisions,
      supersededGateAudit,
      replaysTaskGeneration
        ? () => false
        : replaysCompletionOrGate
          ? (decision) => decision.payload?.kind === 'output-review'
          : replaysPostGate
            ? undefined
            : (decision) => {
                if (decision.resolvedAt) return false;
                // Keep unresolved decisions belonging to earlier steps or an unknown owner.
                const owner = decisionOwningStepIndex(decision.type, flowSteps);
                return owner < 0 || owner < targetIdx;
              },
    );
    // Reset run status, clear error and stale outcome
    const {
      outcome: _outcome,
      disposition: _disposition,
      terminalEvidence: _terminalEvidence,
      durationMs: _durationMs,
      costEstimate: _costEstimate,
      sessionTurns: _sessionTurns,
      sessionInputTokens: _sessionInputTokens,
      sessionOutputTokens: _sessionOutputTokens,
      sessionCacheCreation: _sessionCacheCreation,
      sessionCacheRead: _sessionCacheRead,
      sessionTotalTokens: _sessionTotalTokens,
      actualModel: _actualModel,
      ...metricsWithoutTerminalOutcome
    } = existing.metrics;
    const resetTerminalOutcome = targetIdx >= 0 && monitorIdx >= 0 && targetIdx <= monitorIdx;
    const runnerChanged =
      hasWorkerRunnerOverride && replayRunner !== normalizeRunner(existing.metrics.runner);
    const replayMetrics =
      replaysWorkerLaunch || runnerChanged
        ? {
            ...metricsWithoutTerminalOutcome,
            nudgeCount: 0,
            runnerSessionId: null,
            runnerSessionPath: null,
          }
        : { ...metricsWithoutTerminalOutcome };
    const resetOutcomeMetrics = resetTerminalOutcome
      ? replayMetrics
      : {
          ...replayMetrics,
          ...(_outcome !== undefined ? { outcome: _outcome } : {}),
          ...(_disposition !== undefined ? { disposition: _disposition } : {}),
          ...(_terminalEvidence !== undefined ? { terminalEvidence: _terminalEvidence } : {}),
        };
    const resetMetrics = hasWorkerRunnerOverride
      ? {
          ...resetOutcomeMetrics,
          runner: replayRunner,
          model: replayModel ?? runnerDefaultModel(replayRunner),
        }
      : resetOutcomeMetrics;
    const latestAgentContexts = getRun(params.runId)?.agentContexts ?? existing.agentContexts;
    const resetAgentContextsBase = hasWorkerRunnerOverride
      ? latestAgentContexts?.map((context) =>
          context.role === primaryRoleForFlow(existing.flowType)
            ? {
                ...context,
                runner: replayRunner,
                model: replayModel ?? runnerDefaultModel(replayRunner),
                // Spreading the old context would otherwise carry its capture
                // timestamp onto a session the runner override discards.
                ...clearedRunnerSessionContextPatch(),
              }
            : context,
        )
      : latestAgentContexts;
    const replaySignal = adoptedTaskSignal ?? blockedAttempt;
    const resetAgentContexts = replaySignal
      ? resetAgentContextsBase?.map((context) => {
          if (context.role !== primaryRoleForFlow(existing.flowType)) return context;
          const contextSignalAt = parseStrictIsoMs(context.lastSignalAt);
          const replaySignalAt = parseStrictIsoMs(replaySignal.timestamp);
          const newerContextSignal =
            contextSignalAt !== null && replaySignalAt !== null && contextSignalAt > replaySignalAt;
          return {
            ...context,
            status: 'working' as const,
            completedAt: undefined,
            lastSignalAt: newerContextSignal ? context.lastSignalAt : replaySignal.timestamp,
            signalAttemptId: newerContextSignal ? context.signalAttemptId : replaySignal.attemptId,
          };
        })
      : resetAgentContextsBase;
    const attemptCount =
      (existing.recoveryAttempts ?? []).filter(
        (attempt) => attempt.stepName === replayStepName && attempt.triggeredBy === triggeredBy,
      ).length + 1;
    const attempt = {
      id: randomUUID(),
      attempt: attemptCount,
      stepName: replayStepName,
      startedAt: new Date().toISOString(),
      status: 'started' as const,
      triggeredBy,
      ...(params.intelligenceActionId ? { intelligenceActionId: params.intelligenceActionId } : {}),
    };
    const proposalStatus =
      triggeredBy === 'auto-recovery'
        ? ('auto-in-progress' as const)
        : ('manual-in-progress' as const);
    const replayGeneration = ownedGeneration;
    const currentBeforeReplayUpdate = getRun(params.runId) ?? existing;
    const activeFixTaskFile =
      targetIdx >= 0 && reviewIdx >= 0 && targetIdx >= reviewIdx
        ? (activeReviewFixTaskFile(currentBeforeReplayUpdate) ??
          (targetIdx === reviewIdx ? blockedFixTaskFile : undefined))
        : undefined;
    let engineStateForReplay = freshDispatchEngineStateForReplay(
      replaysCompletionOrGate
        ? resetPublishGateApprovalForReplay(
            currentBeforeReplayUpdate.engineState,
            // Recovery re-enters a gate it did not finish; the reviews still planned for it stand.
            Boolean(activeFixTaskFile) || triggeredBy === 'auto-recovery',
          )
        : currentBeforeReplayUpdate.engineState,
      params.freshDispatch || nativeFreshRestart,
    );
    if (replayStepName === PS.REVIEW && engineStateForReplay) {
      engineStateForReplay = {
        ...engineStateForReplay,
        reviewFullInputsAtLaunch: undefined,
        reviewFixInputsAtLaunch: undefined,
      };
    }
    // Explicit review retry consumes the operator hold; restart must observe its new reviewer.
    if (replayStepName === PS.REVIEW && engineStateForReplay?.publishGate?.reviewRecovery) {
      engineStateForReplay = {
        ...engineStateForReplay,
        publishGate: { ...engineStateForReplay.publishGate, reviewRecovery: undefined },
      };
    }
    // Soft-lock was taken before long awaits. Re-validate holder+epoch and live
    // ownership before revive: expiry reclaim or concurrent replay may have stolen it.
    if (
      currentBeforeReplayUpdate.status === 'cancelled' &&
      existing.workGraphId &&
      existing.workNodeId
    ) {
      assertCancelledReplayNodeAvailable(existing, params.runId);
      const held = softLock;
      if (held) {
        const locked = getQueueSnapshot().find((item) => item.id === held.itemId);
        if (!locked) {
          throw new Error(
            `Run ${params.runId.slice(0, 8)} could not be replayed: its replacement queue work ` +
              `was removed during prep (cancel/reclaim). The cancelled run is left cancelled.`,
          );
        }
        // Renew via claim API — fails when holder/epoch no longer match.
        if (!renewQueueClaim(held, { ttlMs: 60_000 })) {
          throw new Error(
            `Run ${params.runId.slice(0, 8)} could not be replayed: lost exclusive soft-lock on ` +
              `replacement queue item ${locked.id.slice(0, 8)}. The cancelled run is left cancelled.`,
          );
        }
      }
    }
    assertReplayOwnsRun(params.runId, ownedGeneration, startedFromDone);
    assertNativeReplayCurrent();
    // ADR-039 Amendment 10: the infra failures this replay resets survive in the attempt log.
    recordReplayedFailures(params.runId, replayStepName, flowSteps?.slice(targetIdx) ?? []);
    const gateReceipts = replayGateReceipts(params.runId, retiringGates);
    const retainedUsage = replayLifetimeSessions
      ? retainReplayLifetimeUsage(currentBeforeReplayUpdate, replayLifetimeSessions)
      : currentBeforeReplayUpdate.sessionUsage;
    updateRun(params.runId, {
      status: activeStatusForReplayStep(replayStepName),
      ...(gateReceipts.length || retainedUsage !== currentBeforeReplayUpdate.sessionUsage
        ? {
            sessionUsage: mergeRunSessionReceipts(retainedUsage ?? [], gateReceipts),
          }
        : {}),
      error: undefined,
      completedAt: undefined,
      taskFile: replayTaskFile,
      // An explicit replay of task generation is the operator's request to
      // render the currently configured template. Keeping the old selection
      // makes writeTask reject the very template change the replay is meant to
      // recover. Other replay entry points preserve the frozen selection.
      ...(replaysTaskGeneration
        ? { executionTemplate: undefined, templateProvenance: undefined }
        : {}),
      // A replay ends a held run's result decision (ADR-065 Amendment 7): it
      // either settles the run or holds it again with a fresh one.
      // The replay also answers a "worker left running" card (F328).
      decisions: answerWorkerLeftRunningCards(
        supersedePendingResultDecisions(clearedDecisions, new Date().toISOString()),
        new Date().toISOString(),
      ),
      // Replay keeps resolved CI decisions, so an operator hold would survive it.
      // Re-running ci-watch is the operator handing the PR back to automation.
      ...(existing.ciWatchState &&
      flowSteps.indexOf(PS.CI_WATCH) >= 0 &&
      targetIdx <= flowSteps.indexOf(PS.CI_WATCH)
        ? {
            ciWatchState: {
              ...existing.ciWatchState,
              holdReleasedAt: new Date().toISOString(),
            },
          }
        : {}),
      ...(existing.reviewWorkspace && replayStepName === PS.HUMAN_GATE
        ? {
            reviewAutoFinish: false,
            ...(existing.prWork?.review
              ? {
                  prWork: {
                    ...existing.prWork,
                    review: {
                      ...existing.prWork.review,
                      options: { ...existing.prWork.review.options, autoFinish: false },
                    },
                  },
                }
              : {}),
          }
        : {}),
      ...(resetTerminalOutcome ? { reviewResult: undefined } : {}),
      engineState: engineStateForReplay,
      ...(replaySession
        ? {
            reviewMode: 'warm',
            reviewContext: {
              reviewLineages: [lineageContextForRun(existing, replaySession.reviewId)],
            },
          }
        : {}),
      metrics: resetMetrics,
      agentContexts: resetAgentContexts,
      monitorState: undefined,
      activeTaskFile: activeFixTaskFile,
      recoveryProposal: {
        status: proposalStatus,
        proposalId: params.intelligenceActionId,
        generation: replayGeneration,
      },
      recoveryAttempts: [...(existing.recoveryAttempts ?? []), attempt],
    });
    if (existing.reviewWorkspace && replayStepName === PS.MONITOR) {
      const monitor = getRun(params.runId)?.steps.find((step) => step.name === PS.MONITOR);
      updateRunStep(params.runId, PS.MONITOR, {
        outputs: { ...monitor?.outputs, reviewArtifactReplay: true },
      });
    }
    if (existing.reviewWorkspace && replayStepName === PS.DISPATCH) {
      updateRun(params.runId, {
        reviewWorkspace: { ...existing.reviewWorkspace, executionStoppedAt: undefined },
      });
      const dispatch = getRun(params.runId)?.steps.find((step) => step.name === PS.DISPATCH);
      updateRunStep(params.runId, PS.DISPATCH, {
        outputs: {
          ...dispatch?.outputs,
          retainedReviewResume: {
            commandId: randomUUID(),
            requestedAt: new Date().toISOString(),
            reason: existing.error ?? 'Operator requested continuation of this retained review.',
          },
        },
      });
      const monitor = getRun(params.runId)?.steps.find((step) => step.name === PS.MONITOR);
      updateRunStep(params.runId, PS.MONITOR, {
        outputs: { ...monitor?.outputs, reviewArtifactReplay: undefined },
      });
    }
    // Durable revive before dropping replacement work — crash between these two
    // leaves a live owner on disk; loadQueue drops any same-candidate row even when
    // launchAttempt differs (N vs N+1 requeue).
    await persistRunNow(getRun(params.runId)!, 'replay-revive');
    revived = true;
    if (releaseClaimTransition) {
      const release = releaseClaimTransition;
      releaseClaimTransition = undefined;
      await release();
      machineTransitionHeld = false;
    }
    if (gateReentry) gateReentry.revived = true;
    const lockToDrop = softLock;
    if (lockToDrop) {
      if (getQueueSnapshot().some((item) => item.id === lockToDrop.itemId)) {
        removeQueueItemInternal(lockToDrop.itemId, `replay-revives-run:${params.runId}`);
        await persistQueueNow();
      }
      softLock = undefined; // dropped — do not re-release in catch
    }
    emit(Events.RUN_UPDATED, { run: getRun(params.runId) });

    // Persist the selected profile for preparation. Implicit chained follow-ups
    // still reuse the warm slot without preparing it.
    if (params.prepareProfile) {
      updateRun(params.runId, { prepareProfile: params.prepareProfile });
    }

    // Binary operator skip — no health gating (ADR-037 §5)
    if (params.skipPrepare) {
      setRunFlags(params.runId, { skipPrepare: true });
    }

    // Re-drive the engine from the reset step.
    const driver = startReplayEngine();
    if (driver && reviewFlight) reviewFlight.driver = driver;

    console.log(`[run] replaying ${params.runId.slice(0, 8)} from step ${replayStepName}`);
    await leaveGateReentry(false);
    return { run: getRun(params.runId)! };
  } catch (err) {
    try {
      await releaseSoftLockIfHeld();
    } finally {
      try {
        await rollBackReclaimedSlot(err);
      } finally {
        // Retire this replay even when queue persistence or slot rollback fails.
        await leaveGateReentry(true, err).catch((reopenErr: unknown) =>
          console.warn(
            `[run] replay of ${params.runId.slice(0, 8)} could not reopen its gate decisions: ${(reopenErr as Error).message}`,
          ),
        );
      }
    }
    throw err;
  } finally {
    await releaseClaimTransition?.();
  }
}
