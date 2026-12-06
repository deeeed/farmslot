import { useRouter } from 'expo-router';
import { Text, View } from 'react-native';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  extractRunArtifactManifest,
  type FamilyObservabilitySnapshot,
  type RecipeRunArtifactGroup,
  type Run,
  type SlotRunHistoryEntry,
  type TaskProgressStructured,
} from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { summarizeSlotFamilyContext } from '../../../lib/slot-family-context';
import {
  describeSlotWorkspaceRunFocus,
  selectSlotCompareTarget,
} from '../../../lib/slot-workspace';
import type { fallbackTaskProgressSummary } from '../../../lib/task-progress';
import type { workspaceRouteContextParams } from '../../../lib/workspace-navigation';
import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
} from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { ActiveRunWorkspaceCard } from './ActiveRunWorkspaceCard';
import { FocusedSlotArtifactCard } from './FocusedSlotArtifactCard';
import { createActiveRunNavHandlers } from './slot-active-run-navigation';
import {
  createFocusedArtifactNavHandlers,
  createSlotNavHelpers,
  type SlotNavHelpers,
  type SlotRouter,
} from './slot-workspace-navigation';
import { SlotReadyWorkspaceCard } from './SlotReadyWorkspaceCard';
import { SlotRecentRunsSection } from './SlotRecentRunsSection';

export interface SlotWorkspaceSectionProps {
  slotId: string;
  slotCurrentRunId?: string | null;
  run: Run | null;
  recipeRuns: RecipeRunArtifactGroup[];
  evidenceModel?: EvidenceReviewModel | null;
  recipeRunsLoaded: boolean;
  selectedRecipeRunId: string | null;
  familySnapshot: FamilyObservabilitySnapshot | null;
  history: SlotRunHistoryEntry[];
  focusedArtifactPath?: string | null;
  historyRecipeEvidence: Record<string, HistoryRecipeEvidenceSummary>;
  historyRunVisualEvidence: Record<string, HistoryRunVisualEvidenceSummary>;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  activeTaskProgress?: TaskProgressStructured;
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null;
  taskProgressError?: string | null;
  workspaceRouteContext: ReturnType<typeof workspaceRouteContextParams>;
  routeWorkspace?: ReturnType<typeof workspaceRouteContextParams>['workspace'];
  onOpenTerminal: () => void;
  onSelectRecipeRun: (recipeRunId: string | null) => void;
}

function SlotFocusedArtifactBlock({
  slotId,
  run,
  recipeRuns,
  selectedRecipeRunId,
  focusedArtifactPath,
  focusedArtifactIsDiff,
  decisionKind,
  onOpenTerminal,
  router,
  nav,
}: {
  slotId: string;
  run: Run;
  recipeRuns: RecipeRunArtifactGroup[];
  selectedRecipeRunId: string | null;
  focusedArtifactPath: string;
  focusedArtifactIsDiff: boolean;
  decisionKind?: string;
  onOpenTerminal: () => void;
  router: SlotRouter;
  nav: SlotNavHelpers;
}) {
  const focusedCompareTarget = selectSlotCompareTarget({
    runArtifacts: extractRunArtifactManifest(run),
    recipeRuns,
    selectedRecipeRunId,
  });
  const handlers = createFocusedArtifactNavHandlers({
    router,
    slotId,
    run,
    selectedRecipeRunId,
    focusedArtifactPath,
    focusedArtifactIsDiff,
    focusedCompareTarget,
    decisionKind,
    nav,
  });
  return (
    <FocusedSlotArtifactCard
      artifactPath={focusedArtifactPath}
      recipeRunId={selectedRecipeRunId}
      familyId={run.familyId}
      prNumber={run.prNumber}
      comparePairCount={focusedCompareTarget?.pairCount ?? 0}
      onOpenTerminal={onOpenTerminal}
      {...handlers}
    />
  );
}

export function SlotWorkspaceSection(props: SlotWorkspaceSectionProps) {
  const { slotId, run, focusedArtifactPath } = props;
  const router = useRouter();
  const decisionKind = props.workspaceRouteContext.decisionKind;
  const nav = createSlotNavHelpers(router, decisionKind);
  const visibleHistory = props.history.filter((entry) => entry.runId !== run?.id).slice(0, 5);
  const latestHistoryEntry = visibleHistory[0] ?? null;
  const focusedArtifactIsDiff = Boolean(
    focusedArtifactPath && diffArtifactCandidate([{ path: focusedArtifactPath }]),
  );
  const activeRunHandlers = run
    ? createActiveRunNavHandlers({
        router,
        slotId,
        slotCurrentRunId: props.slotCurrentRunId,
        run,
        selectedRecipeRunId: props.selectedRecipeRunId,
        focusedArtifactPath,
        focusedArtifactIsDiff,
        workspaceRouteContext: props.workspaceRouteContext,
        nav,
      })
    : null;
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>Workspace</Text>
      {run && focusedArtifactPath ? (
        <SlotFocusedArtifactBlock
          slotId={slotId}
          run={run}
          recipeRuns={props.recipeRuns}
          selectedRecipeRunId={props.selectedRecipeRunId}
          focusedArtifactPath={focusedArtifactPath}
          focusedArtifactIsDiff={focusedArtifactIsDiff}
          decisionKind={decisionKind}
          onOpenTerminal={props.onOpenTerminal}
          router={router}
          nav={nav}
        />
      ) : null}
      {run && activeRunHandlers ? (
        <ActiveRunWorkspaceCard
          run={run}
          recipeRuns={props.recipeRuns}
          evidenceModel={props.evidenceModel}
          recipeRunsLoaded={props.recipeRunsLoaded}
          selectedRecipeRunId={props.selectedRecipeRunId}
          familySummary={summarizeSlotFamilyContext(props.familySnapshot)}
          focus={describeSlotWorkspaceRunFocus({
            runId: run.id,
            currentRunId: props.slotCurrentRunId,
          })}
          gatewayUrl={props.gatewayUrl}
          artifactAuthHeaders={props.artifactAuthHeaders}
          activeTaskProgress={props.activeTaskProgress}
          fallbackTaskProgress={props.fallbackTaskProgress}
          taskProgressError={props.taskProgressError}
          routeWorkspace={props.routeWorkspace}
          onOpenTerminal={props.onOpenTerminal}
          onSelectRecipeRun={props.onSelectRecipeRun}
          {...activeRunHandlers}
        />
      ) : (
        <SlotReadyWorkspaceCard
          slotId={slotId}
          router={router}
          nav={nav}
          decisionKind={decisionKind}
          latestHistoryEntry={latestHistoryEntry}
          latestHistoryRecipeEvidence={
            latestHistoryEntry ? props.historyRecipeEvidence[latestHistoryEntry.runId] : undefined
          }
          latestHistoryRunVisualEvidence={
            latestHistoryEntry
              ? props.historyRunVisualEvidence[latestHistoryEntry.runId]
              : undefined
          }
          artifactAuthHeaders={props.artifactAuthHeaders}
          onOpenTerminal={props.onOpenTerminal}
        />
      )}
      <SlotRecentRunsSection
        visibleHistory={visibleHistory}
        slotId={slotId}
        router={router}
        nav={nav}
        decisionKind={decisionKind}
        historyRecipeEvidence={props.historyRecipeEvidence}
        historyRunVisualEvidence={props.historyRunVisualEvidence}
        artifactAuthHeaders={props.artifactAuthHeaders}
      />
    </View>
  );
}
