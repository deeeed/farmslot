import type { WorkerOperatorWait } from '../../transport/signal.js';
import type { FailureCategory, RunRecoveryProposalConfidence } from '../chat.js';

import type { BranchMaintenanceOperation } from './review-policy.js';

/** Incremental/cached session-usage sample for soft turn/token budgets. */
export interface RunMonitorBudgetUsageState {
  path: string | null;
  size: number;
  mtimeMs: number;
  offset: number;
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  /** Distinct assistant messages already counted across restored sampler windows. */
  claudeMessageIds?: string[];
  sampledAt?: string;
  unavailableReason?: string;
  /** Persistent fail-closed reason when bounded parsing loses accounting integrity. */
  integrityFailureReason?: string;
  /** True while advancing past a record larger than the bounded read window. */
  skippingOversizedRecord?: boolean;
  /** Count of records skipped for exceeding the window (their usage is uncounted). */
  skippedOversizedRecords?: number;
  /**
   * Last session-total reading for runners that restate totals rather than reporting
   * per-record usage (codex). Zeros mean counting from the start of the transcript;
   * absent means counting started at a byte offset, so the next reading only sets the
   * reference.
   */
  lastCumulative?: { input: number; output: number; cacheRead: number; total: number };
  /** Discard the next complete record: it is the previous writer's in-flight record. */
  discardNextRecord?: boolean;
  /** Filesystem identity of the counted transcript; path equality is not identity. */
  fileId?: string;
  /**
   * True once counting has been deliberately anchored at a byte offset (a warm-handoff
   * pin). Providers report increments, so there is no total to subtract.
   */
  baselineCaptured?: boolean;
  /** Legacy: parent totals the pre-increment guard subtracted. Migrated on restore. */
  baselineTurns?: number;
  baselineTotalTokens?: number;
}

/** Persisted form of the budget guard's delivery state machine. */
export interface RunBudgetDeliveryState {
  phase: 'ok' | 'breach-pending' | 'delivered' | 'abandoned' | 'unenforceable';
  pendingMessage: string | null;
  operatorMessage: string | null;
  attempts: number;
  firstHeldAt?: number;
}

export interface RunOperatorWait extends WorkerOperatorWait {
  contextId: string;
  attemptId: string;
  /** Set when the wait is for a resume of the worker its native host's stop ended. */
  cause?: 'native-host-stopped';
  /** The run fails when that worker is not resumed by then. */
  resumeBy?: string;
}

export interface RunMonitorState {
  nudgeCount: number;
  lastPollAt: string;
  startedAt: string;
  lastPaneHash?: string;
  /** ISO time of last structured runner progress; used to restore stuck clocks. */
  lastStructuredProgressAt?: string;
  /** Confirmed operator wait time excluded from the monitor's execution timeout. */
  operatorWaitMs?: number;
  /**
   * Time the monitor itself spent blocked on a decision card, excluded from the
   * execution timeout.
   *
   * Separate from {@link operatorWaitMs}, which is recomputed each poll from the
   * worker's own `waitingForOperator` signal and so cannot carry a wait the
   * gateway owns. A run that sat on a `runner unavailable` card for a minute had
   * that minute charged to the worker's monitoring window, and was re-blocked as
   * "interactive handoff exceeded 90 min" seconds after Continue.
   */
  gateWaitMs?: number;
  /**
   * When the monitor started waiting on the card it is on now, written before
   * the wait and cleared when it ends.
   *
   * A restart while an operator is still reading a card would otherwise lose
   * that whole slice: the monitor only adds a wait to {@link gateWaitMs} once it
   * finishes, so without this the recovered loop charges the time it was down to
   * the worker and can re-block the run immediately.
   */
  gateWaitStartedAt?: string;
  /**
   * The decision {@link gateWaitStartedAt} belongs to.
   *
   * The marker alone cannot say whose wait it is, and more than one monitor can
   * be alive for a run — a replayed loop raises its own card while the retiring
   * one unwinds. Whatever ends a wait (its own settlement, or an operator
   * extending the window from the card) may only clear the marker of the
   * decision it actually answered.
   */
  gateWaitDecisionId?: string;
  /** Inactivity grace after explicit resume; this is not worker progress. */
  operatorResumedAt?: string;
  /**
   * The native host stop the run waits to be resumed after, and the worker process it ended. The
   * live wait is never read back from disk, so a restarted monitor takes the deadline from this.
   */
  hostLoss?: { stoppedAt: string; generation: string };
  /** A fresh transcript baseline gets a new ID, independent of the timeout clock. */
  budgetWindowId?: string;
  /** ID of the accounting window that produced the persisted delivery state. */
  budgetDeliveryWindow?: string;
  /** True after a one-shot usage-budget warning was emitted for this monitor session. */
  budgetWarned?: boolean;
  /** True after a budget nudge was confirmed delivered (may retry while false). */
  budgetNudgeSent?: boolean;
  /**
   * Delivery attempts made for the budget nudge. Retries stop at
   * MAX_BUDGET_NUDGE_ATTEMPTS so an unconfirmable pane cannot accumulate copies
   * of the warning in the runner composer.
   */
  budgetNudgeAttempts?: number;
  /** Epoch ms of the first mid-turn deferral of a pending budget warning. */
  budgetFirstDeferredAt?: number;
  /** The budget guard's delivery state. Supersedes the flags below. */
  budgetDelivery?: RunBudgetDeliveryState;
  /** Append-only transcript sample cache for the soft budget guard. */
  budgetUsage?: RunMonitorBudgetUsageState;
}

export type RunAutoRecoveryProposalStatus =
  | 'idle'
  | 'manual-in-progress'
  | 'auto-in-progress'
  | 'disabled';

export interface RunRecoveryRuntimeProposal {
  status: RunAutoRecoveryProposalStatus;
  proposalId?: string;
  generation: number;
}

/** ADR-039 Amendment 10: an append-only attempt the step history and recovery records miss. */
export interface RunAttemptLogEntry {
  kind: 'dispatch' | 'replay' | 'recovery' | 'infra-failure' | 'operator';
  step?: string;
  at: string;
  error?: string;
  recovery?: string;
}

export interface RunReplayStep {
  id: string;
  attempt: number;
  stepName: string;
  startedAt: string;
  completedAt?: string;
  status: 'started' | 'completed' | 'failed' | 'cancelled';
  triggeredBy: 'auto-recovery' | 'operator';
  intelligenceActionId?: string;
}

export const INTELLIGENCE_ACTION_ACTORS = ['auto-recovery', 'auto-grade', 'auto-nudge'] as const;
export type IntelligenceActionActor = (typeof INTELLIGENCE_ACTION_ACTORS)[number];
export const INTELLIGENCE_ACTION_TIERS = ['deterministic', 'llm-refined', 'hybrid'] as const;
export type IntelligenceActionTier = (typeof INTELLIGENCE_ACTION_TIERS)[number];
export const INTELLIGENCE_ACTION_OUTCOMES = ['applied', 'proposed', 'skipped', 'errored'] as const;
export type IntelligenceActionOutcome = (typeof INTELLIGENCE_ACTION_OUTCOMES)[number];
export const INTELLIGENCE_ACTION_OUTCOME_REASONS = [
  'max_attempts_per_step',
  'family_cap',
  'cooldown_active',
  'non_recoverable_category',
  'low_confidence',
  'budget_exceeded',
  'pattern_disabled',
  'manual_in_progress',
  'dead_letter',
] as const;
export type IntelligenceActionOutcomeReason = (typeof INTELLIGENCE_ACTION_OUTCOME_REASONS)[number];
export const INTELLIGENCE_ACTION_FOLLOWUPS = [
  'recovered',
  'failed-again',
  'human-overrode',
  'cancelled',
] as const;
export type IntelligenceActionFollowup = (typeof INTELLIGENCE_ACTION_FOLLOWUPS)[number];
export const INTELLIGENCE_ACTION_PROPOSED_TYPES = [
  'run.replayStep',
  'slot.reset',
  'slot.cleanupProcesses',
  'slot.fixtureRefresh',
  'tmux.send',
] as const;
export type IntelligenceActionProposedType = (typeof INTELLIGENCE_ACTION_PROPOSED_TYPES)[number];

export interface IntelligenceActionGuard {
  name: string;
  passed: boolean;
  reason?: string;
}

export interface IntelligenceAction {
  id: string;
  timestamp: string;
  decidedAt: string;
  runId: string;
  familyId?: string;
  project?: string;
  stepName?: string;
  actor: IntelligenceActionActor;
  verdict: {
    category?: FailureCategory;
    patternId?: string;
    confidence: RunRecoveryProposalConfidence;
    rationale?: string;
  };
  guards: IntelligenceActionGuard[];
  outcome: IntelligenceActionOutcome;
  outcomeReason?: IntelligenceActionOutcomeReason;
  latencyMs?: number;
  appliedAction?: {
    type: IntelligenceActionProposedType;
    stepName?: string;
    replayRunId?: string;
    tmuxKeys?: string;
  };
  followupOutcome?: IntelligenceActionFollowup;
  tier: IntelligenceActionTier;
  costUsd: number;
}

export interface IntelligenceActionsSummary {
  /** Count of records after date filtering; independent from the returned page size. */
  total: number;
  byActor: Record<string, number>;
  byOutcome: Record<string, number>;
  /** Most recent records after date filtering, capped by request limit. */
  records: IntelligenceAction[];
  metadata: { parseFailures: number; shapeDriftFailures: number };
}

/** CI-watch gates that can auto-dispatch, and so offer "Keep holding" while a PR is held. */
export type CIHoldGate =
  | 'merge_conflict'
  | 'ci_failed'
  | 'review_comments'
  | 'review_comments_early';

/**
 * Per-run CI-watch inline-fix state — persisted on Run so dedup signatures
 * and attempt counters survive gateway restart (ADR-027).
 */
export interface RunCiWatchState {
  /** Scope refusals stop automatic CI fix retries. */
  fixScopeRefusal?: string;
  /**
   * When a replay that re-ran ci-watch handed the PR back to automation. An
   * operator hold is derived from `Run.decisions` (a `wait` at
   * `inline_fix_blocked` while that gate offered a dispatch); replay keeps those
   * resolved decisions, so a hold resolved before this time no longer applies.
   */
  holdReleasedAt?: string;
  /**
   * Per held gate (`merge_conflict`, `ci_failed`, `review_comments`,
   * `review_comments_early`), the last time a complete GitHub read showed that
   * gate's state clear while the PR was held. A "Keep holding" answered at or
   * before it no longer quiets the gate, so a state that clears and returns asks
   * again, across a gateway restart too.
   */
  holdClearedAt?: Partial<Record<CIHoldGate, string>>;
  branchMaintenanceOperation?: BranchMaintenanceOperation;
  /** Last successfully-dispatched fix fingerprint (bot-comment signature + HEAD sha). */
  dedup?: { signature: string; commitSha: string };
  /** When the current no-progress timeout window started. */
  timeoutWindowStartedAt?: string;
  /** Last observed progress in watched CI status or PR head. */
  lastProgressAt?: string;
  /** Human-readable reason for the last progress reset. */
  lastProgressReason?: string;
  /** Last watched-check status fingerprint used to detect progress. */
  lastCheckFingerprint?: string;
  /** Last observed actionable feedback, retained so restart does not invent progress. */
  lastActionableFingerprint?: string;
  /** Last observed local PR head SHA used to detect new commits. */
  lastHeadSha?: string | null;
  /** Consecutive-failure counter; resets on success. Gates consecutive fallback (MAX_INLINE_CI_FIX_ATTEMPTS). */
  consecutiveAttempts: number;
  /** Lifetime attempt counter; never resets. Gates hard ceiling (MAX_INLINE_CI_FIX_TOTAL). */
  totalAttempts: number;
  /** Count of dedup-filtered skips, surfaced in step outputs. */
  skips: number;
}
