import { create } from 'zustand';

import {
  checkLatestNativeVersion,
  NATIVE_UPDATE_DISMISSED_KEY,
  type NativeUpdateCheckOptions,
} from '../lib/native-update-check';

export type NativeUpdateCheckStatus = 'idle' | 'checking' | 'checked' | 'failed';

export interface NativeUpdateStore {
  status: NativeUpdateCheckStatus;
  latestVersion: string | null;
  dismissedVersion: string | null;
  refresh: (options?: { force?: boolean }) => Promise<void>;
  dismiss: (version: string) => Promise<void>;
}

/** Shared by the banner and Settings, so both show one check and one dismissal. */
export function createNativeUpdateStore(options: Omit<NativeUpdateCheckOptions, 'force'>) {
  const { storage } = options;
  let inFlight: { force: boolean; done: Promise<void> } | null = null;

  return create<NativeUpdateStore>((set, get) => {
    const readDismissedVersion = async (): Promise<string | null> => {
      try {
        return await storage.getItem(NATIVE_UPDATE_DISMISSED_KEY);
      } catch {
        // Unreadable storage shows the banner again, which the user can dismiss again.
        return null;
      }
    };

    const run = async (force: boolean) => {
      set({ status: 'checking' });
      const [stored, result] = await Promise.all([
        readDismissedVersion(),
        checkLatestNativeVersion({ ...options, force }),
      ]);
      set({
        status: result.confirmed ? 'checked' : 'failed',
        latestVersion: result.latestVersion,
        // A dismissal made while this check ran is newer than the one it read.
        dismissedVersion: get().dismissedVersion ?? stored,
      });
    };

    return {
      status: 'idle',
      latestVersion: null,
      dismissedVersion: null,
      refresh: ({ force = false } = {}) => {
        // A cached check cannot answer a forced one, so the forced one runs after it.
        if (inFlight && (inFlight.force || !force)) return inFlight.done;
        const previous = inFlight?.done ?? Promise.resolve();
        const entry = {
          force,
          done: previous
            .then(() => run(force))
            .finally(() => {
              if (inFlight === entry) inFlight = null;
            }),
        };
        inFlight = entry;
        return entry.done;
      },
      dismiss: async (version) => {
        set({ dismissedVersion: version });
        try {
          await storage.setItem(NATIVE_UPDATE_DISMISSED_KEY, version);
        } catch (error) {
          // Still dismissed for this launch; the banner returns on the next one.
          console.warn('[native-update] could not save the dismissed version:', error);
        }
      },
    };
  });
}
