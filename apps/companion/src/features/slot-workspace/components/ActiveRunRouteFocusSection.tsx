import type { ReactNode } from 'react';
import { Text, View } from 'react-native';

import type { Run } from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import type { SlotFamilyContextSummary } from '../../../lib/slot-family-context';
import { workspaceDecisionKind } from '../../../lib/workspace-decisions';
import type { workspaceRouteContextParams } from '../../../lib/workspace-navigation';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import type {
  ActiveRunCompareHandlers,
  ActiveRunGateState,
  ActiveRunVisualState,
} from './active-run-workspace-state';
import { SlotFamilyContextPanel } from './SlotFamilyContextPanel';
import { SlotRetroFocusPanel } from './SlotRetroFocusPanel';
import {
  SlotCompareFocusPanel,
  SlotDiffFocusPanel,
  SlotMissingGateFocusPanel,
  SlotTerminalFocusPanel,
} from './SlotWorkspaceFocusPanels';
import { WorkspaceGateCard } from './WorkspaceGateCard';

export interface ActiveRunRouteFocusSectionProps {
  run: Run;
  routeWorkspace?: ReturnType<typeof workspaceRouteContextParams>['workspace'];
  familySummary: SlotFamilyContextSummary | null;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  visual: ActiveRunVisualState;
  gateState: ActiveRunGateState;
  compareHandlers: ActiveRunCompareHandlers;
  recipeEvidencePanel: ReactNode;
  runEvidencePanel: ReactNode;
  onOpenTerminal: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenGateArtifacts: (artifactPath?: string) => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenRecipe: () => void;
  onOpenDiff: () => void;
  onOpenFamily: () => void;
  onOpenFamilyEvidence: (runId?: string) => void;
  onOpenFamilyCompare: (runId?: string) => void;
  onOpenFamilyLedger: (runId?: string) => void;
  onOpenFamilyRetros: () => void;
  onOpenPR: () => void;
  onOpenDecision: (decisionId: string, runId?: string, decisionKind?: string) => void;
}

function ActiveRunGateFocusBlock({
  run,
  routeWorkspace,
  familySummary,
  gatewayUrl,
  artifactAuthHeaders,
  visual,
  gateState,
  compareHandlers,
  onOpenTerminal,
  onOpenRun,
  onOpenArtifacts,
  onOpenGateArtifacts,
  onOpenArtifact,
  onOpenRecipe,
  onOpenDiff,
  onOpenFamily,
  onOpenPR,
  onOpenDecision,
}: ActiveRunRouteFocusSectionProps) {
  const { focusedWorkspaceGate, missingFocusedWorkspaceGate } = gateState;
  return (
    <>
      {focusedWorkspaceGate ? (
        <View style={styles.workspaceFocusedGateBlock}>
          <Text style={styles.workspaceFocusedGateTitle}>
            {routeWorkspace === 'ready' ? 'Ready workspace focus' : 'Review workspace focus'}
          </Text>
          <WorkspaceGateCard
            gate={focusedWorkspaceGate}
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
                focusedWorkspaceGate.decision.id,
                run.id,
                workspaceDecisionKind(focusedWorkspaceGate.decision),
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
        </View>
      ) : null}
      {missingFocusedWorkspaceGate ? (
        <SlotMissingGateFocusPanel
          workspace={routeWorkspace === 'ready' ? 'ready' : 'review'}
          artifactCount={visual.artifactCount}
          recipeCount={visual.recipeMetricCount}
          recipeAvailable={visual.recipeAvailable}
          diffValue={gateState.diffAvailable ? gateState.diffValue : 'workspace'}
          diffAvailable={gateState.diffAvailable}
          visualPairCount={gateState.visualPairCount}
          familySummary={familySummary}
          prNumber={run.prNumber}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenDiff={onOpenDiff}
          onOpenCompare={compareHandlers.openBestAvailableCompare}
          onOpenTerminal={onOpenTerminal}
          onOpenRun={onOpenRun}
          onOpenFamily={onOpenFamily}
          onOpenPR={onOpenPR}
        />
      ) : null}
    </>
  );
}

function ActiveRunRetroFocusBlock({
  run,
  routeWorkspace,
  familySummary,
  gatewayUrl,
  artifactAuthHeaders,
  visual,
  gateState,
  compareHandlers,
  onOpenTerminal,
  onOpenRun,
  onOpenArtifacts,
  onOpenGateArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenFamily,
  onOpenFamilyEvidence,
  onOpenFamilyCompare,
  onOpenFamilyLedger,
  onOpenFamilyRetros,
  onOpenPR,
  onOpenDecision,
}: ActiveRunRouteFocusSectionProps) {
  if (routeWorkspace !== 'retro') return null;
  const { retroSummary } = gateState;
  if (retroSummary) {
    return (
      <SlotRetroFocusPanel
        retro={retroSummary}
        runId={run.id}
        gatewayUrl={gatewayUrl}
        artifactAuthHeaders={artifactAuthHeaders}
        onOpenDecision={() => onOpenDecision(retroSummary.decision.id, run.id, 'retrospective')}
        onOpenEvidence={() => onOpenGateArtifacts(retroSummary.primaryArtifactPath ?? undefined)}
        onOpenCompare={compareHandlers.openPriorityCompare}
        onOpenDiff={onOpenDiff}
        onOpenFamilyRetros={onOpenFamilyRetros}
        onOpenTerminal={onOpenTerminal}
        onOpenRun={onOpenRun}
        onOpenPR={onOpenPR}
        familyRetrosAvailable={Boolean(run.familyId)}
        prNumber={run.prNumber}
      />
    );
  }
  if (familySummary) {
    return (
      <View style={styles.workspaceFocusedGateBlock}>
        <Text style={styles.workspaceFocusedGateTitle}>Family retros focus</Text>
        <SlotFamilyContextPanel
          title="Family retros"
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
      </View>
    );
  }
  return (
    <SlotMissingGateFocusPanel
      workspace="retro"
      artifactCount={visual.artifactCount}
      recipeCount={visual.recipeMetricCount}
      recipeAvailable={visual.recipeAvailable}
      diffValue={gateState.diffAvailable ? gateState.diffValue : 'workspace'}
      diffAvailable={gateState.diffAvailable}
      visualPairCount={gateState.visualPairCount}
      familySummary={familySummary}
      prNumber={run.prNumber}
      onOpenArtifacts={onOpenArtifacts}
      onOpenRecipe={onOpenRecipe}
      onOpenDiff={onOpenDiff}
      onOpenCompare={compareHandlers.openBestAvailableCompare}
      onOpenTerminal={onOpenTerminal}
      onOpenRun={onOpenRun}
      onOpenFamily={onOpenFamily}
      onOpenPR={onOpenPR}
    />
  );
}

function ActiveRunToolFocusBlock({
  routeWorkspace,
  artifactAuthHeaders,
  visual,
  gateState,
  compareHandlers,
  recipeEvidencePanel,
  runEvidencePanel,
  onOpenTerminal,
  onOpenRun,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
}: ActiveRunRouteFocusSectionProps) {
  return (
    <>
      {routeWorkspace === 'compare' ? (
        <SlotCompareFocusPanel
          pair={visual.priorityVisualPair}
          pairCount={
            visual.primaryVisualPair
              ? visual.visualPairSummary.pairs.length
              : visual.recipeVisualPairSummary.pairs.length
          }
          pairIsRecipe={visual.priorityVisualPairIsRecipe}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={compareHandlers.openPriorityVisualArtifact}
          onOpenCompare={compareHandlers.openPriorityCompare}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenDiff={onOpenDiff}
          onOpenTerminal={onOpenTerminal}
        />
      ) : null}
      {routeWorkspace === 'recipe' && recipeEvidencePanel ? (
        <View style={styles.workspaceFocusedGateBlock}>
          <Text style={styles.workspaceFocusedGateTitle}>Recipe workspace focus</Text>
          {recipeEvidencePanel}
        </View>
      ) : null}
      {routeWorkspace === 'artifacts' && runEvidencePanel ? (
        <View style={styles.workspaceFocusedGateBlock}>
          <Text style={styles.workspaceFocusedGateTitle}>Evidence workspace focus</Text>
          {runEvidencePanel}
        </View>
      ) : null}
      {routeWorkspace === 'diff' ? (
        <SlotDiffFocusPanel
          diffValue={gateState.diffAvailable ? gateState.diffValue : 'workspace'}
          diffAvailable={gateState.diffAvailable}
          artifactCount={visual.artifactCount}
          recipeCount={visual.recipeMetricCount}
          visualPairCount={gateState.visualPairCount}
          onOpenDiff={onOpenDiff}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenCompare={compareHandlers.openPriorityCompare}
          onOpenTerminal={onOpenTerminal}
        />
      ) : null}
      {routeWorkspace === 'terminal' ? (
        <SlotTerminalFocusPanel
          diffValue={gateState.diffAvailable ? gateState.diffValue : 'workspace'}
          artifactCount={visual.artifactCount}
          recipeCount={visual.recipeMetricCount}
          visualPairCount={gateState.visualPairCount}
          onOpenTerminal={onOpenTerminal}
          onOpenDiff={onOpenDiff}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenCompare={compareHandlers.openPriorityCompare}
          onOpenRun={onOpenRun}
        />
      ) : null}
    </>
  );
}

export function ActiveRunRouteFocusSection(props: ActiveRunRouteFocusSectionProps) {
  return (
    <>
      <ActiveRunGateFocusBlock {...props} />
      <ActiveRunToolFocusBlock {...props} />
      <ActiveRunRetroFocusBlock {...props} />
    </>
  );
}
