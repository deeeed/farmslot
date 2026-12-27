import {
  evalRunSearchTerms,
  type PendingDecision,
  resolveRunSlotId,
  runLinkedTicketRefs,
  type RunListRow,
} from '@farmslot/protocol';

import { presentDecision } from './decision-presentation';

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase();
}

function matchesAny(needle: string, fields: ReadonlyArray<string | null | undefined>): boolean {
  for (const field of fields) {
    if (field && field.toLowerCase().includes(needle)) return true;
  }
  return false;
}

/**
 * Case-insensitive client-side filter for run rows across title, ticket/PR, branch,
 * slot, project, flow type, tags, run/family IDs, and an eval run's source and arm.
 */
export function filterRunsByQuery<T extends RunListRow>(runs: readonly T[], query: string): T[] {
  const needle = normalizeQuery(query);
  if (!needle) return [...runs];
  return runs.filter((run) =>
    matchesAny(needle, [
      run.id,
      run.ticketOrPr,
      run.summary,
      run.branch,
      run.slotId,
      run.project,
      run.flowType,
      run.familyId,
      ...(run.tags ?? []),
      // With these it finds at least what the shared run search finds for the same link.
      resolveRunSlotId(run),
      ...runLinkedTicketRefs(run),
      run.metrics.disposition?.replace(/_/g, ' '),
      ...evalRunSearchTerms(run),
    ]),
  );
}

/**
 * Case-insensitive client-side filter for pending decisions across title, summary,
 * description, ticket/PR, slot, project, kind, run ID, and decision ID.
 */
export function filterDecisionsByQuery(
  decisions: readonly PendingDecision[],
  query: string,
): PendingDecision[] {
  const needle = normalizeQuery(query);
  if (!needle) return [...decisions];
  return decisions.filter((decision) => {
    const presentation = presentDecision(decision);
    return matchesAny(needle, [
      decision.id,
      decision.title,
      decision.description,
      decision.slotId,
      decision.type,
      presentation.ticketOrPr,
      presentation.summary,
      presentation.project,
      presentation.slotId,
      presentation.kindLabel,
      presentation.runId,
    ]);
  });
}
