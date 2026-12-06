import type { Run } from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../../lib/artifact-url';
import { runWorkspacePathnameForStatus } from '../../../lib/legacy-run-route';
import { workspaceDecisionKind } from '../../../lib/workspace-decisions';
import {
  artifactFilterParamForWorkspaceNav,
  decisionWorkspaceRouteParams,
  familySectionRouteContextParams,
  recipeWorkspaceParam,
} from '../../../lib/workspace-navigation';

import type { SlotNavHelpers, SlotRouteContext, SlotRouter } from './slot-workspace-navigation';

function createActiveRunFamilyNavHandlers({
  router,
  run,
  selectedRecipeRunId,
  focusedArtifactPath,
  decisionKind,
}: {
  router: SlotRouter;
  run: Run;
  selectedRecipeRunId: string | null;
  focusedArtifactPath?: string | null;
  decisionKind?: string;
}) {
  const pushFamilySection = (section: 'evidence' | 'compare' | 'ledger', targetRunId?: string) => {
    if (!run.familyId) return;
    router.push({
      pathname: '/family/[familyId]',
      params: {
        familyId: run.familyId,
        project: run.project,
        ...familySectionRouteContextParams(section, decisionKind),
        runId: targetRunId ?? run.id,
        section,
        ...(focusedArtifactPath && (!targetRunId || targetRunId === run.id)
          ? { artifact: focusedArtifactPath }
          : {}),
      },
    });
  };
  return {
    onOpenFamily: () =>
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: run.familyId,
          project: run.project,
          ...familySectionRouteContextParams('focus', decisionKind),
          runId: run.id,
          recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
          section: 'focus',
        },
      }),
    onOpenFamilyEvidence: (targetRunId?: string) => pushFamilySection('evidence', targetRunId),
    onOpenFamilyCompare: (targetRunId?: string) => pushFamilySection('compare', targetRunId),
    onOpenFamilyLedger: (targetRunId?: string) => pushFamilySection('ledger', targetRunId),
    onOpenFamilyRetros: () => {
      if (!run.familyId) return;
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: run.familyId,
          project: run.project,
          ...familySectionRouteContextParams('retros', decisionKind),
          runId: run.id,
          section: 'retros',
          ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
        },
      });
    },
  };
}

function createActiveRunArtifactNavHandlers({
  run,
  selectedRecipeRunId,
  focusedArtifactPath,
  nav,
}: {
  run: Run;
  selectedRecipeRunId: string | null;
  focusedArtifactPath?: string | null;
  nav: SlotNavHelpers;
}) {
  return {
    onOpenArtifacts: () =>
      nav.openRunArtifacts(
        run.id,
        DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        undefined,
        focusedArtifactPath,
      ),
    onOpenGateArtifacts: (artifactPath?: string) => {
      if (artifactPath) {
        nav.openRunArtifact(
          run.id,
          artifactPath,
          DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          artifactFilterParamForWorkspaceNav('review'),
        );
        return;
      }
      nav.openRunArtifacts(
        run.id,
        DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        artifactFilterParamForWorkspaceNav('review'),
        focusedArtifactPath,
      );
    },
    onOpenArtifact: (artifactPath: string) =>
      nav.openRunArtifact(run.id, artifactPath, DECISION_EVIDENCE_RECIPE_RUN_PARAM),
    onOpenRecipeArtifacts: (
      recipeRunId: string,
      artifactPath?: string,
      filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
    ) => {
      if (artifactPath) {
        nav.openRunArtifact(run.id, artifactPath, recipeRunId, filter);
        return;
      }
      nav.openRunArtifacts(
        run.id,
        recipeRunId,
        artifactFilterParamForWorkspaceNav('recipe'),
        recipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM ? focusedArtifactPath : null,
      );
    },
    onOpenRecipe: () =>
      nav.openRunArtifacts(
        run.id,
        recipeWorkspaceParam(selectedRecipeRunId),
        artifactFilterParamForWorkspaceNav('recipe'),
        selectedRecipeRunId ? focusedArtifactPath : null,
      ),
  };
}

export function createActiveRunNavHandlers({
  router,
  slotId,
  slotCurrentRunId,
  run,
  selectedRecipeRunId,
  focusedArtifactPath,
  focusedArtifactIsDiff,
  workspaceRouteContext,
  nav,
}: {
  router: SlotRouter;
  slotId: string;
  slotCurrentRunId?: string | null;
  run: Run;
  selectedRecipeRunId: string | null;
  focusedArtifactPath?: string | null;
  focusedArtifactIsDiff: boolean;
  workspaceRouteContext: SlotRouteContext;
  nav: SlotNavHelpers;
}) {
  return {
    ...createActiveRunFamilyNavHandlers({
      router,
      run,
      selectedRecipeRunId,
      focusedArtifactPath,
      decisionKind: workspaceRouteContext.decisionKind,
    }),
    ...createActiveRunArtifactNavHandlers({
      run,
      selectedRecipeRunId,
      focusedArtifactPath,
      nav,
    }),
    onOpenRun: () =>
      router.push({
        pathname: runWorkspacePathnameForStatus(run.status),
        params: {
          runId: run.id,
          ...nav.targetRouteContext('run'),
          recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
        },
      }),
    onOpenDiff: () =>
      nav.openSlotOrRunDiff(slotId, run, focusedArtifactPath, focusedArtifactIsDiff),
    onOpenPR: () => nav.openPRForSource(run, run.prNumber),
    onOpenDecision: (decisionId: string, targetRunId?: string, decisionKind?: string) => {
      const targetDecision = run.decisions.find((decision) => decision.id === decisionId);
      const decisionRouteContext = decisionWorkspaceRouteParams(
        decisionKind ?? workspaceDecisionKind(targetDecision),
      );
      router.push({
        pathname: '/decision/[id]',
        params: {
          id: decisionId,
          ...decisionRouteContext,
          runId: targetRunId ?? run.id,
          ...(focusedArtifactPath && (!targetRunId || targetRunId === run.id)
            ? { artifact: focusedArtifactPath }
            : {}),
        },
      });
    },
    onOpenCurrentRun:
      slotCurrentRunId && slotCurrentRunId !== run.id
        ? () =>
            router.replace({
              pathname: '/workspace/slot/[slotId]/slot',
              params: {
                slotId,
                ...workspaceRouteContext,
                runId: slotCurrentRunId,
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              },
            })
        : undefined,
  };
}
