import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  type AddCustomQuickAskInput,
  createCustomQuickAskId,
  defaultQuickAskConfig,
  type OperatorQuickAsk,
  type QuickAskConfig,
  quickAskConfigFromEntries,
  type QuickAskContext,
  type ResolvedQuickAsk,
  resolveQuickAsksForContext,
  type ResolveQuickAsksOptions,
  type UpdateQuickAskPresetPatch,
} from '@farmslot/protocol';

import { PersonalCopy, type PersonalCopyStorage, type PersonalScope } from './personal-copy';
import {
  applyPendingQuickAskMutation,
  hasLocalQuickAskCustomizations,
  parseQuickAsksStorage,
  type PendingQuickAskMutation,
  QUICK_ASKS_STORAGE_KEY,
} from './quick-asks-model';

export type QuickAsksStorage = PersonalCopyStorage;

export interface QuickAsksStore {
  config: QuickAskConfig;
  /** The gateway list `config` started from; undefined before the first sync. */
  base?: OperatorQuickAsk[];
  hydrated: boolean;
  scopeId: string;
  storageError: string | null;
  /** False once an identity signed out; its list is no longer shown or edited. */
  open: boolean;
  /** Why Quick Asks are not syncing with the gateway. */
  syncError: string | null;
  /** Loads the copy of `scope`, replacing that of another identity. */
  hydrate: (scope?: PersonalScope) => Promise<void>;
  /** Nobody is signed in any more: shows nothing and refuses edits until the next `hydrate`. */
  close: () => void;
  adopt: (copy: { entries: OperatorQuickAsk[]; base: OperatorQuickAsk[] }) => void;
  addCustom: (input: AddCustomQuickAskInput) => void;
  updatePreset: (id: string, patch: UpdateQuickAskPresetPatch) => void;
  toggleBuiltInHidden: (id: string, hidden?: boolean) => void;
  restoreBuiltIn: (id: string) => void;
  deleteCustom: (id: string) => void;
  reset: () => void;
  resolveForContext: (
    context: QuickAskContext,
    options?: ResolveQuickAsksOptions,
  ) => ResolvedQuickAsk[];
}

export function createQuickAsksStore(storage: QuickAsksStorage = AsyncStorage) {
  let pendingMutations: PendingQuickAskMutation[] = [];
  let preHydrationNonce = 0;

  return create<QuickAsksStore>((set, get) => {
    const copy = new PersonalCopy(storage, QUICK_ASKS_STORAGE_KEY, 'Quick Asks', (storageError) => {
      if (get().storageError !== storageError) set({ storageError });
    });
    const persist = (): Promise<void> => {
      const { config, base } = get();
      // An identity keeps even an empty copy, or the older device-wide one would come back.
      const keep = copy.scope.id || hasLocalQuickAskCustomizations(config);
      return copy.write(keep ? JSON.stringify({ ...config, base }) : null);
    };

    const applyLocalMutation = (mutation: PendingQuickAskMutation): void => {
      if (!get().open) {
        set({ storageError: 'Sign in to change Quick Asks.' });
        return;
      }
      const nextConfig = applyPendingQuickAskMutation(get().config, mutation);
      set({ config: nextConfig });
      if (!get().hydrated) {
        pendingMutations.push(mutation);
        // Retry hydration if an earlier read failed transiently so user edits eventually persist.
        void get().hydrate();
        return;
      }
      void persist();
    };

    return {
      config: defaultQuickAskConfig(),
      hydrated: false,
      scopeId: '',
      open: true,
      storageError: null,
      syncError: null,
      adopt: ({ entries, base }) => {
        set({ config: quickAskConfigFromEntries(entries), base });
        void persist();
      },
      close: () => {
        if (!copy.scope.id) return;
        copy.close();
        pendingMutations = [];
        set({
          config: defaultQuickAskConfig(),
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
          const shown = carry ? {} : { config: defaultQuickAskConfig(), base: undefined };
          set({ ...shown, hydrated: false, scopeId: next.id, open: true, syncError: null });
        }
        if (get().hydrated) return Promise.resolve();
        return copy.read(async (raw) => {
          const parsed = parseQuickAsksStorage(raw);
          const queued = pendingMutations;
          pendingMutations = [];
          const merged = queued.reduce(applyPendingQuickAskMutation, parsed.config);
          set({ config: merged, base: parsed.base, hydrated: true, storageError: null });
          if (queued.length > 0) await persist();
          else if (parsed.corrupt) {
            console.warn('[personal-copy] resetting unreadable stored Quick Asks');
            await copy.write(null);
          }
        });
      },
      addCustom: (input) => {
        const existingIds = new Set(get().config.customPresets.map((preset) => preset.id));
        const stableId =
          input.id ??
          (get().hydrated
            ? createCustomQuickAskId(input.label, existingIds)
            : createCustomQuickAskId(
                `${Date.now().toString(36)}-${++preHydrationNonce}-${input.label}`,
                existingIds,
              ));
        applyLocalMutation({ kind: 'add', input: { ...input, id: stableId } });
      },
      updatePreset: (id, patch) => {
        applyLocalMutation({ kind: 'update', id, patch });
      },
      toggleBuiltInHidden: (id, hidden) => {
        applyLocalMutation({ kind: 'toggleHidden', id, hidden });
      },
      restoreBuiltIn: (id) => {
        applyLocalMutation({ kind: 'restoreBuiltIn', id });
      },
      deleteCustom: (id) => {
        applyLocalMutation({ kind: 'delete', id });
      },
      reset: () => {
        applyLocalMutation({ kind: 'reset' });
      },
      resolveForContext: (context, options) =>
        resolveQuickAsksForContext(context, get().config, options),
    };
  });
}

export const useQuickAsksStore = createQuickAsksStore(AsyncStorage);
