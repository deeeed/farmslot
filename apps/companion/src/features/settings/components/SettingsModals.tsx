import type { BarcodeScanningResult } from 'expo-camera';
import React from 'react';

import { WhatsNewModal } from '../../../components/WhatsNewModal';
import type { WhatsNewDisplayPayload } from '../../../lib/release-notes';
import { SettingsSheetModal } from '../SettingsSheetModal';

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
  onGatewaySheetDismiss: () => void;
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
  onGatewaySheetDismiss,
  onOpenExternalUrl,
  onBarcodeScanned,
  onClosePairingScanner,
  onDismissWhatsNew,
}: SettingsModalsProps) {
  return (
    <>
      <SettingsSheetModal
        visible={activeSheet === 'gateway'}
        testID="settings-sheet-gateway"
        title="Gateway Profiles & Auth"
        subtitle={profilesRowSummary}
        onClose={onCloseSheet}
        onDismiss={onGatewaySheetDismiss}
      >
        <GatewaySettingsSheetBody {...gatewaySheetBodyProps} />
      </SettingsSheetModal>

      <SettingsSheetModal
        visible={activeSheet === 'voice'}
        testID="settings-sheet-voice"
        title="Voice Models & Setup"
        subtitle={voiceAsrRowSummary}
        onClose={onCloseSheet}
      >
        <VoiceSettingsSheetBody {...voiceSheetBodyProps} />
      </SettingsSheetModal>

      <SettingsSheetModal
        visible={activeSheet === 'system'}
        testID="settings-sheet-system"
        title="Updates, Diagnostics & About"
        subtitle={diagnosticsRowSummary}
        onClose={onCloseSheet}
      >
        <SystemSettingsSheetBody onOpenExternalUrl={onOpenExternalUrl} />
      </SettingsSheetModal>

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
