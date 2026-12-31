import React, { useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { type CheckUpdatesOptions, useAppUpdates } from '../hooks/useAppUpdates';
import { useAppUpdatesStore } from '../store/app-updates';
import {
  type AppUpdateStatus,
  FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
  PERIODIC_UPDATE_POLL_INTERVAL_MS,
  shouldPollForUpdates,
} from '../store/app-updates-model';

export interface AppStateSubscriptionLike {
  remove: () => void;
}

export interface AppStateAdapter {
  readonly currentState: AppStateStatus | string | null | undefined;
  addEventListener: (
    type: 'change',
    listener: (state: AppStateStatus) => void,
  ) => AppStateSubscriptionLike;
}

export type PollingTimerHandle = ReturnType<typeof setInterval> | number;

export interface AttachAppUpdatesPollingOptions {
  appState?: AppStateAdapter;
  getStatus: () => AppUpdateStatus;
  getLastCheckedAt: () => number | null;
  isCheckInFlight: () => boolean;
  checkUpdates: (options?: CheckUpdatesOptions) => Promise<unknown>;
  resetDismissal: () => void;
  now?: () => number;
  foregroundMinIntervalMs?: number;
  periodicIntervalMs?: number;
  setIntervalFn?: (callback: () => void, ms: number) => PollingTimerHandle;
  clearIntervalFn?: (handle: PollingTimerHandle) => void;
}

export interface AppUpdatesMonitorProps {
  /** Hold the initial cold-launch check until workspace access has settled (e.g. !initializing). */
  coldLaunchReady?: boolean;
  /** Only allow cold-launch auto-reload on signed-in workspaces, never during pairing/sign-in. */
  allowColdLaunchAutoReload?: boolean;
}

export function resolveColdLaunchUpdateCheck(input: {
  hasChecked: boolean;
  coldLaunchReady: boolean;
  status: AppUpdateStatus;
  allowColdLaunchAutoReload: boolean;
}): CheckUpdatesOptions | null {
  if (input.hasChecked || !input.coldLaunchReady || input.status === 'disabled') return null;
  return {
    silent: true,
    reloadWhenDownloaded: input.allowColdLaunchAutoReload,
  };
}

function isStatusBusy(status: AppUpdateStatus, inFlightCheck: boolean): boolean {
  return (
    inFlightCheck || status === 'checking' || status === 'downloading' || status === 'restarting'
  );
}

/**
 * Attaches foreground-resume and active-periodic OTA polling without ever
 * auto-reloading during an interactive session (`reloadWhenDownloaded: false`).
 * Skips automatic polling once an update is already `downloaded`.
 */
export function attachAppUpdatesPolling({
  appState = AppState,
  getStatus,
  getLastCheckedAt,
  isCheckInFlight,
  checkUpdates,
  resetDismissal,
  now = Date.now,
  foregroundMinIntervalMs = FOREGROUND_UPDATE_POLL_MIN_INTERVAL_MS,
  periodicIntervalMs = PERIODIC_UPDATE_POLL_INTERVAL_MS,
  setIntervalFn = (callback, ms) => setInterval(callback, ms),
  clearIntervalFn = (handle) => clearInterval(handle),
}: AttachAppUpdatesPollingOptions): () => void {
  let previousState = appState.currentState;

  const subscription = appState.addEventListener('change', (nextState) => {
    const wasBackgrounded = previousState !== 'active';
    previousState = nextState;
    if (!wasBackgrounded || nextState !== 'active') return;

    const status = getStatus();
    if (status === 'downloaded') {
      resetDismissal();
    }

    if (
      shouldPollForUpdates({
        nowMs: now(),
        lastCheckedAtMs: getLastCheckedAt(),
        minIntervalMs: foregroundMinIntervalMs,
        busy: isStatusBusy(status, isCheckInFlight()),
        updatesEnabled: status !== 'disabled',
        status,
      })
    ) {
      void checkUpdates({ silent: true, reloadWhenDownloaded: false });
    }
  });

  const intervalId = setIntervalFn(() => {
    if (appState.currentState !== 'active') return;
    const status = getStatus();
    if (
      shouldPollForUpdates({
        nowMs: now(),
        lastCheckedAtMs: getLastCheckedAt(),
        minIntervalMs: periodicIntervalMs,
        busy: isStatusBusy(status, isCheckInFlight()),
        updatesEnabled: status !== 'disabled',
        status,
      })
    ) {
      void checkUpdates({ silent: true, reloadWhenDownloaded: false });
    }
  }, periodicIntervalMs);

  return () => {
    subscription.remove();
    clearIntervalFn(intervalId);
  };
}

export const AppUpdatesMonitor = React.memo(function AppUpdatesMonitor({
  coldLaunchReady = true,
  allowColdLaunchAutoReload = false,
}: AppUpdatesMonitorProps) {
  const { checkUpdates, resetDismissal, status } = useAppUpdates();
  const hasCheckedForUpdates = useRef(false);
  const checkUpdatesRef = useRef(checkUpdates);
  const resetDismissalRef = useRef(resetDismissal);
  const statusRef = useRef(status);

  checkUpdatesRef.current = checkUpdates;
  resetDismissalRef.current = resetDismissal;
  statusRef.current = status;

  useEffect(() => {
    const nextOptions = resolveColdLaunchUpdateCheck({
      hasChecked: hasCheckedForUpdates.current,
      coldLaunchReady,
      status: statusRef.current,
      allowColdLaunchAutoReload,
    });
    if (!nextOptions) return;
    hasCheckedForUpdates.current = true;
    void checkUpdatesRef.current(nextOptions);
  }, [allowColdLaunchAutoReload, coldLaunchReady]);

  useEffect(() => {
    return attachAppUpdatesPolling({
      getStatus: () => statusRef.current,
      getLastCheckedAt: () => useAppUpdatesStore.getState().lastCheckedAt,
      isCheckInFlight: () => useAppUpdatesStore.getState().inFlightCheck,
      checkUpdates: (options) => checkUpdatesRef.current(options),
      resetDismissal: () => resetDismissalRef.current(),
    });
  }, []);

  return null;
});
