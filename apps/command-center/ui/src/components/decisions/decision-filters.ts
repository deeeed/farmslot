import type { PendingDecision, SlotStatus } from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';

/**
 * Decisions the Inbox shows under the global project/machine filters, using each gate's observed
 * slot (machine names may contain hyphens, so the slot id is never parsed). Gates without a slot,
 * or on a slot the fleet has not reported, stay visible. The ✦ badge and `Needs you` count
 * through this same scope.
 */
export function filterDecisionsForGlobalFilters<T extends Pick<PendingDecision, 'slotId'>>(
  decisions: readonly T[],
  filters: GlobalFilters,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'project'>[],
): T[] {
  if (filters.projects.length === 0 && filters.machines.length === 0) return [...decisions];
  const bySlot = new Map(slots.map((slot) => [slot.slot, slot]));
  return decisions.filter((decision) => {
    const slot = decision.slotId ? bySlot.get(decision.slotId) : undefined;
    if (!slot) return true;
    if (filters.projects.length > 0 && !filters.projects.includes(slot.project)) return false;
    return filters.machines.length === 0 || filters.machines.includes(slot.machine);
  });
}
