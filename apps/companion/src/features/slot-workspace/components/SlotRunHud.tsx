import { Ionicons } from '@expo/vector-icons';
import React, { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import type {
  SlotInspectorTab,
  UnifiedSlotBlockedAlert,
  UnifiedSlotHudModel,
} from '../unified-slot-hud-model';

export interface SlotRunHudProps {
  model: UnifiedSlotHudModel;
  inspectorOpen?: boolean;
  onOpenInspector: (tab?: SlotInspectorTab) => void;
  onPressBlockedAlert?: (alert: UnifiedSlotBlockedAlert) => void;
  onStartRun?: () => void;
  onSwitchToLiveSlot?: () => void;
  onCaptureScreen?: () => void;
  capturingScreen?: boolean;
  watched?: boolean;
  onToggleWatch?: () => void;
}

/**
 * Slim, collapsible Run HUD sitting above the predominant agent conversation on
 * the Unified Slot View:
 * - Active run: 1-line status strip (phase, step progress, recorded `$` spend,
 *   quick `Evidence` chip, `[▾]` expand button) + conditional 1-line Blocked /
 *   Needs Decision banner directly underneath ONLY when action is needed.
 * - Idle / loading / historical slot: muted 1-line bar with dispatchability-gated
 *   `Start Run` (or `Live Slot →` for pinned historical runs) + `[▾]` slot inspector.
 */
export const SlotRunHud = memo(function SlotRunHud({
  model,
  inspectorOpen = false,
  onOpenInspector,
  onPressBlockedAlert,
  onStartRun,
  onSwitchToLiveSlot,
  onCaptureScreen,
  capturingScreen = false,
  watched = false,
  onToggleWatch,
}: SlotRunHudProps) {
  const capturePill =
    !model.pinnedHistoricalRun && onCaptureScreen ? (
      <Pressable
        testID="companion-slot-hud-capture"
        accessibilityRole="button"
        accessibilityLabel={
          capturingScreen
            ? `Capturing live screen for ${model.slotId}`
            : `Capture live screen for ${model.slotId}`
        }
        accessibilityState={{ disabled: capturingScreen, busy: capturingScreen }}
        disabled={capturingScreen}
        style={[styles.captureChip, capturingScreen && styles.captureChipBusy]}
        onPress={onCaptureScreen}
      >
        <Ionicons
          name={capturingScreen ? 'ellipsis-horizontal' : 'camera-outline'}
          size={13}
          color={colors.accent}
        />
        <Text style={styles.captureChipText}>{capturingScreen ? 'Capturing…' : 'Screen'}</Text>
      </Pressable>
    ) : null;

  if (model.mode === 'idle') {
    const inspectTab: SlotInspectorTab = model.pinnedHistoricalRun
      ? model.defaultSheetTab
      : 'slot-controls';
    return (
      <View testID="companion-slot-hud-idle" style={styles.container}>
        <View style={styles.idleRow}>
          <Pressable
            testID="companion-slot-hud-summary"
            accessibilityRole="button"
            accessibilityLabel={`Slot ${model.slotId} ${model.phaseLabel}${model.branch ? ` on ${model.branch}` : ''}. Open slot details`}
            style={styles.idleInfo}
            onPress={() => onOpenInspector(inspectTab)}
          >
            <View style={[styles.idleDot, { backgroundColor: model.phaseToneColor }]} />
            <Text numberOfLines={1} style={styles.idleLabel}>
              {model.phaseLabel}
            </Text>
            {model.branch ? (
              <>
                <Text style={styles.separator}>·</Text>
                <Text numberOfLines={1} ellipsizeMode="middle" style={styles.branchText}>
                  {model.branch}
                </Text>
              </>
            ) : null}
          </Pressable>
          <View style={styles.actionsCluster}>
            {capturePill}
            {model.pinnedHistoricalRun && onSwitchToLiveSlot ? (
              <Pressable
                testID="companion-slot-hud-live-slot"
                accessibilityRole="button"
                accessibilityLabel={`Switch to live slot ${model.slotId}`}
                style={styles.startRunButton}
                onPress={onSwitchToLiveSlot}
              >
                <Text style={styles.startRunText}>Live Slot →</Text>
              </Pressable>
            ) : null}
            {!model.pinnedHistoricalRun && model.canStartRun && onStartRun ? (
              <Pressable
                testID="companion-slot-hud-start-run"
                accessibilityRole="button"
                accessibilityLabel={`Start run on ${model.slotId}`}
                style={styles.startRunButton}
                onPress={onStartRun}
              >
                <Text style={styles.startRunText}>Start Run</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="companion-slot-hud-expand"
              accessibilityRole="button"
              accessibilityState={{ expanded: inspectorOpen }}
              accessibilityLabel="Open slot inspector"
              hitSlop={6}
              style={[styles.chevronButton, inspectorOpen && styles.chevronButtonActive]}
              onPress={() => onOpenInspector(inspectTab)}
            >
              <Text style={[styles.chevronText, inspectorOpen && styles.chevronTextActive]}>
                {inspectorOpen ? '▴' : '▾'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  const alert = model.blockedAlert;
  const alertColor = alert?.tone === 'fail' ? colors.statusFail : colors.statusWarn;

  return (
    <View testID="companion-slot-hud-active" style={styles.container}>
      <View style={styles.activeRow}>
        <Pressable
          testID="companion-slot-hud-summary"
          accessibilityRole="button"
          accessibilityLabel={`Run status ${model.phaseLabel}${model.stepProgress ? `, ${model.stepProgress.label}` : ''}${model.formattedSpend ? `, spend ${model.formattedSpend}` : ''}. Open run inspector`}
          style={styles.statusSummary}
          onPress={() => onOpenInspector(model.defaultSheetTab)}
        >
          <View style={[styles.statusDot, { backgroundColor: model.phaseToneColor }]} />
          <Text
            testID="companion-slot-hud-phase"
            numberOfLines={1}
            style={[styles.phaseText, { color: model.phaseToneColor }]}
          >
            {model.phaseLabel}
          </Text>
          {model.stepProgress ? (
            <View testID="companion-slot-hud-progress" style={styles.metricPill}>
              <Text style={styles.metricPillText}>{model.stepProgress.label}</Text>
            </View>
          ) : null}
          {model.formattedSpend ? (
            <View testID="companion-slot-hud-spend" style={styles.spendPill}>
              <Text style={styles.spendPillText}>{model.formattedSpend}</Text>
            </View>
          ) : null}
        </Pressable>

        <View style={styles.actionsCluster}>
          {onToggleWatch ? (
            <Pressable
              testID="companion-slot-hud-watch"
              accessibilityRole="button"
              accessibilityState={{ selected: watched }}
              accessibilityLabel={watched ? 'Unpin run from watchlist' : 'Pin run to watchlist'}
              hitSlop={6}
              style={[styles.watchButton, watched && styles.watchButtonActive]}
              onPress={onToggleWatch}
            >
              <Ionicons
                name={watched ? 'star' : 'star-outline'}
                size={13}
                color={watched ? colors.statusWarn : colors.textSecondary}
              />
            </Pressable>
          ) : null}
          {capturePill}
          <Pressable
            testID="companion-slot-hud-evidence"
            accessibilityRole="button"
            accessibilityLabel={
              model.evidenceCount > 0 ? `Open evidence (${model.evidenceCount})` : 'Open evidence'
            }
            style={[styles.evidenceChip, model.hasEvidence && styles.evidenceChipPopulated]}
            onPress={() => onOpenInspector('evidence')}
          >
            <Text
              style={[
                styles.evidenceChipText,
                model.hasEvidence && styles.evidenceChipTextPopulated,
              ]}
            >
              {model.evidenceCount > 0 ? `Evidence · ${model.evidenceCount}` : 'Evidence'}
            </Text>
          </Pressable>

          <Pressable
            testID="companion-slot-hud-expand"
            accessibilityRole="button"
            accessibilityState={{ expanded: inspectorOpen }}
            accessibilityLabel="Inspect run details"
            hitSlop={6}
            style={[styles.chevronButton, inspectorOpen && styles.chevronButtonActive]}
            onPress={() => onOpenInspector(model.defaultSheetTab)}
          >
            <Text style={[styles.chevronText, inspectorOpen && styles.chevronTextActive]}>
              {inspectorOpen ? '▴' : '▾'}
            </Text>
          </Pressable>
        </View>
      </View>

      {alert ? (
        <Pressable
          testID="companion-slot-hud-blocked"
          accessibilityRole="button"
          accessibilityLabel={`${alert.reason}. ${alert.actionLabel}`}
          style={[
            styles.blockedBanner,
            {
              backgroundColor: alertColor + '1E',
              borderTopColor: alertColor + '55',
            },
          ]}
          onPress={() => {
            if (onPressBlockedAlert) {
              onPressBlockedAlert(alert);
            } else {
              onOpenInspector('gate');
            }
          }}
        >
          <Ionicons
            name={alert.tone === 'fail' ? 'alert-circle' : 'warning'}
            size={14}
            color={alertColor}
            style={styles.blockedIcon}
          />
          <Text
            testID="companion-slot-hud-blocked-reason"
            numberOfLines={1}
            style={[styles.blockedReason, { color: colors.textPrimary }]}
          >
            {alert.reason}
          </Text>
          <View
            testID="companion-slot-hud-blocked-cta"
            style={[styles.blockedCta, { backgroundColor: alertColor }]}
          >
            <Text style={styles.blockedCtaText}>{alert.actionLabel}</Text>
          </View>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCardHover,
    borderBottomWidth: 1,
  },
  activeRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 38,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  idleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 36,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  idleInfo: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    minWidth: 0,
  },
  idleDot: {
    backgroundColor: colors.textMuted,
    borderRadius: 4,
    height: 7,
    width: 7,
  },
  idleLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  separator: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
  },
  branchText: {
    color: colors.textMuted,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    minWidth: 0,
  },
  statusSummary: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    minWidth: 0,
  },
  statusDot: {
    borderRadius: 4,
    flexShrink: 0,
    height: 7,
    width: 7,
  },
  phaseText: {
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  metricPill: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.sm,
    borderWidth: 1,
    flexShrink: 0,
    paddingHorizontal: spacing.xs + 3,
    paddingVertical: 1,
  },
  metricPillText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  spendPill: {
    backgroundColor: colors.statusOk + '16',
    borderColor: colors.statusOk + '44',
    borderRadius: radii.sm,
    borderWidth: 1,
    flexShrink: 0,
    paddingHorizontal: spacing.xs + 3,
    paddingVertical: 1,
  },
  spendPillText: {
    ...tabularNums,
    color: colors.statusOk,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  actionsCluster: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs + 2,
  },
  watchButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    height: 26,
    justifyContent: 'center',
    width: 26,
  },
  watchButtonActive: {
    backgroundColor: colors.statusWarn + '20',
    borderColor: colors.statusWarn + '88',
  },
  captureChip: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
  },
  captureChipBusy: {
    opacity: 0.65,
  },
  captureChipText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  evidenceChip: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: 3,
  },
  evidenceChipPopulated: {
    backgroundColor: colors.accent + '1C',
    borderColor: colors.accent + '66',
  },
  evidenceChipText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  evidenceChipTextPopulated: {
    color: colors.accent,
  },
  startRunButton: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: 3,
  },
  startRunText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  chevronButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    height: 26,
    justifyContent: 'center',
    width: 28,
  },
  chevronButtonActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  chevronText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
    lineHeight: 16,
  },
  chevronTextActive: {
    color: colors.accent,
  },
  blockedBanner: {
    alignItems: 'center',
    borderTopWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 34,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  blockedIcon: {
    flexShrink: 0,
  },
  blockedReason: {
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    minWidth: 0,
  },
  blockedCta: {
    borderRadius: radii.sm,
    flexShrink: 0,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
  },
  blockedCtaText: {
    color: '#0b0b12',
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
});
