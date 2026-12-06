import { useRouter } from 'expo-router';
import React from 'react';
import { type LayoutChangeEvent, Pressable, Text, View } from 'react-native';

import { type Run, type TaskProgressStructured } from '@farmslot/protocol';

import { TaskProgressPanel } from '../../../components/TaskProgressPanel';
import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { ReviewHistoryPanel } from '../../run-detail/components/ReviewHistoryPanel';
import {
  type DecisionRouteContext,
  type FallbackTaskProgressSummary,
  signalTarget,
} from '../decision-workspace-model';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { DECISION_TONE_COLORS } from './DecisionHeaderCard';

export interface DecisionSignalsAndCriteriaSectionProps {
  embedded: boolean;
  showReviewHistory: boolean;
  sourceRun: Run | null;
  presentation: DecisionPresentation;
  activeTaskProgress: TaskProgressStructured | null;
  fallbackTaskProgress: FallbackTaskProgressSummary | null;
  taskProgressError: string | null;
  diffPath?: string;
  compareArtifactPath?: string;
  compareRecipeRunId: string;
  decisionRouteContext: DecisionRouteContext;
  onLayoutProgress: (event: LayoutChangeEvent) => void;
  onLayoutSignals: (event: LayoutChangeEvent) => void;
}

export const DecisionSignalsAndCriteriaSection = React.memo(
  function DecisionSignalsAndCriteriaSection({
    embedded,
    showReviewHistory,
    sourceRun,
    presentation,
    activeTaskProgress,
    fallbackTaskProgress,
    taskProgressError,
    diffPath,
    compareArtifactPath,
    compareRecipeRunId,
    decisionRouteContext,
    onLayoutProgress,
    onLayoutSignals,
  }: DecisionSignalsAndCriteriaSectionProps) {
    const router = useRouter();

    return (
      <>
        {!embedded && activeTaskProgress ? (
          <View
            testID="companion-decision-section-timeline"
            style={styles.section}
            onLayout={onLayoutProgress}
          >
            <Text style={styles.sectionTitle}>Worker progress</Text>
            <TaskProgressPanel
              run={sourceRun}
              progress={activeTaskProgress}
              error={taskProgressError}
              compact
            />
          </View>
        ) : !embedded && fallbackTaskProgress ? (
          <View
            testID="companion-decision-section-timeline"
            style={styles.section}
            onLayout={onLayoutProgress}
          >
            <Text style={styles.sectionTitle}>Worker progress</Text>
            <TaskProgressPanel summary={fallbackTaskProgress} error={taskProgressError} compact />
          </View>
        ) : null}

        {showReviewHistory && sourceRun ? <ReviewHistoryPanel run={sourceRun} /> : null}

        {presentation.highlights.length > 0 ? (
          <View
            testID={
              !activeTaskProgress && !fallbackTaskProgress
                ? 'companion-decision-section-timeline'
                : undefined
            }
            style={styles.section}
            onLayout={onLayoutSignals}
          >
            <Text style={styles.sectionTitle}>Gate signals</Text>
            <View style={styles.chipWrap}>
              {presentation.highlights.map((item) => {
                const color = DECISION_TONE_COLORS[item.tone ?? 'info'];
                const target = signalTarget(
                  item.label,
                  presentation.runId,
                  diffPath,
                  compareArtifactPath,
                  compareRecipeRunId,
                  decisionRouteContext,
                );
                const content = (
                  <>
                    <Text style={[styles.signalLabel, { color }]}>{item.label}</Text>
                    <View style={styles.signalValueRow}>
                      <Text style={styles.signalValue}>{item.value}</Text>
                      {target ? <Text style={[styles.signalArrow, { color }]}>›</Text> : null}
                    </View>
                  </>
                );
                if (target) {
                  return (
                    <Pressable
                      key={`${item.label}-${item.value}`}
                      style={[
                        styles.signalChip,
                        styles.signalChipPressable,
                        { borderColor: color + '80' },
                      ]}
                      onPress={() => router.push(target)}
                    >
                      {content}
                    </Pressable>
                  );
                }
                return (
                  <View
                    key={`${item.label}-${item.value}`}
                    style={[styles.signalChip, { borderColor: color + '80' }]}
                  >
                    {content}
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {presentation.criteria.length > 0 ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Acceptance criteria</Text>
            {presentation.criteria.map((criterion) => (
              <Text key={criterion} style={styles.bullet}>
                • {criterion}
              </Text>
            ))}
          </View>
        ) : null}
      </>
    );
  },
);
