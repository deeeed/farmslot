import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  buildFamilyIterationLedgerPresentation,
  type FamilyChangeLedgerEntry,
  type FamilyChangeLedgerSummary,
  type FamilyObservabilitySnapshot,
} from '@farmslot/protocol';

import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { formatBytes } from './family-workspace-helpers';
import {
  type IterationPresentation,
  IterationTimelineCard,
  LedgerEntryCard,
} from './FamilyChangeLedgerCards';
import { Metric } from './FamilyWorkspacePrimitives';

const LedgerMetricGrid = React.memo(function LedgerMetricGrid({
  diffStat,
  summary,
  iteration,
  entryCount,
  missingCount,
}: {
  diffStat: FamilyObservabilitySnapshot['diffStat'];
  summary: FamilyChangeLedgerSummary;
  iteration: IterationPresentation;
  entryCount: number;
  missingCount: number;
}) {
  const contributionDelta = diffStat.available
    ? `${diffStat.files} files · +${diffStat.additions} -${diffStat.deletions}`
    : `${summary.totalContributionFiles} files · +${summary.totalContributionAdditions} -${summary.totalContributionDeletions}`;

  return (
    <View style={styles.ledgerMetricGrid}>
      <Metric label="Iterations" value={String(iteration.summary.totalRuns)} compact />
      <Metric label="Code deltas" value={String(iteration.summary.producedDiffRuns)} compact />
      <Metric
        label="Recipe/evidence"
        value={`${iteration.summary.recipeRuns}/${iteration.summary.evidenceRuns}`}
        compact
      />
      <Metric
        label="Produced diffs"
        value={`${summary.runsWithContributionDiff}/${entryCount}`}
        compact
      />
      <Metric
        label="Reviewed input"
        value={`${summary.runsWithReviewInputDiff}/${entryCount}`}
        compact
      />
      <Metric label="Delta" value={contributionDelta} compact />
      <Metric
        label="Artifact data"
        value={`${summary.artifactFootprint.count} · ${formatBytes(summary.artifactFootprint.bytes)}`}
        compact
      />
      <Metric label="Bugbots fixed" value={String(summary.bugbotFindingsAddressed)} compact />
      <Metric label="Human fixed" value={String(summary.humanCommentsAddressed)} compact />
      <Metric label="Missing data" value={String(missingCount)} compact />
    </View>
  );
});

export interface FamilyChangeLedgerPanelProps {
  snapshot: FamilyObservabilitySnapshot;
  onOpenRun: (runId: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
  onOpenDiff: (entry: FamilyChangeLedgerEntry, artifactPath?: string) => void;
  onOpenSlot: (slotId: string, runId: string) => void;
  onOpenTerminal: (slotId: string, runId: string) => void;
}

export const FamilyChangeLedgerPanel = React.memo(function FamilyChangeLedgerPanel({
  snapshot,
  onOpenRun,
  onOpenArtifacts,
  onOpenDiff,
  onOpenSlot,
  onOpenTerminal,
}: FamilyChangeLedgerPanelProps) {
  const ledger = snapshot.familyChangeLedger;
  const latestRunId = snapshot.latestRunId;
  if (!ledger || !latestRunId) return null;

  const missingEntries = ledger.entries.filter((entry) => entry.missingData.length > 0);
  const visibleEntries = ledger.entries.slice(0, 5);
  const iteration = buildFamilyIterationLedgerPresentation(snapshot);
  const runById = new Map(snapshot.runs.map((run) => [run.runId, run]));
  const entryById = new Map<string, FamilyChangeLedgerEntry>();
  for (const entry of ledger.entries) {
    if (!entryById.has(entry.runId)) {
      entryById.set(entry.runId, entry);
    }
  }

  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View>
          <Text style={styles.sectionTitle}>Change ledger</Text>
          <Text style={styles.sectionMeta}>
            Durable diff, review, and artifact signals from Command Center
          </Text>
        </View>
        <Pressable style={styles.compactOpenButton} onPress={() => onOpenArtifacts(latestRunId)}>
          <Text style={styles.compactOpenText}>Evidence files</Text>
        </Pressable>
      </View>
      <LedgerMetricGrid
        diffStat={snapshot.diffStat}
        summary={ledger.summary}
        iteration={iteration}
        entryCount={ledger.entries.length}
        missingCount={missingEntries.length}
      />
      <View style={styles.iterationTimeline}>
        {iteration.cards.slice(0, 5).map((card) => (
          <IterationTimelineCard
            key={card.runId}
            card={card}
            entry={entryById.get(card.runId)}
            run={runById.get(card.runId)}
            onOpenRun={onOpenRun}
            onOpenArtifacts={onOpenArtifacts}
            onOpenDiff={onOpenDiff}
            onOpenTerminal={onOpenTerminal}
          />
        ))}
      </View>
      <View style={styles.ledgerEntries}>
        {visibleEntries.map((entry) => (
          <LedgerEntryCard
            key={entry.runId}
            entry={entry}
            run={runById.get(entry.runId)}
            onOpenRun={onOpenRun}
            onOpenArtifacts={onOpenArtifacts}
            onOpenDiff={onOpenDiff}
            onOpenSlot={onOpenSlot}
            onOpenTerminal={onOpenTerminal}
          />
        ))}
      </View>
      {ledger.entries.length > visibleEntries.length ? (
        <Text style={styles.ledgerMoreText}>
          +{ledger.entries.length - visibleEntries.length} more ledger entr
          {ledger.entries.length - visibleEntries.length === 1 ? 'y' : 'ies'} in this family.
        </Text>
      ) : null}
    </View>
  );
});
