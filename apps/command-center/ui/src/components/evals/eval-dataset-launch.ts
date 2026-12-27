// Stored cases as basket cases, and what still blocks a launch.
import {
  evalCaseBaseSha,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  evalDatasetLaunchCase,
  evalLaunchCaseProblem,
} from '@farmslot/protocol';

import type { CandidateRow } from './eval-cockpit-url-state.js';
import { canonicalSourceIdentity, type EvalSelectedCase } from './eval-suite-helpers.js';

export function selectedCaseFromDataset(
  entry: EvalDatasetCase,
  datasetId: string,
): EvalSelectedCase | null {
  const launch = evalDatasetLaunchCase(entry);
  if (!launch) return null;
  return {
    selectionId: entry.caseId,
    datasetItemId: entry.caseId,
    datasetId,
    sourceKey: canonicalSourceIdentity(launch.source),
    kind: launch.source.kind,
    source: launch.source,
    project: launch.project,
    label: launch.label,
    taskProfile: launch.taskProfile,
    objective: launch.objective,
    objectiveHash: entry.objectiveHash,
    baseSha: evalCaseBaseSha(entry.source) ?? undefined,
    proof: launch.proof,
    statusLabel: 'stored',
    sourceStatusLabel: 'stored case',
    suitabilityLabel: 'stored case',
    warnings: [],
  };
}

export function launchableDatasetCases(data: EvalDatasetGetResult): EvalSelectedCase[] {
  return data.cases.flatMap(
    (entry) => selectedCaseFromDataset(entry, data.dataset.datasetId) ?? [],
  );
}

/** The dataset's cases a plan takes; null takes all of them. */
export function datasetSelectedCases(
  data: EvalDatasetGetResult,
  pick: readonly string[] | null,
): EvalSelectedCase[] {
  return launchableDatasetCases(data).filter((item) => !pick || pick.includes(item.datasetItemId));
}

/** The pick a selection stands for; null when it has every case. */
export function pickedDatasetCases(
  data: EvalDatasetGetResult,
  selected: readonly EvalSelectedCase[],
): string[] | null {
  const { datasetId } = data.dataset;
  const picked = selected.flatMap((item) =>
    item.datasetId === datasetId ? [item.datasetItemId] : [],
  );
  return picked.length === launchableDatasetCases(data).length ? null : picked;
}

/** What makes an arm its own candidate: everything but its row and its name. */
function armIdentity({ id: _id, label: _label, enabled: _enabled, ...axes }: CandidateRow): string {
  return JSON.stringify(axes);
}

export function evalLaunchProblems(
  cases: readonly EvalSelectedCase[],
  arms: readonly CandidateRow[],
): string[] {
  return [
    ...(cases.length ? [] : ['Choose a dataset or add at least one case.']),
    ...(arms.length ? [] : ['Enable at least one arm.']),
    ...(new Set(arms.map(armIdentity)).size === arms.length
      ? []
      : ['Two arms are identical. Change a runner, model, library, skills ref or template.']),
    ...cases.flatMap((item) => evalLaunchCaseProblem(item) ?? []),
  ];
}
