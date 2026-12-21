import type { WorkerSignalChecklistTiming, WorkerSignalStatus } from '../../transport/signal.js';
import type { RunnerSessionArchiveRef } from '../agents.js';
import type { SubtaskSource } from '../task.js';

import type { FlowType } from './flows.js';
import type { WorkerTerminalDisposition, WorkerTerminalEvidence } from './status.js';

export type LiveSessionUsageCostSource = 'reported' | 'estimated' | 'local-free' | 'unavailable';

/**
 * Standardized, runner-agnostic provisional usage snapshot for an active agent session.
 * Every runner harness adapts its own live counters into this single shape.
 * Provisional entries always carry `final: false` and are atomically superseded when
 * the end-of-session `RunnerSessionUsage` receipt lands.
 */
export interface LiveSessionUsage {
  /** Stable canonical key for this session within the run. */
  sessionKey: string;
  /** Runner identifier metadata (never branched on in gateway ingest or UI). */
  runner: string;
  /** Runner-native conversation/session ID when known. */
  runnerSessionId?: string | null;
  /** Native worker session ID when known (enables reconciliation before runnerSessionId binds). */
  nativeSessionId?: string | null;
  /** Pipeline role/phase of this session (e.g. 'primary', 'dev', 'review', 'review-fix', 'ci-fix'). */
  role?: string;
  /** Associated agent context ID when known. */
  contextId?: string;
  /** Active model reported by the runner, when known. */
  model?: string | null;
  /** Always `false` — distinguishes provisional live usage from finalized receipts. */
  final: false;
  /**
   * Explicit availability flag. When `false`, the runner/mode cannot report live running totals;
   * consumers must surface an explicit unavailable state instead of a misleading `$0`.
   */
  available: boolean;
  /** Human-readable explanation when `available` is `false` or pricing is unavailable. */
  unavailableReason?: string;
  /** Cumulative input tokens observed so far (null when unavailable). */
  inputTokens?: number | null;
  /** Cumulative output tokens observed so far (null when unavailable). */
  outputTokens?: number | null;
  /** Cumulative cache-read tokens observed so far (null when unavailable). */
  cacheReadTokens?: number | null;
  /** Cumulative cache-write / cache-creation tokens observed so far (null when unavailable). */
  cacheWriteTokens?: number | null;
  /** Cumulative reasoning tokens observed so far (null when unavailable). */
  reasoningTokens?: number | null;
  /** Cumulative total tokens observed so far (null when unavailable). */
  totalTokens?: number | null;
  /** Usage-bearing turns observed so far. */
  turns?: number | null;
  /** Cumulative provisional USD cost, or `null` when unpriced or `available === false`. */
  costUsd: number | null;
  /** Provenance of `costUsd`. */
  costSource?: LiveSessionUsageCostSource;
  /** ISO timestamp when this provisional reading was observed. */
  observedAt: string;
}

/** Per-model token and USD cost breakdown reported for a session or turn. */
export interface SessionModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreation?: number;
  cacheRead?: number;
  reasoningOutputTokens?: number;
  totalTokens: number;
  modelCalls?: number;
  costUsd?: number | null;
  providerReportedCostUsd?: number;
}

export interface RunnerSessionUsage {
  /** Lifetime usage could include work before a retained handoff to this run. */
  includesPriorRunLifetime?: true;
  /** Pipeline receipt metadata; optional only for older records. */
  model?: string | null;
  effort?: string | null;
  role?: string;
  roles?: string[];
  flowType?: FlowType | null;
  runId?: string | null;
  identityKind?: 'conversation' | 'request';
  kind?: 'agent' | 'helper';
  /** Correlates a helper's reservation with a subsequently returned native conversation. */
  requestId?: string;
  contextIds?: string[];
  slotId?: string | null;
  /** Exact source retained when the owning context is replayed or replaced. */
  nativeSession?: Pick<
    import('../agents.js').NativeWorkerSessionBinding,
    'sessionId' | 'ownerPrincipalId' | 'executionNodeId' | 'stateDirectory'
  >;
  /** Recorded task lease IDs. Older receipts can include observed, unmeasured leases. */
  usageLeaseIds?: string[];
  /** The native transcript measurement verified every ID in usageLeaseIds. */
  usageLeaseIdsVerified?: true;
  /** Observed native task leases still awaiting a verified measurement. */
  pendingUsageLeaseIds?: string[];
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
  costStatus?: 'estimated' | 'unpriced';
  costReason?: string;
  captureGaps?: string[];
  /** Turns interrupted before their usage was reported: `costUsd` leaves them out. */
  unmeteredTurns?: number;
  outcome?: 'completed' | 'failed';
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  runner?: string | null;
  actualModel?: string | null;
  turns?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheCreation?: number | null;
  cacheRead?: number | null;
  reasoningOutputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  /** Provider-reported subtotal, including when the complete cost is unknown. */
  providerReportedCostUsd?: number;
  /** Per-model token and USD cost breakdown, when reported by the runner. */
  modelUsage?: Record<string, SessionModelUsage>;
  /** Pricing rule used by the gateway for a measured remote tmux Pi transcript. */
  pricingScope?: 'remote-tmux-pi';
  measuredAt: string;
  source: 'runner-transcript' | 'provider-response' | 'unavailable';
  /** Transcript total at measurement time, or usage first observed within the owning run. */
  scope?: 'session-total' | 'run-delta';
  error?: string;
  /** Tool calls from the same transcript, split at the checklist marks. Absent for older receipts. */
  toolUsage?: SessionToolUsage;
  /** Why tool calls could not be counted while the token totals could. */
  toolUsageError?: string;
}

/** One stretch of a session between checklist marks. */
export interface SessionToolUsageSegment {
  /** `before-first-mark` ends at the first mark, `step` at a later mark, `after-last-mark` at the end. */
  segment: 'before-first-mark' | 'step' | 'after-last-mark';
  /** The step whose mark closes the segment. Absent after the last mark. */
  stepNumber?: number;
  title?: string;
  /** The checklist mark that closes the segment; the same in every session of the run. */
  markedAt?: string;
  /** This session's part of the segment: from its first activity, to its end. */
  startedAt: string;
  endedAt: string;
  wallMs: number;
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  /** Null when the runner records no timed token usage. */
  totalTokens: number | null;
  /** Compactions in this segment; null when the runner records no compaction events. */
  compactions?: number | null;
  /** USD of this segment's tokens; null when any of them has no recorded or listed price. */
  costUsd?: number | null;
}

/** Tool calls of one agent session (or the sum of a run's sessions). */
export interface SessionToolUsage {
  /** Calls are attributed to the segment in which the model issued them. */
  attribution: 'issuedAt';
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  /** Null when the session has no checklist marks. */
  toolCallsBeforeFirstMark: number | null;
  /** Calls whose transcript records no time; counted in totals, not in any segment. */
  untimedToolCalls: number;
  steps: SessionToolUsageSegment[];
  /** Why `steps` is empty: no checklist marks, or a transcript that records no call times. */
  stepsUnavailable?: string;
  /** Context compactions the runner recorded; null when its transcript records none at all. */
  compactions?: number | null;
  /** Why `compactions` is null. */
  compactionsUnavailable?: string;
}

/**
 * One child checklist unit's cost roll-up (ADR-060). Persisted on
 * {@link RunMetrics} so a pruned task directory still carries the child's step
 * count and duration. `status` is the child signal's own status — never the
 * gateway's `stale` projection, which is a live read, not a recorded fact.
 */
export interface RunSubtaskMetrics {
  id: string;
  /** Parent checklist basename and 1-based step the unit hangs off. */
  parent: { checklist: string; stepNumber: number };
  source: SubtaskSource;
  /** Child signal status at capture time (`running`, `blocked`, `complete`, …). */
  status: WorkerSignalStatus | null;
  /** First to last child mark; null when the child never marked a step. */
  durationMs: number | null;
  completedSteps: number;
  totalSteps: number;
  checklistTiming?: WorkerSignalChecklistTiming;
}

export interface RunMetrics {
  durationMs?: number;
  nudgeCount: number;
  /** ADR-032 Phase 1: tmux nudges that timed out waiting for runner busy-clear. */
  nudgeTimeoutCount?: number;
  model: string | null;
  runner: string | null;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  /**
   * Recycle snapshot of the primary runner transcript. Pointer only; the bytes
   * live under `.runs/session-archives/`. Not eval evidence and not a farmrun payload.
   */
  runnerSessionArchive?: RunnerSessionArchiveRef;
  /** One ref per worker session, in capture order (ADR-039 Amendment 10). */
  runnerSessionArchives?: RunnerSessionArchiveRef[];
  /**
   * Operator-local provider subscription label that actually funded this run
   * (after any in-place failover). Label only — never an email, token, or home path.
   */
  providerAccountLabel?: string | null;
  outcome?: 'success' | 'failure' | 'partial' | 'cancelled' | 'unjudged';
  disposition?: WorkerTerminalDisposition;
  terminalEvidence?: WorkerTerminalEvidence;
  /** Per-step checklist timing from the worker's SIGNAL.json, persisted at finalize so it survives task-dir pruning. */
  checklistTiming?: WorkerSignalChecklistTiming;
  /**
   * One entry per registered child checklist unit (ADR-060), read from
   * `subtasks/index.json` plus each child signal at monitor completion so child
   * durations survive task-dir pruning the way `checklistTiming` does.
   */
  subtasks?: RunSubtaskMetrics[];
  costEstimate?: number;
  // Session-truth fields populated from the worker's transcript via session-usage.sh.
  // Help diagnose cost anomalies (e.g. dispatched sonnet but fast-mode forced opus).
  sessionTurns?: number;
  /** Worker tool calls, all sessions; see `sessionUsage[].toolUsage` for the per-step split. */
  sessionToolCalls?: number;
  sessionToolCallsBeforeFirstMark?: number;
  /** Native usage capture failure, retained rather than displayed as observed zero. */
  sessionUsageError?: string;
  sessionInputTokens?: number;
  sessionOutputTokens?: number;
  sessionCacheCreation?: number;
  sessionCacheRead?: number;
  sessionTotalTokens?: number;
  /** Provider charges from an archive-only historical projection. Not an attempt cost. */
  retainedArchiveProviderReportedCostUsd?: number;
  /** Whether the session fields are raw transcript totals or a retained-review generation delta. */
  sessionUsageScope?: 'session-total' | 'review-generation-delta' | 'review-chain-total';
  /** Raw retained transcript total used as the next review generation's subtraction baseline. */
  reviewChainUsageTotal?: RunnerSessionUsage;
  actualModel?: string;
}
