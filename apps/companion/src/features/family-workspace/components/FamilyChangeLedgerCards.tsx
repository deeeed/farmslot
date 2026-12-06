import React from 'react';
import { Text, View } from 'react-native';

import {
  type buildFamilyIterationLedgerPresentation,
  type FamilyChangeLedgerEntry,
  type FamilyObservabilityRunSummary,
} from '@farmslot/protocol';

import { RunTitle } from '../../../components/RunTitle';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { formatBytes, primaryLedgerDiffPath } from './family-workspace-helpers';
import { InlineActionButton } from './FamilyWorkspacePrimitives';

export type IterationPresentation = ReturnType<typeof buildFamilyIterationLedgerPresentation>;
export type IterationCardModel = IterationPresentation['cards'][number];

const IterationSignal = React.memo(function IterationSignal({
  label,
  value,
  warn,
}: {
  label: string;
  value: string;
  warn?: boolean;
}) {
  return (
    <View style={styles.iterationSignal}>
      <Text style={styles.iterationSignalLabel}>{label}</Text>
      <Text
        style={[styles.iterationSignalValue, warn ? styles.iterationSignalValueWarn : null]}
        numberOfLines={2}
      >
        {value}
      </Text>
    </View>
  );
});

export const IterationTimelineCard = React.memo(function IterationTimelineCard({
  card,
  entry,
  run,
  onOpenRun,
  onOpenArtifacts,
  onOpenDiff,
  onOpenTerminal,
}: {
  card: IterationCardModel;
  entry: FamilyChangeLedgerEntry | undefined;
  run: FamilyObservabilityRunSummary | undefined;
  onOpenRun: (runId: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
  onOpenDiff: (entry: FamilyChangeLedgerEntry, artifactPath?: string) => void;
  onOpenTerminal: (slotId: string, runId: string) => void;
}) {
  const diffArtifactPath = entry ? primaryLedgerDiffPath(entry) : undefined;
  return (
    <View style={styles.iterationCard}>
      <View style={styles.iterationIndex}>
        <Text style={styles.iterationIndexText}>{card.index}</Text>
      </View>
      <View style={styles.iterationBody}>
        <View style={styles.iterationHeader}>
          <Text style={styles.iterationFlow}>{card.flowLabel}</Text>
          <Text style={styles.iterationRunId}>{card.shortRunId}</Text>
          <Text style={styles.iterationPr}>{card.prLabel}</Text>
        </View>
        <Text style={styles.iterationReason}>{card.reason}</Text>
        <RunTitle style={styles.iterationTitle} title={card.title} />
        <View style={styles.iterationSignalGrid}>
          <IterationSignal label="Diff" value={card.diffLabel} />
          <IterationSignal label="Reviewed input" value={card.reviewedInputLabel} />
          <IterationSignal label="Recipe" value={card.recipeLabel} />
          <IterationSignal label="Evidence" value={card.evidenceLabel} />
          <IterationSignal label="Review cause" value={card.reviewLabel} />
          <IterationSignal
            label="Ledger"
            value={card.missingLabel}
            warn={card.missingLabel !== 'complete'}
          />
        </View>
        <View style={styles.runActions}>
          <InlineActionButton label="Run" onPress={() => onOpenRun(card.runId)} />
          <InlineActionButton label="Evidence" onPress={() => onOpenArtifacts(card.runId)} />
          {entry ? (
            <InlineActionButton label="Diff" onPress={() => onOpenDiff(entry, diffArtifactPath)} />
          ) : null}
          {run?.slotId ? (
            <InlineActionButton
              label="Terminal"
              onPress={() => onOpenTerminal(run.slotId!, card.runId)}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
});

function formatLedgerEntryDiff(entry: FamilyChangeLedgerEntry): string {
  if (entry.contributionDiff.available) {
    return `${entry.contributionDiff.files} files · +${entry.contributionDiff.additions} -${entry.contributionDiff.deletions}`;
  }
  if (entry.inputDiff?.available) {
    return `${entry.inputDiff.files} reviewed files`;
  }
  return entry.contributionDiff.missingReason ?? 'none';
}

export const LedgerEntryCard = React.memo(function LedgerEntryCard({
  entry,
  run,
  onOpenRun,
  onOpenArtifacts,
  onOpenDiff,
  onOpenSlot,
  onOpenTerminal,
}: {
  entry: FamilyChangeLedgerEntry;
  run: FamilyObservabilityRunSummary | undefined;
  onOpenRun: (runId: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
  onOpenDiff: (entry: FamilyChangeLedgerEntry, artifactPath?: string) => void;
  onOpenSlot: (slotId: string, runId: string) => void;
  onOpenTerminal: (slotId: string, runId: string) => void;
}) {
  const diffArtifactPath = primaryLedgerDiffPath(entry);
  return (
    <View style={styles.ledgerEntryCard}>
      <View style={styles.ledgerEntryHeader}>
        <View style={styles.ledgerEntryTitleWrap}>
          <Text style={styles.ledgerEntryTitle} numberOfLines={1}>
            {entry.ticketOrPr}
          </Text>
          <Text style={styles.ledgerEntryMeta} numberOfLines={1}>
            {entry.flowType} · {entry.changeKind} · {entry.runId.slice(0, 8)}
          </Text>
        </View>
        <Text style={styles.ledgerEntryPr}>
          {entry.prNumber ? `#${entry.prNumber}` : entry.lane}
        </Text>
      </View>
      <View style={styles.ledgerEntryFacts}>
        <Text style={styles.ledgerFact}>Diff: {formatLedgerEntryDiff(entry)}</Text>
        <Text style={styles.ledgerFact}>
          Evidence files: {entry.artifactFootprint.count} ·{' '}
          {formatBytes(entry.artifactFootprint.bytes)}
        </Text>
        {entry.reviewSignals ? (
          <Text style={styles.ledgerFact}>
            Review: bot {entry.reviewSignals.botAddressed} · human{' '}
            {entry.reviewSignals.humanCommentsAddressed}
          </Text>
        ) : null}
        {entry.missingData.length > 0 ? (
          <Text style={styles.ledgerMissing} numberOfLines={2}>
            Missing: {entry.missingData.join(', ')}
          </Text>
        ) : null}
      </View>
      <View style={styles.runActions}>
        <InlineActionButton label="Run detail" onPress={() => onOpenRun(entry.runId)} />
        <InlineActionButton label="Evidence files" onPress={() => onOpenArtifacts(entry.runId)} />
        <InlineActionButton label="Diff view" onPress={() => onOpenDiff(entry, diffArtifactPath)} />
        {run?.slotId ? (
          <>
            <InlineActionButton label="Slot" onPress={() => onOpenSlot(run.slotId!, entry.runId)} />
            <InlineActionButton
              label="Terminal"
              onPress={() => onOpenTerminal(run.slotId!, entry.runId)}
            />
          </>
        ) : null}
      </View>
    </View>
  );
});
