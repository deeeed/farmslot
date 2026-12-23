import { useCallback } from 'react';

import { useWatchlistStore } from '../../store/watchlist';
import { isRunInWatchlist } from '../../store/watchlist-model';

import type { useSlotWorkspaceController } from './use-slot-workspace-controller';
export function useSlotRunWatch({
  unifiedHudModel,
  slot,
  id,
  currentRun,
}: Pick<
  ReturnType<typeof useSlotWorkspaceController>,
  'unifiedHudModel' | 'slot' | 'id' | 'currentRun'
>) {
  const watchlistItems = useWatchlistStore((s) => s.items);
  const toggleRunWatch = useWatchlistStore((s) => s.toggleRunWatch);
  const activeRunId = unifiedHudModel.mode === 'active' ? unifiedHudModel.runId : null;
  const activeRunWatched = activeRunId ? isRunInWatchlist(watchlistItems, activeRunId) : false;
  const handleToggleActiveRunWatch = useCallback(() => {
    if (!activeRunId) return;
    toggleRunWatch({
      runId: activeRunId,
      slotId: slot?.slot ?? id,
      title: unifiedHudModel.runTitle ?? currentRun?.ticketOrPr ?? activeRunId,
      project: currentRun?.project ?? slot?.project,
    });
  }, [
    activeRunId,
    currentRun?.project,
    currentRun?.ticketOrPr,
    id,
    slot?.project,
    slot?.slot,
    toggleRunWatch,
    unifiedHudModel.runTitle,
  ]);

  return {
    watched: activeRunWatched,
    onToggleWatch: activeRunId ? handleToggleActiveRunWatch : undefined,
  };
}
