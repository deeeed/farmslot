import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import type { PreviewStepStatus } from '../preview-fixtures';
import { previewProgress } from '../preview-model';
import { previewStyles as styles } from '../styles/preview.styles';

const STEP_ICON = {
  done: { name: 'checkmark-circle', color: colors.statusOk },
  active: { name: 'ellipse', color: colors.accentHover },
  pending: { name: 'ellipse-outline', color: colors.textMuted },
} as const satisfies Record<PreviewStepStatus, unknown>;

/** A work plan as the agent reports it: a progress bar and its named steps. */
export function PreviewSteps({
  steps,
}: {
  steps: readonly { title: string; status: PreviewStepStatus }[];
}) {
  const progress = previewProgress(steps);
  return (
    <View style={styles.steps}>
      <View style={styles.progressRow}>
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progress.fraction * 100}%` }]} />
        </View>
        <Text style={styles.muted}>
          {progress.done} of {progress.total}
        </Text>
      </View>
      {steps.map((step) => (
        <View
          key={step.title}
          accessible
          accessibilityLabel={`${step.title}, ${step.status}`}
          style={styles.stepRow}
        >
          <Ionicons
            name={STEP_ICON[step.status].name}
            size={16}
            color={STEP_ICON[step.status].color}
          />
          <Text style={[styles.stepText, step.status === 'pending' && styles.stepPending]}>
            {step.title}
          </Text>
        </View>
      ))}
    </View>
  );
}
