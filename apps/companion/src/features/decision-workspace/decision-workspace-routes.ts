import {
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import { diffArtifactCandidate } from '../../lib/diff';
import {
  artifactFilterParamForArtifactPath,
  artifactFilterParamForWorkspaceNav,
  decisionWorkspaceRouteParams,
  familySectionRouteContextParams,
  recipeWorkspaceParam,
  shouldPreserveArtifactForRecipeContext,
  targetWorkspaceRouteContextParams,
} from '../../lib/workspace-navigation';

import { type DecisionRouteContext } from './decision-workspace-model';

type ArtifactFilterParam = ReturnType<typeof artifactFilterParamForWorkspaceNav>;

export function buildDecisionFocusedFileHref({
  runId,
  decisionRouteContext,
  workspaceRecipeRunId,
  artifactPath,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  workspaceRecipeRunId: string | null;
  artifactPath: string;
}) {
  const artifactFilter = artifactFilterParamForArtifactPath(artifactPath);
  const artifactRecipeRun =
    artifactFilter === 'recipes'
      ? recipeWorkspaceParam(workspaceRecipeRunId)
      : (workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM);
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: artifactRecipeRun,
      filter: artifactFilter ?? artifactFilterParamForWorkspaceNav('review'),
      artifact: artifactPath,
    },
  };
}

export function buildDecisionEvidenceFilesHref({
  runId,
  decisionRouteContext,
  artifactPath,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  artifactPath?: string | null;
}) {
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      filter: artifactFilterParamForWorkspaceNav('review'),
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}

export function buildDecisionCompareFilesHref({
  runId,
  decisionRouteContext,
  recipeRunId,
  artifactPath,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  recipeRunId: string;
  artifactPath?: string | null;
}) {
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: recipeRunId,
      filter: artifactFilterParamForWorkspaceNav('compare'),
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}

export function buildDecisionRecipeFilesHref({
  runId,
  decisionRouteContext,
  workspaceRecipeRunId,
  artifactPath,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  workspaceRecipeRunId: string | null;
  artifactPath?: string | null;
}) {
  const recipeTarget = recipeWorkspaceParam(workspaceRecipeRunId);
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: recipeTarget,
      filter: artifactFilterParamForWorkspaceNav('recipe'),
      ...(shouldPreserveArtifactForRecipeContext(recipeTarget, artifactPath) && artifactPath
        ? { artifact: artifactPath }
        : {}),
    },
  };
}

export function buildDecisionRecipeArtifactHref({
  runId,
  decisionRouteContext,
  diffRouteContext,
  artifactPath,
  recipeRunId,
  filter = artifactFilterParamForWorkspaceNav('recipe'),
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  diffRouteContext: ReturnType<typeof targetWorkspaceRouteContextParams>;
  artifactPath: string;
  recipeRunId: string;
  filter?: ArtifactFilterParam;
}) {
  if (diffArtifactCandidate([{ path: artifactPath }])) {
    return {
      pathname: '/workspace/run/[runId]/diff' as const,
      params: {
        runId,
        ...diffRouteContext,
        recipeRun: recipeRunId,
        path: artifactPath,
      },
    };
  }
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: recipeRunId,
      filter,
      artifact: artifactPath,
    },
  };
}

export function buildDecisionCurrentRecipeFilesHref({
  runId,
  decisionRouteContext,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
}) {
  return {
    pathname: '/workspace/run/[runId]/files' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
      filter: artifactFilterParamForWorkspaceNav('recipe'),
    },
  };
}

export function buildDecisionRunEvidenceHref({
  runId,
  decisionRouteContext,
  workspaceRecipeRunId,
  artifactPath,
}: {
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  workspaceRecipeRunId: string | null;
  artifactPath?: string | null;
}) {
  return {
    pathname: '/workspace/run/[runId]/evidence' as const,
    params: {
      runId,
      ...decisionRouteContext,
      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}

export function buildDecisionSlotWorkspaceHref({
  slotId,
  runId,
  decisionRouteContext,
  workspaceRecipeRunId,
  artifactPath,
}: {
  slotId: string;
  runId: string;
  decisionRouteContext: DecisionRouteContext;
  workspaceRecipeRunId: string | null;
  artifactPath?: string | null;
}) {
  return {
    pathname: '/workspace/slot/[slotId]/slot' as const,
    params: {
      slotId,
      ...decisionRouteContext,
      runId,
      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}

export function buildDecisionTerminalHref({
  slotId,
  runId,
  decisionRouteContext,
  recipeRunId,
  artifactPath,
}: {
  slotId: string;
  runId?: string | null;
  decisionRouteContext: DecisionRouteContext;
  recipeRunId?: string | null;
  artifactPath?: string | null;
}) {
  return {
    pathname: '/workspace/slot/[slotId]/terminal' as const,
    params: {
      slotId,
      ...decisionRouteContext,
      details: '1',
      ...(runId ? { runId } : {}),
      ...(recipeRunId ? { recipeRun: recipeRunId } : {}),
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}

export function buildDecisionFamilyHref({
  familyId,
  runId,
  project,
  kind,
  decisionRouteContext,
  workspaceRecipeRunId,
  artifactPath,
}: {
  familyId: string;
  runId: string;
  project?: string | null;
  kind: DecisionPresentation['kind'];
  decisionRouteContext: DecisionRouteContext;
  workspaceRecipeRunId: string | null;
  artifactPath?: string | null;
}) {
  const section = kind === 'retrospective' ? ('retros' as const) : ('focus' as const);
  return {
    pathname: '/family/[familyId]' as const,
    params: {
      familyId,
      ...(project ? { project } : {}),
      ...familySectionRouteContextParams(section, decisionRouteContext.decisionKind),
      runId,
      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      ...(artifactPath ? { artifact: artifactPath } : {}),
      section,
    },
  };
}

export function buildDecisionPRHref({
  prNumber,
  repo,
  decisionRouteContext,
}: {
  prNumber: number;
  repo?: string | null;
  decisionRouteContext: DecisionRouteContext;
}) {
  return {
    pathname: '/(tabs)/prs' as const,
    params: {
      pr: String(prNumber),
      ...decisionRouteContext,
      ...(repo ? { repo } : {}),
    },
  };
}

export function buildDecisionSiblingHref({
  decisionId,
  readyDecisionId,
  retroDecisionId,
  runId,
  workspaceRecipeRunId,
  artifactPath,
}: {
  decisionId: string;
  readyDecisionId: string | null;
  retroDecisionId: string | null;
  runId: string;
  workspaceRecipeRunId: string;
  artifactPath?: string | null;
}) {
  const siblingKind =
    decisionId === readyDecisionId
      ? 'ready'
      : decisionId === retroDecisionId
        ? 'retrospective'
        : 'review';
  return {
    pathname: '/decision/[id]' as const,
    params: {
      id: decisionId,
      ...decisionWorkspaceRouteParams(siblingKind),
      runId,
      recipeRun: workspaceRecipeRunId,
      ...(artifactPath ? { artifact: artifactPath } : {}),
    },
  };
}
