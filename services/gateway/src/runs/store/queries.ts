import { normalizeRunTags, type Run, runListPage } from '@farmslot/protocol';

import { runs } from './state.js';
import type { ListRunsFilter, SlotRunHistoryFilter } from './types.js';

const SLOT_RUN_HISTORY_DEFAULT_LIMIT = 25;
const SLOT_RUN_HISTORY_MAX_LIMIT = 100;

/** The slot's current run first, then the most recently updated. */
export function listRunsForSlotHistory(
  slotId: string,
  filter?: SlotRunHistoryFilter,
): { runs: Run[]; totalCount: number } {
  const trimmedSlotId = slotId.trim();
  let result = [...runs.values()]
    .filter((r) => r.slotId === trimmedSlotId)
    .sort((a, b) => {
      const current = Number(b.id === filter?.currentRunId) - Number(a.id === filter?.currentRunId);
      return (
        current || b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt)
      );
    });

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
