import type {
  EvalExperimentCreateResult,
  EvalExperimentSource,
  EvalPackageAxes,
  EvalTaskProfile,
  EvalTrialStartResult,
  FlowType,
  QaInput,
  QueueItem,
  ResultPackageManifest,
  ResultPackageProjection,
  RunListRow,
  WorkerTemplateOption,
} from '@farmslot/protocol';
import {
  evalTaskProfileFlow,
  isTerminalRunStatus,
  resolveEvalHarnessIdentity,
} from '@farmslot/protocol';
import { defaultModelForRunner, modelsForRunner } from '@farmslot/review-dispatch';

import {
  EVAL_CANDIDATE_RUNNERS,
  isRestorableModelId,
  runnerLabel,
} from '../../utils/runner-options.js';
import { visibleReviewDispatchCatalog } from '../../utils/runner-visible-models.js';

import type { CandidateRow, EvalReviewMode } from './eval-cockpit-url-state.js';
import {
  datasetIdFor,
  type EvalSelectedCase,
  generatedCandidateVariant,
  stableIdHash,
} from './eval-suite-helpers.js';
import type { EvalLaunchCell } from './eval-suite-launch-model.js';

export type PackageRow = ResultPackageProjection & { rowOrigin: 'manifest' | 'result' };

export interface CandidateTemplateChoice {
  path: string;
  label: string;
  description: string;
  promptName: EvalTaskProfile;
}

export const DEFAULT_CANDIDATE_ROW_COUNT = 1;
export const FAILED_RUN_STATUSES = new Set(['failed', 'cancelled']);
export const DEFAULT_EVAL_CANDIDATE_RUNNER = EVAL_CANDIDATE_RUNNERS[0] ?? '';
export const DEFAULT_EVAL_REVIEW_MODE: EvalReviewMode = 'none';
export const EVAL_REVIEW_MODE_OPTIONS: ReadonlyArray<{
  mode: EvalReviewMode;
  label: string;
  description: string;
}> = [
  {
    mode: 'none',
    label: 'First pass only',
    description: 'Skip the post-fix review loop; useful for replay and harness checks.',
  },
  {
    mode: 'default',
    label: 'Default review loop',
    description: 'Run the normal Farmslot review behavior after the worker pass.',
  },
  {
    mode: 'custom',
    label: 'Custom review axis',
    description: 'Tag this candidate for a named review strategy or external loop.',
  },
];
export function activeEvalRunCount(runs: readonly RunListRow[], capGroupId: string): number {
  return runs.filter(
    (run) =>
      run.engineState?.evalExperiment?.capGroupId === capGroupId &&
      !isTerminalRunStatus(run.status),
  ).length;
}

export function queuedEvalItemsForCapGroup(
  queueItems: readonly QueueItem[],
  capGroupId: string,
): QueueItem[] {
  return queueItems.filter((item) => item.evalCell?.capGroupId === capGroupId);
}

export function manualEvalProjectValue(params: {
  manualProject: string;
  currentProject: string;
  catalogProjects: readonly string[];
  fallback?: string;
}): string {
  return (
    params.manualProject.trim() ||
    params.currentProject.trim() ||
    params.catalogProjects[0] ||
    params.fallback ||
    'project'
  );
}

export function manualEvalProjectOptions(params: {
  manualProjectValue: string;
  currentProject: string;
  catalogProjects: readonly string[];
  selectedProjects: readonly string[];
}): string[] {
  return [
    ...new Set(
      [
        params.manualProjectValue,
        params.currentProject.trim(),
        ...params.catalogProjects,
        ...params.selectedProjects,
      ].filter(Boolean),
    ),
  ].sort();
}

export function candidateTemplateForTaskProfile(
  taskProfile: EvalTaskProfile,
): CandidateTemplateChoice {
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
      promptName: 'fix-bug',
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
    },
  ];
  return rows.slice(0, DEFAULT_CANDIDATE_ROW_COUNT);
}

export function sanitizeCandidateRows(rows: unknown): CandidateRow[] {
  if (!Array.isArray(rows)) return defaultRows();
  const fallback = defaultRows()[0];
  const sanitized = rows.flatMap((raw, index): CandidateRow[] => {
    if (!raw || typeof raw !== 'object') return [];
    const record = raw as Partial<Record<keyof CandidateRow, unknown>>;
    const id =
      typeof record.id === 'string' && record.id.trim() ? record.id : `candidate-${index + 1}`;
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
        templatePath:
          typeof record.templatePath === 'string' ? record.templatePath : fallback.templatePath,
        templateHash: typeof record.templateHash === 'string' ? record.templateHash : '',
        promptName: typeof record.promptName === 'string' ? record.promptName : fallback.promptName,
        promptHash: typeof record.promptHash === 'string' ? record.promptHash : '',
        harnessRef: typeof record.harnessRef === 'string' ? record.harnessRef : fallback.harnessRef,
        baseRecipePath: typeof record.baseRecipePath === 'string' ? record.baseRecipePath : '',
        baseRecipeHash: typeof record.baseRecipeHash === 'string' ? record.baseRecipeHash : '',
        reviewMode,
        reviewName: typeof record.reviewName === 'string' ? record.reviewName : '',
        reviewVersion: typeof record.reviewVersion === 'string' ? record.reviewVersion : '',
        runner,
        model,
        repeat: typeof record.repeat === 'boolean' ? record.repeat : false,
      },
    ];
  });
  return sanitized.length ? sanitized : defaultRows();
}

export function sanitizeSelectedCases(value: unknown): EvalSelectedCase[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): EvalSelectedCase[] => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Partial<Record<keyof EvalSelectedCase, unknown>>;
    if (
      typeof item.selectionId !== 'string' ||
      typeof item.datasetItemId !== 'string' ||
      typeof item.sourceKey !== 'string'
    )
      return [];
    if (!item.source || typeof item.source !== 'object') return [];
    if (item.taskProfile !== 'fix-bug' && item.taskProfile !== 'dev') return [];
    return [
      {
        selectionId: item.selectionId,
        datasetItemId: item.datasetItemId,
        sourceKey: item.sourceKey,
        kind:
          item.kind === 'merged-pr' ||
          item.kind === 'prior-run' ||
          item.kind === 'package' ||
          item.kind === 'git-ref'
            ? item.kind
            : 'prior-run',
        source: item.source as EvalSelectedCase['source'],
        project: typeof item.project === 'string' ? item.project : '',
        label: typeof item.label === 'string' ? item.label : item.datasetItemId,
        taskProfile: item.taskProfile,
        objective: typeof item.objective === 'string' ? item.objective : '',
        objectiveHash: typeof item.objectiveHash === 'string' ? item.objectiveHash : 'default',
        statusLabel: typeof item.statusLabel === 'string' ? item.statusLabel : 'url',
        sourceStatusLabel:
          typeof item.sourceStatusLabel === 'string'
            ? item.sourceStatusLabel
            : item.statusLabel === 'manual'
              ? 'manual'
              : `${item.kind ?? 'source'} ${item.statusLabel ?? 'unknown'}`,
        runStatusLabel: typeof item.runStatusLabel === 'string' ? item.runStatusLabel : undefined,
        suitabilityLabel:
          typeof item.suitabilityLabel === 'string' ? item.suitabilityLabel : 'selectable',
        warnings: Array.isArray(item.warnings)
          ? item.warnings.filter((entry): entry is string => typeof entry === 'string')
          : [],
        runId: typeof item.runId === 'string' ? item.runId : undefined,
        familyId: typeof item.familyId === 'string' ? item.familyId : undefined,
        packagePath: typeof item.packagePath === 'string' ? item.packagePath : undefined,
      },
    ];
  });
}

export function enabledCandidateRows(rows: readonly CandidateRow[]): CandidateRow[] {
  return rows.filter((row) => row.enabled);
}

export function datasetIdForSelectedCases(
  selectedCases: readonly EvalSelectedCase[],
  fallbackProject: string,
): string {
  const projects = [...new Set(selectedCases.map((item) => item.project).filter(Boolean))].sort();
  const project =
    projects.length === 1
      ? projects[0]
      : projects.length > 1
        ? 'mixed-projects'
        : fallbackProject.trim() || 'project';
  return datasetIdFor({
    project,
    datasetItemIds: selectedCases.map((item) => item.datasetItemId),
  });
}

export function capGroupIdForDataset(datasetId: string): string {
  return `suite-${datasetId}`;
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

export function axesForCandidateRow(row: CandidateRow): EvalPackageAxes {
  return {
    template: axisRef(row.templatePath, row.templateHash),
    prompt: axisRef(row.promptName, row.promptHash),
    harness: harnessAxisForCandidateRow(row),
    baseRecipe: axisRef(row.baseRecipePath, row.baseRecipeHash),
    review: reviewAxisForCandidateRow(row),
    runner: row.runner.trim() ? { name: row.runner.trim() } : undefined,
    model: row.model.trim() ? { name: row.model.trim() } : undefined,
  };
}

export function harnessAxisForCandidateRow(row: CandidateRow) {
  const ref = row.harnessRef.trim();
  if (!ref) return undefined;
  return {
    name: 'recipe-harness',
    ...(ref === 'current' ? {} : { ref }),
  };
}

export function reviewAxisForCandidateRow(row: CandidateRow) {
  if (row.reviewMode === 'default') return undefined;
  if (row.reviewMode === 'custom') {
    const name = row.reviewName.trim();
    const version = row.reviewVersion.trim();
    return {
      name: name || 'custom',
      ...(version ? { version } : {}),
    };
  }
  return { name: 'none', version: 'first-pass' };
}

export function normalizedTrialSuffix(trialId: string): string {
  return trialId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 40);
}

export function evalRunTrialMatchesCell(
  runTrialId: string | undefined,
  cellTrialId: string | undefined,
): boolean {
  if (!runTrialId || !cellTrialId) return false;
  if (runTrialId === cellTrialId) return true;
  const suffix = normalizedTrialSuffix(cellTrialId);
  return Boolean(suffix) && runTrialId.endsWith(`-${suffix}`);
}

export function packageProjectionFromManifest(
  pkg: ResultPackageManifest,
  input: { caseId?: string; strategyId?: string; trialId?: string; label: string },
): PackageRow {
  return {
    rowOrigin: 'result',
    caseId: input.caseId,
    strategyId: input.strategyId,
    trialId: input.trialId,
    role: pkg.role ?? 'candidate',
    label: input.label,
    packageId: pkg.packageId,
    packageHash: pkg.packageHash,
    packagePath: '',
    runId: pkg.runId,
    source: pkg.source,
    axes: pkg.axes,
    ...(pkg.harnessProfile ? { harnessProfile: pkg.harnessProfile } : {}),
    comparisonEligibility: pkg.comparisonEligibility,
    status: pkg.status,
    diff: pkg.diff,
    metrics: pkg.metrics,
    visualEvidenceCount: pkg.visualEvidence.length,
    validationEvidenceCount: pkg.validationEvidence.length,
    reviewEvidenceCount: pkg.reviewEvidence.length,
    missingData: pkg.missingData,
  };
}

export function mockPackageSourceFromExperimentSource(
  source: EvalExperimentSource,
): ResultPackageManifest['source'] {
  if (source.kind === 'merged-pr') {
    const splitAt = source.ref.lastIndexOf('#');
    const repo = splitAt > 0 ? source.ref.slice(0, splitAt) : source.ref;
    const prNumber = splitAt > 0 ? Number(source.ref.slice(splitAt + 1)) : 0;
    return { kind: 'merged-pr', repo, prNumber: Number.isFinite(prNumber) ? prNumber : 0 };
  }
  if (source.kind === 'prior-run') return { kind: 'prior-run', runId: source.runId };
  if (source.kind === 'package')
    return {
      kind: 'package',
      packageId: `mock-package-${stableIdHash(source.packagePath)}`,
      packagePath: source.packagePath,
    };
  return {
    kind: 'git-ref',
    ref: source.ref,
    repository: source.repository,
    baseRef: source.baseRef,
    baseSha: source.baseSha,
    headRef: source.headRef,
    headSha: source.headSha,
  };
}

export function candidateTemplateChoices(
  taskProfile: EvalTaskProfile,
  options: readonly WorkerTemplateOption[],
): CandidateTemplateChoice[] {
  const dynamic = options
    .filter((option) => option.flowType === evalTaskProfileFlow(taskProfile))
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

export function generatedCandidateLabel(
  row: CandidateRow,
  primaryCase: EvalSelectedCase | undefined,
  choices: readonly CandidateTemplateChoice[],
): string {
  const option = choices.find((entry) => entry.path === row.templatePath);
  const profile =
    primaryCase?.taskProfile === 'proof'
      ? 'Proof eval'
      : primaryCase?.taskProfile === 'dev'
        ? 'Dev replay'
        : 'Bugfix replay';
  const template =
    option?.promptName === primaryCase?.taskProfile
      ? ''
      : ` · ${option?.label ?? templateName(row)}`;
  const runner = row.runner ? runnerLabel(row.runner) : 'runner';
  const model = row.model || 'model';
  return `${profile}${template} · ${runner} / ${model}`;
}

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
  return generatedCandidateVariant({
    taskProfile: primaryCase?.taskProfile ?? 'fix-bug',
    templateName: templateName(row),
    templateHash: row.templateHash.trim(),
    runner: row.runner.trim(),
    model: row.model.trim(),
    repeat: row.repeat,
  });
}

export function trialIdForCell(input: {
  datasetId: string;
  cellId: string;
  repeat: boolean;
  nonce: string | number;
}): string {
  return `cell-${stableIdHash(`${input.datasetId}|${input.cellId}|${input.repeat ? input.nonce : 'stable'}`).slice(0, 12)}`;
}

export interface EvalTrialStartParamsModel {
  project: string;
  experimentManifestPath: string;
  label: string;
  variant: string;
  axes: EvalPackageAxes;
  runner?: string;
  model?: string;
  repeat?: boolean;
  trialId: string;
  capGroupId: string;
  suiteId: string;
}

export interface EvalCellQueueRequestModel {
  queueKind: 'eval-cell';
  label: string;
  flowType: FlowType;
  project: string;
  ticketOrPr: string;
  familyId: string;
  familyRootTicketOrPr: string;
  lane: 'comparison';
  variant: string;
  completionPolicy: 'artifact-only';
  runner?: string;
  model?: string;
  mode: 'validation';
  priority: 10;
  qaProfileId?: string;
  qaInputs?: Record<string, QaInput>;
  executionTemplateId?: string;
  evalCell: {
    capGroupId: string;
    suiteId: string;
    cellId: string;
    caseSelectionId: string;
    candidateId: string;
    candidateLabel: string;
    experimentId: string;
    experimentKey: string;
    experimentManifestPath: string;
    trialId: string;
    trialStartParams: EvalTrialStartParamsModel;
  };
}

export function buildEvalCellQueueRequest(input: {
  selectedCase: EvalSelectedCase;
  row: CandidateRow;
  primaryCase: EvalSelectedCase | undefined;
  choices: readonly CandidateTemplateChoice[];
  projectFallback: string;
  evalResult: EvalExperimentCreateResult;
  datasetId: string;
  capGroupId: string;
  cellId: string;
  trialId: string;
}): EvalCellQueueRequestModel {
  const project = input.selectedCase.project || input.projectFallback.trim();
  const label = candidateLabel(input.row, input.primaryCase, input.choices);
  const variant = candidateVariant(input.row, input.primaryCase);
  const ticket = `EVAL-${input.evalResult.experimentKey.slice(0, 12).toUpperCase()}`;
  const trialStartParams: EvalTrialStartParamsModel = {
    project,
    experimentManifestPath: input.evalResult.experimentManifestPath,
    label,
    variant,
    axes: axesForCandidateRow(input.row),
    runner: input.row.runner.trim() || undefined,
    model: input.row.model.trim() || undefined,
    repeat: input.row.repeat || undefined,
    trialId: input.trialId,
    capGroupId: input.capGroupId,
    suiteId: input.datasetId,
  };
  return {
    queueKind: 'eval-cell',
    ...(input.evalResult.referencePackage.proof
      ? {
          qaProfileId: input.evalResult.referencePackage.proof.qa.profile.id,
          qaInputs: input.evalResult.referencePackage.proof.qa.inputs,
          executionTemplateId: input.evalResult.referencePackage.proof.executionTemplate.id,
        }
      : {}),
    label: `${input.selectedCase.label} / ${label}`,
    flowType: evalTaskProfileFlow(input.selectedCase.taskProfile),
    project,
    ticketOrPr: ticket,
    familyId: input.evalResult.familyId,
    familyRootTicketOrPr: ticket,
    lane: 'comparison',
    variant,
    completionPolicy: 'artifact-only',
    runner: input.row.runner.trim() || undefined,
    model: input.row.model.trim() || undefined,
    mode: 'validation',
    priority: 10,
    evalCell: {
      capGroupId: input.capGroupId,
      suiteId: input.datasetId,
      cellId: input.cellId,
      caseSelectionId: input.selectedCase.selectionId,
      candidateId: input.row.id,
      candidateLabel: label,
      experimentId: input.evalResult.experimentId,
      experimentKey: input.evalResult.experimentKey,
      experimentManifestPath: input.evalResult.experimentManifestPath,
      trialId: input.trialId,
      trialStartParams,
    },
  };
}

export interface EvalPackageSnapshotModel {
  packagePath: string;
  pkg: ResultPackageManifest;
}

export function packageRowsForEvalCockpit(input: {
  evalResult: EvalExperimentCreateResult | null;
  evalResultsByCase: Readonly<Record<string, EvalExperimentCreateResult>>;
  appendResults: readonly EvalTrialStartResult[];
  appendResultsOverride: readonly EvalTrialStartResult[];
  snapshots: Iterable<EvalPackageSnapshotModel>;
  suiteCells: readonly EvalLaunchCell[];
}): PackageRow[] {
  const rows: PackageRow[] = [];
  const evalResults = Object.values(input.evalResultsByCase);
  const referenceResults = evalResults.length
    ? evalResults
    : input.evalResult
      ? [input.evalResult]
      : [];
  for (const result of referenceResults) {
    rows.push(
      packageProjectionFromManifest(result.referencePackage, {
        caseId: result.experimentManifest.case.caseId,
        label: `${result.experimentManifest.case.label ?? 'reference'} · reference`,
      }),
    );
  }
  for (const result of referenceResults) {
    const strategies = new Map(
      result.experimentManifest.candidateStrategies.map((strategy) => [
        strategy.strategyId,
        strategy,
      ]),
    );
    for (const trial of result.experimentManifest.trials ?? []) {
      const strategy = strategies.get(trial.strategyId);
      if (!trial.packagePath || !trial.packageId || !trial.packageHash) continue;
      rows.push({
        rowOrigin: 'manifest',
        caseId: trial.caseId,
        strategyId: trial.strategyId,
        trialId: trial.trialId,
        role: 'candidate',
        label: strategy?.label,
        packageId: trial.packageId,
        packageHash: trial.packageHash,
        packagePath: trial.packagePath,
        runId: trial.runId,
        candidateStrategyFingerprint: strategy?.candidateStrategyFingerprint,
        axes: strategy?.axes,
        ...(trial.harnessProfile ? { harnessProfile: trial.harnessProfile } : {}),
        status: 'draft',
        diff: {
          source: 'unavailable',
          available: false,
          files: 0,
          additions: 0,
          deletions: 0,
          kind: 'contribution',
          missingReason: 'package-not-loaded',
        },
        visualEvidenceCount: 0,
        validationEvidenceCount: 0,
        reviewEvidenceCount: 0,
        missingData: [],
      });
    }
  }
  const appendResultsByPackage = new Map<string, EvalTrialStartResult>();
  for (const result of input.appendResults)
    appendResultsByPackage.set(result.candidatePackage.packageId, result);
  for (const result of input.appendResultsOverride)
    appendResultsByPackage.set(result.candidatePackage.packageId, result);
  for (const result of appendResultsByPackage.values()) {
    const label =
      result.experimentManifest.candidateStrategies.find(
        (strategy) => strategy.strategyId === result.strategyId,
      )?.label ?? 'candidate';
    const row = packageProjectionFromManifest(result.candidatePackage, {
      caseId: result.experimentManifest.case.caseId,
      strategyId: result.strategyId,
      trialId: result.trialId,
      label,
    });
    const existing = rows.findIndex((item) => item.packageId === row.packageId);
    if (existing >= 0) rows[existing] = row;
    else rows.push(row);
  }
  for (const snapshot of input.snapshots) {
    const cell = input.suiteCells.find(
      (candidate) => candidate.packagePath === snapshot.packagePath,
    );
    const row = packageProjectionFromManifest(snapshot.pkg, {
      trialId: cell?.trialId,
      label: cell?.candidateLabel ?? snapshot.pkg.packageId,
    });
    const existing = rows.findIndex((item) => item.packageId === row.packageId);
    if (existing >= 0) rows[existing] = row;
    else rows.push(row);
  }
  return rows;
}

export interface EvalPackageHarnessModel {
  harnessId: string;
  harnessLabel: string;
  inferred: boolean;
  extensionVersion?: string;
  model: string;
  groupKey: string;
}

export function evalPackageHarnessModel(row: PackageRow): EvalPackageHarnessModel {
  const harness = resolveEvalHarnessIdentity({
    harnessProfile: row.harnessProfile,
    runner: row.axes?.runner?.name,
  });
  const model = row.axes?.actualModel?.name ?? row.axes?.model?.name ?? 'model —';
  const extensionVersion = row.harnessProfile?.extensionVersion;
  const harnessDisplay = extensionVersion ? `${harness.id} v${extensionVersion}` : harness.id;
  return {
    harnessId: harness.id,
    harnessLabel: harness.label,
    inferred: harness.inferred,
    ...(extensionVersion ? { extensionVersion } : {}),
    model,
    groupKey: `${harnessDisplay} × ${model}`,
  };
}

export interface EvalPackageHarnessModelGroup {
  groupKey: string;
  harnessId: string;
  harnessLabel: string;
  inferred: boolean;
  extensionVersion?: string;
  model: string;
  rows: PackageRow[];
}

export function filterPackageRowsByHarness(
  rows: readonly PackageRow[],
  harnessFilter: string,
): PackageRow[] {
  const trimmed = harnessFilter.trim();
  if (!trimmed) return [...rows];
  return rows.filter(
    (row) => row.role === 'reference' || evalPackageHarnessModel(row).harnessId === trimmed,
  );
}

export function groupPackageRowsByHarnessModel(
  rows: readonly PackageRow[],
): EvalPackageHarnessModelGroup[] {
  const groups = new Map<string, EvalPackageHarnessModelGroup>();
  for (const row of rows) {
    const hm = evalPackageHarnessModel(row);
    const key =
      row.role === 'reference'
        ? 'reference'
        : `${hm.groupKey}\0${hm.inferred ? 'inferred' : 'recorded'}`;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(key, {
        groupKey: row.role === 'reference' ? 'Reference' : hm.groupKey,
        harnessId: row.role === 'reference' ? 'reference' : hm.harnessId,
        harnessLabel: row.role === 'reference' ? 'Reference' : hm.harnessLabel,
        inferred: row.role === 'reference' ? false : hm.inferred,
        ...(hm.extensionVersion ? { extensionVersion: hm.extensionVersion } : {}),
        model: row.role === 'reference' ? 'baseline' : hm.model,
        rows: [row],
      });
    }
  }
  return [...groups.values()].sort((a, b) => {
    if (a.harnessId === 'reference') return -1;
    if (b.harnessId === 'reference') return 1;
    return (
      a.model.localeCompare(b.model) ||
      a.harnessId.localeCompare(b.harnessId) ||
      (a.extensionVersion ?? '').localeCompare(b.extensionVersion ?? '')
    );
  });
}
