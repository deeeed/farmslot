import React, { useMemo } from 'react';
import { View, type ViewStyle } from 'react-native';

import type { RunListRow } from '@farmslot/protocol';

import { ResourceReadStatus } from '../../../components/ResourceReadStatus';
import { WatchlistQuickRail } from '../../../components/WatchlistQuickRail';
import { useFleetStore } from '../../../store/fleet';
import { useRunStore } from '../../../store/runs';
import {
  type ResolvedWatchlistItem,
  resolveWatchlistItems,
  type WatchlistDestinationHref,
  type WatchlistItem,
} from '../../../store/watchlist-model';

const EMPTY_RESOLVED_WATCHLIST: ResolvedWatchlistItem[] = [];

export interface RunsWatchlistRailProps {
  runs: readonly RunListRow[];
  watchlistItems: readonly WatchlistItem[];
  storageError: string | null;
  onPressItem: (href: WatchlistDestinationHref) => void;
  onRemoveItem: (id: string) => void;
  style: ViewStyle;
}

/** Isolates fleet-slot watchlist subscriptions so slot churn never re-renders RunsScreen. */
export const RunsWatchlistRail = React.memo(function RunsWatchlistRail({
  runs,
  watchlistItems,
  storageError,
  onPressItem,
  onRemoveItem,
  style,
}: RunsWatchlistRailProps) {
  const hasWatchlist = watchlistItems.length > 0;
  const fleetSlots = useFleetStore((s) => (hasWatchlist ? s.fleet?.slots : undefined));
  const resolvedWatchlist = useMemo(
    () =>
      hasWatchlist
        ? resolveWatchlistItems(watchlistItems, {
            runs,
            slots: fleetSlots,
          })
        : EMPTY_RESOLVED_WATCHLIST,
    [fleetSlots, hasWatchlist, runs, watchlistItems],
  );
  if (!hasWatchlist && !storageError) return null;
  return (
    <View style={style}>
      <WatchlistQuickRail
        items={resolvedWatchlist}
        storageError={storageError}
        onPressItem={onPressItem}
        onRemoveItem={onRemoveItem}
      />
    </View>
  );
});

/** The read status re-renders on every refresh; the list above it only when its rows change. */
export function RunsReadStatus() {
  const observation = useRunStore((s) => s.observation);
  return <ResourceReadStatus observation={observation} label="runs" collapseWhenIdle />;
}
