import { create } from 'zustand';

import type { ToastInput } from '../lib/toast';

import type { AppUpdateStatus } from './app-updates-model';

/** How one OTA check ended. `busy` means expo-updates was already working and nothing was checked. */
export type OtaCheckOutcome = 'up-to-date' | 'ready' | 'error' | 'disabled' | 'busy';

/** What a finished Check Now tells the user, over the OTA and the store check together. */
export type UpdateCheckResult = 'up-to-date' | 'store-available' | 'ota-ready' | 'error';

/** A check often answers in a few milliseconds; shorter than this, the tap looks ignored. */
export const MIN_CHECK_BUSY_MS = 350;

export interface CompanionUpdateCheckStore {
  /** A Check Now is running, its minimum busy time included. */
  running: boolean;
  /** When the last Check Now settled, in epoch milliseconds. */
  settledAt: number | null;
  result: UpdateCheckResult | null;
  /** Runs one check; null when one is already running or nothing could be checked. */
  run: (check: () => Promise<UpdateCheckResult | null>) => Promise<UpdateCheckResult | null>;
}

/** Shared by the Settings hero and the System sheet, so both show the same check. */
export function createCompanionUpdateCheckStore({ minBusyMs = MIN_CHECK_BUSY_MS } = {}) {
  return create<CompanionUpdateCheckStore>((set, get) => ({
    running: false,
    settledAt: null,
    result: null,
    run: async (check) => {
      if (get().running) return null;
      set({ running: true, result: null });
      try {
        const [result] = await Promise.all([
          check(),
          new Promise((resolve) => setTimeout(resolve, minBusyMs)),
        ]);
        if (result) set({ result, settledAt: Date.now() });
        return result;
      } finally {
        set({ running: false });
      }
    },
  }));
}

/** A found update outranks a failed half of the check: it is still there to install. */
export function settleUpdateCheck(input: {
  ota: OtaCheckOutcome;
  storeVersion: string | null;
  storeFailed: boolean;
}): UpdateCheckResult | null {
  if (input.ota === 'ready') return 'ota-ready';
  if (input.storeVersion) return 'store-available';
  if (input.ota === 'error' || input.storeFailed) return 'error';
  return input.ota === 'busy' ? null : 'up-to-date';
}

export function updateCheckToast(
  result: UpdateCheckResult,
  versions: { installed: string; store: string | null },
): ToastInput {
  switch (result) {
    case 'ota-ready':
      return { tone: 'success', title: 'Update ready - tap Restart', placement: 'bottom' };
    case 'store-available':
      return {
        tone: 'info',
        title: `Farmslot ${versions.store} available in store`,
        placement: 'bottom',
      };
    case 'error':
      return { tone: 'error', title: 'Could not check for updates', placement: 'bottom' };
    case 'up-to-date':
      return {
        tone: 'success',
        title: `No update available on ${versions.installed}`,
        placement: 'bottom',
      };
  }
}

/** The OTA status to show while either check runs; a pending restart stays visible. */
export function displayedUpdateStatus(ota: AppUpdateStatus, checking: boolean): AppUpdateStatus {
  return checking && (ota === 'idle' || ota === 'error') ? 'checking' : ota;
}

/** A clock time, since the line does not tick while Settings stays open. */
export function formatLastChecked(checkedAt: number | null, now = Date.now()): string {
  if (checkedAt === null) return 'Last checked: never';
  const date = new Date(checkedAt);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === new Date(now).toDateString()) return `Last checked: today, ${time}`;
  const day = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `Last checked: ${day}, ${time}`;
}
