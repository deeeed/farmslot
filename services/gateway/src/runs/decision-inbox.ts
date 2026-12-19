import {
  decisionNeedsOperator,
  isTerminalRunStatus,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

export interface RunDecisionInboxRecord {
  status?: Run['status'];
  completedAt?: Run['completedAt'];
  archivedAt?: Run['archivedAt'];
  decisions?: readonly (Pick<RunDecision, 'id' | 'resolvedAt'> &
    Partial<Pick<RunDecision, 'type'>> & { payload?: unknown })[];
}

/** Human gates and review posting share one live-gate slot per run. */
export function isGateDecision(decision: Partial<Pick<RunDecision, 'type'>>): boolean {
  return decision.type === 'engine_human_gate' || decision.type === 'engine_review_posting';
}

/**
 * An open decision the inbox lists. A gate left open on a finished run is not one:
 * `assertGateDecisionConsumable` refuses every action on it, so listing it would
 * show a decision nobody can resolve. Nor is a queued slot wait, which needs no decision.
 */
export function isInboxDecision(
  run: Pick<RunDecisionInboxRecord, 'status'>,
  decision: Pick<RunDecision, 'resolvedAt'> &
    Partial<Pick<RunDecision, 'type'>> & { payload?: unknown },
): boolean {
  return (
    decisionNeedsOperator(decision) &&
    !(run.status !== undefined && isTerminalRunStatus(run.status) && isGateDecision(decision))
  );
}

/** The inbox reader and its deadline notification share the existing 48-hour window. */
export function completedDecisionExpiresAt(run: RunDecisionInboxRecord): number | undefined {
  if (
    run.status !== 'done' ||
    run.archivedAt ||
    !run.completedAt ||
    !run.decisions?.some((decision) => isInboxDecision(run, decision))
  )
    return undefined;
  const completedAt = Date.parse(run.completedAt);
  return Number.isFinite(completedAt) ? completedAt + 48 * 60 * 60 * 1000 : undefined;
}
