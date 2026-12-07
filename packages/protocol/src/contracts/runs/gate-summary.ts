import type { WorkerSignalChecklistEvent } from '../../transport/signal.js';
import type { SubtaskSource } from '../task.js';

import type { FlowType } from './flows.js';

export interface GatePolicy {
  owner: 'human' | 'agent';
  dispatchMode?: 'interactive' | 'autonomous' | 'validation';
  publishAuthority: 'human' | 'agent';
  reason: string;
}

/**
 * Canonical {@link GateSummary.kind} values — one per gate surface. Use these
 * instead of bare string literals. The `kind` field stays widenable (`| string`)
 * so a new flow can introduce its own without a protocol change.
 */
export const GATE_SUMMARY_KINDS = {
  publication: 'publication',
  bugfix: 'bugfix',
  demo: 'demo',
  review: 'review',
  ci: 'ci',
} as const;

export type GateSummaryKind = (typeof GATE_SUMMARY_KINDS)[keyof typeof GATE_SUMMARY_KINDS];

/**
 * Consolidated, flow-agnostic "what happened to reach this gate" snapshot.
 *
 * One model reused across every gate/retrospective surface (publication gate,
 * retrospective, family observability). Outcome-first: the worker phase and the
 * review outcomes are the headline; token cost is a supporting section.
 *
 * Built by `buildGateSummary` in the gateway by *projecting* already-captured
 * state (ReviewStatus, RunMetrics, family runs) — it
 * does not re-derive review state or re-read artifacts.
 */
export interface GateSummary {
  /** Which gate surface produced this. Generic so new flows can extend it. */
  kind: GateSummaryKind | (string & {});
  flowType?: FlowType;
  /** Who owns/authorizes the gate and why (reused from the gate policy). */
  gatePolicy?: GatePolicy;
  /** One-line human narrative, e.g. "Worker done in 55 turns; review skipped (lightweight dev); 0 reviews triggered re-work." */
  headline?: string;
  worker: {
    model: string | null;
    turns: number | null;
    outcome?: 'success' | 'failure' | 'partial' | 'cancelled' | 'unjudged';
  };
  review: ReviewSummary;
  tokens: GateTokenSummary;
  /**
   * Per-step checklist timing derived from the worker's persisted
   * `checklistTiming` (SIGNAL.json). Optional — absent when the run predates
   * timing persistence or the worker never marked steps. `perStepMs` holds the
   * duration of each step (delta between consecutive `checkedAt` timestamps).
   */
  checklist?: {
    events: WorkerSignalChecklistEvent[];
    perStepMs: Array<{ stepNumber: number; label: string; durationMs: number }>;
    /**
     * Per-child-unit step timing (ADR-060), derived by the same
     * `deriveChecklistStepDurations` as the parent rows. Absent when the run
     * registered no child unit or none of them marked a step.
     */
    subtasks?: Array<{
      id: string;
      parent: { checklist: string; stepNumber: number };
      /** Where the child's markdown came from, so a reader sees the skill/template, not only the id. */
      source?: SubtaskSource;
      perStepMs: Array<{ stepNumber: number; label: string; durationMs: number }>;
    }>;
  };
  /** Flow-specific extras (e.g. CI-watch counts for a `ci` gate). */
  custom?: Record<string, unknown>;
  capturedAt?: string;
}

/** Review outcomes for a gate, projected from review + reviews. */
export interface ReviewSummary {
  /** Pipeline review was skipped and no code review completed. Nonblocking disclosure. */
  noCodeReview?: boolean;
  review?: {
    status: 'skipped' | 'done' | 'failed' | 'pending';
    /** Descriptive reason when skipped/failed, e.g. "disabled-lightweight-dev-flow". */
    reason?: string;
    verdict?: string;
    feedbackSent: boolean;
    unresolvedCount: number;
    triggeredReWork: boolean;
    artifactPaths?: string[];
  };
  /** Projected from ReviewStatus — outcome-first, no raw artifacts. */
  reviews: Array<{
    id: string;
    source?: 'dispatch' | 'human-gate' | 'pipeline';
    runner?: string | null;
    model?: string | null;
    loopNumber: number;
    verdict: 'pending' | 'pass' | 'issues' | 'failed' | 'cancelled' | 'skipped';
    unresolvedCount: number;
    feedbackSent: boolean;
    /** `feedbackSent` followed by another attempt/loop — i.e. the review caused re-work. */
    triggeredReWork: boolean;
    attempts: number;
    stale?: boolean;
    /** The gateway accepted a worker fix without a reviewer; not a passing review. */
    acceptedWithoutReview?: boolean;
    startedAt?: string;
    completedAt?: string;
  }>;
  /** Reviews required by the gate's ReviewPolicy, if any. */
  requiredReviews?: number;
  passingReviews: number;
  totalUnresolved: number;
  didAnyReviewTriggerReWork: boolean;
  summaryText?: string;
}

export interface GateCostSummary {
  /** Null/absent means incomplete pricing, never free work. */
  costUsd?: number | null;
  costReason?: string;
}

export interface GateReviewTokenSummary extends GateCostSummary {
  id: string;
  model: string | null;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
  total: number;
  roundNumber?: number;
  costScope?: 'session-total' | 'shared-session' | 'unavailable';
}

/** Token cost of reaching a gate, including chained family fix-loops. */
export interface GateTokenSummary {
  mainWorker: GateCostSummary & {
    model: string | null;
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    total: number;
    turns: number;
  };
  /**
   * Per reviewer conversation, deduplicated across result and retained context receipts. The
   * input/output/cache split is present when the review's usage record carried
   * it; older entries may only have `total`.
   */
  reviews: GateReviewTokenSummary[];
  /** Attempt-level history. Shared session totals are explicitly not a round charge. */
  reviewRounds?: GateReviewTokenSummary[];
  /**
   * Token totals grouped by model across worker + reviews + family fix-loops.
   * The single scannable "what did each model cost us, in tokens" rollup. `input`
   * etc. sum only the entries that carried a split; `total` always covers every
   * entry for that model.
   */
  byModel: Array<
    GateCostSummary & {
      model: string | null;
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      total: number;
      turns: number;
    }
  >;
  /**
   * Work attributable to review-triggered re-work — family fix-loops plus human
   * nudges. Tokens/turns only; dollar cost is intentionally deferred (pricing is
   * unreliable across enterprise/subscription accounts).
   */
  reWork?: {
    tokens: number;
    loops: number;
    turns?: number;
    nudgeCount?: number;
  };
  /** pr-complete / update-branch fix loops in the same family that ran after this gate's run. */
  familyChainedLoops?: Array<
    GateCostSummary & {
      runId: string;
      flowType: FlowType;
      role: 'fix-loop' | 'review';
      model: string | null;
      tokens: {
        input: number;
        output: number;
        total: number;
        cacheRead: number;
        cacheCreation: number;
      };
      perTurnSessionPath?: string;
      createdAt: string;
    }
  >;
  /** mainWorker + reviews + all familyChainedLoops. */
  familyTotalTokens: number;
  familyCostUsd?: number | null;
  familyCostReason?: string;
  perTurnDetailsAvailable: boolean;
  /** All runner-session JSONL paths backing this summary, for per-turn drill-down. */
  runnerSessionPaths?: string[];
}
