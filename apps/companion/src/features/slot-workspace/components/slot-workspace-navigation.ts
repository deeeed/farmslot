import type { useRouter } from 'expo-router';

import type { Run } from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { runWorkspacePathnameForStatus } from '../../../lib/legacy-run-route';
import { prRepoFromWorkspaceSource } from '../../../lib/pr-links';
import { hasRunWorkspaceDiff, type SlotCompareTarget } from '../../../lib/slot-workspace';
import {
  artifactFilterParamForArtifactPath,
  artifactFilterParamForWorkspaceNav,
  familySectionRouteContextParams,
  recipeWorkspaceParam,
  shouldPreserveArtifactForRecipeContext,
  targetWorkspaceForArtifactRoute,
  targetWorkspaceRouteContextParams,
  type workspaceRouteContextParams,
} from '../../../lib/workspace-navigation';

export type SlotRouter = ReturnType<typeof useRouter>;
export type SlotRouteContext = ReturnType<typeof workspaceRouteContextParams>;

type TargetRouteContextFn = (
  targetWorkspace: Parameters<typeof targetWorkspaceRouteContextParams>[0],
) => ReturnType<typeof targetWorkspaceRouteContextParams>;

function pushRunArtifactRoute({
  router,
  targetRouteContext,
  runId,
  artifactPath,
  recipeRunId,
  filter,
}: {
  router: SlotRouter;
  targetRouteContext: TargetRouteContextFn;
  runId: string;
  artifactPath: string;
  recipeRunId?: string | null;
  filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>;
}) {
  const recipeRunParam = recipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM;
  if (diffArtifactCandidate([{ path: artifactPath }])) {
    router.push({
      pathname: '/workspace/run/[runId]/diff',
      params: {
        runId,
        ...targetRouteContext('diff'),
        path: artifactPath,
        recipeRun: recipeRunParam,
      },
    });
    return;
  }
  const targetFilter =
    filter ??
    (recipeRunParam !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
      ? artifactFilterParamForWorkspaceNav('recipe')
      : (artifactFilterParamForArtifactPath(artifactPath) ??
        artifactFilterParamForWorkspaceNav('review')));
  router.push({
    pathname: '/workspace/run/[runId]/files',
    params: {
      runId,
      ...targetRouteContext(targetWorkspaceForArtifactRoute(recipeRunParam, targetFilter)),
      recipeRun: recipeRunParam,
      artifact: artifactPath,
      ...(targetFilter ? { filter: targetFilter } : {}),
    },
  });
}

export function createSlotNavHelpers(router: SlotRouter, decisionKind?: string) {
  const targetRouteContext: TargetRouteContextFn = (targetWorkspace) =>
    targetWorkspaceRouteContextParams(targetWorkspace, decisionKind);

  const openRunArtifacts = (
    runId: string,
    recipeRunId: string | null | undefined,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
    artifactPath?: string | null,
  ) => {
    const recipeRunParam = recipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM;
    const targetFilter =
      filter ??
      (recipeRunParam === DECISION_EVIDENCE_RECIPE_RUN_PARAM
        ? artifactFilterParamForWorkspaceNav('review')
        : artifactFilterParamForWorkspaceNav('recipe'));
    router.push({
      pathname: '/workspace/run/[runId]/files',
      params: {
        runId,
        ...targetRouteContext(targetWorkspaceForArtifactRoute(recipeRunParam, targetFilter)),
        recipeRun: recipeRunParam,
        ...(targetFilter ? { filter: targetFilter } : {}),
        ...(artifactPath ? { artifact: artifactPath } : {}),
      },
    });
  };

  const openRunArtifact = (
    runId: string,
    artifactPath: string,
    recipeRunId?: string | null,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) =>
    pushRunArtifactRoute({
      router,
      targetRouteContext,
      runId,
      artifactPath,
      recipeRunId,
      filter,
    });

  const openSlotOrRunDiff = (
    slotId: string,
    run: Run,
    focusedArtifactPath?: string | null,
    focusedArtifactIsDiff?: boolean,
  ) => {
    const pathParam =
      focusedArtifactIsDiff && focusedArtifactPath ? { path: focusedArtifactPath } : {};
    if (hasRunWorkspaceDiff(run)) {
      router.push({
        pathname: '/workspace/run/[runId]/diff',
        params: {
          runId: run.id,
          ...targetRouteContext('diff'),
          ...pathParam,
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        },
      });
      return;
    }
    router.push({
      pathname: '/workspace/slot/[slotId]/diff',
      params: { slotId, ...targetRouteContext('diff'), ...pathParam },
    });
  };

  const openPRForSource = (
    source: Parameters<typeof prRepoFromWorkspaceSource>[0],
    prNumber?: number | null,
  ) => {
    if (!prNumber) return;
    const prRepo = prRepoFromWorkspaceSource(source, prNumber);
    router.push({
      pathname: '/(tabs)/prs',
      params: {
        pr: String(prNumber),
        ...targetRouteContext('pr'),
        ...(prRepo ? { repo: prRepo } : {}),
      },
    });
  };

  return {
    targetRouteContext,
    openRunArtifacts,
    openRunArtifact,
    openSlotOrRunDiff,
    openPRForSource,
  };
}

export type SlotNavHelpers = ReturnType<typeof createSlotNavHelpers>;

export function createFocusedArtifactNavHandlers({
  router,
  slotId,
  run,
  selectedRecipeRunId,
  focusedArtifactPath,
  focusedArtifactIsDiff,
  focusedCompareTarget,
  decisionKind,
  nav,
}: {
  router: SlotRouter;
  slotId: string;
  run: Run;
  selectedRecipeRunId: string | null;
  focusedArtifactPath: string;
  focusedArtifactIsDiff: boolean;
  focusedCompareTarget: SlotCompareTarget | null;
  decisionKind?: string;
  nav: SlotNavHelpers;
}) {
  return {
    onOpenRun: () =>
      router.push({
        pathname: runWorkspacePathnameForStatus(run.status),
        params: {
          runId: run.id,
          ...nav.targetRouteContext('run'),
          recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          artifact: focusedArtifactPath,
        },
      }),
    onOpenRecipe: () => {
      const recipeRunTarget = recipeWorkspaceParam(selectedRecipeRunId);
      nav.openRunArtifacts(
        run.id,
        recipeRunTarget,
        artifactFilterParamForWorkspaceNav('recipe'),
        shouldPreserveArtifactForRecipeContext(recipeRunTarget, focusedArtifactPath)
          ? focusedArtifactPath
          : null,
      );
    },
    onOpenArtifact: () =>
      nav.openRunArtifact(
        run.id,
        focusedArtifactPath,
        selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      ),
    onOpenArtifacts: () =>
      nav.openRunArtifacts(
        run.id,
        selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        artifactFilterParamForArtifactPath(focusedArtifactPath) ??
          artifactFilterParamForWorkspaceNav('review'),
      ),
    onOpenDiff: () =>
      nav.openSlotOrRunDiff(slotId, run, focusedArtifactPath, focusedArtifactIsDiff),
    onOpenCompare: () => {
      if (!focusedCompareTarget) return;
      nav.openRunArtifact(
        run.id,
        focusedCompareTarget.artifactPath,
        focusedCompareTarget.recipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        artifactFilterParamForWorkspaceNav('compare'),
      );
    },
    onOpenFamily: () => {
      if (!run.familyId) return;
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: run.familyId,
          project: run.project,
          ...familySectionRouteContextParams('focus', decisionKind),
          runId: run.id,
          recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          artifact: focusedArtifactPath,
          section: 'focus',
        },
      });
    },
    onOpenPR: () => nav.openPRForSource(run, run.prNumber),
  };
}
