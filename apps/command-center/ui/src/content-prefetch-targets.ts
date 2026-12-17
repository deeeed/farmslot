import {
  HUMAN_GATE_DECISION_TYPE,
  openHumanGateDecision,
  type PendingDecision,
  type RunListRow,
} from '@farmslot/protocol';
import type { ContentPrefetchTarget } from '@farmslot/protocol/client-cache';

function decisionRunId(decision: Pick<PendingDecision, 'context' | 'runMeta'>): string | undefined {
  const fromContext = decision.context?.runId;
  return decision.runMeta?.runId ?? (typeof fromContext === 'string' ? fromContext : undefined);
}

/** Prefetch rule 1's inputs: pending gates, then active runs, each with its last update. */
export function contentPrefetchTargets(
  decisions: readonly Pick<
    PendingDecision,
    'type' | 'payload' | 'context' | 'runMeta' | 'createdAt'
  >[],
  activeRuns: readonly Pick<RunListRow, 'id' | 'updatedAt' | 'decisions'>[],
): ContentPrefetchTarget[] {
  const runs = new Map(activeRuns.map((run) => [run.id, run]));
  const targets = new Map<string, ContentPrefetchTarget>();
  for (const decision of decisions) {
    const runId = decisionRunId(decision);
    if (!runId || decision.type !== HUMAN_GATE_DECISION_TYPE || decision.payload?.kind !== 'ready')
      continue;
    targets.set(runId, {
      runId,
      gate: true,
      updatedAt: runs.get(runId)?.updatedAt ?? decision.createdAt,
    });
  }
  for (const run of runs.values())
    if (!targets.has(run.id))
      targets.set(run.id, {
        runId: run.id,
        gate: openHumanGateDecision(run)?.payload?.kind === 'ready',
        updatedAt: run.updatedAt,
      });
  return [...targets.values()];
}
