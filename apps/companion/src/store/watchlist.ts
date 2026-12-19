import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import type { OperatorPin } from '@farmslot/protocol';

import { PersonalCopy, type PersonalCopyStorage, type PersonalScope } from './personal-copy';
import {
  isNativeInWatchlist,
  isRunInWatchlist,
  ORCHESTRATOR_WATCHLIST_STORAGE_KEY,
  removeWatchlistItem,
  type ToggleNativeWatchInput,
  toggleNativeWatchItem,
  type ToggleRunWatchInput,
  toggleRunWatchItem,
  type WatchlistItem,
} from './watchlist-model';
import {
  parseWatchlistStorage,
  pinsFromWatchlistItems,
  watchlistItemsFromPins,
} from './watchlist-pins';

export type WatchlistStorage = PersonalCopyStorage;

export interface WatchlistStore {
  /** The pins Companion can show. */
  items: WatchlistItem[];
  /** Every pin of the signed-in identity, in order. */
  pins: OperatorPin[];
  /** The gateway list `pins` started from; undefined before the first sync. */
  base?: OperatorPin[];
  hydrated: boolean;
  scopeId: string;
  storageError: string | null;
  /** False once an identity signed out; its list is no longer shown or edited. */
  open: boolean;
  /** Why pins are not syncing with the gateway. */
  syncError: string | null;
  /** Loads the copy of `scope`, replacing that of another identity. */
  hydrate: (scope?: PersonalScope) => Promise<void>;
  /** Nobody is signed in any more: shows nothing and refuses edits until the next `hydrate`. */
  close: () => void;
  adopt: (copy: { entries: OperatorPin[]; base: OperatorPin[] }) => void;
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

export function createWatchlistStore(storage: WatchlistStorage = AsyncStorage) {
  let pendingMutations: PendingMutation[] = [];

  return create<WatchlistStore>((set, get) => {
    const copy = new PersonalCopy(
      storage,
      ORCHESTRATOR_WATCHLIST_STORAGE_KEY,
      'watchlist',
      (storageError) => {
        if (get().storageError !== storageError) set({ storageError });
      },
    );
    const persist = (): Promise<void> => {
      const { items, pins, base } = get();
      return copy.write(JSON.stringify(copy.scope.id ? { items, pins, base } : items));
    };

    const applyAndPersist = (next: WatchlistItem[], pending: PendingMutation): void => {
      if (!get().open) {
        set({ storageError: 'Sign in to change your Watching list.' });
        return;
      }
      set({ items: next, pins: pinsFromWatchlistItems(get().pins, next) });
      if (!get().hydrated) {
        pendingMutations.push(pending);
        return;
      }
      void persist();
    };

    return {
      items: [],
      pins: [],
      hydrated: false,
      scopeId: '',
      open: true,
      storageError: null,
      syncError: null,
      adopt: ({ entries, base }) => {
        set({ pins: entries, base, items: watchlistItemsFromPins(entries, get().items) });
        void persist();
      },
      close: () => {
        if (!copy.scope.id) return;
        copy.close();
        pendingMutations = [];
        set({
          items: [],
          pins: [],
          base: undefined,
          hydrated: false,
          scopeId: '',
          open: false,
          syncError: null,
        });
      },
      hydrate: (next = copy.scope) => {
        // Edits made before any identity was known belong to the first one, never to a later one.
        const carry = !copy.scope.id && !get().hydrated;
        if (copy.open(next)) {
          if (!carry) pendingMutations = [];
          const shown = carry ? {} : { items: [], pins: [], base: undefined };
          set({ ...shown, hydrated: false, scopeId: next.id, open: true, syncError: null });
        }
        if (get().hydrated) return Promise.resolve();
        return copy.read(async (raw) => {
          const parsed = parseWatchlistStorage(raw);
          const queued = pendingMutations;
          pendingMutations = [];
          const merged = queued.reduce(applyPendingMutation, parsed.items);
          set({
            items: merged,
            pins: pinsFromWatchlistItems(parsed.pins, merged),
            base: parsed.base,
            hydrated: true,
            storageError: null,
          });
          if (queued.length > 0) await persist();
          else if (parsed.corrupt) {
            console.warn('[personal-copy] resetting unreadable stored watchlist');
            await copy.write(null);
          }
        });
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
