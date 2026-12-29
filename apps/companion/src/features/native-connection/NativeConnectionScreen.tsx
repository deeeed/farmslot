import { useRouter } from 'expo-router';
import React, { useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';

import { GatewayPairingScanner } from '../settings/components/GatewayPairingScanner';

import { ConnectionStatusCard } from './components/ConnectionStatusCard';
import { ManualGatewayCard } from './components/ManualGatewayCard';
import { NoGatewaySheet } from './components/NoGatewaySheet';
import { PasteLinkCard } from './components/PasteLinkCard';
import { SavedGateways } from './components/SavedGateways';
import { ScanQrCard } from './components/ScanQrCard';
import { connectionStyles as styles } from './styles/native-connection.styles';
import type { useNativeConnectionController } from './use-native-connection-controller';

type Screen = ReturnType<typeof useNativeConnectionController>;

export function NativeConnectionScreen({
  viewModel: vm,
  actions,
  onOpenWorkspace,
}: Screen & { onOpenWorkspace: () => void }) {
  const router = useRouter();
  const [helpOpen, setHelpOpen] = useState(false);
  const previewAfterHelp = useRef(false);
  const firstGateway = vm.profiles.length === 0;
  const openPreview = () => router.push('/preview');
  return (
    // The manual gateway form sits at the bottom; keep its fields reachable above the keyboard.
    <KeyboardAvoidingView
      style={styles.page}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={90}
    >
      <ScrollView
        testID="companion-native-connection-screen"
        style={styles.page}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <ConnectionStatusCard
          vm={vm}
          onOpenWorkspace={onOpenWorkspace}
          onReconnect={() => void actions.retry()}
        />
        <SavedGateways vm={vm} onSelect={(id) => void actions.selectProfile(id)} />

        <View style={styles.sectionHeading}>
          <Text accessibilityRole="header" style={styles.title}>
            {firstGateway ? 'Connect your gateway' : 'Add another gateway'}
          </Text>
          <Text style={styles.lead}>Pick the way that suits you. Scanning is the quickest.</Text>
        </View>
        <ScanQrCard
          disabled={vm.busy || vm.pairingInProgress}
          pairing={vm.pairingInProgress}
          onScan={() => void actions.openPairingScanner()}
        />
        <PasteLinkCard
          disabled={vm.busy || vm.pairingInProgress}
          onPair={actions.pairFromPastedLink}
        />
        <ManualGatewayCard vm={vm} actions={actions} />

        <Pressable
          testID="companion-connection-no-gateway"
          accessibilityRole="button"
          style={styles.helpRow}
          onPress={() => setHelpOpen(true)}
        >
          <Text style={styles.helpText}>Don’t have a gateway running yet?</Text>
          <Text style={styles.link}>See how to start one</Text>
        </Pressable>
        {firstGateway ? (
          <View style={styles.footerLinks}>
            <Pressable
              testID="companion-connection-preview"
              accessibilityRole="button"
              hitSlop={8}
              onPress={openPreview}
            >
              <Text style={styles.link}>Try the preview</Text>
            </Pressable>
            <Pressable
              testID="companion-connection-intro"
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => router.push('/setup-guide')}
            >
              <Text style={styles.link}>Show intro</Text>
            </Pressable>
            <Pressable
              testID="companion-connection-settings"
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => router.dismissTo('/(tabs)/settings')}
            >
              <Text style={styles.link}>App settings</Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>
      <GatewayPairingScanner
        visible={vm.pairingScannerOpen}
        inProgress={vm.pairingInProgress}
        onBarcodeScanned={(result) => void actions.handlePairingBarcodeScanned(result)}
        onClose={actions.closePairingScanner}
      />
      <NoGatewaySheet
        visible={helpOpen}
        onClose={() => setHelpOpen(false)}
        onDismiss={() => {
          if (!previewAfterHelp.current) return;
          previewAfterHelp.current = false;
          openPreview();
        }}
        onTryPreview={() => {
          previewAfterHelp.current = true;
          setHelpOpen(false);
        }}
      />
    </KeyboardAvoidingView>
  );
}
