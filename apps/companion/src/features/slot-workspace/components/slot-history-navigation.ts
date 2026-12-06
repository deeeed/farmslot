import type { SlotRunHistoryEntry } from '@farmslot/protocol';

import {
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../../../lib/artifact-url';
import { runWorkspacePathnameForStatus } from '../../../lib/legacy-run-route';
import { slotHistoryRecipeWorkspaceParams } from '../../../lib/slot-workspace';
import {
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
} from '../../../lib/workspace-navigation';
import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
  SlotHistoryWorkspaceEntry,
} from '../slot-workspace-model';

import type { SlotNavHelpers, SlotRouter } from './slot-workspace-navigation';

function createHistoryRunEvidenceNavHandlers({
  router,
  entry,
  recipeEvidence,
  runVisualEvidence,
  nav,
}: {
  router: SlotRouter;
  entry: SlotRunHistoryEntry;
  recipeEvidence?: HistoryRecipeEvidenceSummary;
  runVisualEvidence?: HistoryRunVisualEvidenceSummary;
  nav: SlotNavHelpers;
}) {
  const compareUsesRecipe =
    (runVisualEvidence?.pairCount ?? entry.visualPairCount) === 0 &&
    (recipeEvidence?.pairCount ?? 0) > 0;
  return {
    onOpenArtifacts: () =>
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: entry.runId,
          ...nav.targetRouteContext('artifacts'),
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          filter: artifactFilterParamForWorkspaceNav('review'),
        },
      }),
    onOpenCompare: () =>
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: entry.runId,
          ...nav.targetRouteContext('compare'),
          recipeRun: compareUsesRecipe
            ? (recipeEvidence?.recipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM)
            : DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          filter: artifactFilterParamForWorkspaceNav('compare'),
          ...(compareUsesRecipe && recipeEvidence?.artifactPath
            ? { artifact: recipeEvidence.artifactPath }
            : {}),
        },
      }),
    onOpenCompareArtifact: (artifactPath: string, source: 'run' | 'recipe') =>
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: entry.runId,
          ...nav.targetRouteContext('compare'),
          recipeRun:
            source === 'recipe'
              ? (recipeEvidence?.recipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM)
              : DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          filter: artifactFilterParamForWorkspaceNav('compare'),
          artifact: artifactPath,
        },
      }),
    onOpenRecipe: () => {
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
    },
  };
}

export function createHistoryRunNavHandlers({
  router,
  slotId,
  entry,
  recipeEvidence,
  runVisualEvidence,
  decisionKind,
  nav,
}: {
  router: SlotRouter;
  slotId: string;
  entry: SlotRunHistoryEntry;
  recipeEvidence?: HistoryRecipeEvidenceSummary;
  runVisualEvidence?: HistoryRunVisualEvidenceSummary;
  decisionKind?: string;
  nav: SlotNavHelpers;
}) {
  const historyEntry: SlotHistoryWorkspaceEntry = entry;
  return {
    ...createHistoryRunEvidenceNavHandlers({
      router,
      entry,
      recipeEvidence,
      runVisualEvidence,
      nav,
    }),
    onFocusRun: () =>
      router.setParams({
        id: slotId,
        runId: entry.runId,
        recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      }),
    onOpenRun: () =>
      router.push({
        pathname: runWorkspacePathnameForStatus(entry.status),
        params: {
          runId: entry.runId,
          ...nav.targetRouteContext('run'),
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        },
      }),
    onOpenDiff: () =>
      router.push({
        pathname: '/workspace/run/[runId]/diff',
        params: {
          runId: entry.runId,
          ...nav.targetRouteContext('diff'),
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        },
      }),
    onOpenFamily: () =>
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: entry.familyId,
          project: entry.project,
          ...familySectionRouteContextParams('focus', decisionKind),
          runId: entry.runId,
          section: 'focus',
        },
      }),
    onOpenFamilyRetros: () =>
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: entry.familyId,
          project: entry.project,
          ...familySectionRouteContextParams('retros', decisionKind),
          runId: entry.runId,
          section: 'retros',
        },
      }),
    onOpenTerminal: () =>
      router.push({
        pathname: '/workspace/slot/[slotId]/terminal',
        params: {
          slotId,
          ...nav.targetRouteContext('terminal'),
          runId: entry.runId,
          details: '1',
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        },
      }),
    onOpenPR: () => nav.openPRForSource(historyEntry, historyEntry.prNumber),
  };
}
