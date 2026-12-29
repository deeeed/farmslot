// Changing how live trials are grouped and which groups are folded. Apart from the link fields in
// `eval-view-state.ts`, which every page loads at startup.
import { EVAL_LIVE_VIEW, type EvalLiveGrouping } from '../surfaces/eval-view-state.js';
import type { ViewStateValues } from '../surfaces/view-state.js';

export const EVAL_LIVE_GROUPING_LABELS: Record<EvalLiveGrouping, string> = {
  case: 'By case',
  batch: 'By batch',
};

export function evalGroupIsOpen(view: Pick<ViewStateValues, 'get'>, id: string): boolean {
  const open = view.get(EVAL_LIVE_VIEW.groups) === 'open';
  return view.get(EVAL_LIVE_VIEW.flipped).includes(id) ? !open : open;
}

export function setEvalGroupOpen(values: ViewStateValues, id: string, open: boolean): void {
  if (evalGroupIsOpen(values, id) === open) return;
  const flipped = values.get(EVAL_LIVE_VIEW.flipped);
  values.set(
    EVAL_LIVE_VIEW.flipped,
    flipped.includes(id) ? flipped.filter((other) => other !== id) : [...flipped, id],
  );
}

export function setAllEvalGroups(values: ViewStateValues, state: 'open' | 'closed'): void {
  values.set(EVAL_LIVE_VIEW.groups, state);
  values.set(EVAL_LIVE_VIEW.flipped, []);
}

/** The folded groups are those of one grouping, so changing it opens the new ones. */
export function setEvalGrouping(values: ViewStateValues, grouping: EvalLiveGrouping): void {
  values.set(EVAL_LIVE_VIEW.group, grouping);
  setAllEvalGroups(values, 'open');
}
