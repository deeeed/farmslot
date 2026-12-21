import { ScrollView, Text, View } from 'react-native';

import { shortFamilyId, type SlotRunHistoryEntry } from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactHttpHeaders,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../../../lib/artifact-url';
import {
  slotHistoryCompareWorkspaceParams,
  slotHistoryRecipeWorkspaceParams,
} from '../../../lib/slot-workspace';
import {
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
} from '../../../lib/workspace-navigation';
import { shortId } from '../../workspace-shared/format';
import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
} from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import type { SlotNavHelpers, SlotRouter } from './slot-workspace-navigation';
import { WorkspaceAction } from './SlotWorkspacePrimitives';

export interface SlotReadyWorkspaceCardProps {
  slotId: string;
  router: SlotRouter;
  nav: SlotNavHelpers;
  decisionKind?: string;
  latestHistoryEntry: SlotRunHistoryEntry | null;
  latestHistoryRecipeEvidence?: HistoryRecipeEvidenceSummary;
  latestHistoryRunVisualEvidence?: HistoryRunVisualEvidenceSummary;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onOpenTerminal: () => void;
}

function deriveLatestHistoryCompareState(
  latestHistoryEntry: SlotRunHistoryEntry | null,
  latestHistoryRecipeEvidence?: HistoryRecipeEvidenceSummary,
  latestHistoryRunVisualEvidence?: HistoryRunVisualEvidenceSummary,
) {
  const latestComparePairCount = latestHistoryEntry
    ? Math.max(
        latestHistoryRunVisualEvidence?.pairCount ?? latestHistoryEntry.visualPairCount,
        latestHistoryRecipeEvidence?.pairCount ?? 0,
      )
    : 0;
  const latestCompareTarget = latestHistoryEntry
    ? slotHistoryCompareWorkspaceParams({
        runPairCount:
          latestHistoryRunVisualEvidence?.pairCount ?? latestHistoryEntry.visualPairCount,
        runArtifactPath: latestHistoryRunVisualEvidence?.primaryPair?.after.path,
        recipePairCount: latestHistoryRecipeEvidence?.pairCount ?? 0,
        recipeRunId: latestHistoryRecipeEvidence?.recipeRunId,
        recipeArtifactPath: latestHistoryRecipeEvidence?.artifactPath,
      })
    : null;
  const latestComparePreviewPair =
    latestHistoryRunVisualEvidence?.primaryPair ?? latestHistoryRecipeEvidence?.primaryPair ?? null;
  const latestComparePreviewSource: 'run' | 'recipe' = latestHistoryRunVisualEvidence?.primaryPair
    ? 'run'
    : 'recipe';
  return {
    latestComparePairCount,
    latestCompareTarget,
    latestComparePreviewPair,
    latestComparePreviewSource,
  };
}

function ReadyWorkspaceLatestEvidenceActions({
  slotId,
  router,
  nav,
  entry,
  recipeEvidence,
  comparePairCount,
  compareTarget,
}: {
  slotId: string;
  router: SlotRouter;
  nav: SlotNavHelpers;
  entry: SlotRunHistoryEntry;
  recipeEvidence?: HistoryRecipeEvidenceSummary;
  comparePairCount: number;
  compareTarget: ReturnType<typeof slotHistoryCompareWorkspaceParams>;
}) {
  return (
    <>
      <WorkspaceAction
        label="Latest run"
        value={shortId(entry.runId)}
        onPress={() =>
          router.setParams({
            id: slotId,
            runId: entry.runId,
            recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          })
        }
      />
      <WorkspaceAction
        label="Latest evidence"
        value={entry.visualPairCount ? `${entry.visualPairCount} pairs` : 'open'}
        onPress={() =>
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: entry.runId,
              ...nav.targetRouteContext('artifacts'),
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('review'),
            },
          })
        }
      />
      {compareTarget ? (
        <WorkspaceAction
          label="Latest compare"
          value={`${comparePairCount} pair${comparePairCount === 1 ? '' : 's'}`}
          onPress={() =>
            router.push({
              pathname: '/workspace/run/[runId]/files',
              params: {
                runId: entry.runId,
                ...nav.targetRouteContext('compare'),
                recipeRun: compareTarget.recipeRun,
                filter: artifactFilterParamForWorkspaceNav('compare'),
                ...(compareTarget.artifact ? { artifact: compareTarget.artifact } : {}),
              },
            })
          }
        />
      ) : null}
      <WorkspaceAction
        label="Latest recipe"
        value={recipeEvidence ? 'recipe' : 'open'}
        onPress={() => {
          const recipeTarget = slotHistoryRecipeWorkspaceParams(recipeEvidence);
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: entry.runId,
              ...nav.targetRouteContext('recipe'),
              ...recipeTarget,
              filter: artifactFilterParamForWorkspaceNav('recipe'),
            },
          });
        }}
      />
    </>
  );
}

function ReadyWorkspaceLatestContextActions({
  slotId,
  router,
  nav,
  decisionKind,
  entry,
}: {
  slotId: string;
  router: SlotRouter;
  nav: SlotNavHelpers;
  decisionKind?: string;
  entry: SlotRunHistoryEntry;
}) {
  return (
    <>
      <WorkspaceAction
        label="Latest terminal"
        value="history"
        onPress={() =>
          router.push({
            pathname: '/workspace/slot/[slotId]/terminal',
            params: {
              slotId,
              ...nav.targetRouteContext('terminal'),
              runId: entry.runId,
              details: '1',
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            },
          })
        }
      />
      {entry.familyId ? (
        <>
          <WorkspaceAction
            label="Latest family"
            value={shortFamilyId(entry.familyId)}
            onPress={() =>
              router.push({
                pathname: '/family/[familyId]',
                params: {
                  familyId: entry.familyId,
                  project: entry.project,
                  ...familySectionRouteContextParams('focus', decisionKind),
                  runId: entry.runId,
                  section: 'focus',
                },
              })
            }
          />
          <WorkspaceAction
            label="Latest retros"
            value="family"
            onPress={() =>
              router.push({
                pathname: '/family/[familyId]',
                params: {
                  familyId: entry.familyId,
                  project: entry.project,
                  ...familySectionRouteContextParams('retros', decisionKind),
                  runId: entry.runId,
                  section: 'retros',
                },
              })
            }
          />
        </>
      ) : null}
    </>
  );
}

export function SlotReadyWorkspaceCard({
  slotId,
  router,
  nav,
  decisionKind,
  latestHistoryEntry,
  latestHistoryRecipeEvidence,
  latestHistoryRunVisualEvidence,
  artifactAuthHeaders,
  onOpenTerminal,
}: SlotReadyWorkspaceCardProps) {
  const {
    latestComparePairCount,
    latestCompareTarget,
    latestComparePreviewPair,
    latestComparePreviewSource,
  } = deriveLatestHistoryCompareState(
    latestHistoryEntry,
    latestHistoryRecipeEvidence,
    latestHistoryRunVisualEvidence,
  );
  return (
    <View style={styles.readyWorkspaceCard}>
      <View style={styles.workspaceGateHeader}>
        <View>
          <Text style={styles.workspaceTitle}>Ready workspace</Text>
          <Text style={styles.recipeEvidenceMeta}>{slotId} · no active run</Text>
        </View>
        <WorkspaceAction label="Terminal" value="live" primary onPress={onOpenTerminal} />
      </View>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceActions}
      >
        <WorkspaceAction label="State" value="ready" primary onPress={onOpenTerminal} />
        <WorkspaceAction label="Scope" value="workspace" onPress={onOpenTerminal} />
        <WorkspaceAction
          label="Live diff"
          value="git.diff"
          onPress={() =>
            router.push({
              pathname: '/workspace/slot/[slotId]/diff',
              params: { slotId, ...nav.targetRouteContext('diff') },
            })
          }
        />
        <WorkspaceAction label="Terminal" value="control" onPress={onOpenTerminal} />
        {latestHistoryEntry ? (
          <>
            <ReadyWorkspaceLatestEvidenceActions
              slotId={slotId}
              router={router}
              nav={nav}
              entry={latestHistoryEntry}
              recipeEvidence={latestHistoryRecipeEvidence}
              comparePairCount={latestComparePairCount}
              compareTarget={latestCompareTarget}
            />
            <ReadyWorkspaceLatestContextActions
              slotId={slotId}
              router={router}
              nav={nav}
              decisionKind={decisionKind}
              entry={latestHistoryEntry}
            />
          </>
        ) : null}
      </ScrollView>
      {latestHistoryEntry && latestComparePreviewPair ? (
        <View style={styles.historyComparePreview}>
          <BeforeAfterPreview
            pair={latestComparePreviewPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={(artifactPath) =>
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: latestHistoryEntry.runId,
                  ...nav.targetRouteContext('compare'),
                  recipeRun:
                    latestComparePreviewSource === 'recipe'
                      ? (latestHistoryRecipeEvidence?.recipeRunId ??
                        CURRENT_ARTIFACTS_RECIPE_RUN_PARAM)
                      : DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  filter: artifactFilterParamForWorkspaceNav('compare'),
                  artifact: artifactPath,
                },
              })
            }
            eyebrow={
              latestComparePreviewSource === 'recipe' ? 'Latest recipe evidence' : 'Latest run'
            }
            title={
              latestComparePreviewSource === 'recipe'
                ? 'Latest recipe before → after'
                : 'Latest before → after'
            }
            hint="Tap to inspect"
            imageHeight={72}
          />
        </View>
      ) : null}
    </View>
  );
}
