// methods/decisions.ts — decision.list, decision.resolve
// Unified: merges file-based decisions + run decisions into one list.

import {
  type DecisionListParams,
  type DecisionListResult,
  decisionListSummaryItem,
  type DecisionResolveParams,
  type PendingDecision,
  type Run,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { refreshRetrospectiveFeedback } from '../intelligence/feedback-candidates.js';
import { loadPendingDecisions, resolveFileDecision } from '../observability/fleet-monitor.js';
import { attachReviewRoundBudget } from '../review/review-round-budget.js';
import { buildRetrospectivePayload } from '../run-completion/orchestrator.js';
import { pendingDecisionForRun } from '../run-engine/decision-projection.js';
import { inspectedRun } from '../run-engine/gate-inspection.js';
import { enrichDecisionsWithGateSummary } from '../run-engine/gate-summary.js';
import { completedDecisionExpiresAt, isInboxDecision } from '../runs/decision-inbox.js';
import { listRuns } from '../runs/store.js';

import { runResolveDecision } from './run.js';

/** Active runs + recently completed runs that still have unresolved decisions (48h window). */
function getRunsWithDecisions(): Run[] {
  const { runs: activeRuns } = listRuns({ active: true });
  const recentDoneRuns = listRuns({}).runs.filter((run) => {
    const expiresAt = completedDecisionExpiresAt(run);
    return expiresAt !== undefined && Date.now() < expiresAt;
  });
  return [...activeRuns, ...recentDoneRuns];
}

export async function decisionList(params?: DecisionListParams): Promise<DecisionListResult> {
  if (params?.view !== undefined && params.view !== 'full' && params.view !== 'summary') {
    throw new GatewayMethodError('INVALID_PARAMS', 'view must be "full" or "summary"');
  }
  const summaryView = params?.view === 'summary';
  // File-based decisions (legacy)
  const fileDecisions = await loadPendingDecisions();

  // Run decisions (from run-engine)
  const runs = getRunsWithDecisions();

  const runDecisions: PendingDecision[] = [];
  for (const run of runs) {
    // Lazy gate-summary backfill so historical gate/retrospective decisions
    // carry the consolidated narrative without a migration.
    const enrichedRun = enrichDecisionsWithGateSummary(
      await attachReviewRoundBudget(inspectedRun(run)),
    );
    for (const d of enrichedRun.decisions) {
      if (!isInboxDecision(run, d)) continue;
      let payload =
        d.type === 'retrospective' && !d.payload
          ? await buildRetrospectivePayload(enrichedRun, null)
          : d.payload;
      // Stored retrospectives froze their feedback consumption state; a rule
      // landed since must show as consumed.
      if (payload?.kind === 'retrospective')
        payload = await refreshRetrospectiveFeedback(payload, enrichedRun);
      runDecisions.push(pendingDecisionForRun(run, d, payload));
    }
  }

  const decisions = [...fileDecisions, ...runDecisions];
  return {
    decisions: summaryView ? decisions.map(decisionListSummaryItem) : decisions,
  };
}

export async function decisionResolve(
  params: DecisionResolveParams,
  emit: (event: string, payload: unknown) => void = () => {},
): Promise<{ resolved: boolean }> {
  // Try run decisions
  const runs = getRunsWithDecisions();
  for (const run of runs) {
    const decision = run.decisions.find((d) => d.id === params.decisionId && !d.resolvedAt);
    if (decision) {
      // Thread the caller's emit through so RUN_DECISION_RESOLVED + RUN_UPDATED
      // events fire alongside the DECISION_RESOLVED that server.ts broadcasts;
      // otherwise family-observability + slot-card subscribers that gate on
      // run-scoped events miss the resolve when arrival was via the legacy
      // `decision.resolve` path.
      await runResolveDecision(
        {
          runId: run.id,
          decisionId: params.decisionId,
          actionId: params.actionId,
        },
        emit,
      );
      return { resolved: true };
    }
  }

  // Fall back to file-based decisions (legacy)
  await resolveFileDecision(params.decisionId, params.actionId);
  return { resolved: true };
}
