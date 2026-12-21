import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking } from 'react-native';

import { useAppUpdates } from '../../hooks/useAppUpdates';
import { useWhatsNewRuntime } from '../../hooks/useWhatsNewRuntime';
import { getCompanionEnvironment } from '../../lib/app-environment';
import { toast } from '../../lib/feedback';
import { buildManualWhatsNewPayload } from '../../lib/release-notes';
import { isStoreScreenshotMode } from '../../lib/store-screenshot-mode';
import { formatUpdateBannerSubtitle } from '../../store/app-updates-model';
import { useTerminalPrefsStore } from '../../store/terminal-prefs';

import type { DailyPreferencesSectionProps } from './components/DailyPreferencesSection';
import type { SettingsModalsProps, SettingsSheetKind } from './components/SettingsModals';
import type { SettingsSheetRowsProps } from './components/SettingsSheetRows';
import { formatSettingsError } from './settings-errors';
import { formatDiagnosticsRowSummary } from './settings-summary-model';
import type { SettingsHeroCardProps } from './SettingsHeroCard';
import { useSettingsGatewayController } from './use-settings-gateway-controller';
import { useVoiceSettingsController } from './use-voice-settings-controller';

/** The modal a closing settings sheet opens once it is gone. */
type SheetHandoff = 'pairing-scanner' | 'whats-new';

export interface UseSettingsControllerInput {
  requestedSheet?: string | string[];
  onConsumeRequestedSheet: () => void;
}

export function useSettingsController({
  requestedSheet,
  onConsumeRequestedSheet,
}: UseSettingsControllerInput) {
  const appEnvironment = useMemo(() => getCompanionEnvironment(), []);
  const updateState = useAppUpdates();
  const whatsNewRuntime = useWhatsNewRuntime();
  const whatsNewPayload = useMemo(
    () => buildManualWhatsNewPayload(whatsNewRuntime),
    [whatsNewRuntime],
  );
  const [whatsNewVisible, setWhatsNewVisible] = useState(false);
  const [activeSheet, setActiveSheet] = useState<SettingsSheetKind>(null);
  const pendingHandoffRef = useRef<SheetHandoff | null>(null);

  const tmuxPrefix = useTerminalPrefsStore((s) => s.tmuxPrefix);
  const setTmuxPrefix = useTerminalPrefsStore((s) => s.setTmuxPrefix);

  useEffect(() => {
    const value = typeof requestedSheet === 'string' ? requestedSheet : requestedSheet?.[0];
    if (value === 'quick-asks') {
      setActiveSheet('quick-asks');
      onConsumeRequestedSheet();
    }
  }, [onConsumeRequestedSheet, requestedSheet]);

  const openSettingsSheet = useCallback((sheet: Exclude<SettingsSheetKind, null>) => {
    pendingHandoffRef.current = null;
    setActiveSheet(sheet);
  }, []);

  const closeSettingsSheet = useCallback(() => setActiveSheet(null), []);
  const openGatewaySheet = useCallback(() => openSettingsSheet('gateway'), [openSettingsSheet]);

  const gateway = useSettingsGatewayController({
    activeSheet,
    onOpenGatewaySheet: openGatewaySheet,
  });

  const voice = useVoiceSettingsController({
    connected: gateway.connected,
    gatewayVoiceStt: gateway.gatewayVoiceStt,
  });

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

  const handleOpenExternalUrl = useCallback(async (url: string) => {
    try {
      await Linking.openURL(url);
    } catch (error) {
      toast.error('Could not open link', formatSettingsError(error));
    }
  }, []);

  const { handleOpenPairingScanner } = gateway;

  // iOS refuses a second modal while a sheet is up, so the sheet closes first and hands off.
  const closeSheetThen = useCallback((handoff: SheetHandoff) => {
    pendingHandoffRef.current = handoff;
    setActiveSheet(null);
  }, []);

  const handleOpenPairingFromSheet = useCallback(() => {
    if (activeSheet !== null) closeSheetThen('pairing-scanner');
    else void handleOpenPairingScanner();
  }, [activeSheet, closeSheetThen, handleOpenPairingScanner]);

  const handleSheetDismiss = useCallback(() => {
    const handoff = pendingHandoffRef.current;
    pendingHandoffRef.current = null;
    if (handoff === 'pairing-scanner') void handleOpenPairingScanner();
    else if (handoff === 'whats-new') setWhatsNewVisible(true);
  }, [handleOpenPairingScanner]);

  const versionBadgeLabel = appEnvironment.appVersion.startsWith('v')
    ? appEnvironment.appVersion
    : `v${appEnvironment.appVersion}`;

  const heroCardProps: SettingsHeroCardProps = {
    heroStatus: gateway.heroStatus,
    gatewayName: gateway.gatewayDisplayName,
    gatewayKindLabel: gateway.gatewayKindLabel,
    gatewayUrl: gateway.gatewayDisplayUrl,
    accountSummary: gateway.accountSummary,
    versionLabel: versionBadgeLabel,
    accentColor: appEnvironment.appAccentColor,
    hasWhatsNew: Boolean(whatsNewPayload),
    onOpenWhatsNew: () => setWhatsNewVisible(true),
    updateStatus: isStoreScreenshotMode ? 'disabled' : updateState.status,
    updateSubtitle,
    updateCheckedUpToDate: updateState.checkedUpToDate,
    onCheckUpdate: () => void updateState.checkUpdates({ silent: false }),
    onRestartUpdate: () => void updateState.reloadDownloadedUpdate(),
    highlightConnectionSetup: gateway.highlightConnectionSetup,
    onPrimaryAction: openGatewaySheet,
    primaryActionLabel: gateway.highlightConnectionSetup
      ? 'Sign in / Switch Gateway'
      : 'Switch Gateway',
    signedOut: gateway.signedOut,
    signOutDisabled: gateway.signOutDisabled,
    onSignOut: gateway.onSignOut,
  };

  const dailyPreferencesProps: DailyPreferencesSectionProps = {
    voiceDictationEngine: voice.voiceDictationEngine,
    voiceEngineError: voice.voiceEngineError,
    gatewayVoiceSttReady: voice.gatewayVoiceSttStatus.ready,
    gatewayVoiceSttLabel: voice.gatewayVoiceSttStatus.label,
    gatewayVoiceSttDetail: voice.gatewayVoiceSttStatus.detail,
    tmuxPrefix,
    onSelectVoiceDictationEngine: voice.onSelectVoiceDictationEngine,
    onSelectTmuxPrefix: setTmuxPrefix,
  };

  const sheetRowsProps: SettingsSheetRowsProps = {
    profilesRowSummary: gateway.profilesRowSummary,
    gatewayTone: gateway.heroStatus.tone,
    voiceAsrRowSummary: voice.voiceAsrRowSummary,
    voiceSummaryTone: voice.voiceSummaryTone,
    diagnosticsRowSummary,
    updateDownloaded: updateState.status === 'downloaded',
    onOpenGatewaySheet: openGatewaySheet,
    onOpenVoiceSheet: () => openSettingsSheet('voice'),
    onOpenSystemSheet: () => openSettingsSheet('system'),
  };

  const modalsProps: SettingsModalsProps = {
    activeSheet,
    profilesRowSummary: gateway.profilesRowSummary,
    voiceAsrRowSummary: voice.voiceAsrRowSummary,
    diagnosticsRowSummary,
    gatewaySheetBodyProps: gateway.buildGatewaySheetBodyProps(handleOpenPairingFromSheet),
    voiceSheetBodyProps: voice.voiceSheetBodyProps,
    pairingScannerOpen: gateway.pairingScannerOpen,
    pairingInProgress: gateway.pairingInProgress,
    whatsNewPayload,
    whatsNewVisible,
    onCloseSheet: closeSettingsSheet,
    onSheetDismiss: handleSheetDismiss,
    onOpenWhatsNew: () => closeSheetThen('whats-new'),
    onOpenExternalUrl: (url) => void handleOpenExternalUrl(url),
    onBarcodeScanned: (result) => void gateway.handlePairingBarcodeScanned(result),
    onClosePairingScanner: gateway.closePairingScanner,
    onDismissWhatsNew: () => setWhatsNewVisible(false),
  };

  return {
    appDisplayName: appEnvironment.appDisplayName,
    quickAsksSheetOpen: activeSheet === 'quick-asks',
    onOpenQuickAsksSheet: () => openSettingsSheet('quick-asks'),
    onCloseQuickAsksSheet: closeSettingsSheet,
    heroCardProps,
    quickConnectProps: gateway.quickConnectProps,
    microphoneCardProps: voice.microphoneCardProps,
    dailyPreferencesProps,
    sheetRowsProps,
    modalsProps,
  };
}
