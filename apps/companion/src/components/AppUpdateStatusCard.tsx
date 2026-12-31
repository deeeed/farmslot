import React, { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import type { AppUpdateStatus } from '../hooks/useAppUpdates';
import { type NativeUpdateState, useCompanionUpdates } from '../hooks/useNativeUpdate';
import { useManualWhatsNewPayload } from '../hooks/useWhatsNewRuntime';
import { colors, fonts, radii, spacing } from '../lib/theme';
import { formatLastChecked } from '../store/companion-update-check-model';

import { WhatsNewModal } from './WhatsNewModal';

const STATUS_LABEL: Record<AppUpdateStatus, string> = {
  disabled: 'disabled',
  idle: 'current',
  checking: 'checking',
  downloading: 'downloading',
  downloaded: 'ready',
  restarting: 'restarting',
  error: 'error',
};

function statusColor(status: AppUpdateStatus): string {
  if (status === 'error') return colors.statusFail;
  if (status === 'downloaded' || status === 'restarting') return colors.statusWarn;
  if (status === 'disabled') return colors.textMuted;
  return colors.statusOk;
}

function nativeUpdateLabel({ status, availableVersion }: NativeUpdateState): string {
  if (availableVersion) return `${availableVersion} available`;
  if (status === 'failed') return 'could not check';
  return status === 'checked' ? 'up to date' : 'checking';
}

export interface AppUpdateStatusCardProps {
  /** Set by a host that is itself a sheet: it closes first, since iOS refuses a nested modal. */
  onOpenWhatsNew?: () => void;
}

export function AppUpdateStatusCard({ onOpenWhatsNew }: AppUpdateStatusCardProps) {
  const {
    ota: updateState,
    native: nativeUpdate,
    status,
    checking,
    canCheck,
    lastCheckedAt,
    checkNow,
  } = useCompanionUpdates();
  const [whatsNewVisible, setWhatsNewVisible] = useState(false);
  const whatsNewPayload = useManualWhatsNewPayload();
  const downloading = status === 'downloading';
  const canRestart = status === 'downloaded';
  const color = statusColor(status);

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <View style={styles.titleBlock}>
          <Text style={styles.eyebrow}>OTA Updates</Text>
          <Text style={styles.title}>Expo Update Channel</Text>
        </View>
        <View style={[styles.pill, { borderColor: color + '88' }]}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <Text style={[styles.pillText, { color }]}>{STATUS_LABEL[status]}</Text>
        </View>
      </View>

      <Text style={styles.message}>{updateState.message}</Text>
      <Text style={styles.lastChecked} testID="app-update-last-checked">
        {formatLastChecked(lastCheckedAt)}
      </Text>
      <View style={styles.metaGrid}>
        <UpdateDetail label="Channel" value={updateState.channel ?? 'unknown'} />
        <UpdateDetail label="Runtime" value={updateState.runtimeVersion ?? 'unknown'} />
        <UpdateDetail label="Launch" value={updateState.isEmbeddedLaunch ? 'embedded' : 'OTA'} />
        <UpdateDetail label="Update ID" value={updateState.currentUpdateId ?? 'embedded'} />
        {nativeUpdate.supported ? (
          <UpdateDetail
            label="App version"
            value={`${nativeUpdate.installedVersion} · ${nativeUpdateLabel(nativeUpdate)}`}
          />
        ) : null}
      </View>

      <View style={styles.buttonRow}>
        <Pressable
          style={[styles.button, !canCheck && styles.disabledButton]}
          onPress={() => void checkNow()}
          disabled={!canCheck}
          accessibilityRole="button"
          accessibilityState={{ busy: checking || downloading, disabled: !canCheck }}
          testID="app-update-check-button"
        >
          {checking || downloading ? <ActivityIndicator color="#fff" /> : null}
          <Text style={styles.buttonText}>
            {downloading ? 'Downloading…' : checking ? 'Checking…' : 'Check Now'}
          </Text>
        </Pressable>
        {canRestart ? (
          <Pressable
            style={[styles.button, styles.secondaryButton]}
            onPress={() => void updateState.reloadDownloadedUpdate()}
          >
            <Text style={styles.buttonText}>Restart</Text>
          </Pressable>
        ) : null}
        {nativeUpdate.availableVersion ? (
          <Pressable
            style={[styles.button, styles.secondaryButton]}
            onPress={nativeUpdate.openStore}
            accessibilityRole="link"
            testID="app-update-open-store-button"
          >
            <Text style={styles.buttonText}>Get {nativeUpdate.availableVersion}</Text>
          </Pressable>
        ) : null}
        {whatsNewPayload ? (
          <Pressable
            style={[styles.button, styles.secondaryButton]}
            onPress={onOpenWhatsNew ?? (() => setWhatsNewVisible(true))}
            testID="app-update-whats-new-button"
          >
            <Text style={styles.buttonText}>What's New</Text>
          </Pressable>
        ) : null}
      </View>
      {updateState.isEmergencyLaunch ? (
        <Text style={styles.warningText}>Expo Updates started from emergency fallback.</Text>
      ) : null}
      {whatsNewPayload && !onOpenWhatsNew ? (
        <WhatsNewModal
          visible={whatsNewVisible}
          notes={whatsNewPayload}
          onDismiss={() => setWhatsNewVisible(false)}
        />
      ) : null}
    </View>
  );
}

function UpdateDetail({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    marginBottom: spacing.xxl,
    padding: spacing.lg,
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
  },
  eyebrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
    marginTop: spacing.xs,
  },
  pill: {
    alignItems: 'center',
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  dot: {
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  pillText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  message: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    marginBottom: spacing.md,
  },
  lastChecked: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginBottom: spacing.md,
  },
  metaGrid: {
    gap: spacing.sm,
  },
  detailRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  detailLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  detailValue: {
    color: colors.textSecondary,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    textAlign: 'right',
  },
  buttonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minWidth: 140,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  secondaryButton: {
    backgroundColor: colors.bgCardHover,
  },
  disabledButton: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  warningText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
    marginTop: spacing.md,
  },
});
