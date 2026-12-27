// Cases an operator puts in a plan's basket, and the edits made to them there.
import { evalCaseBaseSha, evalReviewRangeOf } from '@farmslot/protocol';

import {
  datasetItemIdFor,
  type EvalCaseCatalogItem,
  type EvalCasePatch,
  type EvalSelectedCase,
  normalizedText,
  objectiveHashFor,
} from './eval-suite-helpers.js';

export function selectedCaseFromCatalog(
  item: EvalCaseCatalogItem,
  overrides: EvalCasePatch = {},
): EvalSelectedCase {
  const label = normalizedText(overrides.label) || item.label;
  const objective = normalizedText(overrides.objective ?? item.objective);
  const taskProfile = overrides.taskProfile ?? item.taskProfile;
  const range = { baseCommit: overrides.baseCommit, headCommit: overrides.headCommit };
  const datasetItemId = datasetItemIdFor({
    project: item.project,
    source: item.source,
    taskProfile,
    objective,
    ...range,
  });
  return {
    selectionId: datasetItemId,
    datasetItemId,
    sourceKey: item.sourceKey,
    kind: item.kind,
    source: item.source,
    project: item.project,
    label,
    taskProfile,
    objective,
    objectiveHash: objectiveHashFor(objective),
    statusLabel: item.statusLabel,
    sourceStatusLabel: item.sourceStatusLabel,
    runStatusLabel: item.runStatusLabel,
    suitabilityLabel: item.suitabilityLabel,
    warnings: item.warnings,
    runId: item.runId,
    familyId: item.familyId,
    packagePath: item.packagePath,
    baseSha: evalCaseBaseSha(item.source) ?? undefined,
    ...evalReviewRangeOf({ taskProfile, ...range }),
    ...(taskProfile === 'proof' && overrides.proof ? { proof: overrides.proof } : {}),
  };
}

export function updateSelectedCase(item: EvalSelectedCase, patch: EvalCasePatch): EvalSelectedCase {
  const objective = normalizedText(patch.objective ?? item.objective);
  const taskProfile = patch.taskProfile ?? item.taskProfile;
  const label = normalizedText(patch.label) || item.label;
  const range = {
    baseCommit: patch.baseCommit ?? item.baseCommit,
    headCommit: patch.headCommit ?? item.headCommit,
  };
  const datasetItemId = datasetItemIdFor({
    project: item.project,
    source: item.source,
    taskProfile,
    objective,
    ...range,
  });
  return {
    ...item,
    selectionId: datasetItemId,
    datasetItemId,
    datasetId: undefined,
    ...(item.datasetId && item.proof?.qaInputs
      ? { qaInputsFrom: { datasetId: item.datasetId, caseId: item.datasetItemId } }
      : {}),
    label,
    objective,
    objectiveHash: objectiveHashFor(objective),
    taskProfile,
    proof: patch.proof ?? item.proof,
    ...range,
  };
}

export function addCasesToBasket(
  existing: readonly EvalSelectedCase[],
  additions: readonly EvalSelectedCase[],
): EvalSelectedCase[] {
  const byId = new Map(existing.map((item) => [item.datasetItemId, item]));
  for (const addition of additions)
    if (!byId.has(addition.datasetItemId)) byId.set(addition.datasetItemId, addition);
  return [...byId.values()];
}
