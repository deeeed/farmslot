import { ScrollView, Text, View } from 'react-native';

import { shortFamilyId } from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { RunTitle } from '../../../components/RunTitle';
import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import { baseStyles, colors } from '../../../lib/theme';
import { formatDuration, relativeTime } from '../../workspace-shared/format';
import {
  type HistoryRecipeEvidenceSummary,
  type HistoryRunVisualEvidenceSummary,
  RUN_STATUS_COLORS,
  type SlotHistoryWorkspaceEntry,
} from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { WorkspaceAction, WorkspaceMetric } from './SlotWorkspacePrimitives';

export interface HistoryRunCardProps {
  entry: SlotHistoryWorkspaceEntry;
  slotId: string;
  onFocusRun: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  recipeEvidence?: HistoryRecipeEvidenceSummary;
  runVisualEvidence?: HistoryRunVisualEvidenceSummary;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenCompareArtifact: (artifactPath: string, source: 'run' | 'recipe') => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyRetros: () => void;
  onOpenTerminal: () => void;
  onOpenPR: () => void;
}

function HistoryRunMetricRail({
  entry,
  modelLabel,
  comparePairCount,
}: {
  entry: SlotHistoryWorkspaceEntry;
  modelLabel: string;
  comparePairCount: number;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.workspaceMetricRail}
    >
      <WorkspaceMetric compact label="Branch" value={entry.branch ?? '-'} />
      <WorkspaceMetric compact label="Duration" value={formatDuration(entry.durationMs)} />
      <WorkspaceMetric compact label="Model" value={modelLabel} />
      <WorkspaceMetric
        compact
        label="Evidence files"
        value={entry.artifactDir ? 'available' : '-'}
      />
      <WorkspaceMetric compact label="Before→After" value={String(comparePairCount)} />
      <WorkspaceMetric compact label="PR" value={entry.prNumber ? `#${entry.prNumber}` : '-'} />
    </ScrollView>
  );
}

function HistoryRunActionRail({
  entry,
  comparePairCount,
  recipeKnown,
  recipeArtifactCount,
  recipeDisabled,
  diffValue,
  onFocusRun,
  onOpenRun,
  onOpenArtifacts,
  onOpenCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenFamily,
  onOpenFamilyRetros,
  onOpenPR,
  onOpenTerminal,
}: {
  entry: SlotHistoryWorkspaceEntry;
  comparePairCount: number;
  recipeKnown: boolean;
  recipeArtifactCount: number;
  recipeDisabled: boolean;
  diffValue: string;
  onFocusRun: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyRetros: () => void;
  onOpenPR: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.workspaceActions}
    >
      <WorkspaceAction label="Focus" value="slot" primary onPress={onFocusRun} />
      <WorkspaceAction label="Run detail" value="open" onPress={onOpenRun} />
      <WorkspaceAction
        label="Evidence files"
        value={entry.artifactDir ? 'available' : '-'}
        onPress={onOpenArtifacts}
      />
      <WorkspaceAction
        label="Before→After"
        value={String(comparePairCount)}
        onPress={onOpenCompare}
        disabled={comparePairCount === 0}
      />
      <WorkspaceAction
        label="Recipe files"
        value={recipeKnown ? String(recipeArtifactCount) : '…'}
        onPress={onOpenRecipe}
        disabled={recipeDisabled}
      />
      <WorkspaceAction
        label="Diff view"
        value={diffValue}
        onPress={onOpenDiff}
        disabled={diffValue === '-'}
      />
      <WorkspaceAction
        label="Family"
        value={shortFamilyId(entry.familyId)}
        onPress={onOpenFamily}
      />
      <WorkspaceAction
        label="Retros"
        value={entry.familyId ? 'family' : '-'}
        onPress={onOpenFamilyRetros}
        disabled={!entry.familyId}
      />
      {entry.prNumber ? (
        <WorkspaceAction label="PR" value={`#${entry.prNumber}`} onPress={onOpenPR} />
      ) : null}
      <WorkspaceAction label="Terminal" value="slot" onPress={onOpenTerminal} />
    </ScrollView>
  );
}

export function HistoryRunCard({
  entry,
  slotId,
  onFocusRun,
  onOpenRun,
  onOpenArtifacts,
  onOpenCompare,
  recipeEvidence,
  runVisualEvidence,
  artifactAuthHeaders,
  onOpenCompareArtifact,
  onOpenRecipe,
  onOpenDiff,
  onOpenFamily,
  onOpenFamilyRetros,
  onOpenTerminal,
  onOpenPR,
}: HistoryRunCardProps) {
  const statusColor = RUN_STATUS_COLORS[entry.status] ?? colors.textMuted;
  const modelLabel = entry.actualModel ?? entry.model ?? entry.runner ?? '-';
  const recipeKnown = recipeEvidence != null;
  const recipeArtifactCount = recipeEvidence?.artifactCount ?? 0;
  const recipeDisabled = !recipeKnown || recipeArtifactCount <= 0;
  const runPairCount = runVisualEvidence?.pairCount ?? entry.visualPairCount;
  const recipePairCount = recipeEvidence?.pairCount ?? 0;
  const comparePairCount = Math.max(runPairCount, recipePairCount);
  const previewPair = runVisualEvidence?.primaryPair ?? recipeEvidence?.primaryPair ?? null;
  const previewPairSource: 'run' | 'recipe' = runVisualEvidence?.primaryPair ? 'run' : 'recipe';
  const diffValue = entry.diffStat.available
    ? `+${entry.diffStat.additions} -${entry.diffStat.deletions}`
    : slotId
      ? 'workspace'
      : '-';
  return (
    <View style={styles.historyRunCard}>
      <View style={styles.row}>
        <View style={styles.historyRunTitleWrap}>
          <Text style={styles.historyRunTitle} numberOfLines={1}>
            {entry.ticketOrPr}
          </Text>
          <Text style={baseStyles.textMuted} numberOfLines={1}>
            {entry.flowType} · {relativeTime(entry.updatedAt)}
          </Text>
        </View>
        <Text style={[styles.historyRunStatus, { color: statusColor }]}>{entry.status}</Text>
      </View>
      {entry.summary ? <RunTitle style={baseStyles.textSecondary} title={entry.summary} /> : null}
      <HistoryRunMetricRail
        entry={entry}
        modelLabel={modelLabel}
        comparePairCount={comparePairCount}
      />
      {previewPair ? (
        <View style={styles.historyComparePreview}>
          <BeforeAfterPreview
            pair={previewPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) =>
              onOpenCompareArtifact(artifactPath, previewPairSource)
            }
            eyebrow={previewPairSource === 'recipe' ? 'Recipe evidence' : 'Run evidence'}
            title={previewPairSource === 'recipe' ? 'Recipe before → after' : 'Run before → after'}
            hint="Tap side"
            imageHeight={58}
          />
        </View>
      ) : null}
      <HistoryRunActionRail
        entry={entry}
        comparePairCount={comparePairCount}
        recipeKnown={recipeKnown}
        recipeArtifactCount={recipeArtifactCount}
        recipeDisabled={recipeDisabled}
        diffValue={diffValue}
        onFocusRun={onFocusRun}
        onOpenRun={onOpenRun}
        onOpenArtifacts={onOpenArtifacts}
        onOpenCompare={onOpenCompare}
        onOpenRecipe={onOpenRecipe}
        onOpenDiff={onOpenDiff}
        onOpenFamily={onOpenFamily}
        onOpenFamilyRetros={onOpenFamilyRetros}
        onOpenPR={onOpenPR}
        onOpenTerminal={onOpenTerminal}
      />
    </View>
  );
}
