import { Pressable, ScrollView, Text, View } from 'react-native';

import type { Run, TaskProgressStructured } from '@farmslot/protocol';
import { taskProgressPercent } from '@farmslot/review-dispatch';

import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import {
  type SlotWorkspaceGateSummary,
  type SlotWorkspaceRetroSummary,
  workspaceGateDiffMetricValue,
} from '../../../lib/slot-workspace';
import { type fallbackTaskProgressSummary, taskProgressTitle } from '../../../lib/task-progress';
import type { recipeWorkspaceScopeLabel } from '../../../lib/workspace-navigation';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

export interface SlotCockpitSummaryProps {
  artifactCount: number;
  recipeCount: number | null;
  recipeAvailable?: boolean;
  recipeScopeLabel: ReturnType<typeof recipeWorkspaceScopeLabel>;
  pendingCount: number;
  diffValue: string;
  diffAvailable: boolean;
  visualPairCount: number;
  familySummary: SlotFamilyContextSummary | null;
  gateCount: number;
  readyGate: SlotWorkspaceGateSummary | null;
  reviewGate: SlotWorkspaceGateSummary | null;
  retroSummary: SlotWorkspaceRetroSummary | null;
  activeTaskProgress?: TaskProgressStructured;
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null;
  run: Run;
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyRetros: () => void;
  onOpenPR: () => void;
  onOpenGate: (gate: SlotWorkspaceGateSummary) => void;
  onOpenRetro: (retro: SlotWorkspaceRetroSummary) => void;
  prNumber?: number | null;
}

function deriveCockpitProgressDisplay(
  run: Run,
  activeTaskProgress?: TaskProgressStructured,
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null,
): { value: string; meta: string } {
  const value = activeTaskProgress
    ? `${Math.round(taskProgressPercent(activeTaskProgress))}%`
    : fallbackTaskProgress?.percent != null
      ? `${Math.round(fallbackTaskProgress.percent)}%`
      : fallbackTaskProgress
        ? 'live'
        : '-';
  const meta = activeTaskProgress
    ? taskProgressTitle(run, activeTaskProgress)
    : (fallbackTaskProgress?.meta ?? 'No progress');
  return { value, meta };
}

function SlotCockpitGateTiles({
  readyGate,
  reviewGate,
  retroSummary,
  progressValue,
  progressMeta,
  progressDisabled,
  prNumber,
  onOpenTerminal,
  onOpenRun,
  onOpenPR,
  onOpenGate,
  onOpenRetro,
}: {
  readyGate: SlotWorkspaceGateSummary | null;
  reviewGate: SlotWorkspaceGateSummary | null;
  retroSummary: SlotWorkspaceRetroSummary | null;
  progressValue: string;
  progressMeta: string;
  progressDisabled: boolean;
  prNumber?: number | null;
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenPR: () => void;
  onOpenGate: (gate: SlotWorkspaceGateSummary) => void;
  onOpenRetro: (retro: SlotWorkspaceRetroSummary) => void;
}) {
  return (
    <>
      <CockpitTile
        label="Ready"
        value={readyGate ? gateStateLabel(readyGate) : '-'}
        hint={readyGate ? workspaceGateCockpitHint(readyGate) : undefined}
        onPress={() => {
          if (readyGate) onOpenGate(readyGate);
        }}
        disabled={!readyGate}
      />
      <CockpitTile
        label="Review gate"
        value={reviewGate ? gateStateLabel(reviewGate) : '-'}
        hint={reviewGate ? workspaceGateCockpitHint(reviewGate) : undefined}
        onPress={() => {
          if (reviewGate) onOpenGate(reviewGate);
        }}
        disabled={!reviewGate}
      />
      <CockpitTile
        label="Retro gate"
        value={retroSummary?.statusLabel ?? '-'}
        hint={retroSummary ? workspaceRetroCockpitHint(retroSummary) : undefined}
        onPress={() => {
          if (retroSummary) onOpenRetro(retroSummary);
        }}
        disabled={!retroSummary}
      />
      <CockpitTile
        label="Progress"
        value={progressValue}
        onPress={onOpenTerminal}
        disabled={progressDisabled}
        hint={progressMeta}
      />
      <CockpitTile label="Run detail" value="open" onPress={onOpenRun} />
      <CockpitTile
        label="PR"
        value={prNumber ? `#${prNumber}` : '-'}
        onPress={onOpenPR}
        disabled={!prNumber}
      />
    </>
  );
}

function SlotCockpitContextTiles({
  artifactCount,
  visualPairCount,
  recipeCount,
  recipeAvailable,
  recipeScopeLabel,
  diffValue,
  diffAvailable,
  familySummary,
  onOpenArtifacts,
  onOpenCompare,
  onOpenRecipe,
  onOpenDiff,
  onOpenFamily,
  onOpenFamilyRetros,
}: {
  artifactCount: number;
  visualPairCount: number;
  recipeCount: number | null;
  recipeAvailable?: boolean;
  recipeScopeLabel: ReturnType<typeof recipeWorkspaceScopeLabel>;
  diffValue: string;
  diffAvailable: boolean;
  familySummary: SlotFamilyContextSummary | null;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyRetros: () => void;
}) {
  return (
    <>
      <CockpitTile label="Artifact files" value={String(artifactCount)} onPress={onOpenArtifacts} />
      <CockpitTile
        label="Before→After"
        value={String(visualPairCount)}
        onPress={onOpenCompare}
        disabled={visualPairCount === 0}
      />
      <CockpitTile
        label="Recipe files"
        value={recipeCount === null ? 'loading' : recipeAvailable ? String(recipeCount) : '-'}
        hint={recipeAvailable ? `${recipeScopeLabel} recipe scope` : undefined}
        onPress={onOpenRecipe}
        disabled={recipeAvailable === false}
      />
      <CockpitTile
        label="Diff view"
        value={diffAvailable ? diffValue : 'workspace'}
        onPress={onOpenDiff}
      />
      <CockpitTile
        label="Family"
        value={familySummary ? `${familySummary.runs} runs` : '-'}
        onPress={onOpenFamily}
        disabled={!familySummary}
      />
      <CockpitTile
        label="Family retros"
        value={familyRetrosCockpitValue(familySummary)}
        hint={familySummary ? `${familySummary.workflowState} retrospective context` : undefined}
        onPress={onOpenFamilyRetros}
        disabled={!familySummary}
      />
    </>
  );
}

export function SlotCockpitSummary(props: SlotCockpitSummaryProps) {
  const { gateCount, pendingCount, run, activeTaskProgress, fallbackTaskProgress, onOpenTerminal } =
    props;
  const progress = deriveCockpitProgressDisplay(run, activeTaskProgress, fallbackTaskProgress);
  return (
    <View style={styles.cockpitPanel}>
      <View style={styles.cockpitHeader}>
        <View>
          <Text style={styles.cockpitTitle}>Workspace cockpit</Text>
          <Text style={styles.cockpitMeta}>
            {gateCount} gate{gateCount === 1 ? '' : 's'} · {pendingCount} pending
          </Text>
        </View>
        <Pressable style={styles.cockpitTerminalButton} onPress={onOpenTerminal}>
          <Text style={styles.cockpitTerminalText}>Terminal</Text>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.cockpitRail}
      >
        <SlotCockpitGateTiles
          readyGate={props.readyGate}
          reviewGate={props.reviewGate}
          retroSummary={props.retroSummary}
          progressValue={progress.value}
          progressMeta={progress.meta}
          progressDisabled={!activeTaskProgress && !fallbackTaskProgress}
          prNumber={props.prNumber}
          onOpenTerminal={onOpenTerminal}
          onOpenRun={props.onOpenRun}
          onOpenPR={props.onOpenPR}
          onOpenGate={props.onOpenGate}
          onOpenRetro={props.onOpenRetro}
        />
        <SlotCockpitContextTiles
          artifactCount={props.artifactCount}
          visualPairCount={props.visualPairCount}
          recipeCount={props.recipeCount}
          recipeAvailable={props.recipeAvailable}
          recipeScopeLabel={props.recipeScopeLabel}
          diffValue={props.diffValue}
          diffAvailable={props.diffAvailable}
          familySummary={props.familySummary}
          onOpenArtifacts={props.onOpenArtifacts}
          onOpenCompare={props.onOpenCompare}
          onOpenRecipe={props.onOpenRecipe}
          onOpenDiff={props.onOpenDiff}
          onOpenFamily={props.onOpenFamily}
          onOpenFamilyRetros={props.onOpenFamilyRetros}
        />
      </ScrollView>
    </View>
  );
}

export function familyRetrosCockpitValue(summary: SlotFamilyContextSummary | null): string {
  if (!summary) return '-';
  if (summary.pendingRetrospectives > 0) {
    return `${summary.pendingRetrospectives} pending`;
  }
  if (summary.retrospectives > 0) {
    return `${summary.retrospectives} total`;
  }
  return 'none';
}

export function gateStateLabel(gate: SlotWorkspaceGateSummary): string {
  if (!gate.resolved) return 'pending';
  if (gate.tone === 'ready') return 'ready';
  if (gate.tone === 'warning') return 'warning';
  return 'resolved';
}

export function workspaceGateCockpitHint(gate: SlotWorkspaceGateSummary): string {
  const diffValue = workspaceGateDiffMetricValue(gate);
  const artifactLabel = `${gate.artifactPaths.length} file${
    gate.artifactPaths.length === 1 ? '' : 's'
  }`;
  return diffValue ? `${artifactLabel} · ${diffValue}` : artifactLabel;
}

export function workspaceRetroCockpitHint(retro: SlotWorkspaceRetroSummary): string {
  const fileLabel = `${retro.artifactPaths.length} file${
    retro.artifactPaths.length === 1 ? '' : 's'
  }`;
  if (retro.visualPairCount === 0) return fileLabel;
  return `${fileLabel} · ${retro.visualPairCount} before→after`;
}

export function CockpitTile({
  label,
  value,
  onPress,
  disabled,
  hint,
}: {
  label: string;
  value: string;
  onPress: () => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <Pressable
      style={[styles.cockpitTile, disabled && styles.cockpitTileDisabled]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={styles.cockpitTileLabel}>{label}</Text>
      <Text style={styles.cockpitTileValue} numberOfLines={1}>
        {value}
      </Text>
      {hint ? (
        <Text style={styles.cockpitTileHint} numberOfLines={1}>
          {hint}
        </Text>
      ) : null}
    </Pressable>
  );
}
