import { useRouter } from 'expo-router';
import React, { useCallback, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  extractRunArtifactManifest,
  type RunFamilyGroup,
  runListEvidenceSummary,
  type RunListRow,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactHttpHeaders,
  artifactUrlForEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  groupVisualArtifactPairs,
} from '../../../lib/artifact-url';
import {
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
} from '../../../lib/workspace-decisions';
import {
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
} from '../../../lib/workspace-navigation';
import { relativeTime } from '../../workspace-shared/format';
import { DIFF_ROUTE_CONTEXT } from '../runs-list-model';
import { runCardStyles } from '../styles/run-card.styles';
import { runsFamilyStyles as styles } from '../styles/runs-family.styles';

import { RunEvidenceSignals } from './RunEvidenceSignals';

function RunQuickAction({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable style={styles.quickActionButton} onPress={onPress}>
      <Text style={styles.quickActionText}>{label}</Text>
    </Pressable>
  );
}

function RecentFamilyQuickActions({ run }: { run: RunListRow }) {
  const router = useRouter();
  // The gateway's summary names the diff file and counts the run's artifacts; a row cached
  // before slim rows computes both.
  const evidence = runListEvidenceSummary(run);
  const diffArtifactPath = evidence.diffArtifactPath ?? null;
  const canOpenDiff = Boolean(diffArtifactPath || run.slotId);
  const readyDecision = selectReadyWorkspaceDecision(run);
  const reviewGateDecision = selectReviewGateWorkspaceDecision(run);
  const retroDecision = selectRetrospectiveWorkspaceDecision(run);
  const slotId = run.slotId;

  const openDecision = useCallback(
    (decisionId: string) => {
      router.push({
        pathname: '/decision/[id]',
        params: { id: decisionId, runId: run.id },
      });
    },
    [router, run.id],
  );

  return (
    <View style={styles.quickActionRow}>
      {slotId ? (
        <>
          <RunQuickAction
            label="Slot"
            onPress={() =>
              router.push({
                pathname: '/workspace/slot/[slotId]/slot',
                params: {
                  slotId,
                  runId: run.id,
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                },
              })
            }
          />
          <RunQuickAction
            label="Terminal"
            onPress={() =>
              router.push({
                pathname: '/workspace/slot/[slotId]/terminal',
                params: {
                  slotId,
                  runId: run.id,
                  details: '1',
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                },
              })
            }
          />
        </>
      ) : null}
      <RunQuickAction
        label={evidence.artifactCount ? `Evidence ${evidence.artifactCount}` : 'Evidence files'}
        onPress={() =>
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: run.id,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('review'),
            },
          })
        }
      />
      <RunQuickAction
        label="Recipe files"
        onPress={() =>
          router.push({
            pathname: '/workspace/run/[runId]/files',
            params: {
              runId: run.id,
              recipeRun: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
              filter: artifactFilterParamForWorkspaceNav('recipe'),
            },
          })
        }
      />
      {canOpenDiff ? (
        <RunQuickAction
          label="Diff view"
          onPress={() =>
            router.push({
              pathname: '/workspace/run/[runId]/diff',
              params: {
                runId: run.id,
                ...DIFF_ROUTE_CONTEXT,
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                ...(diffArtifactPath ? { path: diffArtifactPath } : {}),
              },
            })
          }
        />
      ) : null}
      {readyDecision ? (
        <RunQuickAction label="Ready" onPress={() => openDecision(readyDecision.id)} />
      ) : null}
      {reviewGateDecision ? (
        <RunQuickAction label="Review" onPress={() => openDecision(reviewGateDecision.id)} />
      ) : null}
      {retroDecision ? (
        <RunQuickAction label="Retro" onPress={() => openDecision(retroDecision.id)} />
      ) : null}
    </View>
  );
}

export interface RecentFamilyShortcutProps {
  group: RunFamilyGroup;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
}

export const RecentFamilyShortcut = React.memo(function RecentFamilyShortcut({
  group,
  gatewayUrl,
  artifactAuthHeaders,
}: RecentFamilyShortcutProps) {
  const router = useRouter();
  const run = group.representativeRun;
  const visualPairSummary = useMemo(
    () =>
      groupVisualArtifactPairs(extractRunArtifactManifest(run), (artifact) =>
        artifactUrlForEntry(gatewayUrl, run.id, artifact),
      ),
    [gatewayUrl, run],
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;

  const handleOpenFamily = useCallback(() => {
    router.push({
      pathname: '/family/[familyId]',
      params: {
        familyId: group.familyId,
        project: run.project,
        runId: run.id,
        ...familySectionRouteContextParams('focus'),
        section: 'focus',
      },
    });
  }, [group.familyId, router, run.id, run.project]);

  const handleOpenArtifact = useCallback(
    (artifactPath: string) => {
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: run.id,
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          filter: artifactFilterParamForWorkspaceNav('compare'),
          artifact: artifactPath,
        },
      });
    },
    [router, run.id],
  );

  return (
    <View style={styles.recentFamilyCard}>
      <View style={styles.recentFamilyHeader}>
        <View style={styles.recentFamilyTitleBlock}>
          <Text style={styles.familyEyebrow}>
            {group.runs.length} run{group.runs.length === 1 ? '' : 's'} ·{' '}
            {relativeTime(group.latestCreatedAt)}
          </Text>
          <Text style={styles.recentFamilyTitle} numberOfLines={2}>
            {group.familyRootTicketOrPr}
          </Text>
        </View>
        <Pressable style={styles.familyOpenButton} onPress={handleOpenFamily}>
          <Text style={styles.familyOpenText}>Family</Text>
        </Pressable>
      </View>
      {group.familySummary ? (
        <Text style={styles.familySummary} numberOfLines={2}>
          {group.familySummary}
        </Text>
      ) : null}
      {primaryVisualPair ? (
        <View style={runCardStyles.runComparePreview}>
          <BeforeAfterPreview
            pair={primaryVisualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={handleOpenArtifact}
            eyebrow="Recent evidence"
            title="Before → after"
            hint={`${visualPairSummary.pairs.length} pair${
              visualPairSummary.pairs.length === 1 ? '' : 's'
            }`}
            imageHeight={54}
          />
        </View>
      ) : null}
      <RunEvidenceSignals run={run} compact />
      <RecentFamilyQuickActions run={run} />
    </View>
  );
});
