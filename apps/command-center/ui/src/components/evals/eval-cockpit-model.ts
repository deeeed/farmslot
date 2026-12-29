import type {
  EvalExperimentCreateResult,
  EvalExperimentSource,
  EvalTrialStartResult,
  QueueItem,
  ResultPackageManifest,
  ResultPackageProjection,
  RunListRow,
} from '@farmslot/protocol';
import {
  evalCaseReviewRetries,
  type EvalCellQueueParams,
  evalCellQueueParams,
  type EvalLaunchCase,
  type EvalLaunchProof,
  evalReviewRangeOf,
  evalStableHash,
  isEvalTaskProfile,
  isTerminalRunStatus,
  resolveEvalHarnessIdentity,
} from '@farmslot/protocol';

import {
  axesForCandidateRow,
  candidateLabel,
  candidateRecipeLibraries,
  candidateRowForProfile,
  type CandidateTemplateChoice,
  candidateVariant,
  textOr,
  withJudgeLabel,
} from './eval-candidate-model.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';
import { datasetIdFor, type EvalSelectedCase } from './eval-suite-helpers.js';
import type { EvalLaunchCell } from './eval-suite-launch-model.js';

export type PackageRow = ResultPackageProjection & { rowOrigin: 'manifest' | 'result' };

export const FAILED_RUN_STATUSES = new Set(['failed', 'cancelled']);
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

function sanitizeProof(value: unknown): EvalLaunchProof | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { acceptanceCriteria, qaProfileId }: Partial<Record<keyof EvalLaunchProof, unknown>> =
    value;
  return {
    acceptanceCriteria: Array.isArray(acceptanceCriteria)
      ? acceptanceCriteria.filter((entry): entry is string => typeof entry === 'string')
      : [],
    qaProfileId: typeof qaProfileId === 'string' ? qaProfileId : '',
  };
}

function storedCaseRef(value: unknown): EvalSelectedCase['qaInputsFrom'] {
  if (!value || typeof value !== 'object') return undefined;
  const { datasetId, caseId }: { datasetId?: unknown; caseId?: unknown } = value;
  return typeof datasetId === 'string' && typeof caseId === 'string'
    ? { datasetId, caseId }
    : undefined;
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
    if (!isEvalTaskProfile(item.taskProfile)) return [];
    const proof = item.taskProfile === 'proof' ? sanitizeProof(item.proof) : undefined;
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
        project: textOr(item.project, ''),
        label: textOr(item.label, item.datasetItemId),
        taskProfile: item.taskProfile,
        objective: textOr(item.objective, ''),
        objectiveHash: textOr(item.objectiveHash, 'default'),
        statusLabel: textOr(item.statusLabel, 'url'),
        sourceStatusLabel:
          typeof item.sourceStatusLabel === 'string'
            ? item.sourceStatusLabel
            : item.statusLabel === 'manual'
              ? 'manual'
              : `${item.kind ?? 'source'} ${item.statusLabel ?? 'unknown'}`,
        runStatusLabel: typeof item.runStatusLabel === 'string' ? item.runStatusLabel : undefined,
        suitabilityLabel: textOr(item.suitabilityLabel, 'selectable'),
        warnings: Array.isArray(item.warnings)
          ? item.warnings.filter((entry): entry is string => typeof entry === 'string')
          : [],
        runId: typeof item.runId === 'string' ? item.runId : undefined,
        familyId: typeof item.familyId === 'string' ? item.familyId : undefined,
        packagePath: typeof item.packagePath === 'string' ? item.packagePath : undefined,
        baseSha: typeof item.baseSha === 'string' ? item.baseSha : undefined,
        qaInputsFrom: storedCaseRef(item.qaInputsFrom),
        ...evalReviewRangeOf({
          taskProfile: item.taskProfile,
          baseCommit: textOr(item.baseCommit),
          headCommit: textOr(item.headCommit),
        }),
        ...(proof ? { proof } : {}),
      },
    ];
  });
}

export function datasetIdForSelectedCases(
  selectedCases: readonly EvalSelectedCase[],
  fallbackProject: string,
): string {
  const [first] = selectedCases;
  if (first?.datasetId && selectedCases.every((item) => item.datasetId === first.datasetId))
    return first.datasetId;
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
    ...(pkg.reviewOutput ? { reviewOutput: pkg.reviewOutput } : {}),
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
      packageId: `mock-package-${evalStableHash(source.packagePath)}`,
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

/** A review's commits are its range: a stale pair kept from before an edit would contradict it. */
function launchSource({ taskProfile, source }: EvalSelectedCase): EvalSelectedCase['source'] {
  if (taskProfile !== 'review' || source.kind !== 'git-ref') return source;
  const { baseSha: _base, headSha: _head, ...ref } = source;
  return ref;
}

export function launchCaseForSelected(
  selected: EvalSelectedCase,
  projectFallback = '',
): EvalLaunchCase {
  return {
    project: selected.project || projectFallback.trim(),
    label: selected.label,
    taskProfile: selected.taskProfile,
    source: launchSource(selected),
    objective: selected.objective,
    // A basket case keys itself with a local hash; only a stored case's digest is the gateway's.
    ...(selected.datasetId ? { objectiveHash: selected.objectiveHash } : {}),
    datasetItemId: selected.datasetItemId,
    ...(selected.taskProfile === 'proof' && selected.proof ? { proof: selected.proof } : {}),
    ...evalReviewRangeOf(selected),
  };
}

export function buildEvalCellQueueRequest(input: {
  selectedCase: EvalSelectedCase;
  row: CandidateRow;
  choices: readonly CandidateTemplateChoice[];
  projectFallback: string;
  evalResult: EvalExperimentCreateResult;
  datasetId: string;
  capGroupId: string;
  cellId: string;
  trialId: string;
  reviewMaxRetries?: number;
  review?: false;
}): EvalCellQueueParams {
  const { selectedCase, review, reviewMaxRetries = 0 } = input;
  const row = candidateRowForProfile(input.row, selectedCase.taskProfile);
  const retries = evalCaseReviewRetries(selectedCase.taskProfile, reviewMaxRetries);
  return evalCellQueueParams({
    entry: launchCaseForSelected(selectedCase, input.projectFallback),
    caseSelectionId: selectedCase.selectionId,
    arm: {
      id: row.id,
      label: withJudgeLabel(candidateLabel(row, selectedCase, input.choices), review),
      variant: candidateVariant(row, selectedCase),
      axes: axesForCandidateRow(row, retries, review),
      runner: row.runner.trim(),
      model: row.model.trim(),
      repeat: row.repeat,
      recipeLibraries: candidateRecipeLibraries(row),
      skillsRef: row.skillsRef.trim(),
    },
    experiment: input.evalResult,
    datasetId: input.datasetId,
    capGroupId: input.capGroupId,
    cellId: input.cellId,
    trialId: input.trialId,
    reviewMaxRetries,
    review,
  });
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
