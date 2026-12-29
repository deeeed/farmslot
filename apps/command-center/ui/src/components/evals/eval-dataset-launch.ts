// Stored cases as basket cases, and what still blocks a launch.
import {
  evalCaseBaseSha,
  evalCaseReviewRetries,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  evalLaunchCaseProblem,
  type EvalLaunchProof,
  evalNoRecipesProblem,
  evalRecipeLibrariesProblem,
  evalReviewRangeOf,
  type EvalTaskProfile,
} from '@farmslot/protocol';

import {
  axesForCandidateRow,
  candidateRecipeLibraries,
  candidateRowForProfile,
} from './eval-candidate-model.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';
import type { EvalStoredDataset } from './eval-live-trials.js';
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
    ...evalReviewRangeOf(launch),
    statusLabel: 'stored',
    sourceStatusLabel: 'stored case',
    suitabilityLabel: 'stored case',
    warnings: [],
  };
}

export function launchableDatasetCases(data: EvalStoredDataset): EvalSelectedCase[] {
  return data.cases.flatMap(
    (entry) => selectedCaseFromDataset(entry, data.dataset.datasetId) ?? [],
  );
}

/** The dataset's cases a plan takes; null takes all of them. */
export function datasetSelectedCases(
  data: EvalStoredDataset,
  pick: readonly string[] | null,
): EvalSelectedCase[] {
  return launchableDatasetCases(data).filter((item) => !pick || pick.includes(item.datasetItemId));
}

/** The pick a selection stands for; null when it has every case. */
export function pickedDatasetCases(
  data: EvalStoredDataset,
  selected: readonly EvalSelectedCase[],
): string[] | null {
  const { datasetId } = data.dataset;
  const picked = selected.flatMap((item) =>
    item.datasetId === datasetId ? [item.datasetItemId] : [],
  );
  return picked.length === launchableDatasetCases(data).length ? null : picked;
}

interface StoredQaInputs {
  dataset: Pick<EvalStoredDataset['dataset'], 'datasetId'>;
  cases: readonly {
    caseId: string;
    proof?: { qa: { inputs: NonNullable<EvalLaunchProof['qaInputs']> } };
  }[];
}

/** QA inputs of edited copies, read back from the stored cases they came from. */
export function withStoredQaInputs(
  own: readonly EvalSelectedCase[],
  data: StoredQaInputs,
): EvalSelectedCase[] {
  return own.map((item) => {
    const { qaInputsFrom: from, proof } = item;
    if (!from || !proof || proof.qaInputs || from.datasetId !== data.dataset.datasetId) return item;
    const qaInputs = data.cases.find((entry) => entry.caseId === from.caseId)?.proof?.qa.inputs;
    return qaInputs ? { ...item, proof: { ...proof, qaInputs } } : item;
  });
}

/** What makes an arm its own candidate: what it runs, not its row, its name or its spelling. */
export function armIdentity(
  row: CandidateRow,
  taskProfile: EvalTaskProfile,
  reviewMaxRetries: number,
  review?: false,
): string {
  const own = candidateRowForProfile(row, taskProfile);
  return JSON.stringify([
    axesForCandidateRow(own, evalCaseReviewRetries(taskProfile, reviewMaxRetries), review),
    candidateRecipeLibraries(own)?.sort() ?? null,
    own.skillsRef.trim(),
  ]);
}

/** Whether some case would run one arm twice. Repeats do so on purpose, so they are left out. */
function hasIdenticalArms(
  cases: readonly EvalSelectedCase[],
  arms: readonly CandidateRow[],
  reviewMaxRetries: number,
  review?: false,
): boolean {
  const once = arms.filter((row) => !row.repeat);
  const profiles = new Set(cases.map((item) => item.taskProfile));
  return [...profiles].some(
    (profile) =>
      new Set(once.map((row) => armIdentity(row, profile, reviewMaxRetries, review))).size !==
      once.length,
  );
}

function missingQaInputs(item: EvalSelectedCase): string[] {
  return item.taskProfile === 'proof' && item.qaInputsFrom && !item.proof?.qaInputs
    ? [`Choose the dataset ${item.label} was copied from, so its QA inputs can be read.`]
    : [];
}

/** What a review arm names that no reviewer would read. */
function reviewArmProblems(arms: readonly CandidateRow[]): string[] {
  const named = arms.some(
    (row) => row.promptHash.trim() || !['', 'review'].includes(row.promptName.trim()),
  );
  const unknown = arms.some(({ templatePath }) => !/^$|\.md$/.test(templatePath.trim()));
  return [
    ...(named
      ? ['A review case takes its instructions from a checklist. Compare prompts as templates.']
      : []),
    ...(unknown ? ['A review checklist is a worker template file ending in .md.'] : []),
  ];
}

export function evalLaunchProblems(
  cases: readonly EvalSelectedCase[],
  arms: readonly CandidateRow[],
  reviewMaxRetries: number,
  review?: false,
): string[] {
  return [
    ...(cases.length ? [] : ['Choose a dataset or add at least one case.']),
    ...(arms.length ? [] : ['Enable at least one arm.']),
    ...(arms.some((row) => row.noRecipes) ? [evalNoRecipesProblem(cases) ?? []].flat() : []),
    ...arms.flatMap((row) => {
      const problem = evalRecipeLibrariesProblem(cases, candidateRecipeLibraries(row));
      return problem ? [problem] : [];
    }),
    ...(cases.some((item) => item.taskProfile === 'review') ? reviewArmProblems(arms) : []),
    ...(hasIdenticalArms(cases, arms, reviewMaxRetries, review)
      ? ['Two arms are identical. Change a runner, model, library, skills ref or template.']
      : []),
    ...cases.flatMap((item) => [evalLaunchCaseProblem(item) ?? [], missingQaInputs(item)].flat()),
  ];
}
