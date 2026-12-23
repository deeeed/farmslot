import type { SlotView } from './slot-view.js';

/** The draft is saved or gone: nothing about it holds back the next one of the same file. */
export function settleSlotViewDraft(view: SlotView, identity: string): void {
  view._autosaveWaiting.delete(identity);
  view._saveConflicts = new Map([...view._saveConflicts].filter(([draft]) => draft !== identity));
  view._saveRefused = new Set([...view._saveRefused].filter((draft) => draft !== identity));
}
