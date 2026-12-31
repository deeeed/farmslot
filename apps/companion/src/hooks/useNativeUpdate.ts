import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';
import { useCallback } from 'react';
import { Linking, Platform } from 'react-native';

import { getCompanionEnvironment } from '../lib/app-environment';
import { dismissToast, showToast, toast } from '../lib/feedback';
import { availableNativeUpdate, nativeStoreUrl } from '../lib/native-update-check';
import {
  createCompanionUpdateCheckStore,
  displayedUpdateStatus,
  settleUpdateCheck,
  updateCheckToast,
} from '../store/companion-update-check-model';
import {
  createNativeUpdateStore,
  type NativeUpdateCheckStatus,
} from '../store/native-update-model';

import { useAppUpdates } from './useAppUpdates';

const useNativeUpdateStore = createNativeUpdateStore({ storage: AsyncStorage });
const useCompanionUpdateCheckStore = createCompanionUpdateCheckStore();

export interface NativeUpdateState {
  /** Only the production app has a store listing; other variants never check. */
  supported: boolean;
  status: NativeUpdateCheckStatus;
  installedVersion: string;
  availableVersion: string | null;
  dismissed: boolean;
  refresh: (options?: { force?: boolean }) => Promise<void>;
  dismiss: () => void;
  openStore: () => void;
}

export function useNativeUpdate(): NativeUpdateState {
  const { isProduction, runtimeVersion } = getCompanionEnvironment();
  const status = useNativeUpdateStore((s) => s.status);
  const latestVersion = useNativeUpdateStore((s) => s.latestVersion);
  const dismissedVersion = useNativeUpdateStore((s) => s.dismissedVersion);
  const refresh = useNativeUpdateStore((s) => s.refresh);
  const dismissVersion = useNativeUpdateStore((s) => s.dismiss);

  // The binary's own version: an OTA bundle runs only on the runtime it was built for.
  const installedVersion = Updates.runtimeVersion ?? runtimeVersion;
  const availableVersion = isProduction
    ? availableNativeUpdate(installedVersion, latestVersion)
    : null;

  const dismiss = useCallback(() => {
    if (availableVersion) void dismissVersion(availableVersion);
  }, [availableVersion, dismissVersion]);

  const openStore = useCallback(() => {
    void Linking.openURL(nativeStoreUrl(Platform.OS)).catch((error: Error) =>
      toast.error('Cannot open the store', error.message),
    );
  }, []);

  return {
    supported: isProduction,
    status,
    installedVersion,
    availableVersion,
    dismissed: availableVersion !== null && availableVersion === dismissedVersion,
    refresh,
    dismiss,
    openStore,
  };
}

/** The last Check Now answer, replaced when the next check starts. */
let checkToastId: number | null = null;

/** OTA and store updates together, for the places in Settings that check and report both. */
export function useCompanionUpdates() {
  const ota = useAppUpdates();
  const native = useNativeUpdate();
  const running = useCompanionUpdateCheckStore((s) => s.running);
  const settledAt = useCompanionUpdateCheckStore((s) => s.settledAt);
  const result = useCompanionUpdateCheckStore((s) => s.result);
  const { checkUpdates } = ota;
  const { supported, installedVersion, refresh } = native;

  const checking = running || ota.status === 'checking' || native.status === 'checking';

  const checkNow = useCallback(async () => {
    if (useCompanionUpdateCheckStore.getState().running) return;
    if (checkToastId !== null) dismissToast(checkToastId);
    const storeVersion = () =>
      supported
        ? availableNativeUpdate(installedVersion, useNativeUpdateStore.getState().latestVersion)
        : null;
    const settled = await useCompanionUpdateCheckStore.getState().run(async () => {
      const [otaOutcome] = await Promise.all([
        checkUpdates({ silent: false }),
        supported ? refresh({ force: true }) : undefined,
      ]);
      return settleUpdateCheck({
        ota: otaOutcome,
        storeVersion: storeVersion(),
        storeFailed: supported && useNativeUpdateStore.getState().status === 'failed',
      });
    });
    if (!settled) return;
    checkToastId = showToast(
      updateCheckToast(settled, { installed: installedVersion, store: storeVersion() }),
    );
  }, [checkUpdates, installedVersion, refresh, supported]);

  return {
    ota,
    native,
    checking,
    status: displayedUpdateStatus(ota.status, checking),
    canCheck:
      !checking &&
      ota.status !== 'downloading' &&
      ota.status !== 'restarting' &&
      (ota.status !== 'disabled' || supported),
    lastCheckedAt: Math.max(ota.lastCheckedAt ?? 0, settledAt ?? 0) || null,
    result,
    // An OTA check alone cannot call the app up to date while the store has a newer build, or
    // while nobody could ask the store.
    checkedUpToDate:
      ota.checkedUpToDate && native.availableVersion === null && native.status !== 'failed',
    checkNow,
  };
}
