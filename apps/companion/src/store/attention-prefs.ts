import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  defaultNotificationPreferences,
  type NotificationCategory,
  type NotificationPreferences,
  sanitizeNotificationPreferences,
} from '@farmslot/protocol';

export const ATTENTION_PREFS_STORAGE_KEY = '@farmslot:attentionPrefs';

export interface AttentionPrefs {
  enabled: boolean;
  sound: boolean;
  haptics: boolean;
}

export interface AttentionPrefsStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
}

export interface AttentionPrefsStore extends NotificationPreferences {
  initialized: boolean;
  storageError: string | null;
  init: () => Promise<void>;
  setEnabled: (value: boolean) => void;
  setSound: (value: boolean) => void;
  setHaptics: (value: boolean) => void;
  setCategory: (category: NotificationCategory, enabled: boolean) => void;
  setWatchlistOnly: (value: boolean) => void;
  snooze: (durationMs: number, nowMs?: number) => void;
  clearSnooze: () => void;
  resetPrefs: () => void;
}

type PendingMutation =
  | { kind: 'enabled'; value: boolean }
  | { kind: 'sound'; value: boolean }
  | { kind: 'haptics'; value: boolean }
  | { kind: 'category'; category: NotificationCategory; enabled: boolean }
  | { kind: 'watchlistOnly'; value: boolean }
  | { kind: 'snooze'; snoozedUntilMs: number | null }
  | { kind: 'reset' };

function applyMutation(
  prefs: NotificationPreferences,
  mutation: PendingMutation,
): NotificationPreferences {
  switch (mutation.kind) {
    case 'enabled':
      return { ...prefs, enabled: mutation.value };
    case 'sound':
      return { ...prefs, sound: mutation.value };
    case 'haptics':
      return { ...prefs, haptics: mutation.value };
    case 'category':
      return {
        ...prefs,
        categories: {
          ...prefs.categories,
          [mutation.category]: mutation.enabled,
        },
      };
    case 'watchlistOnly':
      return { ...prefs, watchlistOnly: mutation.value };
    case 'snooze':
      return { ...prefs, snoozedUntilMs: mutation.snoozedUntilMs };
    case 'reset':
      return defaultNotificationPreferences();
  }
}

export function selectNotificationPreferences(
  state: Readonly<NotificationPreferences>,
): NotificationPreferences {
  return {
    enabled: state.enabled,
    sound: state.sound,
    haptics: state.haptics,
    backgroundNotifications: state.backgroundNotifications,
    watchlistOnly: state.watchlistOnly,
    snoozedUntilMs: state.snoozedUntilMs,
    categories: { ...state.categories },
  };
}

export function normalizeAttentionPrefs(value: unknown): AttentionPrefs {
  const sanitized = sanitizeNotificationPreferences(value);
  return {
    enabled: sanitized.enabled,
    sound: sanitized.sound,
    haptics: sanitized.haptics,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createAttentionPrefsStore(storage: AttentionPrefsStorage = AsyncStorage) {
  let inFlightInit: Promise<void> | null = null;
  let pendingMutations: PendingMutation[] = [];
  let writeChain: Promise<void> = Promise.resolve();

  return create<AttentionPrefsStore>((set, get) => {
    const enqueuePersist = (prefs: NotificationPreferences): void => {
      const payload = JSON.stringify(prefs);
      writeChain = writeChain.then(async () => {
        try {
          await storage.setItem(ATTENTION_PREFS_STORAGE_KEY, payload);
          if (get().storageError !== null) {
            set({ storageError: null });
          }
        } catch (error: unknown) {
          const message = `Failed to save notification preferences: ${errorMessage(error)}`;
          console.warn('[attention-prefs] failed to persist preferences:', error);
          set({ storageError: message });
        }
      });
    };

    const mutate = (mutation: PendingMutation): void => {
      const next = applyMutation(selectNotificationPreferences(get()), mutation);
      set(next);
      if (!get().initialized) {
        pendingMutations.push(mutation);
        if (!inFlightInit) {
          void get().init();
        }
        return;
      }
      enqueuePersist(next);
    };

    return {
      ...defaultNotificationPreferences(),
      initialized: false,
      storageError: null,
      init: () => {
        if (get().initialized) return Promise.resolve();
        if (inFlightInit) return inFlightInit;

        inFlightInit = (async () => {
          try {
            const raw = await storage.getItem(ATTENTION_PREFS_STORAGE_KEY);
            let stored: NotificationPreferences;
            if (raw) {
              try {
                stored = sanitizeNotificationPreferences(JSON.parse(raw));
              } catch (parseError: unknown) {
                console.warn(
                  '[attention-prefs] ignoring malformed stored preferences:',
                  parseError,
                );
                stored = defaultNotificationPreferences();
              }
            } else {
              stored = defaultNotificationPreferences();
            }

            const queued = pendingMutations;
            pendingMutations = [];
            const merged = queued.reduce<NotificationPreferences>(
              (acc, item) => applyMutation(acc, item),
              stored,
            );

            set({ ...merged, initialized: true, storageError: null });
            if (queued.length > 0) {
              enqueuePersist(merged);
              await writeChain;
            }
          } catch (error: unknown) {
            const message = `Failed to read notification preferences: ${errorMessage(error)}`;
            console.warn('[attention-prefs] failed to read stored preferences:', error);
            set({ storageError: message });
          } finally {
            inFlightInit = null;
          }
        })();

        return inFlightInit;
      },
      setEnabled: (enabled) => {
        mutate({ kind: 'enabled', value: Boolean(enabled) });
      },
      setSound: (sound) => {
        mutate({ kind: 'sound', value: Boolean(sound) });
      },
      setHaptics: (haptics) => {
        mutate({ kind: 'haptics', value: Boolean(haptics) });
      },
      setCategory: (category, enabled) => {
        mutate({ kind: 'category', category, enabled: Boolean(enabled) });
      },
      setWatchlistOnly: (value) => {
        mutate({ kind: 'watchlistOnly', value: Boolean(value) });
      },
      snooze: (durationMs, nowMs = Date.now()) => {
        const snoozedUntilMs =
          Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(nowMs + durationMs) : null;
        mutate({ kind: 'snooze', snoozedUntilMs });
      },
      clearSnooze: () => {
        mutate({ kind: 'snooze', snoozedUntilMs: null });
      },
      resetPrefs: () => {
        mutate({ kind: 'reset' });
      },
    };
  });
}

export const useAttentionPrefsStore = createAttentionPrefsStore(AsyncStorage);
