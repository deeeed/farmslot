import React from 'react';
import { type LayoutChangeEvent, Pressable, ScrollView, Text, View } from 'react-native';

import { type OutputReviewPayload } from '@farmslot/protocol';

import {
  acceptancePanelViewportHeight,
  TaskAcceptancePanel,
} from '../../../components/TaskAcceptancePanel';
import { type useRunAcceptance } from '../../../hooks/useRunAcceptance';
import { type useRunOutputReport } from '../../../hooks/useRunOutputReport';
import { type DecisionDocumentContent } from '../../../lib/decision-evidence-media';
import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { baseStyles } from '../../../lib/theme';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

type RunAcceptanceResult = ReturnType<typeof useRunAcceptance>;
type RunOutputReportResult = ReturnType<typeof useRunOutputReport>;

export interface DecisionReportsAndOutputSectionProps {
  embedded: boolean;
  viewportHeight: number;
  presentation: DecisionPresentation;
  actionsCurrent: boolean;
  canRetryTaskProgress: boolean;
  outputReviewPayload: OutputReviewPayload | undefined;
  outputAcceptance: RunAcceptanceResult;
  outputReport: RunOutputReportResult;
  onMarkOutputClaimUntestable: (claimId: string, reason: string) => Promise<void>;
  onOpenOutputAcceptanceEvidence: (criterionId: string, path: string) => void;
  onOpenReportSection: (section: DecisionDocumentContent) => void;
  onOpenTerminalSection: () => void;
  onLayoutReports: (event: LayoutChangeEvent) => void;
  onLayoutTerminal: (event: LayoutChangeEvent) => void;
}

export const DecisionReportsAndOutputSection = React.memo(function DecisionReportsAndOutputSection({
  embedded,
  viewportHeight,
  presentation,
  actionsCurrent,
  canRetryTaskProgress,
  outputReviewPayload,
  outputAcceptance,
  outputReport,
  onMarkOutputClaimUntestable,
  onOpenOutputAcceptanceEvidence,
  onOpenReportSection,
  onOpenTerminalSection,
  onLayoutReports,
  onLayoutTerminal,
}: DecisionReportsAndOutputSectionProps) {
  // The evidence section above already lists every criterion, so the panel starts as its summary.
  const comparedAbove = Boolean(
    !embedded &&
    presentation.runId &&
    presentation.artifactManifest.length > 0 &&
    outputAcceptance.evidenceModel?.claims.length &&
    !outputAcceptance.error,
  );
  const terminalSlotId = !embedded ? presentation.terminalSlotId : null;

  return (
    <>
      {outputReviewPayload ? (
        <View style={styles.section} onLayout={onLayoutReports} testID="companion-output-review">
          <Text style={styles.sectionTitle}>Review QA output</Text>
          <Text style={baseStyles.textMuted}>
            Report snapshot {outputReviewPayload.manifestDigest}
          </Text>
          <Pressable
            accessibilityRole="button"
            testID="companion-output-report"
            disabled={!outputAcceptance.evidenceModel || outputReport.loading}
            onPress={() => void outputReport.open()}
          >
            <Text style={styles.reportTitle}>
              {outputReport.loading ? 'Reading verified report…' : 'Read verified report'}
            </Text>
          </Pressable>
          <ScrollView
            nestedScrollEnabled
            testID="companion-output-acceptance"
            style={{ maxHeight: acceptancePanelViewportHeight(undefined, viewportHeight) }}
          >
            <TaskAcceptancePanel
              initiallyExpanded={!comparedAbove}
              loading={outputAcceptance.loading}
              evidenceModel={outputAcceptance.evidenceModel}
              judgmentRows={outputAcceptance.evidenceModel?.judgmentRows(outputAcceptance.reviewer)}
              onRecordVisualReview={
                actionsCurrent && outputAcceptance.commandsReady
                  ? outputAcceptance.recordVisualReview
                  : undefined
              }
              onMarkUntestable={
                actionsCurrent && outputAcceptance.commandsReady
                  ? onMarkOutputClaimUntestable
                  : undefined
              }
              acceptanceStatus={outputAcceptance.acceptanceStatus}
              acceptanceCriteria={outputAcceptance.acceptanceCriteria}
              error={outputAcceptance.error}
              onRetry={canRetryTaskProgress ? outputAcceptance.retry : undefined}
              onOpenEvidence={onOpenOutputAcceptanceEvidence}
            />
          </ScrollView>
        </View>
      ) : null}

      {presentation.textSections.length > 0 ? (
        <View style={styles.section} onLayout={onLayoutReports}>
          <Text style={styles.sectionTitle}>Reports</Text>
          {presentation.textSections.map((section, index) => (
            <Pressable
              key={section.title}
              accessibilityRole="button"
              accessibilityLabel={`Open ${section.title}`}
              testID={`companion-decision-report-${index}`}
              style={({ pressed }) => [styles.reportCard, pressed && styles.reportCardPressed]}
              onPress={() => onOpenReportSection(section)}
            >
              <View style={styles.reportKindBadge}>
                <Text style={styles.reportKindText}>MD</Text>
              </View>
              <Text style={styles.reportTitle} numberOfLines={1}>
                {section.title}
              </Text>
              <Text style={styles.reportOpenText}>Open ›</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {terminalSlotId ? (
        <View style={styles.section} onLayout={onLayoutTerminal}>
          <Text style={styles.sectionTitle}>Worker terminal</Text>
          <Pressable style={styles.terminalButton} onPress={onOpenTerminalSection}>
            <Text style={styles.terminalButtonText}>Observe / reply to {terminalSlotId}</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
});
