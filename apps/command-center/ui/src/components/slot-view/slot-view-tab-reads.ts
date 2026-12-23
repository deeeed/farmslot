import type { SlotView } from './slot-view.js';

/** Tabs whose content was asked for since the held contents were last dropped. */
const asked = new WeakMap<SlotView, Set<string>>();

export function slotViewTabReads(view: SlotView): Set<string> {
  const known = asked.get(view) ?? new Set<string>();
  asked.set(view, known);
  return known;
}

/** The held contents were dropped: whatever is on screen is read again. */
export function forgetSlotViewTabReads(view: SlotView): void {
  asked.delete(view);
}
