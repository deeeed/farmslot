import React, { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionHealthTone } from '@farmslot/protocol/native-session-models';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';

import type { CompanionSessionHealthBannerModel } from './native-session-health-banner-model';

export interface NativeSessionHealthSheetProps {
  visible: boolean;
  model: CompanionSessionHealthBannerModel;
  /** The last copy of the brief failed, so the primary action offers a retry. */
  copyFailed: boolean;
  /** Runs as soon as the user starts closing the sheet, before it slides out. */
  onCloseStart: () => void;
  onClose: () => void;
  /** Runs once the sheet is fully gone, so a follow-up screen never opens under it. */
  onDismiss: () => void;
  onConfirmHandover: () => void;
  /** Absent when the session cannot take input or its runner does not compact. */
  onCompact?: () => void;
  /** Absent unless the pill leaves the rollover action to this sheet. */
  onRollOver?: () => void;
  onSnooze: () => void;
}

const TONE_COLOR: Record<NativeSessionHealthTone, string> = {
  ok: colors.textPrimary,
  warn: colors.statusWarn,
  critical: colors.statusFail,
};

function Section({ title, lines, testID }: { title: string; lines: string[]; testID: string }) {
  return (
    <View testID={testID} style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {lines.map((line) => (
        <Text key={line} style={styles.line}>
          {`• ${line}`}
        </Text>
      ))}
    </View>
  );
}

/** Explains the session-health banner before acting: metrics, why it appeared, what handover does. */
export const NativeSessionHealthSheet = memo(function NativeSessionHealthSheet({
  visible,
  model,
  copyFailed,
  onCloseStart,
  onClose,
  onDismiss,
  onConfirmHandover,
  onCompact,
  onRollOver,
  onSnooze,
}: NativeSessionHealthSheetProps) {
  const { explanation } = model;
  return (
    <BottomSheet
      presentation="modal"
      visible={visible}
      onCloseStart={onCloseStart}
      onClose={onClose}
      onDismiss={onDismiss}
      testID="companion-native-session-health-sheet"
      backdropTestID="companion-native-session-health-sheet-backdrop"
      backdropAccessibilityLabel="Close session health"
      header={
        <BottomSheetHeader
          title="Session health"
          subtitle={explanation.headline}
          closeLabel="Close"
          closeTestID="companion-native-session-health-sheet-close"
          onClose={onClose}
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.body}>
        {explanation.metrics.length > 0 ? (
          <View testID="companion-native-session-health-metrics" style={styles.metrics}>
            {explanation.metrics.map((metric) => (
              <View key={metric.kind} style={styles.metric}>
                <Text style={styles.metricLabel}>{metric.label}</Text>
                <Text style={[styles.metricValue, { color: TONE_COLOR[metric.tone] }]}>
                  {metric.value}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
        <Section
          title="Why this appeared"
          lines={explanation.whyTriggered}
          testID="companion-native-session-health-why"
        />
        <Section
          title="What the handover brief does"
          lines={explanation.whatHandoverDoes}
          testID="companion-native-session-health-what"
        />
        <View style={styles.actions}>
          <Pressable
            testID="companion-native-session-health-confirm"
            accessibilityRole="button"
            style={[styles.action, styles.primaryAction, { borderColor: TONE_COLOR[model.tone] }]}
            onPress={onConfirmHandover}
          >
            <Text style={[styles.actionText, styles.primaryActionText]}>
              {copyFailed ? 'Copy failed. Retry' : model.confirmLabel}
            </Text>
          </Pressable>
          {onCompact ? (
            <Pressable
              testID="companion-native-session-health-sheet-compact"
              accessibilityRole="button"
              accessibilityHint="Sends the compact prompt to this conversation"
              style={styles.action}
              onPress={onCompact}
            >
              <Text style={styles.actionText}>Compact context</Text>
            </Pressable>
          ) : null}
          {onRollOver ? (
            <Pressable
              testID="companion-native-session-health-sheet-rollover"
              accessibilityRole="button"
              accessibilityHint="Asks before starting a fresh session and closing this one"
              style={styles.action}
              onPress={onRollOver}
            >
              <Text style={styles.actionText}>{model.rollOverLabel}</Text>
            </Pressable>
          ) : null}
          {model.snoozed ? null : (
            <Pressable
              testID="companion-native-session-health-sheet-snooze"
              accessibilityRole="button"
              style={styles.action}
              onPress={onSnooze}
            >
              <Text style={styles.actionText}>{model.sheetSnoozeLabel}</Text>
            </Pressable>
          )}
        </View>
      </BottomSheetScrollView>
    </BottomSheet>
  );
});

const styles = StyleSheet.create({
  body: {
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.lg,
    gap: spacing.lg,
  },
  metrics: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  metric: {
    minWidth: 72,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.bgCard,
  },
  metricLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  metricValue: {
    fontSize: fonts.sizeMd,
    fontWeight: '600',
    ...tabularNums,
  },
  section: {
    gap: spacing.sm,
  },
  sectionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  line: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  actions: {
    gap: spacing.sm,
  },
  action: {
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  primaryAction: {
    backgroundColor: colors.bgCardHover,
  },
  actionText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
  },
  primaryActionText: {
    fontWeight: '700',
  },
});
