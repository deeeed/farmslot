import type { SlotStatus } from '@farmslot/protocol';

import {
  automaticSlotLoadBlocker,
  compareDispatchPriority,
  compareSlotLoads,
  compareSlotModelAvailability,
  type SlotSelectionOptions,
  slotSelectionOptionsFor,
  validateSlotForDispatch,
} from './slot-scoring.js';

function affinityIdentityMatches(slot: SlotStatus, selected: SlotSelectionOptions): boolean {
  if (selected.lane === 'comparison') {
    return (
      slot.currentFamilyId === selected.familyId &&
      slot.currentLane === selected.lane &&
      (slot.currentVariant ?? null) === (selected.variant ?? null)
    );
  }
  const sameFamily =
    !selected.familyId || !slot.currentFamilyId || slot.currentFamilyId === selected.familyId;
  const sameLane = !selected.lane || !slot.currentLane || slot.currentLane === selected.lane;
  const sameVariant =
    !selected.variant || !slot.currentVariant || slot.currentVariant === selected.variant;
  return sameFamily && sameLane && sameVariant;
}

function matchesAffinitySlot(
  slot: SlotStatus,
  slots: SlotStatus[],
  project: string,
  ticketOrPr: string,
  options?: SlotSelectionOptions,
): boolean {
  const selected = slotSelectionOptionsFor(slot, options);
  if (!selected || automaticSlotLoadBlocker(slot, selected)) return false;
  if (
    selected.pressureRejectedMachines?.has(slot.machine) ||
    validateSlotForDispatch(slot, slots, selected)
  ) {
    return false;
  }
  const plan = options?.plans?.get(slot.slot);
  const ticket = plan && 'params' in plan ? plan.params.ticketOrPr : ticketOrPr;
  const ticketSlug = ticket.replace(/[#/]/g, '-').toLowerCase();
  const prMatch = ticket.match(/#(\d+)$/);
  const prNumber = prMatch ? parseInt(prMatch[1], 10) : null;
  const allow = selected.allowedSlots?.length ? new Set(selected.allowedSlots) : null;
  if (
    slot.project !== project ||
    slot.missingFromPool ||
    Boolean(slot.manualReservation) ||
    (allow && !allow.has(slot.slot)) ||
    slot.lifecycle !== 'held' ||
    slot.agent === 'working'
  ) {
    return false;
  }
  if (!affinityIdentityMatches(slot, selected)) return false;
  return slot.branch.includes(ticketSlug) || (prNumber != null && slot.prHealth?.pr === prNumber);
}

/** A held affinity slot is reused unless a free slot outranks it or it fails dispatch checks. */
export function affinitySlotReusable(
  affinity: SlotStatus,
  freeSlots: readonly SlotStatus[],
  slots: SlotStatus[],
  options: SlotSelectionOptions,
): boolean {
  return (
    !freeSlots.some(
      (slot) =>
        (compareSlotModelAvailability(slot, affinity, options) ||
          compareDispatchPriority(slot, affinity) ||
          compareSlotLoads(slot, affinity, options)) < 0,
    ) && !validateSlotForDispatch(affinity, slots, slotSelectionOptionsFor(affinity, options))
  );
}

/** Prefer a held, non-working slot already on this PR's branch. */
export function findAffinitySlot(
  slots: SlotStatus[],
  project: string,
  ticketOrPr: string,
  options?: SlotSelectionOptions,
): SlotStatus | null {
  return (
    slots
      .filter((s) => matchesAffinitySlot(s, slots, project, ticketOrPr, options))
      .sort(
        (a, b) =>
          compareSlotModelAvailability(a, b, options) ||
          compareDispatchPriority(a, b) ||
          compareSlotLoads(a, b, options),
      )[0] ?? null
  );
}

/**
 * Busy slots whose live branch should be refreshed before branch-affinity matching.
 *
 * Keep this wider than nudge capability: non-tmux runners still surface as Fresh-only
 * branch-affinity rows, so stale cached branch state would otherwise hide valid reuse options.
 */
export function selectBranchAffinityRefreshSlots(slots: SlotStatus[]): SlotStatus[] {
  return slots.filter(
    (s) =>
      s.agent === 'working' &&
      s.lifecycle !== 'manual' &&
      s.lifecycle !== 'disabled' &&
      s.lifecycle !== 'held',
  );
}
