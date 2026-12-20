import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import type { GestureResponderEvent } from 'react-native';

import {
  flattenTmuxWorkers,
  isTmuxWorkerWatched,
  reconcileTmuxWorkerWatchlist,
  removeTmuxWorkerWatchItem,
  type TmuxWorkerListResult,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
  type TmuxWorkerWatchItem,
  upsertTmuxWorkerWatchItem,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { loadTerminalWatchlist, saveTerminalWatchlist } from '../../lib/terminal-watchlist-storage';

export function useTerminalWatchlist() {
  const [error, setError] = useState<string | null>(null);
  const [watchItems, setWatchItems] = useState<TmuxWorkerWatchItem[]>([]);
  const [watchItemsLoaded, setWatchItemsLoaded] = useState(false);
  const watchItemsRef = useRef<TmuxWorkerWatchItem[]>([]);

  const saveWatchItems = useCallback((next: TmuxWorkerWatchItem[]) => {
    void saveTerminalWatchlist(next).catch((err) => {
      setError(
        `Failed to save terminal watchlist: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, []);

  const persistWatchItems = useCallback(
    (next: TmuxWorkerWatchItem[]) => {
      watchItemsRef.current = next;
      setWatchItems(next);
      saveWatchItems(next);
    },
    [saveWatchItems],
  );

  const refreshWatchItems = useCallback(
    (observation: ResourceQueryState<TmuxWorkerListResult>) => {
      if (!watchItemsLoaded || observation.status !== 'ready' || !observation.data) return;
      const next = reconcileTmuxWorkerWatchlist(
        watchItemsRef.current,
        flattenTmuxWorkers(observation.data.nodes),
      ).map((entry) => entry.item);
      if (
        watchItemsRef.current.length === next.length &&
        JSON.stringify(watchItemsRef.current) === JSON.stringify(next)
      ) {
        return;
      }
      persistWatchItems(next);
    },
    [persistWatchItems, watchItemsLoaded],
  );

  useFocusEffect(
    useCallback(() => {
      let active = true;
      setWatchItemsLoaded(false);
      void loadTerminalWatchlist().then((loaded) => {
        if (!active) return;
        watchItemsRef.current = loaded;
        setWatchItems(loaded);
        setWatchItemsLoaded(true);
      });
      return () => {
        active = false;
      };
    }, []),
  );

  const toggleWatchedWorker = useCallback(
    (worker: TmuxWorkerSummary, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      const current = watchItemsRef.current;
      const next = isTmuxWorkerWatched(current, worker.ref)
        ? removeTmuxWorkerWatchItem(current, worker.ref)
        : upsertTmuxWorkerWatchItem(current, worker);
      persistWatchItems(next);
    },
    [persistWatchItems],
  );

  const removeWatchedEntry = useCallback(
    (entry: TmuxWorkerWatchEntry, event?: GestureResponderEvent) => {
      event?.stopPropagation();
      persistWatchItems(removeTmuxWorkerWatchItem(watchItemsRef.current, entry.ref));
    },
    [persistWatchItems],
  );

  return {
    error,
    /** Saves what a fresh pane inventory says about the pinned panes. */
    refreshWatchItems,
    removeWatchedEntry,
    toggleWatchedWorker,
    watchItems,
  };
}
