import { memo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  type CompanionNativeRunProgress,
  runStepStatusMark,
} from '../../../lib/native-run-progress';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

export interface NativeRunProgressStripProps {
  progress: CompanionNativeRunProgress;
  error?: string;
  stale?: boolean;
  onRetry?: () => void;
  defaultExpanded?: boolean;
  onToggle?: (expanded: boolean) => void;
}

/**
 * Compact tappable run status & checklist progress strip shown directly beneath
 * the native conversation header for farm-linked worker conversations.
 */
export const NativeRunProgressStrip = memo(function NativeRunProgressStrip({
  progress,
  error,
  stale = false,
  onRetry,
  defaultExpanded = false,
  onToggle,
}: NativeRunProgressStripProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const handleToggle = () => {
    setExpanded((current) => {
      const next = !current;
      onToggle?.(next);
      return next;
    });
  };

  const statusTone =
    progress.status === 'done'
      ? styles.runStatusDone
      : progress.status === 'failed'
        ? styles.runStatusFailed
        : undefined;

  return (
    <View testID="companion-native-run-progress-strip" style={styles.runProgressStrip}>
      <Pressable
        testID="companion-native-run-progress-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.runProgressToggle}
        onPress={handleToggle}
      >
        <View style={styles.runProgressHeaderRow}>
          <Text style={styles.runProgressChevron}>{expanded ? '▾' : '▸'}</Text>
          <Text numberOfLines={1} style={styles.runProgressTitle}>
            {progress.title}
          </Text>
          <View style={styles.runStatusPill}>
            <Text style={[styles.runStatusPillText, statusTone]}>{progress.statusLabel}</Text>
          </View>
        </View>
        <View style={styles.runProgressMetaRow}>
          <Text numberOfLines={1} style={styles.runProgressStepText}>
            {progress.activeStepLabel}
          </Text>
          {progress.checklistLabel ? (
            <Text
              testID="companion-native-run-progress-checks"
              style={styles.runProgressChecklistText}
            >
              {stale ? `${progress.checklistLabel} · saved` : progress.checklistLabel}
            </Text>
          ) : null}
        </View>
        {progress.checklistPercent !== null ? (
          <View
            accessibilityRole="progressbar"
            accessibilityLabel={
              progress.checklistCurrentItem ?? progress.checklistLabel ?? undefined
            }
            accessibilityValue={{ min: 0, max: 100, now: progress.checklistPercent }}
            style={styles.runProgressTrack}
          >
            <View style={[styles.runProgressFill, { width: `${progress.checklistPercent}%` }]} />
          </View>
        ) : null}
      </Pressable>
      {error ? (
        <View testID="companion-native-run-progress-error" style={styles.runProgressErrorRow}>
          <Text numberOfLines={2} style={styles.runProgressErrorText}>
            Checklist unavailable: {error}
          </Text>
          {onRetry ? (
            <Pressable
              testID="companion-native-run-progress-retry"
              accessibilityRole="button"
              style={styles.runProgressRetryButton}
              onPress={onRetry}
            >
              <Text style={styles.runProgressRetryText}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {expanded ? (
        <View testID="companion-native-run-progress-details" style={styles.runProgressDetails}>
          {progress.steps.length ? (
            <View style={styles.runStepPillsRow}>
              {progress.steps.map((step) => {
                const textTone =
                  step.status === 'running'
                    ? styles.runStepPillTextActive
                    : step.status === 'done'
                      ? styles.runStepPillTextDone
                      : step.status === 'failed'
                        ? styles.runStepPillTextFailed
                        : step.status === 'blocked'
                          ? styles.runStepPillTextBlocked
                          : undefined;
                return (
                  <View
                    key={`${step.index}:${step.name}`}
                    style={[styles.runStepPill, step.active && styles.runStepPillActive]}
                  >
                    <Text style={[styles.runStepPillText, textTone]}>
                      {runStepStatusMark(step.status)} {step.name}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
          {progress.items.length ? (
            <ScrollView nestedScrollEnabled style={styles.runChecklistList}>
              {progress.items.map((item) => {
                const itemTone =
                  item.status === 'running'
                    ? styles.runChecklistNameActive
                    : item.status === 'done' || item.status === 'skipped'
                      ? styles.runChecklistNameDone
                      : undefined;
                return (
                  <View key={item.key} style={styles.runChecklistRow}>
                    <Text style={[styles.runChecklistMark, itemTone]}>
                      {runStepStatusMark(item.status)}
                    </Text>
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.runChecklistName, itemTone]}>{item.name}</Text>
                      {item.subtaskLabel ? (
                        <Text style={styles.runChecklistSubtask}>↳ {item.subtaskLabel}</Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </ScrollView>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
