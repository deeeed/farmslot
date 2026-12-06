import { Pressable, Text, View } from 'react-native';

import type { Run } from '@farmslot/protocol';

import { RunTitle } from '../../../components/RunTitle';
import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import type { SlotWorkspaceRunFocus } from '../../../lib/slot-workspace';
import { baseStyles, colors } from '../../../lib/theme';
import { workspaceDecisionKind } from '../../../lib/workspace-decisions';
import {
  recipeWorkspaceScopeLabel,
  type workspaceRouteContextParams,
} from '../../../lib/workspace-navigation';
import { RUN_STATUS_COLORS } from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import type {
  ActiveRunCompareHandlers,
  ActiveRunGateState,
  ActiveRunVisualState,
  ActiveRunWorkspaceCardProps,
} from './active-run-workspace-state';
import { SlotBeforeAfterPriorityPanel } from './SlotBeforeAfterPriorityPanel';
import { SlotCockpitSummary } from './SlotCockpitSummary';
import { SlotFamilyContextPanel } from './SlotFamilyContextPanel';
import { WorkspaceGateCard } from './WorkspaceGateCard';

export function ActiveRunHeader({
  run,
  focus,
  onOpenCurrentRun,
}: {
  run: Run;
  focus: SlotWorkspaceRunFocus;
  onOpenCurrentRun?: () => void;
}) {
  const statusColor = RUN_STATUS_COLORS[run.status] ?? colors.textMuted;
  return (
    <>
      <View style={styles.row}>
        <View style={styles.workspaceStatusRow}>
          <View style={[styles.workspaceBadge, { backgroundColor: `${statusColor}22` }]}>
            <Text style={[styles.workspaceBadgeText, { color: statusColor }]}>{run.status}</Text>
          </View>
          <Text style={styles.workspaceMeta}>{run.flowType}</Text>
          <View
            style={[
              styles.workspaceFocusBadge,
              {
                borderColor: focus.isHistorical ? `${colors.statusWarn}66` : `${colors.statusOk}66`,
              },
            ]}
          >
            <Text
              style={[
                styles.workspaceFocusText,
                { color: focus.isHistorical ? colors.statusWarn : colors.statusOk },
              ]}
            >
              {focus.label}
            </Text>
          </View>
        </View>
        {onOpenCurrentRun ? (
          <Pressable style={styles.workspaceCurrentButton} onPress={onOpenCurrentRun}>
            <Text style={styles.workspaceCurrentText}>Current</Text>
          </Pressable>
        ) : null}
      </View>
      <Text style={styles.workspaceTitle} numberOfLines={2}>
        {run.ticketOrPr}
      </Text>
      {run.summary ? <RunTitle style={baseStyles.textSecondary} title={run.summary} /> : null}
    </>
  );
}

export function ActiveRunPriorityAndCockpit({
  run,
  selectedRecipeRunId,
  routeWorkspace,
  artifactAuthHeaders,
  familySummary,
  activeTaskProgress,
  fallbackTaskProgress,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenTerminal,
  onOpenRun,
  onOpenFamily,
  onOpenFamilyRetros,
  onOpenPR,
  onOpenDecision,
  visual,
  gateState,
  compareHandlers,
}: ActiveRunWorkspaceCardProps & {
  visual: ActiveRunVisualState;
  gateState: ActiveRunGateState;
  compareHandlers: ActiveRunCompareHandlers;
}) {
  return (
    <>
      {visual.priorityVisualPair && routeWorkspace !== 'compare' ? (
        <SlotBeforeAfterPriorityPanel
          pair={visual.priorityVisualPair}
          pairCount={
            visual.primaryVisualPair
              ? visual.visualPairSummary.pairs.length
              : visual.recipeVisualPairSummary.pairs.length
          }
          authHeaders={artifactAuthHeaders}
          eyebrow={visual.priorityVisualPairIsRecipe ? 'Recipe evidence' : 'Review first'}
          title={
            visual.priorityVisualPairIsRecipe ? 'Recipe before → after' : 'Before → After evidence'
          }
          copy={
            visual.priorityVisualPairIsRecipe
              ? 'Recipe evidence has the clearest visual delta for this slot.'
              : 'Confirm the visible delta before approving or retrying this slot.'
          }
          onOpenArtifact={compareHandlers.openPriorityVisualArtifact}
          onOpenCompare={compareHandlers.openPriorityCompare}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenDiff={onOpenDiff}
          onOpenTerminal={onOpenTerminal}
          artifactCount={visual.artifactCount}
          recipeCount={visual.recipeMetricCount}
          recipeAvailable={visual.recipeAvailable}
          diffValue={gateState.diffValue}
        />
      ) : null}
      <SlotCockpitSummary
        artifactCount={visual.artifactCount}
        recipeCount={visual.recipeMetricCount}
        recipeAvailable={visual.recipeAvailable}
        recipeScopeLabel={recipeWorkspaceScopeLabel(selectedRecipeRunId)}
        pendingCount={gateState.pendingDecisions.length}
        diffValue={gateState.diffValue}
        diffAvailable={gateState.diffAvailable}
        visualPairCount={gateState.visualPairCount}
        familySummary={familySummary}
        gateCount={gateState.workspaceGates.length}
        readyGate={gateState.readyGate}
        reviewGate={gateState.reviewGate}
        retroSummary={gateState.retroSummary}
        activeTaskProgress={activeTaskProgress}
        fallbackTaskProgress={fallbackTaskProgress}
        run={run}
        onOpenTerminal={onOpenTerminal}
        onOpenRun={onOpenRun}
        onOpenArtifacts={onOpenArtifacts}
        onOpenCompare={compareHandlers.openCockpitCompare}
        onOpenRecipe={onOpenRecipe}
        onOpenDiff={onOpenDiff}
        onOpenFamily={onOpenFamily}
        onOpenFamilyRetros={onOpenFamilyRetros}
        onOpenPR={onOpenPR}
        onOpenGate={(gate) =>
          onOpenDecision(gate.decision.id, run.id, workspaceDecisionKind(gate.decision))
        }
        onOpenRetro={(retro) => onOpenDecision(retro.decision.id, run.id, 'retrospective')}
        prNumber={run.prNumber}
      />
    </>
  );
}

export function ActiveRunFamilySection({
  routeWorkspace,
  familySummary,
  hasRetroSummary,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenFamily,
  onOpenFamilyEvidence,
  onOpenFamilyCompare,
  onOpenFamilyLedger,
  onOpenFamilyRetros,
  onOpenRecipe,
  onOpenTerminal,
  onOpenDecision,
}: {
  routeWorkspace?: ReturnType<typeof workspaceRouteContextParams>['workspace'];
  familySummary: SlotFamilyContextSummary | null;
  hasRetroSummary: boolean;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenFamily: () => void;
  onOpenFamilyEvidence: (runId?: string) => void;
  onOpenFamilyCompare: (runId?: string) => void;
  onOpenFamilyLedger: (runId?: string) => void;
  onOpenFamilyRetros: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
}) {
  if (!familySummary) return null;
  if (routeWorkspace === 'retro' && !hasRetroSummary) return null;
  const panel = (
    <SlotFamilyContextPanel
      summary={familySummary}
      gatewayUrl={gatewayUrl}
      artifactAuthHeaders={artifactAuthHeaders}
      onOpenFamily={onOpenFamily}
      onOpenFamilyEvidence={onOpenFamilyEvidence}
      onOpenFamilyCompare={onOpenFamilyCompare}
      onOpenFamilyLedger={onOpenFamilyLedger}
      onOpenFamilyRetros={onOpenFamilyRetros}
      onOpenRecipe={onOpenRecipe}
      onOpenTerminal={onOpenTerminal}
      onOpenDecision={onOpenDecision}
    />
  );
  if (routeWorkspace === 'family') {
    return (
      <View style={styles.workspaceFocusedGateBlock}>
        <Text style={styles.workspaceFocusedGateTitle}>Family workspace focus</Text>
        {panel}
      </View>
    );
  }
  return panel;
}

export function ActiveRunGatesOrPendingSection({
  run,
  gatewayUrl,
  artifactAuthHeaders,
  visual,
  gateState,
  compareHandlers,
  onOpenDecision,
  onOpenGateArtifacts,
  onOpenArtifact,
  onOpenArtifacts,
  onOpenDiff,
  onOpenRecipe,
  onOpenTerminal,
}: {
  run: Run;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  visual: ActiveRunVisualState;
  gateState: ActiveRunGateState;
  compareHandlers: ActiveRunCompareHandlers;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
  onOpenGateArtifacts: (artifactPath?: string) => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenArtifacts: () => void;
  onOpenDiff: () => void;
  onOpenRecipe: () => void;
  onOpenTerminal: () => void;
}) {
  if (gateState.listedWorkspaceGates.length > 0) {
    return (
      <View style={styles.workspaceGateList}>
        {gateState.listedWorkspaceGates.map((workspaceGate) => (
          <WorkspaceGateCard
            key={workspaceGate.decision.id}
            gate={workspaceGate}
            runId={run.id}
            artifactManifest={visual.runArtifacts}
            gatewayUrl={gatewayUrl}
            artifactAuthHeaders={artifactAuthHeaders}
            compareTarget={visual.compareTarget}
            compareFallbackPair={visual.primaryVisualPair ?? visual.recipePrimaryVisualPair}
            compareFallbackPairIsRecipe={
              !visual.primaryVisualPair && Boolean(visual.recipePrimaryVisualPair)
            }
            runDiffValue={gateState.diffValue}
            runDiffAvailable={gateState.diffAvailable}
            onOpenDecision={() =>
              onOpenDecision(
                workspaceGate.decision.id,
                run.id,
                workspaceDecisionKind(workspaceGate.decision),
              )
            }
            onOpenAllArtifacts={onOpenGateArtifacts}
            onOpenArtifacts={(artifactPath) =>
              artifactPath ? onOpenArtifact(artifactPath) : onOpenArtifacts()
            }
            onOpenCompareTarget={compareHandlers.openCompareTarget}
            onOpenCompareFallbackArtifact={compareHandlers.openCompareFallbackArtifact}
            onOpenDiff={onOpenDiff}
            onOpenRecipe={onOpenRecipe}
            onOpenTerminal={onOpenTerminal}
          />
        ))}
      </View>
    );
  }
  if (gateState.pendingDecisions.length === 0) return null;
  return (
    <View style={styles.pendingDecisionBlock}>
      <Text style={styles.pendingDecisionTitle}>Needs review</Text>
      {gateState.pendingDecisions.slice(0, 2).map((decision) => (
        <Pressable
          key={decision.id}
          style={styles.pendingDecisionCard}
          onPress={() => onOpenDecision(decision.id)}
        >
          <Text style={styles.pendingDecisionText} numberOfLines={1}>
            {decision.title}
          </Text>
          <Text style={styles.pendingDecisionCta}>Open gate</Text>
        </Pressable>
      ))}
    </View>
  );
}
