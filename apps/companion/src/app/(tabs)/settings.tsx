import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Asset } from 'expo-asset';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ACCOUNT_SESSION_CONTROL,
  personSessionCaption,
  SIGN_IN_FIELD_PLACEHOLDER,
} from '@farmslot/protocol';

import voiceAsrTestClipAssetModule from '../../../assets/asr/voice-command-status.wav';
import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { ScalePressable } from '../../components/ui/ScalePressable';
import type { SegmentedControlOption } from '../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { withViewState } from '../../components/view-state';
import { WhatsNewModal } from '../../components/WhatsNewModal';
import {
  DEFAULT_VOICE_DICTATION_ENGINE,
  formatGatewayVoiceSttStatus,
  normalizeVoiceDictationEngine,
  notifyVoiceDictationEngineChanged,
  VOICE_DICTATION_ENGINE_OPTIONS,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
  type VoiceDictationEngine,
} from '../../features/native-conversation/gateway-voice-dictation';
import { FeaturesSettingsSection } from '../../features/settings/components/FeaturesSettingsSection';
import { GatewayPairingScanner } from '../../features/settings/components/GatewayPairingScanner';
import { GatewaySettingsSheetBody } from '../../features/settings/components/GatewaySettingsSheetBody';
import { SystemSettingsSheetBody } from '../../features/settings/components/SystemSettingsSheetBody';
import { VoiceSettingsSheetBody } from '../../features/settings/components/VoiceSettingsSheetBody';
import {
  formatDiagnosticsRowSummary,
  formatProfilesRowSummary,
  shouldHighlightConnectionSetup,
  summarizeGatewayHeroStatus,
  summarizeVoiceAsrRow,
} from '../../features/settings/settings-summary-model';
import { SettingsHeroCard } from '../../features/settings/SettingsHeroCard';
import {
  SettingsActionRow,
  SettingsInlineBlock,
  SettingsRowGroup,
} from '../../features/settings/SettingsRowGroup';
import { SettingsSheetModal } from '../../features/settings/SettingsSheetModal';
import { useGatewayPairingController } from '../../features/settings/use-gateway-pairing-controller';
import {
  connectionHealthNeedsAttention,
  formatProfileKind,
  mergeVisibleProfiles,
  useGatewayProfileController,
} from '../../features/settings/use-gateway-profile-controller';
import { useGatewaySignInController } from '../../features/settings/use-gateway-sign-in-controller';
import { SourceStatusSection } from '../../features/sources/SourceStatusSection';
import { useAppUpdates } from '../../hooks/useAppUpdates';
import { useShownMarker } from '../../hooks/useShownMarker';
import { useWhatsNewRuntime } from '../../hooks/useWhatsNewRuntime';
import { getCompanionEnvironment } from '../../lib/app-environment';
import {
  microphonePermissionIsBlocked,
  microphonePermissionSetupState,
} from '../../lib/audio-permission-state';
import {
  getMicrophonePermissionState,
  type MicrophonePermissionState,
  requestMicrophonePermissionState,
} from '../../lib/audio-permissions';
import {
  type GatewayProfile,
  type GatewayProfileAuthMode,
  profilesSharingPersonLogin,
  readGatewayProfilePersonSession,
} from '../../lib/gateway-profiles';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { buildManualWhatsNewPayload } from '../../lib/release-notes';
import { isStoreScreenshotMode } from '../../lib/store-screenshot-mode';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import {
  downloadVoiceAsrModel,
  formatVoiceAsrSmokeTestResult,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getStoredVoiceAsrModelPreference,
  getVoiceAsrModelState,
  getVoiceCopilotRuntimeState,
  resetVoiceAsrModel,
  smokeTestVoiceAsrModelFile,
  VOICE_ASR_MODELS,
  VOICE_MODEL_STORAGE_KEY,
  type VoiceAsrModelState,
  type VoiceCopilotRuntimeState,
} from '../../lib/voice-copilot';
import { formatUpdateBannerSubtitle } from '../../store/app-updates-model';
import { useAttentionPrefsStore } from '../../store/attention-prefs';
import { useConnectionStore } from '../../store/connection';
import { type TmuxPrefixOption, useTerminalPrefsStore } from '../../store/terminal-prefs';

type SettingsSheetKind = 'gateway' | 'voice' | 'system' | null;

const TMUX_PREFIX_OPTIONS: readonly SegmentedControlOption<TmuxPrefixOption>[] = [
  { value: 'C-a', label: 'C-a' },
  { value: 'C-b', label: 'C-b' },
];

const VOICE_ENGINE_SEGMENTS: readonly SegmentedControlOption<VoiceDictationEngine>[] =
  VOICE_DICTATION_ENGINE_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    testID: `companion-voice-engine-${option.id}`,
  }));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  const { scrollY, scrollHandler } = useCollapsibleHeaderScroll();
  const appEnvironment = useMemo(() => getCompanionEnvironment(), []);
  const workspaceAccess = useWorkspaceRenderAccess();
  const updateState = useAppUpdates();
  const whatsNewRuntime = useWhatsNewRuntime();
  const whatsNewPayload = useMemo(
    () => buildManualWhatsNewPayload(whatsNewRuntime),
    [whatsNewRuntime],
  );
  const [whatsNewVisible, setWhatsNewVisible] = useState(false);
  const [activeSheet, setActiveSheet] = useState<SettingsSheetKind>(null);
  const pendingScannerOpenRef = useRef(false);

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

  const gatewayVoiceSttStatus = useMemo(
    () =>
      formatGatewayVoiceSttStatus({
        connected: connectionStatus === 'connected',
        gatewayVoiceStt,
      }),
    [connectionStatus, gatewayVoiceStt],
  );

  const highlightConnectionSetup = useMemo(
    () =>
      shouldHighlightConnectionSetup({
        healthStatus,
        connectionStatus,
        signedOut,
        workspaceAccess,
        profileCount: displayedProfiles.length,
        hasActiveProfile: Boolean(activeProfile),
      }),
    [
      activeProfile,
      connectionStatus,
      displayedProfiles.length,
      healthStatus,
      signedOut,
      workspaceAccess,
    ],
  );

  const heroStatus = useMemo(
    () =>
      summarizeGatewayHeroStatus({
        healthStatus,
        connectionStatus,
        signedOut,
        workspaceAccess,
        hasActiveProfile: Boolean(activeProfile),
        lastSuccessfulProbeAt,
        lastProbeLatencyMs,
        lastSyncError,
      }),
    [
      activeProfile,
      connectionStatus,
      healthStatus,
      lastProbeLatencyMs,
      lastSuccessfulProbeAt,
      lastSyncError,
      signedOut,
      workspaceAccess,
    ],
  );

  const profilesRowSummary = useMemo(
    () =>
      formatProfilesRowSummary({
        profileCount: displayedProfiles.length,
        activeProfileName: activeProfile?.name ?? null,
        signedOut,
        hasManualUrl: Boolean(gatewayUrl),
      }),
    [activeProfile?.name, displayedProfiles.length, gatewayUrl, signedOut],
  );

  const voiceAsrSummary = useMemo(
    () =>
      summarizeVoiceAsrRow({
        engine: voiceDictationEngine,
        gatewayVoiceSttReady: gatewayVoiceSttStatus.ready,
        voiceModelName: selectedVoiceModel.name,
        voiceModelStatus: voiceModelState?.status ?? null,
        voiceRuntimeAvailable: voiceRuntimeState?.available ?? null,
        voiceRuntimePending,
      }),
    [
      gatewayVoiceSttStatus.ready,
      selectedVoiceModel.name,
      voiceDictationEngine,
      voiceModelState?.status,
      voiceRuntimePending,
      voiceRuntimeState?.available,
    ],
  );
  const voiceAsrRowSummary = voiceAsrSummary.label;

  const diagnosticsRowSummary = useMemo(
    () =>
      formatDiagnosticsRowSummary({
        appVersion: appEnvironment.appVersion,
        updateStatus:
          updateState.status === 'idle' && updateState.checkedUpToDate
            ? 'up-to-date'
            : updateState.status,
      }),
    [appEnvironment.appVersion, updateState.checkedUpToDate, updateState.status],
  );
  const updateSubtitle = useMemo(
    () =>
      formatUpdateBannerSubtitle({
        downloadedUpdateId: updateState.downloadedUpdateId,
        downloadedUpdateMessage: updateState.downloadedUpdateMessage,
      }),
    [updateState.downloadedUpdateId, updateState.downloadedUpdateMessage],
  );

  const refreshVoiceModelState = useCallback(
    async (modelId = selectedVoiceModelId) => {
      try {
        const state = await getVoiceAsrModelState(modelId);
        setVoiceModelState(state);
        setVoiceModelMessage(state.message);
        setVoiceModelMessageFailed(state.status !== 'ready');
      } catch (error) {
        setVoiceModelMessage(`Failed to inspect transcription model: ${errorMessage(error)}`);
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
        `Failed to inspect microphone permission: ${errorMessage(error)}`,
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
      setMicrophonePermissionMessage(`Failed to open system settings: ${errorMessage(error)}`);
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
        `Microphone permission request failed: ${errorMessage(error)}`,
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
      .catch((cause: unknown) => {
        if (active) {
          setVoiceDictationEngine('device');
          setVoiceEngineError(
            `Could not load dictation engine preference; using On-device (${errorMessage(cause)}).`,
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
      setVoiceEngineError(`Could not save dictation engine preference: ${errorMessage(cause)}`);
    }
  };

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
      .catch((error: unknown) => {
        if (!disposed) {
          setVoiceRuntimeState({
            available: false,
            message: `Voice runtime check failed: ${errorMessage(error)}`,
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
      .catch((error: unknown) => {
        if (!disposed) {
          setVoiceModelMessage(`Failed to load voice model preference: ${errorMessage(error)}`);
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
    let signedIn = false;
    let sharedWith: GatewayProfile[] = [];
    try {
      signedIn = (await readGatewayProfilePersonSession(profile)) !== null;
    } catch {
      // Session read failure during pre-delete confirmation defaults conservatively to signed-out.
      signedIn = false;
    }
    if (signedIn) {
      try {
        sharedWith = await profilesSharingPersonLogin(profile, profiles);
      } catch {
        // Shared-login lookup failure during pre-delete confirmation defaults conservatively to unshared.
        sharedWith = [];
      }
    }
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
    if (isActive) {
      message.push(
        'This is the active profile. Farmslot will switch to the next available profile.',
      );
    }
    Alert.alert(`Delete ${profile.name}?`, message.join(' '), [
      { text: 'Cancel', style: 'cancel' },
      {
        text: signsOut ? 'Sign out and delete' : 'Delete profile',
        style: 'destructive',
        onPress: () => {
          void deleteProfile(profile.id)
            .then(({ deviceStillListed }) => {
              if (deviceStillListed) {
                Alert.alert(
                  'Profile deleted',
                  `${profile.name} did not confirm the sign-out, so it may still list this device. Its sign-in is gone from this device; revoke the device in Command Center to end it there too.`,
                );
              }
              connect();
            })
            .catch((error: unknown) => Alert.alert('Profile delete failed', errorMessage(error)));
        },
      },
    ]);
  };

  const handleOpenExternalUrl = useCallback(async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      Alert.alert('Could not open link', errorMessage(error));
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
      setVoiceModelMessage(`Failed to save voice model preference: ${errorMessage(error)}`);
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
      setVoiceModelMessage(`Model setup failed: ${errorMessage(error)}`);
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
      setVoiceModelMessage(`Reset failed: ${errorMessage(error)}`);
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
      setVoiceModelMessage(`Test failed: ${errorMessage(error)}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsTestingVoiceAsr(false);
    }
  };

  const openSettingsSheet = useCallback((sheet: Exclude<SettingsSheetKind, null>) => {
    pendingScannerOpenRef.current = false;
    setActiveSheet(sheet);
  }, []);

  const handleOpenPairingFromSheet = useCallback(() => {
    if (activeSheet !== null) {
      // Close the active sheet before presenting the QR scanner modal (iOS refuses dual Modals).
      pendingScannerOpenRef.current = true;
      setActiveSheet(null);
      return;
    }
    void handleOpenPairingScanner();
  }, [activeSheet, handleOpenPairingScanner]);

  const handleGatewaySheetDismiss = useCallback(() => {
    if (!pendingScannerOpenRef.current) return;
    pendingScannerOpenRef.current = false;
    void handleOpenPairingScanner();
  }, [handleOpenPairingScanner]);

  useEffect(() => {
    if (Platform.OS === 'ios') return;
    if (activeSheet === null && pendingScannerOpenRef.current) {
      // RN Modal onDismiss is iOS-only; on Android open the scanner once the sheet closes.
      pendingScannerOpenRef.current = false;
      void handleOpenPairingScanner();
    }
  }, [activeSheet, handleOpenPairingScanner]);

  const gatewayDisplayName = activeProfile
    ? activeProfile.name
    : gatewayUrl
      ? 'Manual Gateway'
      : 'No Gateway Connected';
  const gatewayDisplayUrl = activeProfile?.url ?? gatewayUrl;
  const accountSummary = personSession !== null ? personSessionCaption(personSession) : null;
  const versionBadgeLabel = appEnvironment.appVersion.startsWith('v')
    ? appEnvironment.appVersion
    : `v${appEnvironment.appVersion}`;
  const voiceSummaryTone = voiceAsrSummary.tone;

  return (
    <View style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Settings"
        scrollY={scrollY}
        showFilterError={false}
        showConnectionBanner={true}
      />

      <Animated.ScrollView
        testID="companion-screen-settings"
        keyboardShouldPersistTaps="handled"
        collapsable={false}
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        style={baseStyles.container}
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxxl + insets.bottom }]}
      >
        <CollapsibleLargeTitle
          title="Settings"
          subtitle={appEnvironment.appDisplayName}
          scrollY={scrollY}
        />

        <SettingsHeroCard
          heroStatus={heroStatus}
          gatewayName={gatewayDisplayName}
          gatewayKindLabel={activeProfile ? formatProfileKind(activeProfile.kind) : null}
          gatewayUrl={gatewayDisplayUrl}
          accountSummary={accountSummary}
          versionLabel={versionBadgeLabel}
          accentColor={appEnvironment.appAccentColor}
          hasWhatsNew={Boolean(whatsNewPayload)}
          onOpenWhatsNew={() => setWhatsNewVisible(true)}
          updateStatus={isStoreScreenshotMode ? 'disabled' : updateState.status}
          updateSubtitle={updateSubtitle}
          updateCheckedUpToDate={updateState.checkedUpToDate}
          onCheckUpdate={() => void updateState.checkUpdates({ silent: false })}
          onRestartUpdate={() => void updateState.reloadDownloadedUpdate()}
          highlightConnectionSetup={highlightConnectionSetup}
          onPrimaryAction={() => openSettingsSheet('gateway')}
          primaryActionLabel={
            highlightConnectionSetup ? 'Sign in / Switch Gateway' : 'Switch Gateway'
          }
          signedOut={signedOut}
          signOutDisabled={signedOut || signingOut || connectionTestsInProgress}
          onSignOut={() => void signOutCurrentAccount()}
        />

        {highlightConnectionSetup ? (
          <View style={styles.quickConnectCard} testID="settings-quick-connect">
            <View style={styles.quickConnectHeader}>
              <Ionicons name="radio-outline" size={18} color={colors.statusWarn} />
              <Text style={styles.quickConnectTitle}>
                {signedOut
                  ? 'Sign in or pair a gateway'
                  : displayedProfiles.length === 0
                    ? 'Connect your first gateway'
                    : 'Gateway needs attention'}
              </Text>
            </View>
            <Text style={styles.quickConnectBody}>
              {signedOut
                ? ACCOUNT_SESSION_CONTROL.signedOut
                : (lastSyncError ??
                  gatewayCompatibilityHint ??
                  'Scan a Command Center QR code or enter credentials to reconnect.')}
            </Text>
            {pairingImportMessage ? (
              <Text style={styles.pairingImportText}>{pairingImportMessage}</Text>
            ) : null}
            <View style={styles.quickConnectButtons}>
              <ScalePressable
                testID="settings-quick-pair-qr"
                accessibilityRole="button"
                haptic="selection"
                style={[styles.quickBtn, styles.quickBtnPrimary]}
                onPress={() => void handleOpenPairingScanner()}
              >
                <Ionicons name="qr-code-outline" size={15} color={colors.bgBase} />
                <Text style={styles.quickBtnPrimaryText}>Pair QR</Text>
              </ScalePressable>
              <ScalePressable
                testID="settings-quick-manage-profiles"
                accessibilityRole="button"
                haptic="selection"
                style={[styles.quickBtn, styles.quickBtnSecondary]}
                onPress={() => openSettingsSheet('gateway')}
              >
                <Text style={styles.quickBtnSecondaryText}>All Profiles</Text>
              </ScalePressable>
            </View>

            {activeProfile && activeSheet !== 'gateway' ? (
              <View style={styles.inlineAuthBlock}>
                {authUsernameShown ? (
                  <TextInput
                    style={styles.inlineInput}
                    value={authUsername}
                    onChangeText={setAuthUsername}
                    placeholder="Username"
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    textContentType="username"
                    testID="gateway-auth-username"
                  />
                ) : null}
                <TextInput
                  style={styles.inlineInput}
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
                <View style={styles.inlineAuthActions}>
                  {authUsernameShown ? null : (
                    <Pressable
                      testID="gateway-auth-switch-user"
                      onPress={() => setAuthUsernameShown(true)}
                    >
                      <Text style={styles.inlineLink}>Another user</Text>
                    </Pressable>
                  )}
                  <ScalePressable
                    testID="gateway-auth-save"
                    accessibilityRole="button"
                    haptic="selection"
                    style={[styles.inlineSaveBtn, signingIn && styles.disabledButton]}
                    disabled={signingIn}
                    onPress={() => void handleSaveAuth()}
                  >
                    <Text style={styles.inlineSaveText}>
                      {signingIn ? 'Signing in…' : 'Sign in'}
                    </Text>
                  </ScalePressable>
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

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
              <ScalePressable
                haptic="selection"
                style={[
                  styles.requiredSetupButton,
                  isRequestingMicrophonePermission && styles.disabledButton,
                ]}
                onPress={() => void handleRequestMicrophonePermission()}
                disabled={isRequestingMicrophonePermission}
              >
                <Text style={styles.requiredSetupButtonText}>
                  {microphonePermissionActionLabel}
                </Text>
              </ScalePressable>
            ) : (
              <ActivityIndicator color={colors.statusWarn} />
            )}
          </View>
        ) : null}

        <SourceStatusSection
          context={{
            target: { scope: 'farm', targetId: 'farm' },
            actions: ['sync', 'pin', 'unpin'],
          }}
        />

        <SettingsRowGroup title="Daily Preferences">
          <SettingsInlineBlock
            icon="notifications-outline"
            iconColor={colors.statusWarn}
            title="Attention Alerts"
            subtitle="Alert when a decision or monitor needs operator action"
          >
            <View style={styles.chipRow}>
              {[
                { label: 'Enabled', active: attentionEnabled, toggle: setAttentionEnabled },
                { label: 'Sound', active: attentionSound, toggle: setAttentionSound },
                { label: 'Haptics', active: attentionHaptics, toggle: setAttentionHaptics },
              ].map((preference) => {
                const disabled = preference.label !== 'Enabled' && !attentionEnabled;
                return (
                  <Pressable
                    key={preference.label}
                    style={[
                      styles.prefChip,
                      preference.active && styles.prefChipActive,
                      disabled && styles.disabledButton,
                    ]}
                    onPress={() => {
                      triggerSelectionHaptic();
                      preference.toggle(!preference.active);
                    }}
                    disabled={disabled}
                    accessibilityRole="switch"
                    accessibilityState={{
                      checked: preference.active,
                      disabled,
                    }}
                  >
                    <Text
                      style={[styles.prefChipText, preference.active && styles.prefChipTextActive]}
                    >
                      {preference.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SettingsInlineBlock>

          {!isStoreScreenshotMode ? (
            <SettingsInlineBlock
              icon="mic-outline"
              iconColor={colors.accent}
              title="Voice Dictation"
              subtitle={gatewayVoiceSttStatus.detail}
              trailing={
                <View
                  style={[
                    styles.miniBadge,
                    {
                      borderColor:
                        (gatewayVoiceSttStatus.ready ? colors.statusOk : colors.textMuted) + '66',
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.miniBadgeText,
                      {
                        color: gatewayVoiceSttStatus.ready ? colors.statusOk : colors.textSecondary,
                      },
                    ]}
                  >
                    {gatewayVoiceSttStatus.label}
                  </Text>
                </View>
              }
            >
              <SegmentedControl
                size="sm"
                options={VOICE_ENGINE_SEGMENTS}
                value={voiceDictationEngine}
                onChange={(nextEngine) => void handleSelectVoiceDictationEngine(nextEngine)}
              />
              {voiceEngineError ? <Text style={styles.errorText}>{voiceEngineError}</Text> : null}
            </SettingsInlineBlock>
          ) : null}

          <SettingsInlineBlock
            icon="terminal-outline"
            iconColor={colors.lifecycleCustom}
            title="Terminal Prefix"
            subtitle="tmux prefix used by the terminal control bar"
            isLast
          >
            <SegmentedControl
              size="sm"
              options={TMUX_PREFIX_OPTIONS}
              value={tmuxPrefix}
              onChange={(nextPrefix) => setTmuxPrefix(nextPrefix)}
            />
          </SettingsInlineBlock>
        </SettingsRowGroup>

        <FeaturesSettingsSection />

        <SettingsRowGroup title="Workspace & System">
          <SettingsActionRow
            testID="settings-row-gateway"
            icon="server-outline"
            iconColor={colors.accent}
            title="Gateway Profiles & Auth"
            subtitle="Profiles, QR pairing, credentials & URLs"
            value={profilesRowSummary}
            valueTone={heroStatus.tone}
            onPress={() => openSettingsSheet('gateway')}
          />

          {!isStoreScreenshotMode ? (
            <SettingsActionRow
              testID="settings-row-voice"
              icon="hardware-chip-outline"
              iconColor={colors.lifecycleReleasing}
              title="Voice Models & Setup"
              subtitle="Sherpa on-device ASR & microphone check"
              value={voiceAsrRowSummary}
              valueTone={voiceSummaryTone}
              onPress={() => openSettingsSheet('voice')}
            />
          ) : null}

          <SettingsActionRow
            testID="settings-row-system"
            icon="shield-checkmark-outline"
            iconColor={colors.statusOk}
            title="Updates, Diagnostics & About"
            subtitle="OTA updates, environment & app info"
            value={diagnosticsRowSummary}
            valueTone={updateState.status === 'downloaded' ? 'warn' : undefined}
            onPress={() => openSettingsSheet('system')}
            isLast
          />
        </SettingsRowGroup>

        <View
          testID="companion-screen-settings-end"
          accessible
          collapsable={false}
          accessibilityLabel="End of Settings"
          style={styles.captureEndMarker}
        />
      </Animated.ScrollView>

      <SettingsSheetModal
        visible={activeSheet === 'gateway'}
        testID="settings-sheet-gateway"
        title="Gateway Profiles & Auth"
        subtitle={profilesRowSummary}
        onClose={() => setActiveSheet(null)}
        onDismiss={handleGatewaySheetDismiss}
      >
        <GatewaySettingsSheetBody
          healthStatus={healthStatus}
          gatewayUrl={gatewayUrl}
          activeProfile={activeProfile}
          displayedProfiles={displayedProfiles}
          lastSuccessfulProbeAt={lastSuccessfulProbeAt}
          lastProbeLatencyMs={lastProbeLatencyMs}
          gatewayCompatibilityHint={gatewayCompatibilityHint}
          personSession={personSession}
          signedOut={signedOut}
          signingOut={signingOut}
          connectionTestsInProgress={connectionTestsInProgress}
          testingAllProfiles={testingAllProfiles}
          profileConnectionTests={profileConnectionTests}
          pairingImportMessage={pairingImportMessage}
          advancedGatewaySetupOpen={advancedGatewaySetupOpen}
          showProfileAuthSetup={showProfileAuthSetup}
          urlInput={urlInput}
          manualUrlValidationInProgress={manualUrlValidationInProgress}
          profileName={profileName}
          profileKind={profileKind}
          authUsername={authUsername}
          authSecret={authSecret}
          authUsernameShown={authUsernameShown}
          addProfileAuthUsername={addProfileAuthUsername}
          addProfileAuthSecret={addProfileAuthSecret}
          addProfileAuthUsernameShown={addProfileAuthUsernameShown}
          signingIn={signingIn}
          onSignOut={() => void signOutCurrentAccount()}
          onOpenPairingScanner={handleOpenPairingFromSheet}
          onTestAllProfiles={() => void handleTestAllProfiles()}
          onActivateProfile={(profile) => void handleActivateProfile(profile)}
          onTestProfile={(profile) => void handleTestProfile(profile, { showAlert: true })}
          onDeleteProfile={(profile) => void handleDeleteProfile(profile)}
          onResetSavedProfiles={handleResetSavedProfiles}
          onToggleAdvancedGatewaySetup={() => setAdvancedGatewaySetupOpen((open) => !open)}
          onChangeUrlInput={setUrlInput}
          onSaveCurrentUrl={() => void handleSaveCurrentUrl()}
          onChangeAuthUsername={setAuthUsername}
          onChangeAuthSecret={setAuthSecret}
          onShowAuthUsername={() => setAuthUsernameShown(true)}
          onSaveAuth={() => void handleSaveAuth()}
          onChangeProfileName={setProfileName}
          onChangeProfileKind={setProfileKind}
          onChangeAddProfileAuthUsername={setAddProfileAuthUsername}
          onChangeAddProfileAuthSecret={setAddProfileAuthSecret}
          onShowAddProfileAuthUsername={() => setAddProfileAuthUsernameShown(true)}
          onAddProfile={() => void handleAddProfile()}
        />
      </SettingsSheetModal>

      <SettingsSheetModal
        visible={activeSheet === 'voice'}
        testID="settings-sheet-voice"
        title="Voice Models & Setup"
        subtitle={voiceAsrRowSummary}
        onClose={() => setActiveSheet(null)}
      >
        <VoiceSettingsSheetBody
          selectedVoiceModel={selectedVoiceModel}
          selectedVoiceModelId={selectedVoiceModelId}
          voiceModelState={voiceModelState}
          voiceRuntimeState={voiceRuntimeState}
          voiceModelStatusLabel={voiceModelStatusLabel}
          voiceModelStatusColor={voiceModelStatusColor}
          voiceModelSelectionLocked={voiceModelSelectionLocked}
          voiceRuntimePending={voiceRuntimePending}
          voiceModelActionBlocked={voiceModelActionBlocked}
          isDownloadingVoiceModel={isDownloadingVoiceModel}
          isResettingVoiceModel={isResettingVoiceModel}
          isTestingVoiceAsr={isTestingVoiceAsr}
          showVoiceModelStatusDetail={showVoiceModelStatusDetail}
          voiceModelMessage={voiceModelMessage}
          voiceModelMessageFailed={voiceModelMessageFailed}
          microphoneTitle={microphoneSetupState.title}
          microphoneBody={microphoneSetupState.body}
          microphoneStatusLabel={microphoneStatusLabel}
          microphoneStatusColor={microphoneStatusColor}
          microphonePermissionMissing={microphonePermissionMissing}
          microphoneAttentionColor={microphoneAttentionColor}
          microphonePermissionMessage={microphonePermissionMessage}
          microphonePermissionFailed={microphonePermissionFailed}
          microphonePermissionActionLabel={microphonePermissionActionLabel}
          isRequestingMicrophonePermission={isRequestingMicrophonePermission}
          gatewayVoiceSttReady={gatewayVoiceSttStatus.ready}
          gatewayVoiceSttLabel={gatewayVoiceSttStatus.label}
          gatewayVoiceSttDetail={gatewayVoiceSttStatus.detail}
          onRequestMicrophonePermission={() => void handleRequestMicrophonePermission()}
          onSelectVoiceModel={(modelId) => void handleSelectVoiceModel(modelId)}
          onDownloadVoiceModel={() => void handleDownloadVoiceModel()}
          onTestVoiceModel={() => void handleTestVoiceModel()}
          onResetVoiceModel={() => void handleResetVoiceModel()}
        />
      </SettingsSheetModal>

      <SettingsSheetModal
        visible={activeSheet === 'system'}
        testID="settings-sheet-system"
        title="Updates, Diagnostics & About"
        subtitle={diagnosticsRowSummary}
        onClose={() => setActiveSheet(null)}
      >
        <SystemSettingsSheetBody onOpenExternalUrl={(url) => void handleOpenExternalUrl(url)} />
      </SettingsSheetModal>

      <GatewayPairingScanner
        visible={pairingScannerOpen}
        inProgress={pairingInProgress}
        onBarcodeScanned={(result) => void handlePairingBarcodeScanned(result)}
        onClose={closePairingScanner}
      />

      {whatsNewPayload ? (
        <WhatsNewModal
          visible={whatsNewVisible}
          notes={whatsNewPayload}
          onDismiss={() => setWhatsNewVisible(false)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: {
    height: 1,
  },
  content: {
    gap: spacing.xl,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.xs,
  },
  quickConnectCard: {
    backgroundColor: colors.statusWarn + '12',
    borderColor: colors.statusWarn + '55',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    padding: spacing.lg,
  },
  quickConnectHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quickConnectTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  quickConnectBody: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  pairingImportText: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  quickConnectButtons: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  quickBtn: {
    alignItems: 'center',
    borderRadius: radii.md,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    justifyContent: 'center',
    minHeight: 38,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  quickBtnPrimary: {
    backgroundColor: colors.accent,
  },
  quickBtnSecondary: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderWidth: 1,
  },
  quickBtnPrimaryText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  quickBtnSecondaryText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  inlineAuthBlock: {
    borderTopColor: colors.borderSubtle,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    paddingTop: spacing.md,
  },
  inlineInput: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm + 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  inlineAuthActions: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  inlineLink: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  inlineSaveBtn: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    marginLeft: 'auto',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  inlineSaveText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  requiredSetupCard: {
    alignItems: 'center',
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.lg,
  },
  requiredSetupCopy: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  requiredSetupEyebrow: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  requiredSetupTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  requiredSetupText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
  },
  requiredSetupButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  requiredSetupButtonText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  prefChip: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
  },
  prefChipActive: {
    backgroundColor: colors.accent + '24',
    borderColor: colors.accent,
  },
  prefChipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  prefChipTextActive: {
    color: colors.accent,
    fontWeight: '800',
  },
  miniBadge: {
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
  },
  miniBadgeText: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 16,
  },
  disabledButton: {
    opacity: 0.45,
  },
});

export default withViewState(SettingsScreen);
