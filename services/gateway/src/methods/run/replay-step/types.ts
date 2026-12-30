import {
  type AgentContext,
  isTerminalRunStatus,
  type NativeProfileReference,
  PipelineSteps as PS,
  type Run,
  type RunStatus,
  type RunStep,
  type WorkerSignal,
} from '@farmslot/protocol';
import type { parseReviewSelection } from '@farmslot/review-dispatch';

import type { reviewSessionForReplay } from '../../../review/orchestrator.js';
import type { captureRunOutput } from '../../../run-completion/output.js';
import { isTerminalTeardownInFlight } from '../../../run-engine/terminal-teardown-registry.js';
import {
  assertRunNotArchiving,
  isRunArchivingRefusal,
} from '../../../run-lifecycle/archive-fence.js';
import { getRun } from '../../../runs/store.js';

import type { ConfirmedStoppedNativeBinding } from './native-dispatch-restart.js';
import type { readAdoptableTaskSignal } from './signal-adoption.js';

export type Emit = (event: string, payload: unknown) => void;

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
  /** The caller just handed work to the retained worker: monitor it, never relaunch over it. */
  continuesRetainedWorker?: boolean;
  /** Operator-approved fallback account label committed atomically with replay. */
  providerAccountLabel?: string | null;
  /** True when an operator-approved provider fallback explicitly updates the run's native profile. */
  updateNativeProfile?: boolean;
  /** Target native profile (or undefined to clear to ambient) for an approved fallback replay. */
  nativeProfile?: NativeProfileReference;
}

export interface ReviewReplayFlight {
  generation: number;
  driver?: Promise<void>;
}

/**
 * Overlapping replays of one run share this: the last to finish decides for all of them, at the
 * newest generation any of them took, and resumes the gate only if one of them cancelled a live
 * engine there.
 */
export interface GateReentry {
  decisionIds: Set<string>;
  inFlight: number;
  revived: boolean;
  generation?: number;
  cancelledEngine?: boolean;
}

export type SlotReclaimCheck =
  | { ok: true }
  | { ok: false; reason: 'owned-by-other'; owner: string }
  | { ok: false; reason: 'not-reclaimable'; lifecycle: string };

export interface PriorSlotReleaseRequest {
  slotId: string;
  keepWork: true;
  expectedRunId: string;
}

export interface ReplayReviewFallback {
  reason: string;
  /** The round whose reviewed head and findings the fresh session starts from. */
  rereviewOfContextId: string | undefined;
  selection: ReturnType<typeof parseReviewSelection> | undefined;
}

export interface ResolvedReplayInput {
  initialNativeStatus: RunStatus | undefined;
  hasWorkerRunnerOverride: boolean;
  replayRunner: string;
  replayModel: string | null | undefined;
  clearReplayEffort: boolean;
  replaySession: ReturnType<typeof reviewSessionForReplay>;
  recoveredFix: AgentContext | undefined;
  /** A reviewer whose start stayed unconfirmed; the replay takes its result over. */
  adoptedReviewer: AgentContext | undefined;
  /** The prior round's session is gone; a fresh one reviews instead. */
  reviewFallback: ReplayReviewFallback | undefined;
  replayReviewSelection: ReturnType<typeof parseReviewSelection> | undefined;
  startedFromDone: boolean;
  triggeredBy: 'auto-recovery' | 'operator';
}

export interface ReplayPlan extends ResolvedReplayInput {
  flowSteps: readonly string[];
  writeTaskIdx: number;
  findSlotIdx: number;
  prepareIdx: number;
  dispatchIdx: number;
  monitorIdx: number;
  reviewIdx: number;
  completeIdx: number;
  humanGateIdx: number;
  replayStepName: string;
  targetIdx: number;
  step: RunStep;
  adoptedTaskSignal: WorkerSignal | null;
  blockedAttempt: WorkerSignal | null;
  probeBlockedMonitor: boolean;
  nativeFreshRestart: boolean;
  nativeDispatchStoppedBinding?: ConfirmedStoppedNativeBinding;
  reselectsSlot: boolean;
  requestedSlotId: string | null;
  priorRelease: PriorSlotReleaseRequest | null;
  replaySnapshot: Run;
  retainsCompletionSlot: boolean;
}

export interface ReplaySlotClaimState {
  reclaimedSlotId: string | null;
  reclaimedSlotEpoch: number | null;
  priorOwnedSlotFields: Record<string, unknown> | null;
  releaseClaimTransition: (() => Promise<void>) | undefined;
  machineTransitionHeld: boolean;
}

export function shouldInjectReplayClaimFailure(runId: string): boolean {
  return (
    process.env.NODE_TEST_CONTEXT === '1' &&
    (process.env.FARMSLOT_TEST_REPLAY_FAIL_AFTER_CLAIM_RUN_IDS?.split(',').includes(runId) ?? false)
  );
}

export function assertReplayOutsideTerminalCleanup(run: Run): void {
  if (run.slotId && isTerminalTeardownInFlight(run.slotId))
    throw new Error('Run is finishing terminal cleanup; retry replay after cleanup settles');
}

export function assertReplayOwnsRun(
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

export function isReplayOwnershipError(err: unknown): boolean {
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

export function activeStatusForReplayStep(stepName: string): RunStatus {
  return REPLAY_STEP_TO_ACTIVE_STATUS[stepName] ?? 'created';
}
