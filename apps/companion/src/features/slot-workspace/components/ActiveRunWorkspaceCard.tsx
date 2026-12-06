import { View } from 'react-native';

import { TaskProgressPanel } from '../../../components/TaskProgressPanel';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import {
  type ActiveRunWorkspaceCardProps,
  buildActiveRunCompareHandlers,
  deriveActiveRunGateState,
  deriveActiveRunVisualState,
} from './active-run-workspace-state';
import { ActiveRunRouteFocusSection } from './ActiveRunRouteFocusSection';
import {
  ActiveRunFamilySection,
  ActiveRunGatesOrPendingSection,
  ActiveRunHeader,
  ActiveRunPriorityAndCockpit,
} from './ActiveRunWorkspaceSections';
import { RunEvidencePreviewPanel } from './RunEvidencePreviewPanel';
import { SlotDecisionSignalsPanel } from './SlotDecisionSignalsPanel';
import { SlotRecipeEvidencePanel } from './SlotRecipeEvidencePanel';

export type { ActiveRunWorkspaceCardProps } from './active-run-workspace-state';

export function ActiveRunWorkspaceCard(props: ActiveRunWorkspaceCardProps) {
  const { run, routeWorkspace } = props;
  const visual = deriveActiveRunVisualState(props);
  const gateState = deriveActiveRunGateState({ run, routeWorkspace, visual });
  const compareHandlers = buildActiveRunCompareHandlers({
    visual,
    onOpenArtifact: props.onOpenArtifact,
    onOpenArtifacts: props.onOpenArtifacts,
    onOpenRecipeArtifacts: props.onOpenRecipeArtifacts,
  });
  const recipeEvidencePanel = visual.recipeEvidence ? (
    <SlotRecipeEvidencePanel
      summary={visual.recipeEvidence}
      selectedRecipeRunId={props.selectedRecipeRunId}
      selectedArtifactCount={visual.recipeArtifactCount}
      runId={run.id}
      gatewayUrl={props.gatewayUrl}
      artifactAuthHeaders={props.artifactAuthHeaders}
      previewArtifacts={visual.recipePreviewArtifacts}
      primaryPair={visual.recipeVisualPairSummary.pairs[0] ?? null}
      onOpenRecipeArtifacts={props.onOpenRecipeArtifacts}
      onSelectRecipeRun={props.onSelectRecipeRun}
    />
  ) : null;
  const runEvidencePanel =
    visual.artifactCount > 0 ? (
      <RunEvidencePreviewPanel
        artifactCount={visual.artifactCount}
        artifacts={visual.runPreviewArtifacts}
        primaryPair={visual.primaryVisualPair}
        runId={run.id}
        gatewayUrl={props.gatewayUrl}
        artifactAuthHeaders={props.artifactAuthHeaders}
        onOpenArtifacts={props.onOpenArtifacts}
        onOpenArtifact={props.onOpenArtifact}
      />
    ) : null;
  return (
    <View style={styles.workspaceCard}>
      <ActiveRunHeader run={run} focus={props.focus} onOpenCurrentRun={props.onOpenCurrentRun} />
      <ActiveRunPriorityAndCockpit
        {...props}
        visual={visual}
        gateState={gateState}
        compareHandlers={compareHandlers}
      />
      <ActiveRunRouteFocusSection
        {...props}
        visual={visual}
        gateState={gateState}
        compareHandlers={compareHandlers}
        recipeEvidencePanel={recipeEvidencePanel}
        runEvidencePanel={runEvidencePanel}
      />
      {props.activeTaskProgress ? (
        <TaskProgressPanel
          run={run}
          progress={props.activeTaskProgress}
          error={props.taskProgressError}
          compact
        />
      ) : props.fallbackTaskProgress ? (
        <TaskProgressPanel
          summary={props.fallbackTaskProgress}
          error={props.taskProgressError}
          compact
        />
      ) : null}
      <ActiveRunFamilySection {...props} hasRetroSummary={Boolean(gateState.retroSummary)} />
      <ActiveRunGatesOrPendingSection
        {...props}
        visual={visual}
        gateState={gateState}
        compareHandlers={compareHandlers}
      />
      {routeWorkspace !== 'artifacts' ? runEvidencePanel : null}
      {routeWorkspace !== 'recipe' ? recipeEvidencePanel : null}
      {run.decisions.length > 0 ? (
        <SlotDecisionSignalsPanel
          run={run}
          decisions={run.decisions}
          onOpenDecision={props.onOpenDecision}
          onOpenArtifacts={props.onOpenArtifacts}
          onOpenCompare={compareHandlers.openDecisionSignalCompare}
          onOpenDiff={props.onOpenDiff}
        />
      ) : null}
    </View>
  );
}
