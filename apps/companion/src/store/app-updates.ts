import { create } from 'zustand';

import {
  type AppUpdateStatus,
  bannerDismissKeyForUpdate,
  type DownloadedUpdateSummary,
} from './app-updates-model';

export interface AppUpdatesStoreState {
  manualStatus: AppUpdateStatus;
  message: string;
  downloadedUpdateId: string | null;
  downloadedUpdateMessage: string | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  checkedUpToDate: boolean;
  dismissedBannerUpdateId: string | null;
  inFlightCheck: boolean;
}

export interface AppUpdatesStore extends AppUpdatesStoreState {
  setManualStatus: (status: AppUpdateStatus) => void;
  setMessage: (message: string) => void;
  setStatusAndMessage: (status: AppUpdateStatus, message: string) => void;
  setDownloadedUpdate: (summary: DownloadedUpdateSummary) => void;
  setLastCheckedAt: (timestampMs: number | null) => void;
  setLastError: (error: string | null) => void;
  setCheckedUpToDate: (upToDate: boolean) => void;
  setInFlightCheck: (inFlight: boolean) => void;
  dismissBanner: (updateId?: string | null) => void;
  resetDismissal: () => void;
  reset: () => void;
}

const INITIAL_STATE: AppUpdatesStoreState = {
  manualStatus: 'idle',
  message: 'Updates are ready.',
  downloadedUpdateId: null,
  downloadedUpdateMessage: null,
  lastCheckedAt: null,
  lastError: null,
  checkedUpToDate: false,
  dismissedBannerUpdateId: null,
  inFlightCheck: false,
};

export function createAppUpdatesStore() {
  return create<AppUpdatesStore>((set, get) => ({
    ...INITIAL_STATE,
    setManualStatus: (manualStatus) => set({ manualStatus }),
    setMessage: (message) => set({ message }),
    setStatusAndMessage: (manualStatus, message) => set({ manualStatus, message }),
    setDownloadedUpdate: ({ updateId, message }) =>
      set((state) => {
        const nextUpdateId = updateId ?? state.downloadedUpdateId;
        const nextMessage = message ?? state.downloadedUpdateMessage;
        const isNewerUpdate =
          nextUpdateId !== null &&
          state.dismissedBannerUpdateId !== null &&
          state.dismissedBannerUpdateId !== bannerDismissKeyForUpdate(nextUpdateId);
        return {
          downloadedUpdateId: nextUpdateId,
          downloadedUpdateMessage: nextMessage,
          lastError: null,
          checkedUpToDate: false,
          dismissedBannerUpdateId: isNewerUpdate ? null : state.dismissedBannerUpdateId,
        };
      }),
    setLastCheckedAt: (lastCheckedAt) => set({ lastCheckedAt }),
    setLastError: (lastError) => set({ lastError }),
    setCheckedUpToDate: (checkedUpToDate) => set({ checkedUpToDate }),
    setInFlightCheck: (inFlightCheck) => set({ inFlightCheck }),
    dismissBanner: (updateId) => {
      const targetId = updateId !== undefined ? updateId : get().downloadedUpdateId;
      set({ dismissedBannerUpdateId: bannerDismissKeyForUpdate(targetId) });
    },
    resetDismissal: () => {
      if (get().dismissedBannerUpdateId !== null) {
        set({ dismissedBannerUpdateId: null });
      }
    },
    reset: () => set({ ...INITIAL_STATE }),
  }));
}

export const useAppUpdatesStore = createAppUpdatesStore();
