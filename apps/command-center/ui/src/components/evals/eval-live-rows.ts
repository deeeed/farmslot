// The live trials as rows of a windowed list: a heading for each case or batch, then its cards.
import {
  EVAL_LIVE_VIEW,
  EVAL_SORT,
  type EvalFilterGroup,
  evalGroupIsOpen,
  evalLiveFilterGroups,
  type EvalLiveGroup,
  evalLiveGroups,
  type EvalRelaunch,
  evalRelaunches,
  evalRunGroups,
  filterEvalRuns,
  type RunListRow,
  type ViewStateContext,
} from '@farmslot/protocol';

import type { WindowedRow } from '../shared/windowed-list-model.js';

export interface EvalLiveRow extends WindowedRow {
  group: EvalLiveGroup;
  open: boolean;
  /** Absent on the heading of a group. */
  runs?: readonly RunListRow[];
}

/** Narrowest card and the space between two, as the card grid lays them out. */
const CARD_WIDTH = 268;
const CARD_GAP = 10;
const HEADING_ESTIMATE = 84;
const CARDS_ESTIMATE = 190;

export const evalCardColumns = (width: number): number =>
  Math.max(1, Math.floor((width + CARD_GAP) / (CARD_WIDTH + CARD_GAP)));

export function evalLiveRows(
  groups: readonly EvalLiveGroup[],
  view: Pick<ViewStateContext, 'get'>,
  columns: number,
): EvalLiveRow[] {
  return groups.flatMap((group) => {
    const open = evalGroupIsOpen(view, group.id);
    const ids = group.runs.map(({ id }) => id);
    const rows: EvalLiveRow[] = [
      {
        key: group.id,
        // A folded group stands in for its trials.
        ids: open ? [group.id] : [group.id, ...ids],
        estimate: HEADING_ESTIMATE,
        group,
        open,
      },
    ];
    for (let at = 0; open && at < ids.length; at += columns)
      rows.push({
        key: `${group.id}:${ids[at]}`,
        ids: ids.slice(at, at + columns),
        estimate: CARDS_ESTIMATE,
        group,
        open,
        runs: group.runs.slice(at, at + columns),
      });
    return rows;
  });
}

const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a === b || (a.length === b.length && a.every((item, index) => item === b[index]));

interface EvalLiveList {
  /** Every live trial and held candidate, whatever a filter hides. */
  listed: readonly RunListRow[];
  matching: readonly RunListRow[];
  filters: EvalFilterGroup[];
  groups: EvalLiveGroup[];
  relaunches: ReadonlyMap<string, EvalRelaunch>;
  columns: number;
  rows: EvalLiveRow[];
}

/** The list as last computed: scrolling renders often and changes none of what it is made of. */
export class EvalLiveListModel {
  private runs: readonly RunListRow[] = [];
  private link = '';
  private last?: EvalLiveList;

  read(
    runs: readonly RunListRow[],
    view: Pick<ViewStateContext, 'get' | 'snapshot'>,
    width: number,
  ): EvalLiveList {
    const { last } = this;
    const link = view.snapshot();
    const columns = evalCardColumns(width);
    if (last && link === this.link && sameItems(this.runs, runs)) {
      if (last.columns === columns) return last;
      return (this.last = { ...last, columns, rows: evalLiveRows(last.groups, view, columns) });
    }
    this.runs = runs;
    this.link = link;
    const listed = evalRunGroups(runs).flatMap((group) => group.runs);
    const matching = filterEvalRuns(listed, view);
    const groups = evalLiveGroups(matching, view.get(EVAL_LIVE_VIEW.group), view.get(EVAL_SORT));
    return (this.last = {
      listed,
      matching,
      filters: evalLiveFilterGroups(listed, view),
      groups,
      relaunches: evalRelaunches(listed),
      columns,
      rows: evalLiveRows(groups, view, columns),
    });
  }
}
