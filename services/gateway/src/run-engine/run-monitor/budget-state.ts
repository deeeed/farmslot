// Pure budget usage migration, delivery-state restoration, and warn-once helpers.
import type { RunMonitorState } from '@farmslot/protocol';

import {
  type BudgetDeliveryState,
  initialBudgetDeliveryState,
  MAX_BUDGET_NUDGE_ATTEMPTS,
} from '../budget-delivery-state.js';
import {
  type BudgetUsageSampleState,
  emptyBudgetUsageSampleState,
} from '../budget-usage-sample.js';
import { evaluateFlowUsageBudget, formatUsageBudgetMessage } from '../flow-usage-budget.js';

/**
 * Fold a pre-increment run's baseline subtraction into its counters.
 *
 * Those runs persisted an absolute session total alongside the parent total the old
 * guard subtracted from it. Restoring the raw total would charge the parent's history
 * on the first poll after restart — the false breach this guard exists to prevent.
 */
export function migrateLegacyBudgetUsage(persisted?: {
  turns?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreation?: number;
  cacheRead?: number;
  baselineTurns?: number;
  baselineTotalTokens?: number;
  lastCumulative?: { input: number; output: number; cacheRead: number; total: number };
}): {
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreation: number;
  cacheRead: number;
  lastCumulative: { input: number; output: number; cacheRead: number; total: number };
} {
  const persistedTotal = persisted?.totalTokens ?? 0;
  const baselineTotal = persisted?.baselineTotalTokens ?? 0;
  const migratedTotal = Math.max(0, persistedTotal - baselineTotal);
  // Only a state carrying a baseline needs rewriting; anything else is already in the
  // increment form and keeps its exact component split.
  const rewriteComponents = baselineTotal > 0;
  return {
    turns: Math.max(0, (persisted?.turns ?? 0) - (persisted?.baselineTurns ?? 0)),
    totalTokens: migratedTotal,
    // A runner that recomputes its total from the component counters (claude) would
    // otherwise rebuild the parent-inclusive figure on its very next record and breach
    // immediately. The old state has no component breakdown of the baseline, so the
    // migrated total is carried on `inputTokens` and the rest zeroed: the enforced
    // quantity stays exact and only the per-component split is approximate.
    inputTokens: rewriteComponents ? migratedTotal : (persisted?.inputTokens ?? 0),
    outputTokens: rewriteComponents ? 0 : (persisted?.outputTokens ?? 0),
    cacheCreation: rewriteComponents ? 0 : (persisted?.cacheCreation ?? 0),
    cacheRead: rewriteComponents ? 0 : (persisted?.cacheRead ?? 0),
    // The counters a pre-increment run persisted WERE the session's position, so they are
    // exactly the reference its next reading must be measured against. Deriving it this
    // way needs no state version and is right for every legacy shape: a cold run, a warm
    // run mid-window, and a runner whose records never restate totals (claude ignores it).
    lastCumulative: {
      input: persisted?.inputTokens ?? 0,
      output: persisted?.outputTokens ?? 0,
      cacheRead: persisted?.cacheRead ?? 0,
      total: persistedTotal,
    },
  };
}

/**
 * The persisted delivery record, but only if it belongs to `windowStartedAt`.
 *
 * A warning is a fact about an accounting window. A replay that pins a fresh
 * baseline opens a window that has had no warning, so adopting the previous
 * window's record would either suppress the new window's warning or warn about
 * usage it never saw. A record with no window recorded predates this field and
 * is adopted, which keeps a restart across the upgrade from re-warning a pane.
 */
export function restoreBudgetDeliveryForWindow(
  persisted:
    | {
        budgetDelivery?: BudgetDeliveryState;
        budgetDeliveryWindow?: string;
        budgetWarned?: boolean;
        budgetNudgeSent?: boolean;
        budgetNudgeAttempts?: number;
        budgetFirstDeferredAt?: number;
      }
    | undefined,
  windowStartedAt: string | undefined,
): BudgetDeliveryState {
  if (
    persisted?.budgetDeliveryWindow !== undefined &&
    windowStartedAt !== undefined &&
    persisted.budgetDeliveryWindow !== windowStartedAt
  )
    return initialBudgetDeliveryState();
  return restoreBudgetDeliveryState(persisted);
}

/**
 * Rebuild the guard's delivery state from what a previous monitor persisted.
 *
 * Runs written before the state machine carried four separate flags. They map cleanly:
 * a confirmed delivery is `delivered`, a warning still owed is `breach-pending`, and a
 * warning that ran out of attempts is `abandoned`. The message itself was never
 * persisted, so an owed warning is re-derived from the next sample rather than invented.
 */
export function restoreBudgetDeliveryState(persisted?: {
  budgetDelivery?: BudgetDeliveryState;
  budgetWarned?: boolean;
  budgetNudgeSent?: boolean;
  budgetNudgeAttempts?: number;
  budgetFirstDeferredAt?: number;
}): BudgetDeliveryState {
  if (persisted?.budgetDelivery) return persisted.budgetDelivery;
  if (!persisted?.budgetWarned) return initialBudgetDeliveryState();
  const attempts = persisted.budgetNudgeAttempts ?? 0;
  const phase = persisted.budgetNudgeSent
    ? 'delivered'
    : attempts >= MAX_BUDGET_NUDGE_ATTEMPTS
      ? 'abandoned'
      : 'breach-pending';
  return {
    phase,
    // Not persisted before; the next sample re-derives it if the breach still holds.
    pendingMessage: null,
    operatorMessage: null,
    attempts,
    firstHeldAt: persisted.budgetFirstDeferredAt,
  };
}

/** Restart must keep the structured idle clock, not reset it to lastPollAt. */
export function restoreStructuredProgressAtMs(persisted: {
  lastStructuredProgressAt?: string | null;
  lastPollAt: string;
}): number {
  return new Date(persisted.lastStructuredProgressAt ?? persisted.lastPollAt).getTime();
}

/**
 * Rebuild sampler state from what a previous monitor persisted.
 *
 * Exported so the restore is testable end to end: the legacy migration below was once
 * computed here and then dropped on the floor, which no unit test of the migration alone
 * could have caught.
 */
export function restoreBudgetUsageState(
  persisted?: RunMonitorState['budgetUsage'],
): BudgetUsageSampleState {
  const legacy = migrateLegacyBudgetUsage(persisted);
  return persisted
    ? {
        path: persisted.path ?? null,
        size: persisted.size ?? 0,
        mtimeMs: persisted.mtimeMs ?? 0,
        offset: persisted.offset ?? 0,
        turns: legacy.turns,
        totalTokens: legacy.totalTokens,
        inputTokens: legacy.inputTokens,
        outputTokens: legacy.outputTokens,
        cacheCreation: legacy.cacheCreation,
        cacheRead: legacy.cacheRead,
        claudeMessageIds: persisted.claudeMessageIds,
        sampledAt: persisted.sampledAt,
        unavailableReason: persisted.unavailableReason,
        integrityFailureReason: persisted.integrityFailureReason,
        skippingOversizedRecord: persisted.skippingOversizedRecord,
        skippedOversizedRecords: persisted.skippedOversizedRecords,
        discardNextRecord: persisted.discardNextRecord,
        fileId: persisted.fileId,
        // A pin records its reference explicitly. State written before this field
        // existed has none, and `baselineCaptured` cannot tell a legacy cold run from a
        // legacy warm one — the old cold path set it too. Its persisted counters were
        // the session's position either way, so the migration derives the reference from
        // them. Inert for a runner whose records never restate totals.
        lastCumulative: persisted.lastCumulative ?? legacy.lastCumulative,
        baselineCaptured: persisted.baselineCaptured,
      }
    : emptyBudgetUsageSampleState();
}

/**
 * Pure warn-once budget decision used by the monitor and focused tests.
 * When usage exceeds the ceiling and not yet warned, returns the violation
 * message and next budgetWarned=true; otherwise no emission.
 */
export function applyBudgetWarnOnce(input: {
  turns: number | null;
  totalTokens: number | null;
  maxTurns: number | null;
  maxTotalTokens: number | null;
  budgetWarned: boolean;
  flowType?: string;
}):
  | { emit: false; budgetWarned: boolean }
  | { emit: true; budgetWarned: true; message: string; reasons: string[] } {
  if (input.budgetWarned) return { emit: false, budgetWarned: true };
  const evaluation = evaluateFlowUsageBudget(
    { turns: input.turns, totalTokens: input.totalTokens },
    { maxTurns: input.maxTurns, maxTotalTokens: input.maxTotalTokens },
  );
  if (!evaluation.exceeded) return { emit: false, budgetWarned: false };
  return {
    emit: true,
    budgetWarned: true,
    message: formatUsageBudgetMessage(input.flowType, evaluation),
    reasons: evaluation.reasons,
  };
}
