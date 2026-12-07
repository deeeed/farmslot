import { isDeepStrictEqual } from 'node:util';

import type { Run, RunDecision } from '@farmslot/protocol';

import { noteCostReadyIndex } from '../cost-accounting-revision.js';

/** Match exact occurrences first: older package-refresh rows can share an id and timestamp. */
export function retainDecisionHistory(run: Run, decisions: RunDecision[]): RunDecision[] {
  if (decisions === run.decisions) return [];
  const remaining = new Map<string, RunDecision[]>();
  let readyIndex = -1;
  for (const [index, decision] of decisions.entries()) {
    if (decision.payload?.kind === 'ready') readyIndex = index;
    const entries = remaining.get(decision.id) ?? [];
    entries.push(decision);
    remaining.set(decision.id, entries);
  }
  noteCostReadyIndex(decisions, readyIndex);
  const unmatched = run.decisions.filter((decision) => {
    const entries = remaining.get(decision.id);
    const index = entries?.findIndex((entry) => isDeepStrictEqual(entry, decision)) ?? -1;
    if (index < 0) return true;
    entries!.splice(index, 1);
    return false;
  });
  // Updating a row keeps it; reopening a resolved row retires the previous occurrence.
  const retired = unmatched.filter((decision) => {
    const entries = remaining.get(decision.id);
    const index =
      entries?.findIndex(
        (entry) =>
          entry.createdAt === decision.createdAt && (!decision.resolvedAt || entry.resolvedAt),
      ) ?? -1;
    if (index < 0) return true;
    entries!.splice(index, 1);
    return false;
  });
  return retired;
}
