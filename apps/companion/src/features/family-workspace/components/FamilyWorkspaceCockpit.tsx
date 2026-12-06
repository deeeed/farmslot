import React from 'react';
import { ScrollView, Text, View } from 'react-native';

import { type FamilyObservabilityRunSummary } from '@farmslot/protocol';

import { type recipeWorkspaceScopeLabel } from '../../../lib/workspace-navigation';
import { shortId } from '../../workspace-shared/format';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { formatRecipeMetricValue } from './family-workspace-helpers';
import { FamilyCockpitAction, FamilyCockpitTile } from './FamilyWorkspacePrimitives';

export interface FamilyWorkspaceCockpitProps {
  selectedRun: FamilyObservabilityRunSummary | null;
  readyDecisionId: string | null;
  reviewDecisionId: string | null;
  retroDecisionId: string | null;
  evidenceCount: number;
  visualPairCount: number;
  ledgerEntryCount: number;
  retrospectiveCount: number;
  pendingRetrospectiveCount: number;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  recipeScopeLabel: ReturnType<typeof recipeWorkspaceScopeLabel>;
  diffValue: string;
  onJumpFocus: () => void;
  onJumpCompare: () => void;
  onJumpLedger: () => void;
  onJumpRetros: () => void;
  onJumpEvidence: () => void;
  onJumpRuns: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenSlot: () => void;
  onOpenPR: () => void;
  onOpenTerminal: () => void;
  onOpenDecision: (decisionId: string) => void;
}

const FamilyCockpitGateTiles = React.memo(function FamilyCockpitGateTiles({
  selectedRun,
  readyDecisionId,
  reviewDecisionId,
  retroDecisionId,
  retrospectiveCount,
  pendingRetrospectiveCount,
  diffValue,
  onOpenDecision,
}: {
  selectedRun: FamilyObservabilityRunSummary | null;
  readyDecisionId: string | null;
  reviewDecisionId: string | null;
  retroDecisionId: string | null;
  retrospectiveCount: number;
  pendingRetrospectiveCount: number;
  diffValue: string;
  onOpenDecision: (decisionId: string) => void;
}) {
  const gateHint = selectedRun ? `${selectedRun.artifacts.length} files · ${diffValue}` : undefined;
  return (
    <>
      <FamilyCockpitTile
        label="Ready gate"
        value={readyDecisionId ? shortId(readyDecisionId) : '-'}
        hint={gateHint}
        onPress={() => {
          if (readyDecisionId) onOpenDecision(readyDecisionId);
        }}
        disabled={!readyDecisionId}
      />
      <FamilyCockpitTile
        label="Review gate"
        value={reviewDecisionId ? shortId(reviewDecisionId) : '-'}
        hint={gateHint}
        onPress={() => {
          if (reviewDecisionId) onOpenDecision(reviewDecisionId);
        }}
        disabled={!reviewDecisionId}
      />
      <FamilyCockpitTile
        label="Retro gate"
        value={retroDecisionId ? shortId(retroDecisionId) : '-'}
        hint={`${pendingRetrospectiveCount} pending · ${retrospectiveCount} total`}
        onPress={() => {
          if (retroDecisionId) onOpenDecision(retroDecisionId);
        }}
        disabled={!retroDecisionId}
      />
    </>
  );
});

const FamilyCockpitSectionTiles = React.memo(function FamilyCockpitSectionTiles(
  props: FamilyWorkspaceCockpitProps,
) {
  const { selectedRun, diffValue } = props;
  return (
    <>
      <FamilyCockpitTile
        label="Artifact files"
        value={selectedRun ? String(selectedRun.artifacts.length) : '-'}
        onPress={props.onOpenArtifacts}
        disabled={!selectedRun}
      />
      <FamilyCockpitTile
        label="Recipe files"
        value={formatRecipeMetricValue(props.recipeArtifactCount, props.recipeAvailable, 'loading')}
        hint={props.recipeAvailable ? `${props.recipeScopeLabel} recipe scope` : undefined}
        onPress={props.onOpenRecipe}
        disabled={!selectedRun || props.recipeAvailable === false}
      />
      <FamilyCockpitTile
        label="PR"
        value={selectedRun?.prNumber ? `#${selectedRun.prNumber}` : '-'}
        onPress={props.onOpenPR}
        disabled={!selectedRun?.prNumber}
      />
      <FamilyCockpitTile
        label="Slot"
        value={selectedRun?.slotId ?? '-'}
        onPress={props.onOpenSlot}
        disabled={!selectedRun?.slotId}
      />
      <FamilyCockpitTile
        label="Before→After"
        value={String(props.visualPairCount)}
        hint={diffValue !== 'none' ? diffValue : undefined}
        onPress={props.onJumpCompare}
        disabled={props.visualPairCount === 0}
      />
      <FamilyCockpitTile
        label="Ledger"
        value={String(props.ledgerEntryCount)}
        onPress={props.onJumpLedger}
        disabled={props.ledgerEntryCount === 0}
      />
      <FamilyCockpitTile
        label="Evidence section"
        value={String(props.evidenceCount)}
        onPress={props.onJumpEvidence}
      />
      <FamilyCockpitTile
        label="Retro section"
        value={`${props.pendingRetrospectiveCount}/${props.retrospectiveCount}`}
        hint="pending / total"
        onPress={props.onJumpRetros}
      />
      <FamilyCockpitTile
        label="Diff view"
        value={diffValue}
        onPress={props.onOpenDiff}
        disabled={!selectedRun}
      />
      <FamilyCockpitTile
        label="Runs"
        value={selectedRun ? 'family' : '-'}
        onPress={props.onJumpRuns}
      />
    </>
  );
});

export const FamilyWorkspaceCockpit = React.memo(function FamilyWorkspaceCockpit(
  props: FamilyWorkspaceCockpitProps,
) {
  const { selectedRun } = props;
  return (
    <View style={styles.familyCockpit}>
      <View style={styles.familyCockpitHeader}>
        <View style={styles.familyCockpitTitleBlock}>
          <Text style={styles.familyCockpitTitle}>Family cockpit</Text>
          <Text style={styles.familyCockpitMeta} numberOfLines={1}>
            {selectedRun?.ticketOrPr ?? 'No selected run'}
          </Text>
        </View>
        <FamilyCockpitAction
          label="Terminal"
          onPress={props.onOpenTerminal}
          disabled={!selectedRun?.slotId}
          primary
        />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.familyCockpitRail}
      >
        <FamilyCockpitTile
          label="Focus"
          value={selectedRun?.status ?? '-'}
          onPress={props.onJumpFocus}
        />
        <FamilyCockpitTile
          label="Run"
          value={selectedRun ? shortId(selectedRun.runId) : '-'}
          hint={selectedRun?.flowType}
          onPress={props.onOpenRun}
          disabled={!selectedRun}
        />
        <FamilyCockpitGateTiles
          selectedRun={selectedRun}
          readyDecisionId={props.readyDecisionId}
          reviewDecisionId={props.reviewDecisionId}
          retroDecisionId={props.retroDecisionId}
          retrospectiveCount={props.retrospectiveCount}
          pendingRetrospectiveCount={props.pendingRetrospectiveCount}
          diffValue={props.diffValue}
          onOpenDecision={props.onOpenDecision}
        />
        <FamilyCockpitSectionTiles {...props} />
      </ScrollView>
    </View>
  );
});
