import type { PendingDecision } from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';

function slotMachine(slotId: string): string {
  return slotId.split('-')[0] ?? '';
}

/**
 * Decisions the Inbox shows under the global project/machine filters. Gates without a slot always
 * stay visible. The ✦ badge and the `Needs you` pill count through this same scope.
 */
export function filterDecisionsForGlobalFilters<T extends Pick<PendingDecision, 'slotId'>>(
  decisions: readonly T[],
  filters: GlobalFilters,
  slotProjects: ReadonlyMap<string, string>,
): T[] {
  return decisions.filter((decision) => {
    if (!decision.slotId) return true;
    if (filters.projects.length > 0) {
      const project = slotProjects.get(decision.slotId);
      if (project && !filters.projects.includes(project)) return false;
    }
    return filters.machines.length === 0 || filters.machines.includes(slotMachine(decision.slotId));
  });
}
