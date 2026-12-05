import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  isNativeInWatchlist,
  isRunInWatchlist,
  ORCHESTRATOR_WATCHLIST_STORAGE_KEY,
  parseWatchlistStorage,
  removeWatchlistItem,
  type ToggleNativeWatchInput,
  toggleNativeWatchItem,
  type ToggleRunWatchInput,
  toggleRunWatchItem,
  type WatchlistItem,
} from './watchlist-model';

export interface WatchlistStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

export interface WatchlistStore {
  items: WatchlistItem[];
  hydrated: boolean;
  storageError: string | null;
  hydrate: () => Promise<void>;
  toggleRunWatch: (input: ToggleRunWatchInput) => void;
  toggleNativeWatch: (input: ToggleNativeWatchInput) => void;
  removeItem: (id: string) => void;
  isRunWatched: (runId: string) => boolean;
  isNativeWatched: (executionNodeId: string, sessionId: string) => boolean;
}

type PendingMutation =
  | { kind: 'pin-run'; input: ToggleRunWatchInput }
  | { kind: 'pin-native'; input: ToggleNativeWatchInput }
  | { kind: 'remove'; id: string };

function applyPendingMutation(
  items: readonly WatchlistItem[],
  mutation: PendingMutation,
): WatchlistItem[] {
  switch (mutation.kind) {
    case 'pin-run':
      return isRunInWatchlist(items, mutation.input.runId)
        ? [...items]
        : toggleRunWatchItem(items, mutation.input);
    case 'pin-native':
      return isNativeInWatchlist(items, mutation.input.executionNodeId, mutation.input.sessionId)
        ? [...items]
        : toggleNativeWatchItem(items, mutation.input);
    case 'remove':
      return removeWatchlistItem(items, mutation.id);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createWatchlistStore(storage: WatchlistStorage = AsyncStorage) {
  let inFlightHydrate: Promise<void> | null = null;
  let pendingMutations: PendingMutation[] = [];
  let writeChain: Promise<void> = Promise.resolve();

  return create<WatchlistStore>((set, get) => {
    const enqueuePersist = (items: readonly WatchlistItem[]): void => {
      const payload = JSON.stringify(items);
      writeChain = writeChain.then(async () => {
        try {
          await storage.setItem(ORCHESTRATOR_WATCHLIST_STORAGE_KEY, payload);
          if (get().storageError !== null) {
            set({ storageError: null });
          }
        } catch (error: unknown) {
          const message = `Failed to save watchlist: ${errorMessage(error)}`;
          console.warn('[watchlist] failed to persist orchestrator watchlist:', error);
          set({ storageError: message });
        }
      });
    };

    const applyAndPersist = (next: WatchlistItem[], pending: PendingMutation): void => {
      set({ items: next });
      if (!get().hydrated) {
        pendingMutations.push(pending);
        return;
      }
      enqueuePersist(next);
    };

    return {
      items: [],
      hydrated: false,
      storageError: null,
      hydrate: () => {
        if (get().hydrated) return Promise.resolve();
        if (inFlightHydrate) return inFlightHydrate;

        inFlightHydrate = (async () => {
          try {
            const raw = await storage.getItem(ORCHESTRATOR_WATCHLIST_STORAGE_KEY);
            const parsed = parseWatchlistStorage(raw);
            let nextError: string | null = null;

            if (parsed.corrupt) {
              console.warn('[watchlist] resetting corrupt stored orchestrator watchlist');
              try {
                await storage.removeItem(ORCHESTRATOR_WATCHLIST_STORAGE_KEY);
              } catch (err: unknown) {
                nextError = `Failed to reset corrupt watchlist: ${errorMessage(err)}`;
                console.warn('[watchlist] failed to clear corrupt watchlist storage:', err);
              }
            }

            const queued = pendingMutations;
            pendingMutations = [];
            const merged = queued.reduce<WatchlistItem[]>(
              (acc, mutation) => applyPendingMutation(acc, mutation),
              parsed.items,
            );

            set({ items: merged, hydrated: true, storageError: nextError });
            if (queued.length > 0) {
              enqueuePersist(merged);
              await writeChain;
            }
          } catch (error: unknown) {
            // Keep hydrated=false so a transient read failure never overwrites saved storage.
            const message = `Failed to read watchlist: ${errorMessage(error)}`;
            console.warn('[watchlist] failed to read orchestrator watchlist:', error);
            set({ storageError: message });
          } finally {
            inFlightHydrate = null;
          }
        })();

        return inFlightHydrate;
      },
      toggleRunWatch: (input) => {
        const current = get().items;
        const alreadyWatched = isRunInWatchlist(current, input.runId);
        const next = toggleRunWatchItem(current, input);
        applyAndPersist(
          next,
          alreadyWatched
            ? { kind: 'remove', id: `run:${input.runId}` }
            : { kind: 'pin-run', input },
        );
      },
      toggleNativeWatch: (input) => {
        const current = get().items;
        const alreadyWatched = isNativeInWatchlist(current, input.executionNodeId, input.sessionId);
        const next = toggleNativeWatchItem(current, input);
        applyAndPersist(
          next,
          alreadyWatched
            ? { kind: 'remove', id: `native:${input.executionNodeId}:${input.sessionId}` }
            : { kind: 'pin-native', input },
        );
      },
      removeItem: (id) => {
        const next = removeWatchlistItem(get().items, id);
        applyAndPersist(next, { kind: 'remove', id });
      },
      isRunWatched: (runId) => isRunInWatchlist(get().items, runId),
      isNativeWatched: (executionNodeId, sessionId) =>
        isNativeInWatchlist(get().items, executionNodeId, sessionId),
    };
  });
}

export const useWatchlistStore = createWatchlistStore(AsyncStorage);
