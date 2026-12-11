import { Ionicons } from '@expo/vector-icons';
import { memo, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { NativeWork } from '@farmslot/protocol/client-cache';

import { LivePulseDot } from '../../../components/ui/LivePulseDot';
import { ScalePressable } from '../../../components/ui/ScalePressable';
import { useSharedClock } from '../../../hooks/useSharedClock';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { resolveLiveActivityPillModel } from '../native-live-activity-model';

export interface NativeLiveActivityPillProps {
  streaming: boolean;
  connected: boolean;
  work?: NativeWork;
  activeStepLabel?: string | null;
  awayFromLatest?: boolean;
  onJumpLatest?: () => void;
}

/**
 * Compact 1-line live activity pill rendered above the composer while the agent is actively
 * streaming, kept through a dropped connection. Owns its own 1s interval timer (cleaned up
 * immediately on unmount or idle) so the full transcript never re-renders on every tick.
 */
export const NativeLiveActivityPill = memo(function NativeLiveActivityPill({
  streaming,
  connected,
  work,
  activeStepLabel,
  awayFromLatest = false,
  onJumpLatest,
}: NativeLiveActivityPillProps) {
  const active = streaming && connected;
  const fallbackStartRef = useRef<number | null>(null);
  // Offline, the elapsed time holds its last value, like the header's state.
  const nowMs = useSharedClock(1_000, active);
  const [expanded, setExpanded] = useState(false);

  if (streaming && fallbackStartRef.current === null) {
    fallbackStartRef.current = Date.now();
  } else if (!streaming && fallbackStartRef.current !== null) {
    fallbackStartRef.current = null;
  }

  useEffect(() => {
    if (!active) {
      setExpanded(false);
    }
  }, [active]);

  const model = resolveLiveActivityPillModel({
    streaming,
    connected,
    work,
    nowMs,
    fallbackStartedAtMs: fallbackStartRef.current,
    activeStepLabel,
  });

  if (!model.visible) return null;

  const canToggleDetails = Boolean(model.detailLabel);
  const handlePress = () => {
    if (awayFromLatest && onJumpLatest) {
      onJumpLatest();
      return;
    }
    if (canToggleDetails) {
      setExpanded((current) => !current);
      return;
    }
    onJumpLatest?.();
  };

  return (
    <View testID="companion-native-live-activity-pill" style={styles.container}>
      <ScalePressable
        testID="companion-native-live-activity-trigger"
        accessibilityRole="button"
        accessibilityLabel={
          awayFromLatest
            ? `${model.accessibilityLabel}. Tap to jump to latest.`
            : canToggleDetails
              ? `${model.accessibilityLabel}. Tap to toggle activity details.`
              : model.accessibilityLabel
        }
        haptic="selection"
        scaleTo={0.985}
        style={styles.pill}
        onPress={handlePress}
      >
        <LivePulseDot color={colors.statusOk} active size={6} />
        <Text numberOfLines={1} style={styles.statusText}>
          {model.statusLabel}
        </Text>
        <Text testID="companion-native-live-activity-elapsed" style={styles.elapsedText}>
          {model.elapsedLabel}
        </Text>
        {awayFromLatest ? (
          <Ionicons name="arrow-down-outline" size={13} color={colors.accent} />
        ) : canToggleDetails ? (
          <Ionicons
            name={expanded ? 'chevron-up-outline' : 'chevron-down-outline'}
            size={13}
            color={colors.textMuted}
          />
        ) : null}
      </ScalePressable>
      {expanded && model.detailLabel ? (
        <Text testID="companion-native-live-activity-detail" style={styles.detailText}>
          {model.detailLabel}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    gap: spacing.xs,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    minHeight: 28,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.statusOk + '44',
    backgroundColor: colors.bgCard,
  },
  statusText: {
    flex: 1,
    minWidth: 0,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '600',
    lineHeight: 15,
  },
  elapsedText: {
    ...tabularNums,
    color: colors.statusOk,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    flexShrink: 0,
  },
  detailText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 15,
    paddingHorizontal: spacing.sm,
  },
});
