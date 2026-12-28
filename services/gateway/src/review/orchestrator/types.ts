import {
  type AgentContext,
  PipelineSteps,
  type ReviewAttempt,
  type ReviewDiffSnapshot,
  type ReviewFixDeltaSnapshot,
  type ReviewIssue,
  type ReviewLoopTimelineSegment,
  type ReviewMode,
  type ReviewSessionTrace,
  type ReviewValidationDepth,
  type RunnerSessionUsage,
} from '@farmslot/protocol';

import { type SlotVars } from '../../core/config.js';
import { runnerDefaultModel } from '../../runners/registry.js';
import { getRun, updateRunStep } from '../../runs/store.js';
import {
  checklistMarkerCommand,
  REVIEW_FIX_CHECKLIST_TARGET,
} from '../../tasks/checklist-target.js';
import { type ReReviewContinuation } from '../review-agent.js';

export type { SlotVars };

export interface ReviewResult {
  reviewedInputsFingerprint?: string;
  reviewId?: string;
  mode?: ReviewMode;
  session?: ReviewSessionTrace;
  reviewerSessionId?: string | null;
  skipped?: boolean;
  reason?: string;
  /** The review round budget ran out with findings open (not set by a no-verdict cap stop). */
  maxRetriesExhausted?: boolean;
  /** Why the fix never reached the worker, when that ended the loop. */
  fixDeliveryFailure?: string;
  /** `retryCount` includes a last fix whose delivery was never confirmed. */
  fixDeliveryUnconfirmed?: true;
  verdict?: 'pass' | 'issues' | 'blocked';
  issues?: ReviewIssue[];
  reviewSnapshot?: ReviewDiffSnapshot;
  fixDelta?: ReviewFixDeltaSnapshot;
  attempts?: ReviewAttempt[];
  validationDepth?: ReviewValidationDepth;
  usage?: RunnerSessionUsage;
  taskProgressArtifactPath?: string;
  timeline?: ReviewLoopTimelineSegment[];
  runner?: string;
  model?: string;
  effort?: string | null;
  retryCount: number;
  maxRetries?: number;
  feedbackSent?: boolean;
  /** Reviewer findings are valid, but their worker fix handoff still needs recovery. */
  recoveryContinuationPending?: boolean;
  durationMs?: number;
}

/** The fix checklist exists, but the retained worker did not accept its prompt. */
export class ReviewFixDeliveryError extends Error {
  override name = 'ReviewFixDeliveryError';
}

/** The worker's runner is out of quota, so a relaunched session would hit the same limit. */
export class RunnerOutOfQuotaError extends ReviewFixDeliveryError {
  override name = 'RunnerOutOfQuotaError';
}

export interface ReviewOptions {
  reviewRunner?: string | null;
  model?: string | null;
  effort?: string | null;
  maxRetries?: number | null;
  validationDepth?: ReviewValidationDepth | null;
  artifactScope?: string | null;
  publicationReview?: boolean | null;
  mode?: ReviewMode | null;
  reviewId?: string | null;
  /** Completed generations of this same lineage, retained as provenance on recheck. */
  priorAttempts?: ReviewAttempt[];
  /** Continue an operator-approved fix loop from findings already produced by this run. */
  resumeFromResult?: ReviewResult;
  /** An automatic re-review of `reviewId`: an unavailable session falls back to its delta. */
  rereview?: ReReviewContinuation;
  /** Send back: the first resumed fix pass is already charged by a persisted reservation. */
  reservedFixPass?: ReservedFixPass;
  /** Resume the fix turn a restart interrupted, or fail with `FixTurnNotAdoptedError`. */
  adoptFixTurn?: AdoptedFixTurn;
}

/**
 * An eval trial's fix turn that reached the worker before the gateway restarted. The wait for it
 * continues; its findings are not delivered again and its worker is not relaunched.
 */
export interface AdoptedFixTurn {
  contextId: string;
  turnToken: string;
  /** Fix passes charged so far, this one included. */
  retryCount: number;
  /** Every attempt before this fix; the last one raised its findings. */
  attempts: ReviewAttempt[];
}

/** Recovery declined the interrupted turn, so continuing it would send its findings again. */
export class FixTurnNotAdoptedError extends Error {}

/** One pre-charged worker-fix pass; the loop consumes it without another increment. */
export interface ReservedFixPass {
  /** Frozen Send back scope; a reviewer of this repair proves its worker pass already ran. */
  repairId?: string;
  /** Called once the retained worker accepts the reserved fix turn. */
  onDelivered?: () => void;
}

export interface FixDeliveryAcceptance {
  signalBaseline: string;
  turnToken?: string;
}

export type FixPromptDeliveryResult =
  | { status: 'delivered'; turnToken?: string }
  | { status: 'deferred' | 'relaunch-required' | 'unsupported' | 'blocked'; reason?: string };

export interface FixDeliveryRetryResult {
  sent: boolean;
  /** Target the last send went to — may differ from the stored one after re-resolution. */
  target: string;
  /** Total send attempts including the initial deferred one. */
  attempts: number;
  /** Session pane inventory from the last re-resolution, for terminal errors. */
  seenWindows: string[];
}

export type FixPromptRecoveryContext = Pick<
  AgentContext,
  | 'id'
  | 'runner'
  | 'model'
  | 'taskFile'
  | 'signalFile'
  | 'target'
  | 'attemptStartedAt'
  | 'promptDeliveryStartedAt'
  | 'promptAcceptance'
  | 'startedAt'
  | 'deliveryBaselineRef'
>;

export type BroadcastFn = (event: string, payload: unknown) => void;

export const DEFAULT_REVIEW_TIMEOUT_MIN = 30;
export const REVIEW_FIX_DELIVERY_UNCONFIRMED =
  'Review-fix prompt delivery remained unconfirmed within the launch budget';
export const FEEDBACK_TIMEOUT_MS = 30 * 60_000; // 30 min without a fix signal or runner activity
export const FEEDBACK_MAX_ACTIVE_MS = 2 * 60 * 60_000; // bound continuously progressing fix passes
export const REVIEW_DELIVERY_PROBE_TIMEOUT_MS = 60_000;
// Fix-task delivery retry: a worker mid-task is busy for minutes, not seconds.
// 30s spacing over a 15min window rides out a long merge/validation turn; the
// loop bails early when the run is cancelled underneath it.
export const REVIEW_DELIVERY_RETRY_INTERVAL_MS = 30_000;
export const REVIEW_DELIVERY_RETRY_WINDOW_MS = 15 * 60_000;
export const REVIEW_DELIVERY_PROBE_POLL_MS = 5_000;
// Observed wedges hit at ~90%+ context usage (260–292k tokens); relaunch below that.
export const REVIEW_FIX_RELAUNCH_CTX_PCT = 90;

export function resolveWorkerModel(
  run: Pick<NonNullable<ReturnType<typeof getRun>>, 'metrics'> | null | undefined,
  runner: string,
  fallback: string,
): string {
  return run?.metrics.model?.trim() || runnerDefaultModel(runner) || fallback;
}

export function effortRecordedByReview(
  result: { session?: { effort?: string | null } | null },
  requested: string | null,
): string | null {
  return result.session && 'effort' in result.session ? (result.session.effort ?? null) : requested;
}

export function reviewFixProgressContract(taskDir: string, taskFile: string): string {
  const mark = checklistMarkerCommand(taskDir, REVIEW_FIX_CHECKLIST_TARGET);
  return (
    `Follow ${taskFile} top-to-bottom. After EVERY checklist step run ${mark} N ` +
    `(bootstrap with ${mark} start). ` +
    `Skipping ${mark} leaves the fix timeout blind to real progress. ` +
    `On success finish with ${mark} complete --mark-last; when applicable use ` +
    `${mark} no-change --reason "…" or ${mark} blocked --reason "…" instead.`
  );
}

// The delivery identity leads the prompt: a runner's prompt receipt digests only its start, so
// every fix of the same REVIEW-FIX.md would otherwise share one receipt across rounds.
export function reviewFixPrompt(
  basePrompt: string,
  taskDir: string,
  taskFile: string,
  delivery: string,
): string {
  return `Farmslot fix delivery ${delivery}.\n\n${basePrompt}\n\n${reviewFixProgressContract(taskDir, taskFile)}`;
}

export function windowNameFromTmuxTarget(target: string): string | null {
  const separator = target.indexOf(':');
  return separator === -1 ? null : target.slice(separator + 1).split('.', 1)[0] || null;
}

export function setReviewProgressDetail(runId: string, detail: string): void {
  const run = getRun(runId);
  if (!run) return;
  const step = run.steps.find(
    (candidate) => candidate.name === PipelineSteps.HUMAN_GATE && candidate.status === 'running',
  )
    ? PipelineSteps.HUMAN_GATE
    : PipelineSteps.REVIEW;
  updateRunStep(runId, step, { detail });
}
