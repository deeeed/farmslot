import type { BarcodeScanningResult } from 'expo-camera';
import React from 'react';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { WhatsNewModal } from '../../../components/WhatsNewModal';
import type { WhatsNewDisplayPayload } from '../../../lib/release-notes';
import { settingsSheetProps, settingsSheetScrollProps } from '../styles/settings-sheet.styles';

import { GatewayPairingScanner } from './GatewayPairingScanner';
import {
  GatewaySettingsSheetBody,
  type GatewaySettingsSheetBodyProps,
} from './GatewaySettingsSheetBody';
import { SystemSettingsSheetBody } from './SystemSettingsSheetBody';
import { VoiceSettingsSheetBody, type VoiceSettingsSheetBodyProps } from './VoiceSettingsSheetBody';

export type SettingsSheetKind = 'gateway' | 'voice' | 'system' | 'quick-asks' | null;

export interface SettingsModalsProps {
  activeSheet: SettingsSheetKind;
  profilesRowSummary: string;
  voiceAsrRowSummary: string;
  diagnosticsRowSummary: string;
  gatewaySheetBodyProps: GatewaySettingsSheetBodyProps;
  voiceSheetBodyProps: VoiceSettingsSheetBodyProps;
  pairingScannerOpen: boolean;
  pairingInProgress: boolean;
  whatsNewPayload: WhatsNewDisplayPayload | null;
  whatsNewVisible: boolean;
  onCloseSheet: () => void;
  /** A gateway or system sheet is gone; opens the modal it handed off to. */
  onSheetDismiss: () => void;
  onOpenWhatsNew: () => void;
  onOpenExternalUrl: (url: string) => void;
  onBarcodeScanned: (result: BarcodeScanningResult) => void;
  onClosePairingScanner: () => void;
  onDismissWhatsNew: () => void;
}

export function SettingsModals({
  activeSheet,
  profilesRowSummary,
  voiceAsrRowSummary,
  diagnosticsRowSummary,
  gatewaySheetBodyProps,
  voiceSheetBodyProps,
  pairingScannerOpen,
  pairingInProgress,
  whatsNewPayload,
  whatsNewVisible,
  onCloseSheet,
  onSheetDismiss,
  onOpenWhatsNew,
  onOpenExternalUrl,
  onBarcodeScanned,
  onClosePairingScanner,
  onDismissWhatsNew,
}: SettingsModalsProps) {
  return (
    <>
      <BottomSheet
        {...settingsSheetProps}
        visible={activeSheet === 'gateway'}
        testID="settings-sheet-gateway"
        onClose={onCloseSheet}
        onDismiss={onSheetDismiss}
        header={
          <BottomSheetHeader
            title="Gateway Profiles & Auth"
            subtitle={profilesRowSummary}
            closeLabel="Done"
            closeTestID="settings-sheet-gateway-done"
            onClose={onCloseSheet}
          />
        }
      >
        <BottomSheetScrollView {...settingsSheetScrollProps} testID="settings-sheet-gateway-scroll">
          <GatewaySettingsSheetBody {...gatewaySheetBodyProps} />
        </BottomSheetScrollView>
      </BottomSheet>

      <BottomSheet
        {...settingsSheetProps}
        visible={activeSheet === 'voice'}
        testID="settings-sheet-voice"
        onClose={onCloseSheet}
        header={
          <BottomSheetHeader
            title="Voice Models & Setup"
            subtitle={voiceAsrRowSummary}
            closeLabel="Done"
            closeTestID="settings-sheet-voice-done"
            onClose={onCloseSheet}
          />
        }
      >
        <BottomSheetScrollView {...settingsSheetScrollProps} testID="settings-sheet-voice-scroll">
          <VoiceSettingsSheetBody {...voiceSheetBodyProps} />
        </BottomSheetScrollView>
      </BottomSheet>

      <BottomSheet
        {...settingsSheetProps}
        visible={activeSheet === 'system'}
        testID="settings-sheet-system"
        onClose={onCloseSheet}
        onDismiss={onSheetDismiss}
        header={
          <BottomSheetHeader
            title="Updates, Diagnostics & About"
            subtitle={diagnosticsRowSummary}
            closeLabel="Done"
            closeTestID="settings-sheet-system-done"
            onClose={onCloseSheet}
          />
        }
      >
        <BottomSheetScrollView {...settingsSheetScrollProps} testID="settings-sheet-system-scroll">
          <SystemSettingsSheetBody
            onOpenExternalUrl={onOpenExternalUrl}
            onOpenWhatsNew={onOpenWhatsNew}
          />
        </BottomSheetScrollView>
      </BottomSheet>

      <GatewayPairingScanner
        visible={pairingScannerOpen}
        inProgress={pairingInProgress}
        onBarcodeScanned={onBarcodeScanned}
        onClose={onClosePairingScanner}
      />

      {whatsNewPayload ? (
        <WhatsNewModal
          visible={whatsNewVisible}
          notes={whatsNewPayload}
          onDismiss={onDismissWhatsNew}
        />
      ) : null}
    </>
  );
}
