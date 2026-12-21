import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState, Linking } from 'react-native';

import {
  microphonePermissionIsBlocked,
  microphonePermissionSetupState,
} from '../../lib/audio-permission-state';
import {
  getMicrophonePermissionState,
  type MicrophonePermissionState,
  requestMicrophonePermissionState,
} from '../../lib/audio-permissions';
import { showConfirm } from '../../lib/feedback';
import { isStoreScreenshotMode } from '../../lib/store-screenshot-mode';
import { colors } from '../../lib/theme';

import { formatSettingsError } from './settings-errors';

function microphonePermissionColor(
  status: ReturnType<typeof microphonePermissionSetupState>['status'],
): string {
  if (status === 'ready') return colors.statusOk;
  if (status === 'checking') return colors.statusWarn;
  return colors.statusFail;
}

export function useMicrophonePermission() {
  const [microphonePermission, setMicrophonePermission] =
    useState<MicrophonePermissionState | null>(null);
  const [microphonePermissionMessage, setMicrophonePermissionMessage] = useState<string | null>(
    null,
  );
  const [microphonePermissionFailed, setMicrophonePermissionFailed] = useState(false);
  const [isRequestingMicrophonePermission, setIsRequestingMicrophonePermission] = useState(false);

  const microphoneSetupState = useMemo(
    () => microphonePermissionSetupState(microphonePermission),
    [microphonePermission],
  );
  const microphoneStatusColor = microphonePermissionColor(microphoneSetupState.status);
  const microphoneStatusLabel = microphoneSetupState.label;
  const microphonePermissionMissing = !isStoreScreenshotMode && microphoneSetupState.needsAction;
  const microphoneAttentionColor = microphoneSetupState.blocked
    ? colors.statusFail
    : colors.statusWarn;
  const microphonePermissionActionLabel = isRequestingMicrophonePermission
    ? 'Checking…'
    : microphoneSetupState.actionLabel;

  const refreshMicrophonePermission = useCallback(async () => {
    try {
      const permission = await getMicrophonePermissionState();
      setMicrophonePermission(permission);
      const setupState = microphonePermissionSetupState(permission);
      setMicrophonePermissionFailed(setupState.needsAction);
      setMicrophonePermissionMessage(setupState.message);
    } catch (error) {
      setMicrophonePermission(null);
      setMicrophonePermissionFailed(true);
      setMicrophonePermissionMessage(
        `Failed to inspect microphone permission: ${formatSettingsError(error)}`,
      );
    }
  }, []);

  const openMicrophoneAppSettings = useCallback(async () => {
    try {
      await Linking.openSettings();
      setMicrophonePermissionFailed(true);
      setMicrophonePermissionMessage(
        'Opened system settings. Return here after enabling Microphone for Farmslot.',
      );
    } catch (error) {
      setMicrophonePermissionFailed(true);
      setMicrophonePermissionMessage(
        `Failed to open system settings: ${formatSettingsError(error)}`,
      );
    }
  }, []);

  const handleRequestMicrophonePermission = async () => {
    if (isRequestingMicrophonePermission) return;
    setIsRequestingMicrophonePermission(true);
    setMicrophonePermissionFailed(false);
    try {
      if (microphonePermission && microphonePermissionIsBlocked(microphonePermission)) {
        await openMicrophoneAppSettings();
        return;
      }
      const permission = await requestMicrophonePermissionState();
      setMicrophonePermission(permission);
      setMicrophonePermissionFailed(!permission.granted);
      const setupState = microphonePermissionSetupState(permission);
      setMicrophonePermissionMessage(
        permission.granted
          ? 'Microphone permission granted. Voice mode can now record instructions.'
          : setupState.message,
      );
      if (!permission.granted && setupState.blocked) {
        showConfirm(
          'Microphone blocked',
          'Voice mode cannot record because microphone access was skipped or blocked. Open app settings and allow Microphone for Farmslot.',
          [
            { text: 'Not Now', style: 'cancel' },
            { text: 'Open Settings', onPress: () => void openMicrophoneAppSettings() },
          ],
        );
      }
    } catch (error) {
      setMicrophonePermissionFailed(true);
      setMicrophonePermissionMessage(
        `Microphone permission request failed: ${formatSettingsError(error)}`,
      );
    } finally {
      setIsRequestingMicrophonePermission(false);
      void refreshMicrophonePermission();
    }
  };

  useEffect(() => {
    void refreshMicrophonePermission();
  }, [refreshMicrophonePermission]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') void refreshMicrophonePermission();
    });
    return () => subscription.remove();
  }, [refreshMicrophonePermission]);

  return {
    microphoneSetupState,
    microphoneStatusLabel,
    microphoneStatusColor,
    microphonePermissionMissing,
    microphoneAttentionColor,
    microphonePermissionMessage,
    microphonePermissionFailed,
    microphonePermissionActionLabel,
    isRequestingMicrophonePermission,
    onRequestMicrophonePermission: () => void handleRequestMicrophonePermission(),
  };
}
