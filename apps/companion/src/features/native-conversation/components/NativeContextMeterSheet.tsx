import { memo } from 'react';
import { Modal, Pressable, Text, View } from 'react-native';

import {
  formatContextBreakdownLine,
  type NativeContextFillMetrics,
} from '@farmslot/protocol/client-cache';

import { nativeStyles as styles } from '../styles/native-conversation.styles';

interface NativeContextFillPillProps {
  metrics: NativeContextFillMetrics;
  onPress: () => void;
}

/** Compact live context-window fill indicator pill rendered in the conversation header. */
export const NativeContextFillPill = memo(function NativeContextFillPill({
  metrics,
  onPress,
}: NativeContextFillPillProps) {
  return (
    <Pressable
      testID="companion-native-context-meter-toggle"
      accessibilityRole="button"
      accessibilityLabel={`Context fill: ${metrics.detailLabel}. Tap for context actions.`}
      style={[
        styles.contextMeterPill,
        metrics.tone === 'warn' && styles.contextMeterPillWarn,
        metrics.tone === 'critical' && styles.contextMeterPillCritical,
      ]}
      onPress={onPress}
    >
      <View style={styles.contextMeterTrack}>
        <View
          style={[
            styles.contextMeterFill,
            metrics.tone === 'warn' && styles.contextMeterFillWarn,
            metrics.tone === 'critical' && styles.contextMeterFillCritical,
            { width: `${metrics.fillPercent}%` },
          ]}
        />
      </View>
      <Text
        style={[
          styles.contextMeterPillText,
          metrics.tone === 'warn' && styles.contextMeterTextWarn,
          metrics.tone === 'critical' && styles.contextMeterTextCritical,
        ]}
      >
        {metrics.compactLabel}
      </Text>
    </Pressable>
  );
});

interface NativeContextMeterSheetProps {
  visible: boolean;
  metrics: NativeContextFillMetrics | null;
  canCompact: boolean;
  compactPending?: boolean;
  onClose: () => void;
  onCompact: () => void;
  onNewSessionHere?: () => void;
}

/** Modal action sheet showing exact token usage breakdown and one-tap Compact / New session here. */
export const NativeContextMeterSheet = memo(function NativeContextMeterSheet({
  visible,
  metrics,
  canCompact,
  compactPending,
  onClose,
  onCompact,
  onNewSessionHere,
}: NativeContextMeterSheetProps) {
  if (!metrics) return null;
  const breakdownLine = formatContextBreakdownLine(metrics.breakdown);
  const advice =
    metrics.tone === 'critical'
      ? 'Context is nearly full. Summarize handoff or start a fresh session here.'
      : metrics.tone === 'warn'
        ? 'Context is filling up. Summarize handoff or start a fresh session before long edits.'
        : undefined;
  const compactDisabled = !canCompact || Boolean(compactPending);

  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={onClose}>
      <View style={styles.historyShade}>
        <View testID="companion-native-context-meter-sheet" style={styles.contextSheet}>
          <View style={styles.artifactsSheetHeader}>
            <View style={styles.contextSheetTitleRow}>
              <Text style={styles.heading}>Context window</Text>
              <View style={styles.contextSourceBadge}>
                <Text style={styles.contextSourceBadgeText}>
                  {metrics.source === 'reported' ? 'Reported' : 'Estimated'}
                </Text>
              </View>
            </View>
            <Pressable
              testID="companion-native-context-meter-close"
              accessibilityRole="button"
              style={styles.compactAction}
              onPress={onClose}
            >
              <Text style={styles.compactActionText}>Close</Text>
            </Pressable>
          </View>
          <View style={styles.contextSheetTrack}>
            <View
              style={[
                styles.contextMeterFill,
                metrics.tone === 'warn' && styles.contextMeterFillWarn,
                metrics.tone === 'critical' && styles.contextMeterFillCritical,
                { width: `${metrics.fillPercent}%` },
              ]}
            />
          </View>
          <Text testID="companion-native-context-meter-detail" style={styles.contextSheetDetail}>
            {metrics.detailLabel}
          </Text>
          {breakdownLine ? (
            <Text testID="companion-native-context-meter-breakdown" style={styles.muted}>
              {breakdownLine}
            </Text>
          ) : null}
          {advice ? (
            <Text
              style={[
                styles.contextSheetHint,
                metrics.tone === 'critical' && styles.contextMeterTextCritical,
              ]}
            >
              {advice}
            </Text>
          ) : null}
          <View style={styles.contextSheetActions}>
            <Pressable
              testID="companion-native-context-compact"
              accessibilityRole="button"
              accessibilityHint="Sends the /compact handoff summary prompt to this conversation"
              accessibilityState={{ disabled: compactDisabled }}
              disabled={compactDisabled}
              style={[styles.button, compactDisabled && styles.disabled]}
              onPress={onCompact}
            >
              <Text style={styles.buttonText}>
                {compactPending ? 'Sending summary…' : 'Compact summary'}
              </Text>
            </Pressable>
            {onNewSessionHere ? (
              <Pressable
                testID="companion-native-context-new-session"
                accessibilityRole="button"
                style={styles.contextSecondaryButton}
                onPress={onNewSessionHere}
              >
                <Text style={styles.contextSecondaryButtonText}>New session here</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
});
