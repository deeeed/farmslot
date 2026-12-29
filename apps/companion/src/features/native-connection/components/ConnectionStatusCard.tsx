import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { connectionSummary, type ConnectionTone } from '../connection-guide-model';
import { connectionStyles as styles } from '../styles/native-connection.styles';
import type { useNativeConnectionController } from '../use-native-connection-controller';

type ViewModel = ReturnType<typeof useNativeConnectionController>['viewModel'];

const TONE_COLOR: Readonly<Record<ConnectionTone, string>> = {
  idle: colors.textMuted,
  busy: colors.accentHover,
  ok: colors.statusOk,
  warn: colors.statusWarn,
};

export function ConnectionStatusCard({
  vm,
  onOpenWorkspace,
  onReconnect,
}: {
  vm: ViewModel;
  onOpenWorkspace: () => void;
  onReconnect: () => void;
}) {
  const active = vm.profiles.find((profile) => profile.id === vm.activeProfileId);
  const summary = connectionSummary({
    status: vm.status,
    access: vm.access,
    busy: vm.busy || vm.pairingInProgress,
    profileName: active?.name ?? null,
  });
  const color = TONE_COLOR[summary.tone];
  // Without a saved gateway there is nothing to reconnect to, so its probe error means nothing yet.
  const error = vm.error || (vm.profiles.length > 0 ? vm.connectionError : null);
  return (
    <View style={styles.statusBlock}>
      <View style={[styles.pill, { backgroundColor: color + '1A', borderColor: color + '55' }]}>
        <View style={[styles.pillDot, { backgroundColor: color }]} />
        <Text
          testID="companion-native-access"
          accessibilityLiveRegion="polite"
          style={styles.pillText}
        >
          {summary.label}
        </Text>
      </View>
      {vm.principalId ? (
        <Text testID="companion-native-principal" style={styles.muted}>
          Signed in as {vm.principalId}
        </Text>
      ) : null}
      {vm.pairingImportMessage ? <Text style={styles.muted}>{vm.pairingImportMessage}</Text> : null}
      {error ? (
        <Text testID="companion-native-connection-error" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {vm.profiles.length > 0 || vm.canOpen ? (
        <View style={styles.row}>
          <Pressable
            testID="companion-native-open-workspace"
            accessibilityRole="button"
            accessibilityState={{ disabled: !vm.canOpen }}
            style={[styles.primaryButton, styles.grow, !vm.canOpen && styles.disabled]}
            disabled={!vm.canOpen}
            onPress={onOpenWorkspace}
          >
            <Text style={styles.primaryButtonText}>Open workspace</Text>
          </Pressable>
          <Pressable
            testID="companion-native-reconnect"
            accessibilityRole="button"
            accessibilityState={{ disabled: vm.busy }}
            style={[styles.secondaryButton, styles.grow, vm.busy && styles.disabled]}
            disabled={vm.busy}
            onPress={onReconnect}
          >
            <Text style={styles.secondaryButtonText}>Reconnect</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
