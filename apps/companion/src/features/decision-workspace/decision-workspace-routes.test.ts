import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import {
  artifactFilterParamForWorkspaceNav,
  decisionWorkspaceRouteParams,
  targetWorkspaceRouteContextParams,
} from '../../lib/workspace-navigation';

import {
  buildDecisionCompareFilesHref,
  buildDecisionCurrentRecipeFilesHref,
  buildDecisionEvidenceFilesHref,
  buildDecisionFamilyHref,
  buildDecisionFocusedFileHref,
  buildDecisionPRHref,
  buildDecisionRecipeArtifactHref,
  buildDecisionRecipeFilesHref,
  buildDecisionRunEvidenceHref,
  buildDecisionSiblingHref,
  buildDecisionSlotWorkspaceHref,
  buildDecisionTerminalHref,
} from './decision-workspace-routes';

const readyRouteContext = decisionWorkspaceRouteParams('ready');
const diffRouteContext = targetWorkspaceRouteContextParams('diff', readyRouteContext.decisionKind);

test('buildDecisionFocusedFileHref chooses recipe scope for recipe artifacts and workspace scope otherwise', () => {
  const recipeHref = buildDecisionFocusedFileHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    artifactPath: 'recipes/login/step-1.png',
  });
  assert.equal(recipeHref.pathname, '/workspace/run/[runId]/files');
  assert.equal(recipeHref.params.artifact, 'recipes/login/step-1.png');

  const regularHref = buildDecisionFocusedFileHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: null,
    artifactPath: 'reports/summary.md',
  });
  assert.equal(regularHref.params.recipeRun, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
  assert.equal(regularHref.params.artifact, 'reports/summary.md');
});

test('buildDecisionEvidenceFilesHref and buildDecisionCompareFilesHref include optional artifact path', () => {
  const evidence = buildDecisionEvidenceFilesHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    artifactPath: 'shot.png',
  });
  assert.equal(evidence.pathname, '/workspace/run/[runId]/files');
  assert.equal(evidence.params.filter, artifactFilterParamForWorkspaceNav('review'));
  assert.equal(evidence.params.artifact, 'shot.png');

  const compare = buildDecisionCompareFilesHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    recipeRunId: 'rr-7',
    artifactPath: 'after.png',
  });
  assert.equal(compare.params.recipeRun, 'rr-7');
  assert.equal(compare.params.filter, artifactFilterParamForWorkspaceNav('compare'));
  assert.equal(compare.params.artifact, 'after.png');
});

test('buildDecisionRecipeArtifactHref routes diffs to diff screen and other artifacts to files screen', () => {
  const diffHref = buildDecisionRecipeArtifactHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    diffRouteContext,
    artifactPath: 'changes.diff',
    recipeRunId: 'rr-3',
  });
  assert.equal(diffHref.pathname, '/workspace/run/[runId]/diff');
  assert.equal(diffHref.params.path, 'changes.diff');
  assert.equal(diffHref.params.recipeRun, 'rr-3');

  const fileHref = buildDecisionRecipeArtifactHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    diffRouteContext,
    artifactPath: 'screenshot.png',
    recipeRunId: 'rr-3',
  });
  assert.equal(fileHref.pathname, '/workspace/run/[runId]/files');
  assert.equal(fileHref.params.artifact, 'screenshot.png');
  assert.equal(fileHref.params.filter, artifactFilterParamForWorkspaceNav('recipe'));
});

test('buildDecisionCurrentRecipeFilesHref and buildDecisionRecipeFilesHref preserve recipe filter', () => {
  const currentRecipe = buildDecisionCurrentRecipeFilesHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
  });
  assert.equal(currentRecipe.params.recipeRun, CURRENT_ARTIFACTS_RECIPE_RUN_PARAM);
  assert.equal(currentRecipe.params.filter, artifactFilterParamForWorkspaceNav('recipe'));

  const scopedRecipe = buildDecisionRecipeFilesHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: 'rr-9',
    artifactPath: 'recipes/a.png',
  });
  assert.equal(scopedRecipe.params.recipeRun, 'rr-9');
  assert.equal(scopedRecipe.params.filter, artifactFilterParamForWorkspaceNav('recipe'));
});

test('workspace navigation builders populate run, slot, terminal, family, PR, and sibling decision routes', () => {
  const runHref = buildDecisionRunEvidenceHref({
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: null,
    artifactPath: 'report.md',
  });
  assert.equal(runHref.pathname, '/workspace/run/[runId]/evidence');
  assert.equal(runHref.params.recipeRun, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
  assert.equal(runHref.params.artifact, 'report.md');

  const slotHref = buildDecisionSlotWorkspaceHref({
    slotId: 'slot-1',
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: 'rr-2',
    artifactPath: null,
  });
  assert.equal(slotHref.pathname, '/workspace/slot/[slotId]/slot');
  assert.equal(slotHref.params.slotId, 'slot-1');
  assert.equal(slotHref.params.recipeRun, 'rr-2');

  const terminalHref = buildDecisionTerminalHref({
    slotId: 'slot-1',
    runId: 'run-1',
    decisionRouteContext: readyRouteContext,
    recipeRunId: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    artifactPath: 'diff.patch',
  });
  assert.equal(terminalHref.pathname, '/workspace/slot/[slotId]/terminal');
  assert.equal(terminalHref.params.details, '1');
  assert.equal(terminalHref.params.artifact, 'diff.patch');

  const familyHref = buildDecisionFamilyHref({
    familyId: 'fam-1',
    runId: 'run-1',
    project: 'farmslot',
    kind: 'retrospective',
    decisionRouteContext: readyRouteContext,
    workspaceRecipeRunId: null,
    artifactPath: 'retro.md',
  });
  assert.equal(familyHref.pathname, '/family/[familyId]');
  assert.equal(familyHref.params.section, 'retros');
  assert.equal(familyHref.params.project, 'farmslot');

  const prHref = buildDecisionPRHref({
    prNumber: 99,
    repo: 'deeeed/farmslot',
    decisionRouteContext: readyRouteContext,
  });
  assert.equal(prHref.pathname, '/(tabs)/prs');
  assert.equal(prHref.params.pr, '99');
  assert.equal(prHref.params.repo, 'deeeed/farmslot');

  const siblingHref = buildDecisionSiblingHref({
    decisionId: 'dec-retro',
    readyDecisionId: 'dec-ready',
    retroDecisionId: 'dec-retro',
    runId: 'run-1',
    workspaceRecipeRunId: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
    artifactPath: 'note.md',
  });
  assert.equal(siblingHref.pathname, '/decision/[id]');
  assert.equal(siblingHref.params.id, 'dec-retro');
  assert.equal(siblingHref.params.decisionKind, 'retrospective');
});
