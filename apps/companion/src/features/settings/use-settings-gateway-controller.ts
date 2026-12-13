import { useMemo, useState } from 'react';

import { personSessionCaption } from '@farmslot/protocol';

import type { GatewayProfile, GatewayProfileAuthMode } from '../../lib/gateway-profiles';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';

import type { GatewaySettingsSheetBodyProps } from './components/GatewaySettingsSheetBody';
import type { QuickConnectCardProps } from './components/QuickConnectCard';
import type { SettingsSheetKind } from './components/SettingsModals';
import { confirmDeleteGatewayProfile } from './confirm-delete-gateway-profile';
import {
  formatProfilesRowSummary,
  readsAsConnected,
  shouldHighlightConnectionSetup,
  summarizeGatewayHeroStatus,
} from './settings-summary-model';
import { useGatewayPairingController } from './use-gateway-pairing-controller';
import {
  connectionHealthNeedsAttention,
  formatProfileKind,
  mergeVisibleProfiles,
  useGatewayProfileController,
} from './use-gateway-profile-controller';
import { useGatewaySignInController } from './use-gateway-sign-in-controller';
import { useShownGatewayHealth } from './use-shown-gateway-health';

export interface UseSettingsGatewayControllerInput {
  activeSheet: SettingsSheetKind;
  onOpenGatewaySheet: () => void;
}

export function useSettingsGatewayController({
  activeSheet,
  onOpenGatewaySheet,
}: UseSettingsGatewayControllerInput) {
  const workspaceAccess = useWorkspaceRenderAccess();
  const connectionStatus = useConnectionStore((s) => s.status);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const gatewayVoiceStt = useConnectionStore((s) => s.gatewayVoiceStt);
  const profiles = useConnectionStore((s) => s.profiles);
  const activeProfileId = useConnectionStore((s) => s.activeProfileId);
  const deleteProfile = useConnectionStore((s) => s.deleteProfile);
  const healthStatus = useShownGatewayHealth();
  const lastSuccessfulProbeAt = useConnectionStore((s) => s.lastSuccessfulProbeAt);
  const lastProbeLatencyMs = useConnectionStore((s) => s.lastProbeLatencyMs);
  const gatewayCompatibilityHint = useConnectionStore((s) => s.gatewayCompatibilityHint);
  const lastSyncError = useConnectionStore((s) => s.lastSyncError);
  const connect = useConnectionStore((s) => s.connect);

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

  const activeProfileHasConnectionIssue = Boolean(
    activeProfile && connectionHealthNeedsAttention(healthStatus, lastSyncError),
  );
  const showProfileAuthSetup = advancedGatewaySetupOpen || activeProfileHasConnectionIssue;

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

  const handleDeleteProfile = (profile: GatewayProfile) => {
    void confirmDeleteGatewayProfile({
      profile,
      activeProfileId: activeProfile?.id,
      profiles,
      deleteProfile,
      connect,
    });
  };

  const gatewayDisplayName = activeProfile
    ? activeProfile.name
    : gatewayUrl
      ? 'Manual Gateway'
      : 'No Gateway Connected';
  const gatewayDisplayUrl = activeProfile?.url ?? gatewayUrl;
  const accountSummary = personSession !== null ? personSessionCaption(personSession) : null;

  const quickConnectProps: QuickConnectCardProps = {
    visible: highlightConnectionSetup,
    signedOut,
    profileCount: displayedProfiles.length,
    lastSyncError,
    gatewayCompatibilityHint,
    pairingImportMessage,
    showInlineAuth: Boolean(activeProfile && activeSheet !== 'gateway'),
    authUsername,
    authSecret,
    authUsernameShown,
    signingIn,
    onOpenPairingScanner: () => void handleOpenPairingScanner(),
    onOpenGatewaySheet,
    onChangeAuthUsername: setAuthUsername,
    onChangeAuthSecret: setAuthSecret,
    onShowAuthUsername: () => setAuthUsernameShown(true),
    onSaveAuth: () => void handleSaveAuth(),
  };

  const buildGatewaySheetBodyProps = (
    onOpenPairingScannerFromSheet: () => void,
  ): GatewaySettingsSheetBodyProps => ({
    healthStatus,
    gatewayUrl,
    activeProfile,
    displayedProfiles,
    lastSuccessfulProbeAt,
    lastProbeLatencyMs,
    gatewayCompatibilityHint,
    personSession,
    signedOut,
    signingOut,
    connectionTestsInProgress,
    testingAllProfiles,
    profileConnectionTests,
    pairingImportMessage,
    advancedGatewaySetupOpen,
    showProfileAuthSetup,
    urlInput,
    manualUrlValidationInProgress,
    profileName,
    profileKind,
    authUsername,
    authSecret,
    authUsernameShown,
    addProfileAuthUsername,
    addProfileAuthSecret,
    addProfileAuthUsernameShown,
    signingIn,
    onSignOut: () => void signOutCurrentAccount(),
    onOpenPairingScanner: onOpenPairingScannerFromSheet,
    onTestAllProfiles: () => void handleTestAllProfiles(),
    onActivateProfile: (profile) => void handleActivateProfile(profile),
    onTestProfile: (profile) => void handleTestProfile(profile, { showAlert: true }),
    onDeleteProfile: handleDeleteProfile,
    onResetSavedProfiles: handleResetSavedProfiles,
    onToggleAdvancedGatewaySetup: () => setAdvancedGatewaySetupOpen((open) => !open),
    onChangeUrlInput: setUrlInput,
    onSaveCurrentUrl: () => void handleSaveCurrentUrl(),
    onChangeAuthUsername: setAuthUsername,
    onChangeAuthSecret: setAuthSecret,
    onShowAuthUsername: () => setAuthUsernameShown(true),
    onSaveAuth: () => void handleSaveAuth(),
    onChangeProfileName: setProfileName,
    onChangeProfileKind: setProfileKind,
    onChangeAddProfileAuthUsername: setAddProfileAuthUsername,
    onChangeAddProfileAuthSecret: setAddProfileAuthSecret,
    onShowAddProfileAuthUsername: () => setAddProfileAuthUsernameShown(true),
    onAddProfile: () => void handleAddProfile(),
  });

  return {
    connected: readsAsConnected({ connectionStatus, healthStatus }),
    gatewayVoiceStt,
    heroStatus,
    gatewayDisplayName,
    gatewayKindLabel: activeProfile ? formatProfileKind(activeProfile.kind) : null,
    gatewayDisplayUrl,
    accountSummary,
    highlightConnectionSetup,
    signedOut,
    signOutDisabled: signedOut || signingOut || connectionTestsInProgress,
    onSignOut: () => void signOutCurrentAccount(),
    profilesRowSummary,
    quickConnectProps,
    buildGatewaySheetBodyProps,
    handleOpenPairingScanner,
    closePairingScanner,
    handlePairingBarcodeScanned,
    pairingInProgress,
    pairingScannerOpen,
  };
}
