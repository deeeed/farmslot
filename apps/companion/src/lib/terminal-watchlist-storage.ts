import AsyncStorage from '@react-native-async-storage/async-storage';

import type { TmuxWorkerWatchItem } from '@farmslot/protocol';

export const TERMINAL_WATCHLIST_STORAGE_KEY = 'farmslot:terminal-watchlist:v1';

export function parseTerminalWatchlist(raw: string | null): TmuxWorkerWatchItem[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is TmuxWorkerWatchItem =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as TmuxWorkerWatchItem).id === 'string' &&
      typeof (item as TmuxWorkerWatchItem).nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).target === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.target === 'string',
  );
}

export async function loadTerminalWatchlist(): Promise<TmuxWorkerWatchItem[]> {
  try {
    return parseTerminalWatchlist(await AsyncStorage.getItem(TERMINAL_WATCHLIST_STORAGE_KEY));
  } catch (err) {
    // A corrupt local watchlist is recoverable: reset only this local cache so
    // the terminal page can still load and the operator can rebuild the list.
    console.warn('[terminals] resetting corrupt local watchlist', err);
    try {
      await AsyncStorage.removeItem(TERMINAL_WATCHLIST_STORAGE_KEY);
    } catch (removeErr) {
      console.warn('[terminals] failed to clear corrupt local watchlist', removeErr);
    }
    return [];
  }
}

export async function saveTerminalWatchlist(items: readonly TmuxWorkerWatchItem[]): Promise<void> {
  await AsyncStorage.setItem(TERMINAL_WATCHLIST_STORAGE_KEY, JSON.stringify(items));
}
