// One arm of a planned suite: its row, its name, and the axes and variant it is recorded under.
import {
  EVAL_UNJUDGED_LABEL,
  evalCandidateVariant,
  type EvalPackageAxes,
  evalReviewAxis,
  type EvalTaskProfile,
  evalTaskProfileFlow,
  type FlowType,
  type WorkerTemplateOption,
} from '@farmslot/protocol';
import { defaultModelForRunner, modelsForRunner } from '@farmslot/review-dispatch';

import {
  EVAL_CANDIDATE_RUNNERS,
  isRestorableModelId,
  runnerLabel,
} from '../../utils/runner-options.js';
import { visibleReviewDispatchCatalog } from '../../utils/runner-visible-models.js';

import type { CandidateRow, EvalReviewMode } from './eval-cockpit-url-state.js';
import type { EvalSelectedCase } from './eval-suite-helpers.js';

export interface CandidateTemplateChoice {
  path: string;
  label: string;
  description: string;
  promptName: EvalTaskProfile;
}

export const DEFAULT_CANDIDATE_ROW_COUNT = 1;

export const DEFAULT_EVAL_CANDIDATE_RUNNER = EVAL_CANDIDATE_RUNNERS[0] ?? '';

export const DEFAULT_EVAL_REVIEW_MODE: EvalReviewMode = 'none';

/** Flow whose worker templates an arm can pick. A review compares the project's review checklists. */
export const evalTemplateFlow = (taskProfile: EvalTaskProfile): FlowType =>
  taskProfile === 'review' ? 'review-pr' : evalTaskProfileFlow(taskProfile);

/** The label an arm's review is recorded under. The suite's fix rounds are set apart from it. */
export const EVAL_REVIEW_MODE_LABELS: Record<EvalReviewMode, string> = {
  none: 'From fix rounds',
  default: 'Not recorded',
  custom: 'Custom label',
};

export function candidateTemplateForTaskProfile(
  taskProfile: EvalTaskProfile,
): CandidateTemplateChoice {
  if (taskProfile === 'review')
    return {
      path: '',
      label: 'Built-in review checklist',
      description: 'The same blind review checklist for every project.',
      promptName: taskProfile,
    };
  return {
    path: '',
    label: 'Configured project default',
    description: 'Resolve the project default template when the candidate launches.',
    promptName: taskProfile,
  };
}

export function defaultRows(): CandidateRow[] {
  const rows: CandidateRow[] = [
    {
      id: 'replay-candidate',
      enabled: true,
      label: '',
      templatePath: '',
      templateHash: '',
      promptName: '',
      promptHash: '',
      harnessRef: 'current',
      baseRecipePath: '',
      baseRecipeHash: '',
      reviewMode: DEFAULT_EVAL_REVIEW_MODE,
      reviewName: '',
      reviewVersion: '',
      runner: DEFAULT_EVAL_CANDIDATE_RUNNER,
      model:
        defaultModelForRunner(DEFAULT_EVAL_CANDIDATE_RUNNER, visibleReviewDispatchCatalog()) ?? '',
      repeat: false,
      recipeLibraries: '',
      noRecipes: false,
      skillsRef: '',
    },
  ];
  return rows.slice(0, DEFAULT_CANDIDATE_ROW_COUNT);
}

/** A row id no other row has: ids key the cells and trials of an arm. */
export function unusedCandidateId(taken: ReadonlySet<string>): string {
  let number = 2;
  while (taken.has(`candidate-${number}`)) number += 1;
  return `candidate-${number}`;
}

export function textOr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function sanitizeCandidateRows(rows: unknown): CandidateRow[] {
  if (!Array.isArray(rows)) return defaultRows();
  const fallback = defaultRows()[0];
  const taken = new Set<string>();
  const sanitized = rows.flatMap((raw, index): CandidateRow[] => {
    if (!raw || typeof raw !== 'object') return [];
    const record = raw as Partial<Record<keyof CandidateRow, unknown>>;
    const saved = textOr(record.id).trim() || `candidate-${index + 1}`;
    const id = taken.has(saved) ? unusedCandidateId(taken) : saved;
    taken.add(id);
    const runnerRestored =
      typeof record.runner === 'string' &&
      EVAL_CANDIDATE_RUNNERS.includes(record.runner as (typeof EVAL_CANDIDATE_RUNNERS)[number]);
    const runner = runnerRestored ? (record.runner as string) : fallback.runner;
    // Saved visibility may not be loaded yet, so a restored model is not checked
    // against the visible list. Launch validation still rejects a wrong model.
    const model =
      runnerRestored && isRestorableModelId(record.model)
        ? record.model
        : defaultModelForRunner(runner, visibleReviewDispatchCatalog()) || fallback.model;
    const rawLabel = typeof record.label === 'string' ? record.label.trim() : '';
    const label = rawLabel === 'Replay candidate' || rawLabel === id ? '' : rawLabel;
    const reviewMode =
      record.reviewMode === 'none' ||
      record.reviewMode === 'default' ||
      record.reviewMode === 'custom'
        ? record.reviewMode
        : DEFAULT_EVAL_REVIEW_MODE;
    return [
      {
        ...fallback,
        id,
        enabled: typeof record.enabled === 'boolean' ? record.enabled : true,
        label,
        templatePath: textOr(record.templatePath, fallback.templatePath),
        templateHash: textOr(record.templateHash),
        promptName: textOr(record.promptName, fallback.promptName),
        promptHash: textOr(record.promptHash),
        harnessRef: textOr(record.harnessRef, fallback.harnessRef),
        baseRecipePath: textOr(record.baseRecipePath),
        baseRecipeHash: textOr(record.baseRecipeHash),
        reviewMode,
        reviewName: textOr(record.reviewName),
        reviewVersion: textOr(record.reviewVersion),
        runner,
        model,
        repeat: typeof record.repeat === 'boolean' ? record.repeat : false,
        recipeLibraries: textOr(record.recipeLibraries),
        noRecipes: record.noRecipes === true,
        skillsRef: textOr(record.skillsRef),
      },
    ];
  });
  return sanitized.length ? sanitized : defaultRows();
}

export function enabledCandidateRows(rows: readonly CandidateRow[]): CandidateRow[] {
  return rows.filter((row) => row.enabled);
}

export function axisRef(pathOrName: string, hashOrRef = '', nameHint = '') {
  const trimmed = pathOrName.trim();
  const hash = hashOrRef.trim();
  if (!trimmed && !hash && !nameHint) return undefined;
  return {
    ...(nameHint ? { name: nameHint } : {}),
    ...(trimmed.includes('/') ? { path: trimmed } : trimmed ? { name: trimmed } : {}),
    ...(hash ? { hash } : {}),
  };
}

export function axesForCandidateRow(
  row: CandidateRow,
  reviewMaxRetries = 0,
  review?: false,
): EvalPackageAxes {
  return {
    template: axisRef(row.templatePath, row.templateHash),
    prompt: axisRef(row.promptName, row.promptHash),
    harness: harnessAxisForCandidateRow(row),
    baseRecipe: axisRef(row.baseRecipePath, row.baseRecipeHash),
    review: reviewAxisForCandidateRow(row, reviewMaxRetries, review),
    runner: row.runner.trim() ? { name: row.runner.trim() } : undefined,
    model: row.model.trim() ? { name: row.model.trim() } : undefined,
  };
}

export function harnessAxisForCandidateRow(row: CandidateRow) {
  const ref = row.harnessRef.trim();
  if (!ref || row.noRecipes) return undefined;
  return {
    name: 'recipe-harness',
    ...(ref === 'current' ? {} : { ref }),
  };
}

export function reviewAxisForCandidateRow(row: CandidateRow, reviewMaxRetries = 0, review?: false) {
  // Whatever label the row has, an unjudged arm is never recorded as a judged one.
  if (review === false) return evalReviewAxis(0, false);
  if (row.reviewMode === 'default') return undefined;
  if (row.reviewMode === 'custom') {
    const name = row.reviewName.trim();
    const version = row.reviewVersion.trim();
    return {
      name: name || 'custom',
      ...(version ? { version } : {}),
    };
  }
  return evalReviewAxis(reviewMaxRetries);
}

export function candidateTemplateChoices(
  taskProfile: EvalTaskProfile,
  options: readonly WorkerTemplateOption[],
): CandidateTemplateChoice[] {
  const dynamic = options
    .filter((option) => option.flowType === evalTemplateFlow(taskProfile))
    .map((option) => ({
      path: `templates/worker/${option.fileName}`,
      label: option.isDefault ? `${taskProfile} default` : (option.variant ?? option.fileName),
      description: option.isDefault
        ? 'Canonical project worker template.'
        : `Project worker template version: ${option.fileName}.`,
      promptName: taskProfile,
    }));
  return [candidateTemplateForTaskProfile(taskProfile), ...dynamic];
}

/** Visible models for a runner. A selected model outside the visible set stays listed. */
export function candidateModelOptions(runner: string, selected?: string): string[] {
  const models = modelsForRunner(runner, selected, visibleReviewDispatchCatalog());
  return models.length > 0
    ? models
    : [runner ? 'default' : (defaultModelForRunner('codex', visibleReviewDispatchCatalog()) ?? '')];
}

export function applyCandidateRunner(row: CandidateRow, runner: string): CandidateRow {
  const models = candidateModelOptions(runner, runner === row.runner ? row.model : undefined);
  return {
    ...row,
    runner,
    model:
      runner === row.runner && models.includes(row.model)
        ? row.model
        : defaultModelForRunner(runner, visibleReviewDispatchCatalog()) || models[0] || row.model,
  };
}

export function candidateTemplateSummary(row: CandidateRow): string {
  const template = row.templateHash.trim() || row.templatePath.trim() || 'current project template';
  const prompt = row.promptHash.trim() || row.promptName.trim();
  return prompt ? `${template} · ${prompt}` : template;
}

export function templateName(row: CandidateRow): string {
  const pathPart = row.templatePath.trim().split('/').filter(Boolean).pop();
  return pathPart || row.promptName.trim() || 'template';
}

/** The row as one case runs it: an arm that names no prompt uses the one of the case's profile. */
export function candidateRowForProfile(
  row: CandidateRow,
  taskProfile: EvalTaskProfile,
): CandidateRow {
  // A reviewer runs no recipe, so its arm records neither libraries nor the recipe harness.
  const own = taskProfile === 'review' ? { ...row, noRecipes: true } : row;
  return own.promptName.trim() ? own : { ...own, promptName: taskProfile };
}

const PROFILE_ARM_LABELS: Record<EvalTaskProfile, string> = {
  'fix-bug': 'Bugfix replay',
  dev: 'Dev replay',
  proof: 'Proof eval',
  review: 'Review eval',
};

/** An arm's name in a plan; each cell of a mixed plan is recorded under its own profile. */
export function planCandidateLabel(
  row: CandidateRow,
  cases: readonly EvalSelectedCase[],
  choices: readonly CandidateTemplateChoice[],
): string {
  const label = candidateLabel(row, cases[0], choices);
  const [first] = cases;
  const mixed = cases.some((item) => item.taskProfile !== first.taskProfile);
  return mixed && !row.label.trim()
    ? label.replace(PROFILE_ARM_LABELS[first.taskProfile], 'Mixed profiles')
    : label;
}

export function generatedCandidateLabel(
  row: CandidateRow,
  primaryCase: EvalSelectedCase | undefined,
  choices: readonly CandidateTemplateChoice[],
): string {
  const option = choices.find((entry) => entry.path === row.templatePath);
  const profile = PROFILE_ARM_LABELS[primaryCase?.taskProfile ?? 'fix-bug'];
  const template =
    option?.promptName === primaryCase?.taskProfile
      ? ''
      : ` · ${option?.label ?? templateName(row)}`;
  const runner = row.runner ? runnerLabel(row.runner) : 'runner';
  const model = row.model || 'model';
  const libraries = candidateRecipeLibraries(row);
  const recipes = row.noRecipes ? 'No recipes' : libraries?.join(' + ');
  return [`${profile}${template}`, `${runner} / ${model}`, recipes].filter(Boolean).join(' · ');
}

/** An arm's name with the judge choice of its suite, so its trials never read as judged. */
export const withJudgeLabel = (label: string, review?: false): string =>
  review === false ? `${label} · ${EVAL_UNJUDGED_LABEL}` : label;

export function candidateLabel(
  row: CandidateRow,
  primaryCase: EvalSelectedCase | undefined,
  choices: readonly CandidateTemplateChoice[],
): string {
  return row.label.trim() || generatedCandidateLabel(row, primaryCase, choices);
}

export function candidateVariant(
  row: CandidateRow,
  primaryCase: EvalSelectedCase | undefined,
): string {
  return evalCandidateVariant({
    taskProfile: primaryCase?.taskProfile ?? 'fix-bug',
    templateName: templateName(row),
    templateHash: row.templateHash.trim(),
    runner: row.runner.trim(),
    model: row.model.trim(),
    repeat: row.repeat,
  });
}

/** Library names of an arm: undefined for the project's own set, empty for a no-recipe baseline. */
export function candidateRecipeLibraries(row: CandidateRow): string[] | undefined {
  if (row.noRecipes) return [];
  const names = [...new Set(row.recipeLibraries.split(/[\s,]+/).filter(Boolean))];
  return names.length ? names : undefined;
}
