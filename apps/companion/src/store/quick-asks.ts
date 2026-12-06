import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  type AddCustomQuickAskInput,
  createCustomQuickAskId,
  defaultQuickAskConfig,
  type QuickAskConfig,
  type QuickAskContext,
  type ResolvedQuickAsk,
  resolveQuickAsksForContext,
  type ResolveQuickAsksOptions,
  type UpdateQuickAskPresetPatch,
} from '@farmslot/protocol';

import {
  applyPendingQuickAskMutation,
  hasLocalQuickAskCustomizations,
  parseQuickAsksStorage,
  type PendingQuickAskMutation,
  QUICK_ASKS_STORAGE_KEY,
} from './quick-asks-model';

export interface QuickAsksStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

export interface QuickAsksStore {
  config: QuickAskConfig;
  hydrated: boolean;
  storageError: string | null;
  hydrate: () => Promise<void>;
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createQuickAsksStore(storage: QuickAsksStorage = AsyncStorage) {
  let inFlightHydrate: Promise<void> | null = null;
  let pendingMutations: PendingQuickAskMutation[] = [];
  let writeChain: Promise<void> = Promise.resolve();
  let preHydrationNonce = 0;

  return create<QuickAsksStore>((set, get) => {
    const enqueuePersist = (config: QuickAskConfig): void => {
      const payload = hasLocalQuickAskCustomizations(config) ? JSON.stringify(config) : null;
      writeChain = writeChain.then(async () => {
        try {
          if (payload === null) {
            await storage.removeItem(QUICK_ASKS_STORAGE_KEY);
          } else {
            await storage.setItem(QUICK_ASKS_STORAGE_KEY, payload);
          }
          if (get().storageError !== null) {
            set({ storageError: null });
          }
        } catch (error: unknown) {
          const message = `Failed to save Quick Asks: ${errorMessage(error)}`;
          console.warn('[quick-asks] failed to persist config:', error);
          set({ storageError: message });
        }
      });
    };

    const applyLocalMutation = (mutation: PendingQuickAskMutation): void => {
      const nextConfig = applyPendingQuickAskMutation(get().config, mutation);
      set({ config: nextConfig });
      if (!get().hydrated) {
        pendingMutations.push(mutation);
        // Retry hydration if an earlier read failed transiently so user edits eventually persist.
        if (!inFlightHydrate) {
          void get().hydrate();
        }
        return;
      }
      enqueuePersist(nextConfig);
    };

    return {
      config: defaultQuickAskConfig(),
      hydrated: false,
      storageError: null,
      hydrate: () => {
        if (get().hydrated) return Promise.resolve();
        if (inFlightHydrate) return inFlightHydrate;

        inFlightHydrate = (async () => {
          try {
            const raw = await storage.getItem(QUICK_ASKS_STORAGE_KEY);
            const parsed = parseQuickAsksStorage(raw);
            let nextError: string | null = null;

            if (parsed.corrupt) {
              console.warn('[quick-asks] resetting corrupt stored Quick Asks config');
              try {
                await storage.removeItem(QUICK_ASKS_STORAGE_KEY);
              } catch (err: unknown) {
                nextError = `Failed to reset corrupt Quick Asks: ${errorMessage(err)}`;
                console.warn('[quick-asks] failed to clear corrupt storage:', err);
              }
            }

            const queued = pendingMutations;
            pendingMutations = [];
            const merged = queued.reduce<QuickAskConfig>(
              (acc, mutation) => applyPendingQuickAskMutation(acc, mutation),
              parsed.config,
            );

            set({
              config: merged,
              hydrated: true,
              storageError: nextError,
            });
            if (queued.length > 0) {
              enqueuePersist(merged);
              await writeChain;
            }
          } catch (error: unknown) {
            // Keep hydrated=false so a transient read failure never overwrites saved storage.
            const message = `Failed to read Quick Asks: ${errorMessage(error)}`;
            console.warn('[quick-asks] failed to read config:', error);
            set({ storageError: message });
          } finally {
            inFlightHydrate = null;
          }
        })();

        return inFlightHydrate;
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
