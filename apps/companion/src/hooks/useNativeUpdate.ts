import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Updates from 'expo-updates';
import { useCallback } from 'react';
import { Linking, Platform } from 'react-native';

import { getCompanionEnvironment } from '../lib/app-environment';
import { toast } from '../lib/feedback';
import { availableNativeUpdate, nativeStoreUrl } from '../lib/native-update-check';
import {
  createNativeUpdateStore,
  type NativeUpdateCheckStatus,
} from '../store/native-update-model';

import { useAppUpdates } from './useAppUpdates';

const useNativeUpdateStore = createNativeUpdateStore({ storage: AsyncStorage });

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

/** OTA and store updates together, for the places in Settings that check and report both. */
export function useCompanionUpdates() {
  const ota = useAppUpdates();
  const native = useNativeUpdate();
  return {
    ota,
    native,
    // An OTA check alone cannot call the app up to date while the store has a newer build.
    checkedUpToDate: ota.checkedUpToDate && native.availableVersion === null,
    checkNow: () => {
      void ota.checkUpdates({ silent: false });
      if (native.supported) void native.refresh({ force: true });
    },
  };
}
