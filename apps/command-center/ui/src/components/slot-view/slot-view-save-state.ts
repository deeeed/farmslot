import type { SlotView } from './slot-view.js';
import { slotViewDraftIdentity } from './slot-view-edit-effects.js';

/** The file a worker changed after the user's save, while the view still shows its draft. */
export function slotViewFileChangedPath(view: SlotView): string {
  const notice = view._fileChangedNotice;
  const identity: unknown = notice ? JSON.parse(notice) : undefined;
  const path: unknown = Array.isArray(identity) ? identity[3] : undefined;
  return typeof path === 'string' && slotViewDraftIdentity(view, path) === notice ? path : '';
}

/** The proof reads this from `file-save-state`'s `data-state`. */
export function slotViewSaveState(
  view: SlotView,
  path: string,
): 'saved' | 'saving' | 'draft' | 'conflict' | 'refused' {
  if (slotViewSaveFeedback(view, path) === 'saving') return 'saving';
  if (slotViewSaveConflict(view, path)) return 'conflict';
  if (view._saveRefused.has(slotViewDraftIdentity(view, path) ?? '')) return 'refused';
  return view._fileDrafts.has(path) ? 'draft' : 'saved';
}

/** What the last save of this file came to, while the operator is told. */
export function slotViewSaveFeedback(view: SlotView, path: string): SlotView['_saveFeedback'] {
  return view._saveFeedbackFor === slotViewDraftIdentity(view, path) ? view._saveFeedback : '';
}

/** Both versions of a file whose save was refused, until the operator keeps one. */
export function slotViewSaveConflict(view: SlotView, path: string) {
  return view._saveConflicts.get(slotViewDraftIdentity(view, path) ?? '');
}
