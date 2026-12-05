import AsyncStorage from '@react-native-async-storage/async-storage';
import { Asset } from 'expo-asset';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ACCOUNT_SESSION_CONTROL,
  personSessionCaption,
  SIGN_IN_FIELD_PLACEHOLDER,
} from '@farmslot/protocol';

import voiceAsrTestClipAssetModule from '../../../assets/asr/voice-command-status.wav';
import { AppEnvironmentCard } from '../../components/AppEnvironmentCard';
import { AppUpdateStatusCard } from '../../components/AppUpdateStatusCard';
import { AppVersionBanner } from '../../components/AppVersionBanner';
import { withViewState } from '../../components/view-state';
import {
  DEFAULT_VOICE_DICTATION_ENGINE,
  formatGatewayVoiceSttStatus,
  normalizeVoiceDictationEngine,
  notifyVoiceDictationEngineChanged,
  VOICE_DICTATION_ENGINE_OPTIONS,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
  type VoiceDictationEngine,
} from '../../features/native-conversation/gateway-voice-dictation';
import { CommandCenterUrlEditor } from '../../features/settings/components/CommandCenterUrlEditor';
import { GatewayPairingScanner } from '../../features/settings/components/GatewayPairingScanner';
import { useGatewayPairingController } from '../../features/settings/use-gateway-pairing-controller';
import {
  connectionHealthNeedsAttention,
  formatProfileKind,
  mergeVisibleProfiles,
  useGatewayProfileController,
} from '../../features/settings/use-gateway-profile-controller';
import { useGatewaySignInController } from '../../features/settings/use-gateway-sign-in-controller';
import { SourceStatusSection } from '../../features/sources/SourceStatusSection';
import { useShownMarker } from '../../hooks/useShownMarker';
import {
  microphonePermissionIsBlocked,
  microphonePermissionSetupState,
} from '../../lib/audio-permission-state';
import {
  getMicrophonePermissionState,
  type MicrophonePermissionState,
  requestMicrophonePermissionState,
} from '../../lib/audio-permissions';
import { connectionHealthLabel, formatLastGatewayResponse } from '../../lib/connection-liveness';
import {
  type GatewayProfile,
  type GatewayProfileAuthMode,
  profilesSharingPersonLogin,
  readGatewayProfilePersonSession,
} from '../../lib/gateway-profiles';
import { isStoreScreenshotMode } from '../../lib/store-screenshot-mode';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';
import {
  downloadVoiceAsrModel,
  formatVoiceAsrSmokeTestResult,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getStoredVoiceAsrModelPreference,
  getVoiceAsrModelBadge,
  getVoiceAsrModelSourceLabel,
  getVoiceAsrModelState,
  getVoiceAsrStorageRequirementLabel,
  getVoiceCopilotRuntimeState,
  resetVoiceAsrModel,
  smokeTestVoiceAsrModelFile,
  VOICE_ASR_MODELS,
  VOICE_MODEL_STORAGE_KEY,
  type VoiceAsrModelState,
  type VoiceCopilotRuntimeState,
} from '../../lib/voice-copilot';
import { useAttentionPrefsStore } from '../../store/attention-prefs';
import { useConnectionStore } from '../../store/connection';
import { type TmuxPrefixOption, useTerminalPrefsStore } from '../../store/terminal-prefs';

const FARMSLOT_PROJECT_URL = 'https://farmslot.io';
const FARMSLOT_PRIVACY_URL = 'https://siteed.net/farmslot/privacy';

function microphonePermissionColor(
  status: ReturnType<typeof microphonePermissionSetupState>['status'],
): string {
  if (status === 'ready') return colors.statusOk;
  if (status === 'checking') return colors.statusWarn;
  return colors.statusFail;
}

async function smokeTestVoiceModel(modelId: string): Promise<string> {
  const [asset] = await Asset.loadAsync(voiceAsrTestClipAssetModule);
  const fileUri = asset.localUri ?? asset.uri;
  if (!fileUri) throw new Error('Bundled ASR test clip did not resolve to a file URI.');
  const result = await smokeTestVoiceAsrModelFile(fileUri, modelId);
  return formatVoiceAsrSmokeTestResult(result);
}

function SettingsScreen() {
  useShownMarker('companion-screen-settings');
  const insets = useSafeAreaInsets();
  const connectionStatus = useConnectionStore((s) => s.status);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const gatewayVoiceStt = useConnectionStore((s) => s.gatewayVoiceStt);
  const profiles = useConnectionStore((s) => s.profiles);
  const activeProfileId = useConnectionStore((s) => s.activeProfileId);
  const deleteProfile = useConnectionStore((s) => s.deleteProfile);
  const healthStatus = useConnectionStore((s) => s.healthStatus);
  const lastSuccessfulProbeAt = useConnectionStore((s) => s.lastSuccessfulProbeAt);
  const lastProbeLatencyMs = useConnectionStore((s) => s.lastProbeLatencyMs);
  const gatewayCompatibilityHint = useConnectionStore((s) => s.gatewayCompatibilityHint);
  const lastSyncError = useConnectionStore((s) => s.lastSyncError);
  const connect = useConnectionStore((s) => s.connect);
  const tmuxPrefix = useTerminalPrefsStore((s) => s.tmuxPrefix);
  const setTmuxPrefix = useTerminalPrefsStore((s) => s.setTmuxPrefix);
  const attentionEnabled = useAttentionPrefsStore((s) => s.enabled);
  const attentionSound = useAttentionPrefsStore((s) => s.sound);
  const attentionHaptics = useAttentionPrefsStore((s) => s.haptics);
  const setAttentionEnabled = useAttentionPrefsStore((s) => s.setEnabled);
  const setAttentionSound = useAttentionPrefsStore((s) => s.setSound);
  const setAttentionHaptics = useAttentionPrefsStore((s) => s.setHaptics);
  const activeProfile = useMemo(
    () => profiles.find((profile) => profile.id === activeProfileId),
    [activeProfileId, profiles],
  );
  const [recentImportedProfiles, setRecentImportedProfiles] = useState<GatewayProfile[]>([]);
  const displayedProfiles = useMemo(
    () => mergeVisibleProfiles(profiles, recentImportedProfiles),
    [profiles, recentImportedProfiles],
  );
  const [profileName, setProfileName] = useState('Remote WSS');
  const [urlInput, setUrlInput] = useState(gatewayUrl);
  const [profileKind, setProfileKind] = useState<GatewayProfile['kind']>('remote');
  const [authMode, setAuthMode] = useState<GatewayProfileAuthMode>(
    activeProfile?.authMode ?? 'none',
  );
  const {
    authSecret,
    setAuthSecret,
    authUsername,
    setAuthUsername,
    authUsernameShown,
    setAuthUsernameShown,
    addProfileAuthSecret,
    setAddProfileAuthSecret,
    addProfileAuthUsername,
    setAddProfileAuthUsername,
    addProfileAuthUsernameShown,
    setAddProfileAuthUsernameShown,
    clearAddProfileDraft,
    signingIn,
    handleAddProfile,
    handleSaveAuth,
  } = useGatewaySignInController({
    activeProfile,
    profileName,
    urlInput,
    profileKind,
    authMode,
    setAuthMode,
  });
  const [pairingImportMessage, setPairingImportMessage] = useState<string | null>(null);
  const [advancedGatewaySetupOpen, setAdvancedGatewaySetupOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const {
    signOutCurrentAccount,
    signingOut,
    personSession,
    signedOut,
    activateProfile: handleActivateProfile,
    connectionTestsInProgress,
    manualUrlValidationInProgress,
    profileConnectionTests,
    resetProfiles: handleResetSavedProfiles,
    saveCurrentUrl: handleSaveCurrentUrl,
    setProfileConnectionTests,
    testAllProfiles: handleTestAllProfiles,
    testingAllProfiles,
    testProfile: handleTestProfile,
  } = useGatewayProfileController({
    profiles,
    displayedProfiles,
    activeProfile,
    urlInput,
    setUrlInput,
    setAuthMode,
    setPairingImportMessage,
    setRecentImportedProfiles,
  });
  const {
    closePairingScanner,
    handlePairingBarcodeScanned,
    openPairingScanner: handleOpenPairingScanner,
    pairingInProgress,
    pairingScannerOpen,
  } = useGatewayPairingController({
    setAuthMode,
    setPairingImportMessage,
    setProfileConnectionTests,
    setRecentImportedProfiles,
    setUrlInput,
    setAdvancedGatewaySetupOpen,
    onPaired: clearAddProfileDraft,
  });
  const configuredVoiceModelId = getConfiguredSherpaAsrModelId();
  const voiceModelSelectionLocked = Boolean(configuredVoiceModelId);
  const [voiceDictationEngine, setVoiceDictationEngine] = useState<VoiceDictationEngine>(
    DEFAULT_VOICE_DICTATION_ENGINE,
  );
  const [voiceEngineError, setVoiceEngineError] = useState<string | null>(null);
  const [selectedVoiceModelId, setSelectedVoiceModelId] = useState(getPreferredVoiceAsrModelId);
  const [voiceModelState, setVoiceModelState] = useState<VoiceAsrModelState | null>(null);
  const [voiceRuntimeState, setVoiceRuntimeState] = useState<VoiceCopilotRuntimeState | null>(null);
  const [isDownloadingVoiceModel, setIsDownloadingVoiceModel] = useState(false);
  const [isResettingVoiceModel, setIsResettingVoiceModel] = useState(false);
  const [isTestingVoiceAsr, setIsTestingVoiceAsr] = useState(false);
  const [voiceModelMessage, setVoiceModelMessage] = useState<string | null>(null);
  const [voiceModelMessageFailed, setVoiceModelMessageFailed] = useState(false);
  const [microphonePermission, setMicrophonePermission] =
    useState<MicrophonePermissionState | null>(null);
  const [microphonePermissionMessage, setMicrophonePermissionMessage] = useState<string | null>(
    null,
  );
  const [microphonePermissionFailed, setMicrophonePermissionFailed] = useState(false);
  const [isRequestingMicrophonePermission, setIsRequestingMicrophonePermission] = useState(false);
  const voiceRuntimePending = !voiceRuntimeState;
  const voiceRuntimeUnavailable = voiceRuntimeState?.available === false;
  const voiceModelActionBlocked =
    isDownloadingVoiceModel ||
    isResettingVoiceModel ||
    isTestingVoiceAsr ||
    voiceRuntimePending ||
    voiceRuntimeUnavailable;
  const selectedVoiceModel =
    voiceModelState?.model ??
    VOICE_ASR_MODELS.find((model) => model.id === selectedVoiceModelId) ??
    VOICE_ASR_MODELS[0];
  const voiceModelStatusLabel = voiceRuntimePending
    ? 'checking'
    : voiceRuntimeUnavailable
      ? 'runtime unavailable'
      : voiceModelState?.status === 'ready'
        ? 'ready'
        : voiceModelState?.status === 'downloading'
          ? 'downloading'
          : voiceModelState?.status === 'extracting'
            ? 'extracting'
            : voiceModelState?.status === 'incomplete'
              ? 'incomplete'
              : 'not downloaded';
  const voiceModelStatusColor =
    voiceModelState?.status === 'ready'
      ? colors.statusOk
      : voiceRuntimeUnavailable || voiceModelState?.status === 'incomplete'
        ? colors.statusFail
        : colors.statusWarn;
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
  const showVoiceModelStatusDetail = Boolean(
    voiceModelState &&
    (voiceModelState.status !== 'ready' ||
      voiceModelMessageFailed ||
      isDownloadingVoiceModel ||
      isResettingVoiceModel ||
      isTestingVoiceAsr),
  );
  const activeProfileHasConnectionIssue = Boolean(
    activeProfile && connectionHealthNeedsAttention(healthStatus, lastSyncError),
  );
  const showProfileAuthSetup = advancedGatewaySetupOpen || activeProfileHasConnectionIssue;

  const refreshVoiceModelState = useCallback(
    async (modelId = selectedVoiceModelId) => {
      try {
        const state = await getVoiceAsrModelState(modelId);
        setVoiceModelState(state);
        setVoiceModelMessage(state.message);
        setVoiceModelMessageFailed(state.status !== 'ready');
      } catch (error) {
        setVoiceModelMessage(`Failed to inspect transcription model: ${(error as Error).message}`);
        setVoiceModelMessageFailed(true);
      }
    },
    [selectedVoiceModelId],
  );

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
        `Failed to inspect microphone permission: ${(error as Error).message}`,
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
      setMicrophonePermissionMessage(`Failed to open system settings: ${(error as Error).message}`);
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
        Alert.alert(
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
        `Microphone permission request failed: ${(error as Error).message}`,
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
    let active = true;
    void AsyncStorage.getItem(VOICE_DICTATION_ENGINE_STORAGE_KEY)
      .then((stored) => {
        if (active) {
          setVoiceDictationEngine(normalizeVoiceDictationEngine(stored));
          setVoiceEngineError(null);
        }
      })
      .catch((cause) => {
        if (active) {
          setVoiceDictationEngine('device');
          setVoiceEngineError(
            `Could not load dictation engine preference; using On-device (${cause instanceof Error ? cause.message : String(cause)}).`,
          );
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSelectVoiceDictationEngine = async (engine: VoiceDictationEngine) => {
    const previous = voiceDictationEngine;
    setVoiceDictationEngine(engine);
    setVoiceEngineError(null);
    try {
      await AsyncStorage.setItem(VOICE_DICTATION_ENGINE_STORAGE_KEY, engine);
      notifyVoiceDictationEngineChanged(engine);
    } catch (cause) {
      setVoiceDictationEngine(previous);
      setVoiceEngineError(
        `Could not save dictation engine preference: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };

  const gatewayVoiceSttStatus = useMemo(
    () =>
      formatGatewayVoiceSttStatus({
        connected: connectionStatus === 'connected',
        gatewayVoiceStt,
      }),
    [connectionStatus, gatewayVoiceStt],
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') void refreshMicrophonePermission();
    });
    return () => subscription.remove();
  }, [refreshMicrophonePermission]);

  useEffect(() => {
    let disposed = false;
    getVoiceCopilotRuntimeState()
      .then((state) => {
        if (!disposed) setVoiceRuntimeState(state);
      })
      .catch((error: Error) => {
        if (!disposed) {
          setVoiceRuntimeState({
            available: false,
            message: `Voice runtime check failed: ${error.message}`,
          });
        }
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY)
      .then(async (storedModelId) => {
        if (disposed || !storedModelId || configuredVoiceModelId) return;
        const storedPreference = getStoredVoiceAsrModelPreference(storedModelId);
        if (storedPreference.modelId) {
          setSelectedVoiceModelId(storedPreference.modelId);
          return;
        }
        if (storedPreference.shouldRemove) {
          await AsyncStorage.removeItem(VOICE_MODEL_STORAGE_KEY);
          if (!disposed) {
            setVoiceModelMessage(storedPreference.message);
            setVoiceModelMessageFailed(false);
          }
        }
      })
      .catch((error: Error) => {
        if (!disposed) {
          setVoiceModelMessage(`Failed to load voice model preference: ${error.message}`);
          setVoiceModelMessageFailed(true);
        }
      });
    return () => {
      disposed = true;
    };
  }, [configuredVoiceModelId]);

  useEffect(() => {
    void refreshVoiceModelState(selectedVoiceModelId);
  }, [refreshVoiceModelState, selectedVoiceModelId]);

  const handleDeleteProfile = async (profile: GatewayProfile) => {
    if (profile.readonly) return;
    const isActive = profile.id === activeProfile?.id;
    // A profile that holds a person login is signed out as part of the delete, unless another
    // address from the same pairing may still use that sign-in.
    const signedIn = (await readGatewayProfilePersonSession(profile).catch(() => null)) !== null;
    const sharedWith = signedIn
      ? await profilesSharingPersonLogin(profile, profiles).catch(() => [])
      : [];
    const signsOut = signedIn && sharedWith.length === 0;
    const message = signsOut
      ? [`Signs this device out of ${profile.name} and removes the profile.`]
      : signedIn
        ? [
            `Removes the profile. This device stays signed in to the gateway, because ${sharedWith.map((other) => other.name).join(', ')} may use the same sign-in.`,
          ]
        : isActive
          ? []
          : ['The saved profile and its credential will be removed.'];
    if (isActive)
      message.push(
        'This is the active profile. Farmslot will switch to the next available profile.',
      );
    Alert.alert(`Delete ${profile.name}?`, message.join(' '), [
      { text: 'Cancel', style: 'cancel' },
      {
        text: signsOut ? 'Sign out and delete' : 'Delete profile',
        style: 'destructive',
        onPress: () => {
          void deleteProfile(profile.id)
            .then(({ deviceStillListed }) => {
              if (deviceStillListed)
                Alert.alert(
                  'Profile deleted',
                  `${profile.name} did not confirm the sign-out, so it may still list this device. Its sign-in is gone from this device; revoke the device in Command Center to end it there too.`,
                );
              connect();
            })
            .catch((error: Error) => Alert.alert('Profile delete failed', error.message));
        },
      },
    ]);
  };

  const handleOpenExternalUrl = useCallback(async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      Alert.alert('Could not open link', (error as Error).message);
    }
  }, []);

  const handleSelectVoiceModel = async (modelId: string) => {
    if (voiceModelSelectionLocked || isDownloadingVoiceModel || isResettingVoiceModel) return;
    try {
      await AsyncStorage.setItem(VOICE_MODEL_STORAGE_KEY, modelId);
      setSelectedVoiceModelId(modelId);
      setVoiceModelMessage(null);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      setVoiceModelMessage(`Failed to save voice model preference: ${(error as Error).message}`);
      setVoiceModelMessageFailed(true);
    }
  };

  const handleDownloadVoiceModel = async () => {
    if (isDownloadingVoiceModel || isResettingVoiceModel) return;
    if (!voiceRuntimeState) {
      setVoiceModelMessage('Checking Sherpa native runtime before downloading.');
      setVoiceModelMessageFailed(true);
      return;
    }
    if (!voiceRuntimeState.available) {
      setVoiceModelMessage(voiceRuntimeState.message);
      setVoiceModelMessageFailed(true);
      return;
    }
    setIsDownloadingVoiceModel(true);
    setVoiceModelMessageFailed(false);
    try {
      const state = await downloadVoiceAsrModel(selectedVoiceModelId, (nextState) => {
        setVoiceModelState(nextState);
        setVoiceModelMessage(nextState.message);
      });
      setVoiceModelState(state);
      setVoiceModelMessage(`Testing ${state.model.name} with bundled voice clip…`);
      const smokeTestSummary = await smokeTestVoiceModel(selectedVoiceModelId);
      setVoiceModelMessage(`Download OK. Test ${smokeTestSummary}`);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      setVoiceModelMessage(`Model setup failed: ${(error as Error).message}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsDownloadingVoiceModel(false);
    }
  };

  const handleResetVoiceModel = async () => {
    if (isDownloadingVoiceModel || isResettingVoiceModel || !voiceModelState) return;
    setIsResettingVoiceModel(true);
    setVoiceModelMessageFailed(false);
    try {
      const state = await resetVoiceAsrModel(selectedVoiceModelId);
      setVoiceModelState(state);
      setVoiceModelMessage(state.message);
      setVoiceModelMessageFailed(state.status !== 'ready');
    } catch (error) {
      setVoiceModelMessage(`Reset failed: ${(error as Error).message}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsResettingVoiceModel(false);
    }
  };

  const handleTestVoiceModel = async () => {
    if (isTestingVoiceAsr || isDownloadingVoiceModel || isResettingVoiceModel) return;
    if (!voiceRuntimeState) {
      setVoiceModelMessage('Checking Sherpa native runtime before testing.');
      setVoiceModelMessageFailed(true);
      return;
    }
    if (!voiceRuntimeState.available) {
      setVoiceModelMessage(voiceRuntimeState.message);
      setVoiceModelMessageFailed(true);
      return;
    }
    setIsTestingVoiceAsr(true);
    setVoiceModelMessageFailed(false);
    setVoiceModelMessage(`Testing ${voiceModelState?.model.name ?? selectedVoiceModelId}…`);
    try {
      const smokeTestSummary = await smokeTestVoiceModel(selectedVoiceModelId);
      setVoiceModelMessage(`Test OK: ${smokeTestSummary}`);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      setVoiceModelMessage(`Test failed: ${(error as Error).message}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsTestingVoiceAsr(false);
    }
  };

  return (
    <ScrollView
      testID="companion-screen-settings"
      keyboardShouldPersistTaps="handled"
      collapsable={false}
      style={baseStyles.container}
      contentContainerStyle={[
        styles.content,
        { paddingBottom: styles.content.padding + insets.bottom },
      ]}
    >
      <AppVersionBanner />
      <SourceStatusSection
        context={{ target: { scope: 'farm', targetId: 'farm' }, actions: ['sync', 'pin', 'unpin'] }}
      />

      <View style={styles.infoSection}>
        <Text style={styles.sectionTitle}>Attention alerts</Text>
        <Text style={styles.helperText}>
          Notify this device when a new decision or monitor violation needs operator action.
        </Text>
        <View style={styles.modeRow}>
          {[
            { label: 'Enabled', active: attentionEnabled, toggle: setAttentionEnabled },
            { label: 'Sound', active: attentionSound, toggle: setAttentionSound },
            { label: 'Haptics', active: attentionHaptics, toggle: setAttentionHaptics },
          ].map((preference) => (
            <Pressable
              key={preference.label}
              style={[styles.modeChip, preference.active && styles.modeChipActive]}
              onPress={() => preference.toggle(!preference.active)}
              disabled={preference.label !== 'Enabled' && !attentionEnabled}
              accessibilityRole="switch"
              accessibilityState={{
                checked: preference.active,
                disabled: preference.label !== 'Enabled' && !attentionEnabled,
              }}
            >
              <Text style={[styles.modeText, preference.active && styles.modeTextActive]}>
                {preference.label}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>

      <Text style={styles.sectionTitle}>Gateway Connection</Text>

      <View style={styles.statusRow}>
        <Text style={styles.label}>Status</Text>
        <View style={styles.statusValue}>
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor:
                  healthStatus === 'healthy'
                    ? colors.statusOk
                    : healthStatus === 'disconnected'
                      ? colors.statusFail
                      : healthStatus === 'connecting' ||
                          healthStatus === 'socket-up-not-proven' ||
                          healthStatus === 'degraded'
                        ? colors.statusWarn
                        : colors.statusFail,
              },
            ]}
          />
          <Text style={baseStyles.textPrimary}>{connectionHealthLabel(healthStatus)}</Text>
        </View>
      </View>

      {microphonePermissionMissing ? (
        <View
          style={[
            styles.requiredSetupCard,
            {
              backgroundColor: microphoneAttentionColor + '14',
              borderColor: microphoneAttentionColor + '88',
            },
          ]}
        >
          <View style={styles.requiredSetupCopy}>
            <Text style={[styles.requiredSetupEyebrow, { color: microphoneAttentionColor }]}>
              {microphoneSetupState.blocked
                ? 'Microphone permission blocked'
                : 'Voice mode setup required'}
            </Text>
            <Text style={styles.requiredSetupTitle}>{microphoneSetupState.title}</Text>
            <Text style={styles.requiredSetupText}>{microphoneSetupState.body}</Text>
          </View>
          {microphonePermissionActionLabel ? (
            <Pressable
              style={[
                styles.button,
                styles.compactButton,
                styles.requiredSetupButton,
                isRequestingMicrophonePermission && styles.disabledButton,
              ]}
              onPress={() => void handleRequestMicrophonePermission()}
              disabled={isRequestingMicrophonePermission}
            >
              <Text style={styles.buttonText}>{microphonePermissionActionLabel}</Text>
            </Pressable>
          ) : (
            <ActivityIndicator color={colors.statusWarn} />
          )}
        </View>
      ) : null}

      <View style={styles.infoSection}>
        <Text style={styles.sectionTitle}>Account</Text>
        {personSession !== null ? (
          <Text style={styles.helperTextNoMargin}>{personSessionCaption(personSession)}</Text>
        ) : null}
        <Pressable
          testID="account-sign-out"
          accessibilityRole="button"
          style={[styles.button, styles.secondaryButton, styles.compactButton]}
          onPress={() => void signOutCurrentAccount()}
          disabled={signedOut || signingOut || connectionTestsInProgress}
        >
          <Text style={styles.buttonText}>Sign out…</Text>
        </Pressable>
        {signedOut ? (
          <Text style={styles.helperTextNoMargin}>{ACCOUNT_SESSION_CONTROL.signedOut}</Text>
        ) : null}
      </View>

      <View style={styles.infoSection}>
        <View style={styles.gatewayActionHeader}>
          <View style={styles.gatewayActionCopy}>
            <Text style={[styles.sectionTitle, styles.gatewayActionTitle]}>
              Pair from Command Center
            </Text>
            <Text style={styles.helperTextNoMargin}>
              Scan a Command Center QR to import gateway profiles and select the best reachable one.
            </Text>
          </View>
          <Pressable
            style={[styles.button, styles.compactButton]}
            onPress={() => void handleOpenPairingScanner()}
          >
            <Text style={styles.buttonText}>Pair QR</Text>
          </Pressable>
        </View>
        {pairingImportMessage ? (
          <Text style={styles.pairingImportText}>{pairingImportMessage}</Text>
        ) : null}
      </View>

      <View style={styles.infoSection}>
        <View style={styles.gatewayActionHeader}>
          <View style={styles.gatewayActionCopy}>
            <Text style={[styles.sectionTitle, styles.gatewayActionTitle]}>
              Connection profiles
            </Text>
            <Text style={styles.helperTextNoMargin}>
              {activeProfile
                ? `${healthStatus === 'healthy' ? 'Active & connected' : 'Active'}: ${activeProfile.name} · ${formatProfileKind(activeProfile.kind)} · ${connectionHealthLabel(healthStatus)}`
                : gatewayUrl
                  ? `${healthStatus === 'healthy' ? 'Active & connected' : 'Active'}: Manual URL · ${connectionHealthLabel(healthStatus)}`
                  : 'No gateway profile selected.'}
            </Text>
            <Text style={styles.helperTextNoMargin}>
              Testing never switches. Switching validates first.
            </Text>
            {activeProfile ? (
              <Text style={styles.helperTextNoMargin}>
                Last successful response: {formatLastGatewayResponse(lastSuccessfulProbeAt)}
                {lastProbeLatencyMs === null ? '' : ` · ${lastProbeLatencyMs}ms`}
              </Text>
            ) : null}
            {gatewayCompatibilityHint ? (
              <Text style={[styles.helperTextNoMargin, styles.connectionTestFailed]}>
                {gatewayCompatibilityHint}
              </Text>
            ) : null}
          </View>
          {displayedProfiles.length > 0 ? (
            <Pressable
              style={styles.profileTestAllButton}
              onPress={() => void handleTestAllProfiles()}
              disabled={connectionTestsInProgress}
            >
              <Text style={styles.profileActionButtonText}>
                {testingAllProfiles ? 'Testing…' : 'Test all profiles'}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.profileList}>
          {displayedProfiles.length === 0 ? (
            <View style={styles.emptyProfileCard}>
              <Text style={styles.profileName}>No profiles yet</Text>
              <Text style={styles.helperTextNoMargin}>Pair from QR to add a gateway profile.</Text>
            </View>
          ) : (
            displayedProfiles.map((profile) => {
              const selected = profile.id === activeProfile?.id && !signedOut;
              const connectionTest = profileConnectionTests[profile.id];
              const testInProgress = connectionTest?.status === 'testing';
              const activeBadge =
                healthStatus === 'healthy'
                  ? 'Active · Connected'
                  : `Active · ${connectionHealthLabel(healthStatus)}`;
              return (
                <View
                  key={profile.id}
                  style={[styles.profileCard, selected && styles.profileCardActive]}
                >
                  <View style={styles.profileButton}>
                    <View style={styles.profileHeader}>
                      <Text style={styles.profileName}>{profile.name}</Text>
                      <View style={styles.profileBadges}>
                        <Text style={styles.profileBadge}>{formatProfileKind(profile.kind)}</Text>
                        {selected ? (
                          <Text
                            style={[
                              styles.profileBadge,
                              {
                                color:
                                  healthStatus === 'healthy'
                                    ? colors.statusOk
                                    : healthStatus === 'disconnected'
                                      ? colors.statusFail
                                      : colors.statusWarn,
                              },
                            ]}
                          >
                            {activeBadge}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <Text style={styles.profileUrl}>{profile.url}</Text>
                    <Text style={styles.profileAuth}>
                      Auth:{' '}
                      {profile.authMode && profile.authMode !== 'none' ? profile.authMode : 'none'}
                    </Text>
                  </View>
                  <CommandCenterUrlEditor profile={profile} />
                  <View style={styles.profileActions}>
                    {selected ? (
                      <View style={[styles.profileActionButton, styles.profileActionButtonActive]}>
                        <Text style={styles.profileActionButtonTextActive}>Current profile</Text>
                      </View>
                    ) : (
                      <Pressable
                        style={styles.profileActionButton}
                        onPress={() => void handleActivateProfile(profile)}
                        disabled={connectionTestsInProgress}
                      >
                        <Text style={styles.profileActionButtonText}>Switch to this</Text>
                      </Pressable>
                    )}
                    <Pressable
                      style={styles.profileTestButton}
                      onPress={() => void handleTestProfile(profile, { showAlert: true })}
                      disabled={connectionTestsInProgress}
                    >
                      <Text style={styles.profileActionButtonText}>
                        {testInProgress ? 'Testing…' : 'Test connection'}
                      </Text>
                    </Pressable>
                    {!profile.readonly ? (
                      <Pressable
                        style={styles.deleteButton}
                        onPress={() => void handleDeleteProfile(profile)}
                      >
                        <Text style={styles.deleteText}>Delete</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {connectionTest ? (
                    <Text
                      style={[
                        styles.profileConnectionTestResult,
                        connectionTest.status === 'failed'
                          ? styles.connectionTestFailed
                          : connectionTest.status === 'healthy'
                            ? styles.connectionTestOk
                            : styles.connectionTestTesting,
                      ]}
                    >
                      {connectionTest.message}
                    </Text>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {displayedProfiles.some((profile) => !profile.readonly) ? (
          <Pressable style={styles.profileResetButton} onPress={handleResetSavedProfiles}>
            <Text style={styles.deleteText}>Reset saved profiles</Text>
          </Pressable>
        ) : null}

        <Pressable
          style={styles.advancedToggle}
          onPress={() => setAdvancedGatewaySetupOpen((open) => !open)}
        >
          <Text style={styles.advancedToggleText}>
            {advancedGatewaySetupOpen ? 'Hide manual setup' : 'Advanced manual setup'}
          </Text>
        </Pressable>

        {advancedGatewaySetupOpen ? (
          <>
            <View style={styles.field}>
              <Text style={styles.label}>Gateway URL</Text>
              <TextInput
                style={styles.input}
                value={urlInput}
                onChangeText={setUrlInput}
                placeholder="ws://your-mac.local:<port>/ws or wss://your-gateway.example/ws"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
            </View>

            <View style={styles.buttonRow}>
              <Pressable
                style={[styles.button, styles.secondaryButton]}
                onPress={() => void handleSaveCurrentUrl()}
                disabled={manualUrlValidationInProgress}
              >
                <Text style={styles.buttonText}>
                  {manualUrlValidationInProgress ? 'Validating…' : 'Validate & use URL'}
                </Text>
              </Pressable>
            </View>
          </>
        ) : null}
      </View>

      {!isStoreScreenshotMode ? (
        <View style={styles.infoSection}>
          <View style={styles.voiceSectionHeader}>
            <View style={styles.voiceSectionTitleBlock}>
              <Text style={[styles.sectionTitle, styles.voiceSectionTitle]}>
                Voice Transcription
              </Text>
              <Text style={styles.voiceSectionSubtitle} numberOfLines={1}>
                {selectedVoiceModel.name} · {getVoiceAsrModelBadge(selectedVoiceModel)}
              </Text>
            </View>
            <View style={[styles.voiceStatusPill, { borderColor: voiceModelStatusColor + '88' }]}>
              <View style={[styles.voiceStatusDot, { backgroundColor: voiceModelStatusColor }]} />
              <Text style={[styles.voiceStatusText, { color: voiceModelStatusColor }]}>
                {voiceModelStatusLabel}
              </Text>
            </View>
          </View>
          <View
            style={[
              styles.voicePermissionCard,
              microphonePermissionMissing && styles.voicePermissionCardNeedsAction,
              microphonePermissionMissing && {
                backgroundColor: microphoneAttentionColor + '14',
                borderColor: microphoneAttentionColor + '88',
              },
            ]}
          >
            <View style={styles.voicePermissionHeader}>
              <View style={styles.voicePermissionTitleBlock}>
                <Text style={styles.voicePermissionTitle}>{microphoneSetupState.title}</Text>
                <Text style={styles.voicePermissionText}>{microphoneSetupState.body}</Text>
              </View>
              <View style={[styles.voiceStatusPill, { borderColor: microphoneStatusColor + '88' }]}>
                <View style={[styles.voiceStatusDot, { backgroundColor: microphoneStatusColor }]} />
                <Text style={[styles.voiceStatusText, { color: microphoneStatusColor }]}>
                  {microphoneStatusLabel}
                </Text>
              </View>
            </View>
            {microphonePermissionMessage ? (
              <Text
                style={[
                  styles.voicePermissionMessage,
                  microphonePermissionFailed
                    ? styles.connectionTestFailed
                    : styles.connectionTestOk,
                ]}
              >
                {microphonePermissionMessage}
              </Text>
            ) : null}
            {microphonePermissionMissing && microphonePermissionActionLabel ? (
              <Pressable
                style={[
                  styles.button,
                  styles.compactButton,
                  isRequestingMicrophonePermission && styles.disabledButton,
                ]}
                onPress={() => void handleRequestMicrophonePermission()}
                disabled={isRequestingMicrophonePermission}
              >
                <Text style={styles.buttonText}>{microphonePermissionActionLabel}</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={styles.voiceModelStatusCard}>
            <View style={styles.voicePermissionHeader}>
              <Text style={styles.voiceModelStatusTitle}>Dictation Engine</Text>
              <View
                style={[
                  styles.voiceStatusPill,
                  {
                    borderColor:
                      (gatewayVoiceSttStatus.ready ? colors.statusOk : colors.textMuted) + '88',
                  },
                ]}
              >
                <View
                  style={[
                    styles.voiceStatusDot,
                    {
                      backgroundColor: gatewayVoiceSttStatus.ready
                        ? colors.statusOk
                        : colors.textMuted,
                    },
                  ]}
                />
                <Text
                  style={[
                    styles.voiceStatusText,
                    {
                      color: gatewayVoiceSttStatus.ready ? colors.statusOk : colors.textSecondary,
                    },
                  ]}
                >
                  {gatewayVoiceSttStatus.label}
                </Text>
              </View>
            </View>
            <View style={styles.voiceModelChoices}>
              {VOICE_DICTATION_ENGINE_OPTIONS.map((option) => {
                const selected = option.id === voiceDictationEngine;
                return (
                  <Pressable
                    key={option.id}
                    testID={`companion-voice-engine-${option.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={[styles.voiceModelChoice, selected && styles.voiceModelChoiceActive]}
                    onPress={() => void handleSelectVoiceDictationEngine(option.id)}
                  >
                    <Text
                      style={[styles.voiceModelName, selected && styles.voiceModelNameActive]}
                      numberOfLines={1}
                    >
                      {option.label}
                    </Text>
                    <Text style={styles.voiceModelMeta} numberOfLines={2}>
                      {option.description}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={styles.voiceRuntimeText}>{gatewayVoiceSttStatus.detail}</Text>
            {voiceEngineError ? (
              <Text style={[styles.voicePermissionMessage, styles.connectionTestFailed]}>
                {voiceEngineError}
              </Text>
            ) : null}
          </View>
          <View style={styles.voiceModelChoices}>
            {VOICE_ASR_MODELS.map((model) => {
              const selected = model.id === selectedVoiceModelId;
              return (
                <Pressable
                  key={model.id}
                  style={[
                    styles.voiceModelChoice,
                    selected && styles.voiceModelChoiceActive,
                    voiceModelSelectionLocked && styles.disabledButton,
                  ]}
                  onPress={() => void handleSelectVoiceModel(model.id)}
                  disabled={
                    voiceModelSelectionLocked || isDownloadingVoiceModel || isResettingVoiceModel
                  }
                >
                  <Text
                    style={[styles.voiceModelName, selected && styles.voiceModelNameActive]}
                    numberOfLines={1}
                  >
                    {model.name}
                  </Text>
                  <Text style={styles.voiceModelMeta} numberOfLines={2}>
                    {getVoiceAsrModelBadge(model)} · {getVoiceAsrStorageRequirementLabel(model)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {showVoiceModelStatusDetail && voiceModelState ? (
            <View style={styles.voiceModelStatusCard}>
              <Text style={styles.voiceModelStatusTitle}>
                {voiceModelState.model.name} · {getVoiceAsrModelSourceLabel(voiceModelState.source)}
              </Text>
              <Text
                style={[
                  styles.voiceModelStatusText,
                  voiceModelMessageFailed ? styles.connectionTestFailed : styles.connectionTestOk,
                ]}
              >
                {voiceModelMessage ?? voiceModelState.message}
              </Text>
              {voiceModelState.progress != null && voiceModelState.status !== 'ready' ? (
                <View style={styles.voiceModelProgressTrack}>
                  <View
                    style={[
                      styles.voiceModelProgressFill,
                      { width: `${Math.round(voiceModelState.progress * 100)}%` },
                    ]}
                  />
                </View>
              ) : null}
              {voiceRuntimeState ? (
                <Text style={styles.voiceRuntimeText}>{voiceRuntimeState.message}</Text>
              ) : null}
            </View>
          ) : null}
          <View style={styles.buttonRowCompact}>
            {voiceModelState?.status !== 'ready' && voiceModelState?.source !== 'configured' ? (
              <Pressable
                style={[
                  styles.button,
                  styles.compactButton,
                  voiceModelActionBlocked && styles.disabledButton,
                ]}
                onPress={() => void handleDownloadVoiceModel()}
                disabled={voiceModelActionBlocked}
              >
                <Text style={styles.buttonText}>
                  {voiceRuntimePending
                    ? 'Checking Runtime…'
                    : isDownloadingVoiceModel
                      ? 'Setting Up…'
                      : 'Download Model'}
                </Text>
              </Pressable>
            ) : null}
            {voiceModelState?.status === 'ready' ? (
              <Pressable
                style={[
                  styles.button,
                  styles.secondaryButton,
                  styles.compactButton,
                  voiceModelActionBlocked && styles.disabledButton,
                ]}
                onPress={() => void handleTestVoiceModel()}
                disabled={voiceModelActionBlocked}
              >
                <Text style={styles.buttonText}>
                  {voiceRuntimePending
                    ? 'Checking…'
                    : isTestingVoiceAsr
                      ? 'Testing…'
                      : 'Test Model'}
                </Text>
              </Pressable>
            ) : null}
            {voiceModelState?.status !== 'not_downloaded' &&
            voiceModelState?.source !== 'configured' ? (
              <Pressable
                style={[
                  styles.button,
                  styles.dangerButton,
                  styles.compactButton,
                  isResettingVoiceModel && styles.disabledButton,
                ]}
                onPress={() => void handleResetVoiceModel()}
                disabled={isDownloadingVoiceModel || isResettingVoiceModel}
              >
                <Text style={styles.buttonText}>
                  {isResettingVoiceModel ? 'Resetting…' : 'Reset Model'}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {voiceModelSelectionLocked ? (
            <Text style={styles.helperText}>
              Model selection is locked by EXPO_PUBLIC_SHERPA_ASR_MODEL_DIR / MODEL_ID.
            </Text>
          ) : null}
        </View>
      ) : null}

      {showProfileAuthSetup ? (
        <>
          <View style={styles.infoSection}>
            <Text style={styles.sectionTitle}>Profile Auth</Text>
            <Text style={styles.helperText}>
              A password or pairing code starts a device session; only that session is kept in
              SecureStore. Leave it empty for a local gateway that needs no sign-in.
            </Text>
            {authUsernameShown ? (
              <View style={styles.field}>
                <Text style={styles.label}>Username</Text>
                <TextInput
                  style={styles.input}
                  value={authUsername}
                  onChangeText={setAuthUsername}
                  placeholder="Username"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="username"
                  testID="gateway-auth-username"
                />
              </View>
            ) : null}
            <View style={styles.field}>
              <Text style={styles.label}>Sign in</Text>
              <TextInput
                style={styles.input}
                value={authSecret}
                onChangeText={setAuthSecret}
                placeholder={SIGN_IN_FIELD_PLACEHOLDER}
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                textContentType="password"
                testID="gateway-auth-secret"
              />
            </View>
            {authUsernameShown ? null : (
              <Pressable
                testID="gateway-auth-switch-user"
                onPress={() => setAuthUsernameShown(true)}
              >
                <Text style={styles.helperText}>Sign in as another user</Text>
              </Pressable>
            )}
            <Pressable
              testID="gateway-auth-save"
              style={styles.button}
              disabled={signingIn}
              onPress={() => void handleSaveAuth()}
            >
              <Text style={styles.buttonText}>Save Auth for Active Profile</Text>
            </Pressable>
          </View>

          <View style={styles.infoSection}>
            <Text style={styles.sectionTitle}>Add Profile</Text>
            <View style={styles.field}>
              <Text style={styles.label}>Profile name</Text>
              <TextInput
                style={styles.input}
                value={profileName}
                onChangeText={setProfileName}
                placeholder="Cloudflare / remote"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="words"
              />
            </View>
            <View style={styles.modeRow}>
              {(['remote', 'tailnet', 'custom', 'lan'] as const).map((kind) => (
                <Pressable
                  key={kind}
                  style={[styles.modeChip, profileKind === kind && styles.modeChipActive]}
                  onPress={() => setProfileKind(kind)}
                >
                  <Text style={[styles.modeText, profileKind === kind && styles.modeTextActive]}>
                    {kind}
                  </Text>
                </Pressable>
              ))}
            </View>
            {addProfileAuthUsernameShown ? (
              <View style={styles.field}>
                <Text style={styles.label}>Username (new profile)</Text>
                <TextInput
                  style={styles.input}
                  value={addProfileAuthUsername}
                  onChangeText={setAddProfileAuthUsername}
                  placeholder="Username"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="username"
                  testID="add-profile-auth-username"
                />
              </View>
            ) : null}
            <View style={styles.field}>
              <Text style={styles.label}>Sign in (optional)</Text>
              <TextInput
                style={styles.input}
                value={addProfileAuthSecret}
                onChangeText={setAddProfileAuthSecret}
                placeholder={SIGN_IN_FIELD_PLACEHOLDER}
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                textContentType="password"
                testID="add-profile-auth-secret"
              />
            </View>
            {addProfileAuthUsernameShown ? null : (
              <Pressable
                testID="add-profile-auth-switch-user"
                onPress={() => setAddProfileAuthUsernameShown(true)}
              >
                <Text style={styles.helperText}>Sign in as another user</Text>
              </Pressable>
            )}
            <Pressable
              style={styles.button}
              disabled={signingIn}
              onPress={() => void handleAddProfile()}
            >
              <Text style={styles.buttonText}>Add Profile from URL</Text>
            </Pressable>
            <Text style={styles.helperText}>
              LAN and tailnet profiles can use ws:// on trusted private networks. Remote profiles
              require wss://; TLS termination can be handled by your port-forward/proxy setup.
            </Text>
          </View>
        </>
      ) : null}

      <View style={styles.infoSection}>
        <Text style={styles.sectionTitle}>Terminal</Text>
        <Text style={[baseStyles.textMuted, { marginBottom: spacing.sm }]}>
          tmux prefix used by the terminal control bar (Prev win, Next win, Split, etc.). Pick the
          binding configured on your gateway machines.
        </Text>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          {(['C-a', 'C-b'] as TmuxPrefixOption[]).map((option) => {
            const active = tmuxPrefix === option;
            return (
              <Pressable
                key={option}
                onPress={() => setTmuxPrefix(option)}
                style={{
                  backgroundColor: active ? colors.accent : colors.bgCard,
                  borderColor: active ? colors.accent : colors.bgSurface,
                  borderRadius: radii.lg,
                  borderWidth: 1,
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                }}
              >
                <Text
                  style={{
                    color: active ? colors.bgBase : colors.textPrimary,
                    fontFamily: fonts.mono,
                    fontWeight: '600',
                  }}
                >
                  {option}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {!isStoreScreenshotMode ? (
        <View style={styles.infoSection}>
          <View style={styles.diagnosticsHeader}>
            <View style={styles.diagnosticsCopy}>
              <Text style={[styles.sectionTitle, styles.diagnosticsTitle]}>
                Advanced diagnostics
              </Text>
              <Text style={styles.helperTextNoMargin}>
                Environment, update status, and raw troubleshooting live here so pairing stays
                first.
              </Text>
            </View>
            <Pressable
              style={styles.advancedToggle}
              onPress={() => setDiagnosticsOpen((open) => !open)}
            >
              <Text style={styles.advancedToggleText}>{diagnosticsOpen ? 'Hide' : 'Show'}</Text>
            </Pressable>
          </View>
          {diagnosticsOpen ? (
            <View style={styles.diagnosticsCards}>
              <AppEnvironmentCard />
              <AppUpdateStatusCard />
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.infoSection}>
        <Text style={styles.sectionTitle}>About</Text>
        <Text style={baseStyles.textSecondary}>
          Farmslot keeps the fleet observable from your phone and tablet.
        </Text>
        <Text style={styles.aboutCredit}>Built by Arthur Breton · Siteed</Text>
        <View style={styles.aboutLinks}>
          <Pressable
            style={styles.aboutLink}
            onPress={() => void handleOpenExternalUrl(FARMSLOT_PROJECT_URL)}
          >
            <Text style={styles.aboutLinkText}>farmslot.io</Text>
          </Pressable>
          <Pressable
            style={styles.aboutLink}
            onPress={() => void handleOpenExternalUrl(FARMSLOT_PRIVACY_URL)}
          >
            <Text style={styles.aboutLinkText}>Privacy Policy</Text>
          </Pressable>
        </View>
      </View>

      <GatewayPairingScanner
        visible={pairingScannerOpen}
        inProgress={pairingInProgress}
        onBarcodeScanned={(result) => void handlePairingBarcodeScanned(result)}
        onClose={closePairingScanner}
      />
      <View
        testID="companion-screen-settings-end"
        accessible
        collapsable={false}
        accessibilityLabel="End of Settings"
        style={styles.captureEndMarker}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  content: {
    padding: spacing.xl,
  },
  sectionTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '600',
    marginBottom: spacing.lg,
  },
  field: {
    marginBottom: spacing.lg,
  },
  label: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    marginBottom: spacing.sm,
  },
  input: {
    backgroundColor: colors.bgInput,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCard,
  },
  profileList: {
    gap: spacing.md,
    marginBottom: spacing.xl,
  },
  emptyProfileCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgSurface,
    borderRadius: radii.md,
    borderStyle: 'dashed',
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.lg,
  },
  profileCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCard,
  },
  profileCardActive: {
    borderColor: colors.accent,
  },
  profileButton: {
    padding: spacing.lg,
  },
  profileHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.md,
    marginBottom: spacing.sm,
  },
  profileBadges: {
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  profileName: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  profileBadge: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    textTransform: 'uppercase',
  },
  profileBadgeActive: {
    color: colors.statusOk,
  },
  profileUrl: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  profileAuth: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: spacing.xs,
    textTransform: 'uppercase',
  },
  profileActions: {
    borderTopWidth: 1,
    borderTopColor: colors.bgSurface,
    flexDirection: 'row',
  },
  profileActionButton: {
    flex: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  profileActionButtonActive: {
    backgroundColor: colors.accent + '18',
  },
  profileActionButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  profileActionButtonTextActive: {
    color: colors.statusOk,
  },
  profileTestButton: {
    borderLeftWidth: 1,
    borderLeftColor: colors.bgSurface,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  profileTestAllButton: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  profileConnectionTestResult: {
    borderTopColor: colors.bgSurface,
    borderTopWidth: 1,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    padding: spacing.md,
  },
  profileResetButton: {
    alignItems: 'center',
    borderColor: colors.statusFail + '80',
    borderRadius: radii.md,
    borderWidth: 1,
    marginBottom: spacing.md,
    paddingVertical: spacing.md,
  },
  deleteButton: {
    borderLeftWidth: 1,
    borderLeftColor: colors.bgSurface,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  deleteText: {
    color: colors.statusFail,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  buttonRow: {
    gap: spacing.md,
    marginBottom: spacing.xxl,
  },
  buttonRowCompact: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  modeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginBottom: spacing.lg,
  },
  modeChip: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  modeChipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  modeText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  modeTextActive: {
    color: '#fff',
  },
  button: {
    backgroundColor: colors.accent,
    paddingVertical: spacing.lg,
    borderRadius: radii.md,
    alignItems: 'center',
  },
  secondaryButton: {
    backgroundColor: colors.bgCardHover,
  },
  dangerButton: {
    backgroundColor: colors.statusFail + '33',
    borderColor: colors.statusFail + '70',
    borderWidth: 1,
  },
  disabledButton: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  compactButton: {
    flex: 1,
    minWidth: 140,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  connectionTestText: {
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    marginBottom: spacing.lg,
    marginTop: -spacing.lg,
  },
  connectionTestInline: {
    marginTop: -spacing.md,
  },
  connectionTestOk: {
    color: colors.statusOk,
  },
  connectionTestFailed: {
    color: colors.statusFail,
  },
  connectionTestTesting: {
    color: colors.statusWarn,
  },
  helperText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    marginTop: spacing.md,
  },
  helperTextNoMargin: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  gatewayActionHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  gatewayActionCopy: {
    flex: 1,
    minWidth: 0,
  },
  gatewayActionTitle: {
    marginBottom: spacing.xs,
  },
  pairingImportText: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    marginTop: spacing.md,
  },
  advancedToggle: {
    alignItems: 'center',
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingVertical: spacing.md,
  },
  advancedToggleText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  statusRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xl,
  },
  statusValue: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  requiredSetupCard: {
    alignItems: 'center',
    backgroundColor: colors.statusWarn + '14',
    borderColor: colors.statusWarn + '88',
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    marginBottom: spacing.xl,
    padding: spacing.md,
  },
  requiredSetupCopy: {
    flex: 1,
    minWidth: 0,
  },
  requiredSetupEyebrow: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  requiredSetupTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
    marginTop: spacing.xs,
  },
  requiredSetupText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 17,
    marginTop: spacing.xs,
  },
  requiredSetupButton: {
    flex: 0,
  },
  voicePermissionCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  voicePermissionCardNeedsAction: {
    backgroundColor: colors.statusWarn + '14',
    borderColor: colors.statusWarn + '88',
  },
  voicePermissionHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  voicePermissionTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  voicePermissionTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  voicePermissionText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: spacing.xs,
  },
  voicePermissionMessage: {
    fontSize: fonts.sizeXs,
  },
  voiceModelChoices: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  voiceModelChoice: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    minWidth: 150,
    padding: spacing.md,
  },
  voiceModelChoiceActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  voiceModelName: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  voiceModelNameActive: {
    color: colors.accent,
  },
  voiceModelMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
    marginTop: spacing.xs,
  },
  voiceSectionHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  voiceSectionTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  voiceSectionTitle: {
    marginBottom: spacing.xs,
  },
  voiceSectionSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  voiceStatusPill: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  voiceStatusDot: {
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  voiceStatusText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  voiceModelStatusCard: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    marginTop: spacing.lg,
    padding: spacing.lg,
  },
  voiceModelStatusTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
    marginBottom: spacing.sm,
  },
  voiceModelStatusText: {
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  voiceRuntimeText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
    marginTop: spacing.sm,
  },
  voiceModelProgressTrack: {
    backgroundColor: colors.bgCard,
    borderRadius: 999,
    height: 6,
    marginTop: spacing.md,
    overflow: 'hidden',
  },
  voiceModelProgressFill: {
    backgroundColor: colors.accent,
    borderRadius: 999,
    height: '100%',
  },
  aboutCredit: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
    marginTop: spacing.md,
  },
  aboutLinks: {
    alignItems: 'flex-start',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  aboutLink: {
    paddingVertical: spacing.xs,
  },
  aboutLinkText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
  },
  infoSection: {
    marginTop: spacing.xxl,
    paddingTop: spacing.xxl,
    borderTopWidth: 1,
    borderTopColor: colors.bgCard,
  },
  diagnosticsHeader: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  diagnosticsCopy: {
    flex: 1,
    minWidth: 0,
  },
  diagnosticsTitle: {
    marginBottom: spacing.sm,
  },
  diagnosticsCards: {
    gap: spacing.lg,
    marginTop: spacing.lg,
  },
});

export default withViewState(SettingsScreen);
