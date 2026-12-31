import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';
import { useCallback, useEffect, useMemo } from 'react';

import { getCompanionEnvironment } from '../lib/app-environment';
import { useAppUpdatesStore } from '../store/app-updates';
import {
  type AppUpdateStatus,
  extractDownloadedUpdateSummary,
  parseUpdateRestartAttempt,
  shouldShowUpdateBanner,
  shouldSkipAutoReloadForAttempt,
  type UpdateRestartAttempt,
} from '../store/app-updates-model';
import type { OtaCheckOutcome } from '../store/companion-update-check-model';

export type { AppUpdateStatus };

const UPDATE_RESTART_ATTEMPT_KEY = '@farmslot:updateRestartAttempt';
const UPDATE_RELOAD_SETTLE_MS = 250;

export interface CheckUpdatesOptions {
  silent?: boolean;
  reloadWhenDownloaded?: boolean;
}

export interface AppUpdatesState {
  status: AppUpdateStatus;
  message: string;
  currentUpdateId?: string;
  channel?: string;
  runtimeVersion?: string;
  isEmbeddedLaunch: boolean;
  isEmergencyLaunch: boolean;
  downloadedUpdateId: string | null;
  downloadedUpdateMessage: string | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  checkedUpToDate: boolean;
  bannerVisible: boolean;
  checkUpdates: (options?: CheckUpdatesOptions) => Promise<OtaCheckOutcome>;
  reloadDownloadedUpdate: () => Promise<void>;
  dismissBanner: () => void;
  resetDismissal: () => void;
}

const inspectedRestartAttempts = new Set<string>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves once no OTA check is running. */
function otaCheckSettled(): Promise<void> {
  return new Promise((resolve) => {
    if (!useAppUpdatesStore.getState().inFlightCheck) return resolve();
    const unsubscribe = useAppUpdatesStore.subscribe((state) => {
      if (state.inFlightCheck) return;
      unsubscribe();
      resolve();
    });
  });
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The server offered an update, but everything it holds is already here. */
function settleWithoutNewBundle(hasDownloadedUpdate: boolean): OtaCheckOutcome {
  const store = useAppUpdatesStore.getState();
  if (hasDownloadedUpdate) {
    store.setStatusAndMessage('downloaded', 'Update already downloaded. Tap Restart to apply.');
    return 'ready';
  }
  store.setCheckedUpToDate(true);
  store.setStatusAndMessage('idle', 'No newer OTA bundle was downloaded.');
  return 'up-to-date';
}

function settleFailedOtaCheck(
  error: unknown,
  { silent, hasDownloadedUpdate }: { silent: boolean; hasDownloadedUpdate: boolean },
): OtaCheckOutcome {
  console.warn('[app-updates] OTA update check failed:', error);
  const errorDetail = `Update check failed: ${getErrorMessage(error)}`;
  const store = useAppUpdatesStore.getState();
  store.setLastError(errorDetail);
  if (silent) {
    // Silent background checks fail softly without raising a red Settings badge.
    store.setManualStatus(hasDownloadedUpdate ? 'downloaded' : 'idle');
  } else if (hasDownloadedUpdate) {
    store.setStatusAndMessage('downloaded', errorDetail);
  } else {
    store.setCheckedUpToDate(false);
    store.setStatusAndMessage('error', errorDetail);
  }
  return hasDownloadedUpdate ? 'ready' : 'error';
}

/** Narrow status-only hook for navigation chrome (e.g. tab badges) without subscribing to banner/message fields. */
export function useAppUpdateStatus(): AppUpdateStatus {
  const manualStatus = useAppUpdatesStore((s) => s.manualStatus);
  const updatesState = Updates.useUpdates();
  const updatesEnabled = Updates.isEnabled && !__DEV__;
  return useMemo<AppUpdateStatus>(() => {
    if (!updatesEnabled) return 'disabled';
    if (updatesState.isRestarting || manualStatus === 'restarting') return 'restarting';
    if (updatesState.isDownloading || manualStatus === 'downloading') return 'downloading';
    if (updatesState.isChecking || manualStatus === 'checking') return 'checking';
    if (updatesState.downloadedUpdate || manualStatus === 'downloaded') return 'downloaded';
    if (manualStatus === 'error') return 'error';
    return 'idle';
  }, [
    manualStatus,
    updatesEnabled,
    updatesState.downloadedUpdate,
    updatesState.isChecking,
    updatesState.isDownloading,
    updatesState.isRestarting,
  ]);
}

export function useAppUpdates(): AppUpdatesState {
  const environment = getCompanionEnvironment();
  const manualStatus = useAppUpdatesStore((s) => s.manualStatus);
  const storeMessage = useAppUpdatesStore((s) => s.message);
  const storeDownloadedUpdateId = useAppUpdatesStore((s) => s.downloadedUpdateId);
  const storeDownloadedUpdateMessage = useAppUpdatesStore((s) => s.downloadedUpdateMessage);
  const lastCheckedAt = useAppUpdatesStore((s) => s.lastCheckedAt);
  const lastError = useAppUpdatesStore((s) => s.lastError);
  const checkedUpToDate = useAppUpdatesStore((s) => s.checkedUpToDate);
  const dismissedBannerUpdateId = useAppUpdatesStore((s) => s.dismissedBannerUpdateId);

  const updatesState = Updates.useUpdates();
  const updatesEnabled = Updates.isEnabled && !__DEV__;
  const currentUpdateId = updatesState.currentlyRunning.updateId ?? Updates.updateId ?? undefined;

  const nativeDownloadedSummary = useMemo(() => {
    const info = updatesState.downloadedUpdate;
    if (!info || info.type !== Updates.UpdateInfoType.NEW) return null;
    return extractDownloadedUpdateSummary(info.manifest, info.updateId);
  }, [updatesState.downloadedUpdate]);

  const downloadedUpdateId = nativeDownloadedSummary?.updateId ?? storeDownloadedUpdateId;
  const downloadedUpdateMessage = nativeDownloadedSummary?.message ?? storeDownloadedUpdateMessage;

  useEffect(() => {
    if (!nativeDownloadedSummary) return;
    const state = useAppUpdatesStore.getState();
    if (
      state.downloadedUpdateId !== nativeDownloadedSummary.updateId ||
      (nativeDownloadedSummary.message !== null &&
        state.downloadedUpdateMessage !== nativeDownloadedSummary.message)
    ) {
      state.setDownloadedUpdate(nativeDownloadedSummary);
    }
  }, [nativeDownloadedSummary]);

  const status = useMemo<AppUpdateStatus>(() => {
    if (!updatesEnabled) return 'disabled';
    if (updatesState.isRestarting || manualStatus === 'restarting') return 'restarting';
    if (updatesState.isDownloading || manualStatus === 'downloading') return 'downloading';
    if (updatesState.isChecking || manualStatus === 'checking') return 'checking';
    if (updatesState.downloadedUpdate || manualStatus === 'downloaded') return 'downloaded';
    if (manualStatus === 'error') return 'error';
    return 'idle';
  }, [manualStatus, updatesEnabled, updatesState]);

  const message = !updatesEnabled
    ? __DEV__
      ? 'OTA updates are disabled in development.'
      : 'Expo Updates are disabled.'
    : storeMessage;

  useEffect(() => {
    if (!updatesEnabled) return;
    const inspectionKey = currentUpdateId ?? '__embedded__';
    if (inspectedRestartAttempts.has(inspectionKey)) return;

    let disposed = false;
    const clearCompletedRestartAttempt = async () => {
      try {
        const rawAttempt = await AsyncStorage.getItem(UPDATE_RESTART_ATTEMPT_KEY);
        if (disposed) return;
        inspectedRestartAttempts.add(inspectionKey);
        if (!rawAttempt) return;
        const attempt = parseUpdateRestartAttempt(rawAttempt);
        if (attempt?.targetUpdateId && attempt.targetUpdateId === currentUpdateId) {
          await AsyncStorage.removeItem(UPDATE_RESTART_ATTEMPT_KEY);
          if (!disposed) {
            useAppUpdatesStore.getState().setMessage('Updated to the latest OTA bundle.');
          }
        }
      } catch (error) {
        console.warn('[app-updates] failed to inspect previous update restart:', error);
        if (!disposed) {
          inspectedRestartAttempts.add(inspectionKey);
          const errorDetail = `Could not inspect previous update restart: ${getErrorMessage(error)}`;
          const store = useAppUpdatesStore.getState();
          store.setLastError(errorDetail);
          store.setStatusAndMessage('error', errorDetail);
        }
      }
    };
    void clearCompletedRestartAttempt();
    return () => {
      disposed = true;
    };
  }, [currentUpdateId, updatesEnabled]);

  const restartWithUpdate = useCallback(
    async (targetUpdateId?: string) => {
      const store = useAppUpdatesStore.getState();
      if (!updatesEnabled) {
        store.setStatusAndMessage('disabled', 'OTA updates are disabled for this runtime.');
        return;
      }

      store.setLastError(null);
      store.setStatusAndMessage('restarting', 'Restarting Farmslot to finish the update…');
      try {
        await AsyncStorage.setItem(
          UPDATE_RESTART_ATTEMPT_KEY,
          JSON.stringify({
            attemptedAt: new Date().toISOString(),
            currentUpdateId,
            targetUpdateId,
          } satisfies UpdateRestartAttempt),
        );
        await sleep(UPDATE_RELOAD_SETTLE_MS);
        await Updates.showReloadScreen({
          reloadScreenOptions: {
            backgroundColor: environment.appAccentColor,
            fade: true,
            spinner: { enabled: true, color: '#ffffff', size: 'large' },
          },
        });
        await Updates.reloadAsync({
          reloadScreenOptions: {
            backgroundColor: environment.appAccentColor,
            fade: true,
            spinner: { enabled: true, color: '#ffffff', size: 'large' },
          },
        });
      } catch (error) {
        console.warn('[app-updates] failed to restart with downloaded update:', error);
        const errorDetail = `Failed to restart with downloaded update: ${getErrorMessage(error)}`;
        const nextStore = useAppUpdatesStore.getState();
        nextStore.setLastError(errorDetail);
        nextStore.setStatusAndMessage('error', errorDetail);
      }
    },
    [currentUpdateId, environment.appAccentColor, updatesEnabled],
  );

  const reloadDownloadedUpdate = useCallback(async () => {
    const store = useAppUpdatesStore.getState();
    const hasPendingUpdate = Boolean(
      updatesState.downloadedUpdate ||
      downloadedUpdateId !== null ||
      store.manualStatus === 'downloaded',
    );
    if (!hasPendingUpdate) {
      store.setStatusAndMessage('idle', 'No downloaded update is ready to install.');
      return;
    }
    await restartWithUpdate(downloadedUpdateId ?? undefined);
  }, [downloadedUpdateId, restartWithUpdate, updatesState.downloadedUpdate]);

  const checkUpdates = useCallback(
    async (options: CheckUpdatesOptions = {}): Promise<OtaCheckOutcome> => {
      // A background poll can start just before the tap; its answer is silent, so ask again after it.
      if (!options.silent) await otaCheckSettled();
      const store = useAppUpdatesStore.getState();
      if (!updatesEnabled) {
        store.setManualStatus('disabled');
        if (!options.silent) {
          store.setMessage('OTA updates are disabled for this runtime.');
        }
        return 'disabled';
      }
      if (
        store.inFlightCheck ||
        status === 'checking' ||
        status === 'downloading' ||
        status === 'restarting'
      ) {
        return 'busy';
      }

      const hasDownloadedUpdate = Boolean(
        updatesState.downloadedUpdate ||
        store.downloadedUpdateId !== null ||
        store.manualStatus === 'downloaded',
      );
      if (options.silent && hasDownloadedUpdate) {
        return 'ready';
      }

      // Record check start timestamp so periodic 15-minute polls stay on cadence
      // instead of drifting past the throttle window when network calls take time.
      store.setLastCheckedAt(Date.now());
      store.setInFlightCheck(true);
      store.setManualStatus('checking');
      if (!options.silent) {
        store.setLastError(null);
        store.setMessage('Checking for OTA updates…');
      }

      try {
        const result = await Updates.checkForUpdateAsync();
        const nextStore = useAppUpdatesStore.getState();
        nextStore.setLastError(null);

        if (!result.isAvailable && !result.isRollBackToEmbedded) {
          if (hasDownloadedUpdate) {
            nextStore.setManualStatus('downloaded');
            if (!options.silent) {
              nextStore.setMessage('Update already downloaded. Tap Restart to apply.');
            }
          } else {
            nextStore.setManualStatus('idle');
            if (!options.silent) {
              nextStore.setCheckedUpToDate(true);
              nextStore.setMessage(`Already up to date on ${Updates.channel ?? 'this channel'}.`);
            }
          }
          return hasDownloadedUpdate ? 'ready' : 'up-to-date';
        }

        nextStore.setStatusAndMessage('downloading', 'Downloading OTA update…');
        const fetchResult = await Updates.fetchUpdateAsync();
        if (fetchResult.isNew || fetchResult.isRollBackToEmbedded) {
          const summary = extractDownloadedUpdateSummary(
            fetchResult.isNew ? fetchResult.manifest : undefined,
          );
          const downloadedStore = useAppUpdatesStore.getState();
          // setDownloadedUpdate preserves banner dismissal for an identical updateId
          // and automatically clears dismissal when a genuinely newer updateId lands.
          downloadedStore.setDownloadedUpdate(summary);

          let shouldAutoReload = Boolean(options.reloadWhenDownloaded);
          if (shouldAutoReload) {
            try {
              const rawAttempt = await AsyncStorage.getItem(UPDATE_RESTART_ATTEMPT_KEY);
              const priorAttempt = parseUpdateRestartAttempt(rawAttempt);
              if (
                shouldSkipAutoReloadForAttempt({
                  attempt: priorAttempt,
                  currentUpdateId,
                  targetUpdateId: summary.updateId,
                  nowMs: Date.now(),
                })
              ) {
                console.warn(
                  '[app-updates] skipping automatic reload after recent failed attempt for update:',
                  summary.updateId,
                );
                shouldAutoReload = false;
              }
            } catch (attemptError) {
              console.warn(
                '[app-updates] failed to inspect prior restart attempt before auto-reload; leaving banner for manual restart:',
                attemptError,
              );
              shouldAutoReload = false;
            }
          }

          downloadedStore.setStatusAndMessage(
            'downloaded',
            shouldAutoReload
              ? 'Update downloaded. Restarting Farmslot…'
              : 'Update downloaded. Tap Restart to apply.',
          );
          if (shouldAutoReload) {
            await restartWithUpdate(summary.updateId ?? undefined);
          }
          return 'ready';
        }

        return settleWithoutNewBundle(hasDownloadedUpdate);
      } catch (error) {
        return settleFailedOtaCheck(error, {
          silent: Boolean(options.silent),
          hasDownloadedUpdate,
        });
      } finally {
        useAppUpdatesStore.getState().setInFlightCheck(false);
      }
    },
    [currentUpdateId, restartWithUpdate, status, updatesEnabled, updatesState.downloadedUpdate],
  );

  const dismissBanner = useCallback(() => {
    useAppUpdatesStore.getState().dismissBanner(downloadedUpdateId);
  }, [downloadedUpdateId]);

  const resetDismissal = useCallback(() => {
    useAppUpdatesStore.getState().resetDismissal();
  }, []);

  const bannerVisible = useMemo(
    () =>
      shouldShowUpdateBanner({
        status,
        downloadedUpdateId,
        dismissedBannerUpdateId,
      }),
    [dismissedBannerUpdateId, downloadedUpdateId, status],
  );

  return {
    status,
    message,
    currentUpdateId,
    channel: updatesState.currentlyRunning.channel ?? Updates.channel ?? undefined,
    runtimeVersion:
      updatesState.currentlyRunning.runtimeVersion ?? Updates.runtimeVersion ?? undefined,
    isEmbeddedLaunch: updatesState.currentlyRunning.isEmbeddedLaunch,
    isEmergencyLaunch: updatesState.currentlyRunning.isEmergencyLaunch,
    downloadedUpdateId,
    downloadedUpdateMessage,
    lastCheckedAt,
    lastError,
    checkedUpToDate,
    bannerVisible,
    checkUpdates,
    reloadDownloadedUpdate,
    dismissBanner,
    resetDismissal,
  };
}
