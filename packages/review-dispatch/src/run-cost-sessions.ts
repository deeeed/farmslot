import type { Run, RunnerSessionUsage } from '@farmslot/protocol';

import { costSessions, priorRunSessions, runCostReceipts, sharedAcrossRuns } from './run-cost.js';
import { type CostPhaseName, reconcileRunCostInputs } from './run-live-cost.js';
import { resolveWarmReviewCostReceipts } from './warm-review-cost.js';

export type { CostPhaseName };

/** One deduplicated conversation behind a run's cost, as the run-detail cost view counts it. */
export interface RunCostSession {
  receipt: RunnerSessionUsage;
  /** Cost phases observed on this conversation, as the run-detail view groups them. */
  phases: readonly CostPhaseName[];
  /** Lifetime usage owned by an earlier run (warm handoff, retained reviewer). */
  shared: boolean;
}

/**
 * The exact session set behind `runCostSummaryForRun`: warm-review resolution, live
 * reconciliation and session-key dedup. Summing `recordedSessionCost` over non-shared sessions
 * reproduces the run-detail subtotal, so a rollup over runs never counts a conversation twice.
 */
export function runCostSessions(run: Run): RunCostSession[] {
  const priorSessions = priorRunSessions(run);
  const resolved = resolveWarmReviewCostReceipts(run, runCostReceipts(run), priorSessions);
  const reconciled = reconcileRunCostInputs(resolved.rows, run.liveSessionUsage);
  const rows = reconciled.receiptRows;
  return [...costSessions(rows).values()].map((session) => ({
    receipt: session.receipt,
    phases: [...session.phases],
    shared: sharedAcrossRuns(session.receipt, priorSessions),
  }));
}
