import { normalizeRunTags, type Run, runListPage } from '@farmslot/protocol';

import { runs } from './state.js';
import type { ListRunsFilter, SlotRunHistoryFilter } from './types.js';

const SLOT_RUN_HISTORY_DEFAULT_LIMIT = 25;
const SLOT_RUN_HISTORY_MAX_LIMIT = 100;

/** Newest-created first; `display` puts the slot's current run first, then the latest update. */
export function listRunsForSlotHistory(
  slotId: string,
  filter?: SlotRunHistoryFilter,
): { runs: Run[]; totalCount: number } {
  const trimmedSlotId = slotId.trim();
  const display = filter?.display;
  const isCurrent = (run: Run) => Number(run.id === display?.currentRunId);
  // Records written before the store stamped `updatedAt` have none.
  const updated = (run: Run) => run.updatedAt ?? run.createdAt;
  let result = [...runs.values()]
    .filter((r) => r.slotId === trimmedSlotId)
    .sort(
      (a, b) =>
        (display ? isCurrent(b) - isCurrent(a) || updated(b).localeCompare(updated(a)) : 0) ||
        b.createdAt.localeCompare(a.createdAt),
    );

  const totalCount = result.length;
  const requestedLimit = filter?.limit ?? SLOT_RUN_HISTORY_DEFAULT_LIMIT;
  if (!Number.isFinite(requestedLimit) || requestedLimit <= 0) {
    throw new Error('slot history limit must be a positive finite number');
  }
  const limit = Math.min(SLOT_RUN_HISTORY_MAX_LIMIT, Math.floor(requestedLimit));
  result = result.slice(0, limit);
  return { runs: result, totalCount };
}

export function listRuns(filter?: ListRunsFilter): { runs: Run[]; totalCount: number } {
  // The client cache answers run.list from its stored rows with this same shared predicate.
  return runListPage([...runs.values()], filter ?? {});
}

export function listRunTags(): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const run of runs.values()) {
    for (const tag of normalizeRunTags(run.tags)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
