import { Ionicons } from '@expo/vector-icons';
import React, { memo, useMemo } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Run, TaskProgressStructured } from '@farmslot/protocol';

import { RunElapsedTime, RunPipelineFull } from '../../../components/RunPipeline';
import { TaskProgressPanel } from '../../../components/TaskProgressPanel';
import { toast } from '../../../lib/feedback';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { type fallbackTaskProgressSummary } from '../../../lib/task-progress';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { RunCostCard } from '../../run-detail/components/RunCostCard';
import {
  deriveCurrentStepSummary,
  deriveOrchestratorStageActions,
  deriveTimelineGateBanner,
  type OrchestratorStageAction,
  summarizeTimelineEvidencePreview,
  type TimelineEvidenceModelSummary,
} from '../slot-timeline-model';
import type {
  SlotInspectorTab,
  SlotWorkspaceViewMode,
  UnifiedSlotBlockedAlert,
  UnifiedSlotHudModel,
} from '../unified-slot-hud-model';

const FAB_CLEARANCE = 96;

export interface SlotTimelineOverviewProps {
  model: UnifiedSlotHudModel;
  run: Run;
  currentEvidenceModel?: TimelineEvidenceModelSummary | null;
  shouldShowTaskProgress: boolean;
  activeTaskProgress?: TaskProgressStructured;
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null;
  onSelectViewMode: (mode: SlotWorkspaceViewMode) => void;
  onOpenInspector: (tab?: SlotInspectorTab) => void;
  onPressBlockedAlert?: (alert: UnifiedSlotBlockedAlert) => void;
  onOpenFullTimeline?: () => void;
}

function actionColors(action: OrchestratorStageAction): {
  bg: string;
  border: string;
  text: string;
} {
  if (action.emphasis === 'primary') {
    if (action.tone === 'fail') {
      return { bg: colors.statusFail, border: colors.statusFail, text: '#ffffff' };
    }
    if (action.tone === 'warn') {
      return { bg: colors.statusWarn, border: colors.statusWarn, text: '#0b0b12' };
    }
    return { bg: colors.accent, border: colors.accent, text: '#ffffff' };
  }
  return {
    bg: colors.bgCard,
    border: colors.borderSubtle,
    text: colors.textPrimary,
  };
}

const GATE_TONE_COLORS = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
};

function openPullRequest(url: string) {
  Linking.openURL(url).catch((cause: unknown) =>
    toast.error(
      'Could not open the pull request',
      cause instanceof Error ? cause.message : String(cause),
    ),
  );
}

export const SlotTimelineOverview = memo(function SlotTimelineOverview({
  model,
  run,
  currentEvidenceModel,
  shouldShowTaskProgress,
  activeTaskProgress,
  fallbackTaskProgress,
  onSelectViewMode,
  onOpenInspector,
  onPressBlockedAlert,
  onOpenFullTimeline,
}: SlotTimelineOverviewProps) {
  const insets = useSafeAreaInsets();

  const stageActions = useMemo(() => deriveOrchestratorStageActions(model, run), [model, run]);

  const currentStep = useMemo(() => deriveCurrentStepSummary(run), [run]);
  const evidencePreview = useMemo(
    () => summarizeTimelineEvidencePreview(model, currentEvidenceModel, run),
    [currentEvidenceModel, model, run],
  );
  const gateBanner = useMemo(() => deriveTimelineGateBanner(model, run), [model, run]);

  const handleStageAction = (action: OrchestratorStageAction) => {
    triggerSelectionHaptic();
    switch (action.id) {
      case 'open-pr':
        if (action.url) openPullRequest(action.url);
        return;
      case 'review-gate':
        if (model.blockedAlert && onPressBlockedAlert) {
          onPressBlockedAlert(model.blockedAlert);
        } else {
          onOpenInspector('gate');
        }
        return;
      case 'review-evidence':
        onOpenInspector('evidence');
        return;
      case 'review-diff':
        onOpenInspector('diff');
        return;
      case 'talk-agent':
        onSelectViewMode(action.talkTarget ?? model.defaultConversationMode);
        return;
    }
  };

  const gateToneColor = GATE_TONE_COLORS[gateBanner?.tone ?? 'warn'];

  return (
    <ScrollView
      testID="companion-slot-timeline-overview"
      style={styles.scroll}
      contentContainerStyle={[
        styles.content,
        { paddingBottom: Math.max(insets.bottom, spacing.md) + FAB_CLEARANCE },
      ]}
    >
      {/* Current Step Status Card (HUD above already owns phase, watch, screen, and spend) */}
      {currentStep ? (
        <View testID="companion-slot-timeline-current-step" style={styles.currentStepCard}>
          <View style={styles.currentStepHeader}>
            <View style={styles.currentStepTitleRow}>
              <View style={[styles.stepDot, { backgroundColor: model.phaseToneColor }]} />
              <Text numberOfLines={1} style={styles.currentStepTitle}>
                Current: {currentStep.stepName}
                {model.stepProgress ? ` · ${model.stepProgress.label}` : ''}
              </Text>
            </View>
            <RunElapsedTime run={run} />
          </View>
          {currentStep.detail ? (
            <Text numberOfLines={2} style={styles.currentStepDetail}>
              {currentStep.detail}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Stage-Aware 1-Tap Action Strip */}
      {stageActions.length > 0 ? (
        <View testID="companion-slot-timeline-actions" style={styles.actionStrip}>
          {stageActions.map((action) => {
            const palette = actionColors(action);
            return (
              <Pressable
                key={action.id}
                testID={`companion-slot-timeline-action-${action.id}`}
                accessibilityRole="button"
                style={[
                  styles.actionButton,
                  action.emphasis === 'primary' && styles.actionButtonPrimary,
                  {
                    backgroundColor: palette.bg,
                    borderColor: palette.border,
                  },
                ]}
                onPress={() => handleStageAction(action)}
              >
                <Ionicons name={action.icon} size={15} color={palette.text} />
                <Text style={[styles.actionButtonText, { color: palette.text }]} numberOfLines={1}>
                  {action.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Gate Status Banner */}
      {gateBanner ? (
        <Pressable
          testID="companion-slot-timeline-gate"
          accessibilityRole="button"
          accessibilityLabel={`${gateBanner.statusLabel}: ${gateBanner.title}. ${gateBanner.actionLabel}`}
          style={[
            styles.gateBanner,
            {
              backgroundColor: gateToneColor + '16',
              borderColor: gateToneColor + '55',
            },
          ]}
          onPress={() => {
            triggerSelectionHaptic();
            if (model.blockedAlert && onPressBlockedAlert) {
              onPressBlockedAlert(model.blockedAlert);
            } else {
              onOpenInspector('gate');
            }
          }}
        >
          <View style={styles.gateBannerBody}>
            <Text style={[styles.gateEyebrow, { color: gateToneColor }]}>
              {gateBanner.statusLabel}
            </Text>
            <Text numberOfLines={2} style={styles.gateTitle}>
              {gateBanner.title}
            </Text>
            {gateBanner.summary ? (
              <Text numberOfLines={2} style={styles.gateSummary}>
                {gateBanner.summary}
              </Text>
            ) : null}
          </View>
          <View style={[styles.gateActionPill, { backgroundColor: gateToneColor }]}>
            <Text style={styles.gateActionText}>{gateBanner.actionLabel}</Text>
          </View>
        </Pressable>
      ) : null}

      {/* Compact Latest Evidence Preview Row */}
      {evidencePreview ? (
        <Pressable
          testID="companion-slot-timeline-evidence-preview"
          accessibilityRole="button"
          accessibilityLabel={evidencePreview.label}
          style={styles.evidencePreviewRow}
          onPress={() => {
            triggerSelectionHaptic();
            onOpenInspector('evidence');
          }}
        >
          <View style={styles.evidencePreviewIcon}>
            <Ionicons name="images-outline" size={16} color={colors.accent} />
          </View>
          <Text numberOfLines={1} style={styles.evidencePreviewText}>
            {evidencePreview.label}
          </Text>
        </Pressable>
      ) : null}

      {/* Pipeline Card */}
      <View style={styles.sectionCard}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Pipeline</Text>
          {onOpenFullTimeline ? (
            <Pressable
              testID="companion-slot-timeline-full"
              accessibilityRole="button"
              hitSlop={6}
              onPress={onOpenFullTimeline}
            >
              <Text style={styles.sectionLink}>Full Timeline →</Text>
            </Pressable>
          ) : null}
        </View>
        <RunPipelineFull run={run} taskProgress={activeTaskProgress} />
      </View>

      {/* Live Task Checklist */}
      {shouldShowTaskProgress && activeTaskProgress ? (
        <View testID="companion-slot-timeline-checklist" style={styles.sectionCard}>
          <TaskProgressPanel progress={activeTaskProgress} />
        </View>
      ) : fallbackTaskProgress ? (
        <View style={styles.sectionCard}>
          <Text style={styles.sectionTitle}>{fallbackTaskProgress.title}</Text>
          {fallbackTaskProgress.meta ? (
            <Text style={styles.fallbackTaskText}>{fallbackTaskProgress.meta}</Text>
          ) : null}
        </View>
      ) : null}

      {/* Spend / Cost Card */}
      <RunCostCard run={run} />
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    backgroundColor: colors.bgBase,
  },
  content: {
    gap: spacing.md,
    padding: spacing.md,
  },
  currentStepCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.xs + 2,
    padding: spacing.md,
  },
  currentStepHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  currentStepTitleRow: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  stepDot: {
    borderRadius: 4,
    flexShrink: 0,
    height: 8,
    width: 8,
  },
  currentStepTitle: {
    ...tabularNums,
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textTransform: 'capitalize',
  },
  currentStepDetail: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  actionStrip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  actionButton: {
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    minHeight: 40,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
  },
  actionButtonPrimary: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  actionButtonText: {
    ...tabularNums,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  gateBanner: {
    alignItems: 'center',
    borderRadius: radii.lg,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    padding: spacing.md,
  },
  gateBannerBody: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  gateEyebrow: {
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  gateTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
    lineHeight: 18,
  },
  gateSummary: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  gateActionPill: {
    borderRadius: radii.sm,
    flexShrink: 0,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  gateActionText: {
    color: '#0b0b12',
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  evidencePreviewRow: {
    alignItems: 'center',
    backgroundColor: colors.accent + '14',
    borderColor: colors.accent + '55',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  evidencePreviewIcon: {
    alignItems: 'center',
    backgroundColor: colors.accent + '22',
    borderRadius: radii.sm,
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  evidencePreviewText: {
    ...tabularNums,
    color: colors.accent,
    flex: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  sectionCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  sectionHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  sectionLink: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  fallbackTaskText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
});
