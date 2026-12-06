import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  defaultFeatureFlags,
  type FeatureFlagId,
  type FeatureFlagOverrides,
  type FeatureFlagsMap,
  sanitizeFeatureFlagOverrides,
} from '@farmslot/protocol';

import {
  applyPendingFeatureFlagMutation,
  computeEffectiveFeatureFlags,
  FEATURE_FLAGS_STORAGE_KEY,
  parseFeatureFlagsStorage,
  type PendingFeatureFlagMutation,
} from './feature-flags-model';

export interface FeatureFlagsStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

export interface FeatureFlagsStore {
  flags: FeatureFlagsMap;
  localOverrides: FeatureFlagOverrides;
  remoteOverrides: FeatureFlagOverrides;
  hydrated: boolean;
  storageError: string | null;
  hydrate: () => Promise<void>;
  setFlag: (id: FeatureFlagId, enabled: boolean) => void;
  resetFlags: () => void;
  setRemoteOverrides: (overrides: unknown) => void;
  isEnabled: (id: FeatureFlagId) => boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createFeatureFlagsStore(storage: FeatureFlagsStorage = AsyncStorage) {
  let inFlightHydrate: Promise<void> | null = null;
  let pendingMutations: PendingFeatureFlagMutation[] = [];
  let writeChain: Promise<void> = Promise.resolve();

  return create<FeatureFlagsStore>((set, get) => {
    const enqueuePersist = (overrides: Readonly<FeatureFlagOverrides>): void => {
      const hasKeys = Object.keys(overrides).length > 0;
      const payload = hasKeys ? JSON.stringify(overrides) : null;
      writeChain = writeChain.then(async () => {
        try {
          if (payload === null) {
            await storage.removeItem(FEATURE_FLAGS_STORAGE_KEY);
          } else {
            await storage.setItem(FEATURE_FLAGS_STORAGE_KEY, payload);
          }
          if (get().storageError !== null) {
            set({ storageError: null });
          }
        } catch (error: unknown) {
          const message = `Failed to save feature flags: ${errorMessage(error)}`;
          console.warn('[feature-flags] failed to persist overrides:', error);
          set({ storageError: message });
        }
      });
    };

    const applyLocalMutation = (mutation: PendingFeatureFlagMutation): void => {
      const nextLocal = applyPendingFeatureFlagMutation(get().localOverrides, mutation);
      const nextFlags = computeEffectiveFeatureFlags(nextLocal, get().remoteOverrides);
      set({ localOverrides: nextLocal, flags: nextFlags });
      if (!get().hydrated) {
        pendingMutations.push(mutation);
        // Retry hydration if an earlier read failed transiently so user toggles eventually persist.
        if (!inFlightHydrate) {
          void get().hydrate();
        }
        return;
      }
      enqueuePersist(nextLocal);
    };

    return {
      flags: defaultFeatureFlags(),
      localOverrides: {},
      remoteOverrides: {},
      hydrated: false,
      storageError: null,
      hydrate: () => {
        if (get().hydrated) return Promise.resolve();
        if (inFlightHydrate) return inFlightHydrate;

        inFlightHydrate = (async () => {
          try {
            const raw = await storage.getItem(FEATURE_FLAGS_STORAGE_KEY);
            const parsed = parseFeatureFlagsStorage(raw);
            let nextError: string | null = null;

            if (parsed.corrupt) {
              console.warn('[feature-flags] resetting corrupt stored feature flag overrides');
              try {
                await storage.removeItem(FEATURE_FLAGS_STORAGE_KEY);
              } catch (err: unknown) {
                nextError = `Failed to reset corrupt feature flags: ${errorMessage(err)}`;
                console.warn('[feature-flags] failed to clear corrupt storage:', err);
              }
            }

            const queued = pendingMutations;
            pendingMutations = [];
            const mergedLocal = queued.reduce<FeatureFlagOverrides>(
              (acc, mutation) => applyPendingFeatureFlagMutation(acc, mutation),
              parsed.overrides,
            );
            const nextFlags = computeEffectiveFeatureFlags(mergedLocal, get().remoteOverrides);

            set({
              localOverrides: mergedLocal,
              flags: nextFlags,
              hydrated: true,
              storageError: nextError,
            });
            if (queued.length > 0) {
              enqueuePersist(mergedLocal);
              await writeChain;
            }
          } catch (error: unknown) {
            // Keep hydrated=false so a transient read failure never overwrites saved storage.
            const message = `Failed to read feature flags: ${errorMessage(error)}`;
            console.warn('[feature-flags] failed to read overrides:', error);
            set({ storageError: message });
          } finally {
            inFlightHydrate = null;
          }
        })();

        return inFlightHydrate;
      },
      setFlag: (id, enabled) => {
        applyLocalMutation({ kind: 'set', id, enabled: Boolean(enabled) });
      },
      resetFlags: () => {
        applyLocalMutation({ kind: 'reset' });
      },
      setRemoteOverrides: (overrides) => {
        const sanitized = sanitizeFeatureFlagOverrides(overrides);
        const nextFlags = computeEffectiveFeatureFlags(get().localOverrides, sanitized);
        set({ remoteOverrides: sanitized, flags: nextFlags });
      },
      isEnabled: (id) => get().flags[id],
    };
  });
}

export const useFeatureFlagsStore = createFeatureFlagsStore(AsyncStorage);
