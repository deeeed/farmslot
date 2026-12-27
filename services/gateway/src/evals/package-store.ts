import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { readTaskProvenance } from '@farmslot/agent-runtime';
import {
  EVAL_REVIEW_COMMENTS,
  EVAL_REVIEW_REPORT,
  type EvalEvidenceRequirement,
  evalFixTurnForPackage,
  type EvalPackageAxes,
  type EvalPackageSource,
  type EvalProofInput,
  type EvalRecipeLibrarySelection,
  type EvalReviewInput,
  type EvalTaskProfile,
  type FamilyDiffProvenance,
  type FamilyObservabilityArtifact,
  isFamilyDiffProvenance,
  isRecord,
  isResultPackageManifest,
  type PortableTemplateProvenance,
  type ResultPackageManifest,
  type ResultPackageMetrics,
  type Run,
  type TemplateProvenance,
  type toPortableSkillsSourceOverride,
} from '@farmslot/protocol';

import { writeAtomicText } from '../core/atomic-json.js';
import { resolveHarnessProfile } from '../runners/registry.js';

import {
  readEvalExperimentManifest,
  updateEvalExperimentManifest,
  writeEvalExperimentManifest,
} from './experiment-manifest.js';
import {
  firstOutputAfterFixTurn,
  pinJudgeSharedWorkerEvidence,
  verifyFrozenEvidence,
} from './judge-shared-evidence.js';
import {
  CANDIDATE_PACKAGE_FILENAME,
  EXPERIMENT_MANIFEST_FILENAME,
  MAX_RESULT_PACKAGE_ARTIFACT_SCAN_DEPTH,
  MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES,
  pinFirstOutputBundleRef,
  readFrozenFirstOutputBundleRef,
  REFERENCE_PACKAGE_FILENAME,
  resolveFirstOutputFreezeInputs,
  resolveFrozenBundleSourcePath,
  resolveResultPackageArtifactsByPath,
  RESULT_PACKAGE_DIR,
  scanResultPackageArtifacts,
  type ScanResultPackageArtifactsOptions,
} from './package-artifacts.js';
import { trialComparisonEligibility } from './trial-comparison-eligibility.js';
import { withPinnedRecipeLibraries } from './trial-recipe-libraries.js';
import {
  captureVisualEvidence,
  type VisualEvidence,
  visualEvidenceFromArtifacts,
} from './visual-evidence.js';

export {
  CANDIDATE_PACKAGE_FILENAME,
  EXPERIMENT_MANIFEST_FILENAME,
  MAX_RESULT_PACKAGE_ARTIFACT_SCAN_DEPTH,
  MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES,
  readEvalExperimentManifest,
  REFERENCE_PACKAGE_FILENAME,
  RESULT_PACKAGE_DIR,
  scanResultPackageArtifacts,
  updateEvalExperimentManifest,
  visualEvidenceFromArtifacts,
  writeEvalExperimentManifest,
};

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Text(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex');
}

export function canonicalSource(source: EvalPackageSource): Record<string, unknown> {
  if (source.kind === 'merged-pr') {
    return {
      kind: source.kind,
      repo: source.repo.toLowerCase(),
      prNumber: source.prNumber,
      mergeCommitSha: source.mergeCommitSha ?? null,
      headSha: source.headSha ?? null,
      baseRef: source.baseRef ?? null,
      headRef: source.headRef ?? null,
    };
  }
  if (source.kind === 'prior-run') {
    return {
      kind: source.kind,
      runId: source.runId,
      familyId: source.familyId ?? null,
    };
  }
  if (source.kind === 'package') {
    return {
      kind: source.kind,
      packageId: source.packageId,
      packageHash: source.packageHash ?? null,
    };
  }
  return {
    kind: source.kind,
    ref: source.ref,
    repository: source.repository?.toLowerCase() ?? null,
    baseRef: source.baseRef ?? null,
    baseSha: source.baseSha ?? null,
    headRef: source.headRef ?? null,
    headSha: source.headSha ?? null,
  };
}

export function computeExperimentKey(input: {
  project: string;
  source: EvalPackageSource;
  taskProfile: EvalTaskProfile;
  proof?: EvalProofInput;
  reviewInput?: EvalReviewInput;
  objectiveHash: string;
  rubricId: string;
  rubricVersion: string;
  /**
   * Grouping metadata only. Dataset membership must not fork the single-case
   * experiment identity; local experiments from pre-PR #78 branches that
   * included datasetId in this key should be recreated instead of reconciled.
   */
  datasetId?: string;
  datasetItemId?: string;
}): string {
  return sha256Text(
    stableJson({
      kind: 'eval-experiment-key-v1',
      proof: input.proof,
      reviewInput: input.reviewInput,
      project: input.project,
      source: canonicalSource(input.source),
      taskProfile: input.taskProfile,
      objectiveHash: input.objectiveHash,
      rubricId: input.rubricId,
      rubricVersion: input.rubricVersion,
      datasetItemId: input.datasetItemId ?? null,
    }),
  );
}

/** The root ticket of an experiment's family, shared by its trials and its reference-only view. */
export function syntheticEvalTicket(experimentKey: string): string {
  return `EVAL-${experimentKey.slice(0, 12).toUpperCase()}`;
}

export function computeObjectiveHash(input: {
  project: string;
  source: EvalPackageSource;
  taskProfile: EvalTaskProfile;
  objective?: string;
}): string {
  return sha256Text(
    stableJson({
      kind: 'eval-objective-v1',
      project: input.project,
      source: canonicalSource(input.source),
      taskProfile: input.taskProfile,
      objective: input.objective?.trim() || null,
    }),
  );
}

export function computeCandidateStrategyFingerprint(input: {
  axes: EvalPackageAxes;
  source?: EvalPackageSource;
  startRef?: string;
  taskProfile: EvalTaskProfile;
  /** Omitted and blank stay out of the hash so existing default trials still match. */
  prepareProfile?: string;
  domain?: string;
  /** Trial-only library selection; its order does not matter. */
  recipeLibraries?: EvalRecipeLibrarySelection;
  /** Explicit harness profile override (e.g. `pi-stock` vs `pi-farmslot-v1`). Omitted keeps default hashes unchanged. */
  harnessProfile?: string;
  /** Normalized Skills override request; omitted keeps default-Skills trials unchanged. */
  skillsSource?: ReturnType<typeof toPortableSkillsSourceOverride>;
}): string {
  const prepareProfile = input.prepareProfile?.trim() || undefined;
  const domain = input.domain?.trim() || undefined;
  const harnessProfile = input.harnessProfile?.trim() || undefined;
  return sha256Text(
    stableJson({
      kind: 'candidate-strategy-v1',
      axes: input.axes,
      source: input.source ? canonicalSource(input.source) : null,
      startRef: input.startRef?.trim() || null,
      taskProfile: input.taskProfile,
      ...(prepareProfile ? { prepareProfile } : {}),
      ...(domain ? { domain } : {}),
      ...(input.recipeLibraries
        ? { recipeLibraries: [...input.recipeLibraries.requested].sort() }
        : {}),
      ...(harnessProfile ? { harnessProfile } : {}),
      ...(input.skillsSource ? { skillsSource: input.skillsSource } : {}),
    }),
  );
}

export function packageIdFor(input: {
  experimentKey: string;
  role: 'reference' | 'candidate';
  candidateStrategyFingerprint?: string;
  trialId?: string;
}): string {
  return `pkg-${sha256Text(
    stableJson({
      kind: 'result-package-id-v1',
      experimentKey: input.experimentKey,
      role: input.role,
      candidateStrategyFingerprint: input.candidateStrategyFingerprint ?? null,
      trialId: input.trialId ?? null,
    }),
  ).slice(0, 20)}`;
}

function canonicalDiffForPackageHash(diff: FamilyDiffProvenance): FamilyDiffProvenance {
  const { capturedAt: _capturedAt, ...stableDiff } = diff;
  return stableDiff;
}

function canonicalCommitForPackageHash(
  commit: ResultPackageManifest['baseline'],
): ResultPackageManifest['baseline'] {
  if (!commit) return commit;
  const { capturedAt: _capturedAt, ...stableCommit } = commit;
  return stableCommit as ResultPackageManifest['baseline'];
}

function packageHashPayload(manifest: ResultPackageManifest): Record<string, unknown> {
  const {
    packageHash: _packageHash,
    createdAt: _createdAt,
    finalizedAt: _finalizedAt,
    ...stable
  } = manifest;
  return {
    ...stable,
    source: canonicalSource(stable.source),
    baseline: canonicalCommitForPackageHash(stable.baseline),
    head: canonicalCommitForPackageHash(stable.head),
    diff: canonicalDiffForPackageHash(stable.diff),
  };
}

export function computePackageHash(manifest: ResultPackageManifest): string {
  return sha256Text(
    stableJson({ kind: 'result-package-hash-v1', manifest: packageHashPayload(manifest) }),
  );
}

export function withPackageHash(
  manifest: Omit<ResultPackageManifest, 'packageHash'> & { packageHash?: string },
): ResultPackageManifest {
  const withPlaceholder: ResultPackageManifest = {
    ...manifest,
    packageHash: manifest.packageHash ?? '',
  };
  return { ...withPlaceholder, packageHash: computePackageHash(withPlaceholder) };
}

export function unavailableDiff(
  missingReason: string,
  extra: Partial<FamilyDiffProvenance> = {},
): FamilyDiffProvenance {
  return {
    source: 'unavailable',
    available: false,
    files: 0,
    additions: 0,
    deletions: 0,
    kind: 'contribution',
    missingReason,
    capturedAt: new Date().toISOString(),
    ...extra,
  };
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeAtomicText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export async function readResultPackageManifest(filePath: string): Promise<ResultPackageManifest> {
  const parsed = JSON.parse(await readFile(filePath, 'utf-8')) as unknown;
  const normalized = normalizeStoredResultPackageManifest(parsed);
  if (!isResultPackageManifest(normalized))
    throw new Error(`Invalid result package manifest: ${filePath}`);
  return normalized;
}

export async function writeResultPackageManifest(
  filePath: string,
  manifest: ResultPackageManifest,
): Promise<ResultPackageManifest> {
  const portableManifest = portableResultPackageManifest(manifest);
  const withHash = withPackageHash(portableManifest);
  if (!isResultPackageManifest(withHash))
    throw new Error(`Refusing to write invalid result package manifest: ${filePath}`);
  await writeJsonFile(filePath, withHash);
  return withHash;
}

function portableResultPackageManifest(manifest: ResultPackageManifest): ResultPackageManifest {
  const portableProvenance = manifest.templateProvenance
    ? portableTemplateProvenance(manifest.templateProvenance)
    : undefined;
  const templatePath = portableProvenance?.templatePath ?? manifest.axes.template?.path;
  const portableTemplatePath =
    templatePath && path.isAbsolute(templatePath) ? path.basename(templatePath) : templatePath;
  const portableManifest: ResultPackageManifest = {
    ...manifest,
    axes: portableTemplatePath
      ? {
          ...manifest.axes,
          template: {
            ...manifest.axes.template,
            path: portableTemplatePath,
          },
        }
      : manifest.axes,
    ...(portableProvenance ? { templateProvenance: portableProvenance } : {}),
  };
  return portableManifest;
}

export function normalizeStoredResultPackageManifest(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  const axes = record.axes;
  const template =
    axes && typeof axes === 'object' && !Array.isArray(axes)
      ? (axes as Record<string, unknown>).template
      : undefined;
  const templatePath =
    template && typeof template === 'object' && !Array.isArray(template)
      ? (template as Record<string, unknown>).path
      : undefined;
  const provenance = record.templateProvenance;
  const hasLegacyProvenance =
    isTemplateProvenanceRecord(provenance) &&
    (path.isAbsolute(provenance.templatePath) || provenance.projectRepoPath != null);
  const hasLegacyAxisPath = typeof templatePath === 'string' && path.isAbsolute(templatePath);
  if (!hasLegacyProvenance && !hasLegacyAxisPath) return value;

  // Pre-portability manifests remain readable in place. Their historical
  // packageHash is preserved; the next write/finalize emits a portable payload
  // with a hash for that new payload.
  const normalizedAxes =
    hasLegacyAxisPath && axes && typeof axes === 'object' && !Array.isArray(axes)
      ? {
          ...(axes as Record<string, unknown>),
          template: {
            ...(template as Record<string, unknown>),
            path: path.basename(templatePath),
          },
        }
      : axes;
  return {
    ...record,
    ...(normalizedAxes ? { axes: normalizedAxes } : {}),
    ...(hasLegacyProvenance ? { templateProvenance: portableTemplateProvenance(provenance) } : {}),
  };
}

export async function readTaskDiffProvenance(
  taskDir: string,
  fallbackReason: string,
): Promise<FamilyDiffProvenance> {
  const filePath = path.join(taskDir, 'artifacts', 'diff-stat.json');
  if (!existsSync(filePath)) return unavailableDiff(fallbackReason);
  const parsed = JSON.parse(await readFile(filePath, 'utf-8')) as unknown;
  if (!isFamilyDiffProvenance(parsed)) return unavailableDiff('invalid-diff-stat-artifact');
  return parsed;
}

function metricsForRun(run: Run): ResultPackageMetrics {
  const createdAt = Date.parse(run.createdAt);
  const completedAt = run.completedAt ? Date.parse(run.completedAt) : Date.now();
  return {
    durationMs:
      Number.isFinite(createdAt) && Number.isFinite(completedAt) && completedAt >= createdAt
        ? completedAt - createdAt
        : undefined,
    costEstimate: run.metrics.costEstimate,
    sessionTurns: run.metrics.sessionTurns,
    sessionInputTokens: run.metrics.sessionInputTokens,
    sessionOutputTokens: run.metrics.sessionOutputTokens,
    sessionTotalTokens: run.metrics.sessionTotalTokens,
  };
}

function removeMissingData(items: string[], resolved: string[]): string[] {
  const resolvedSet = new Set(resolved);
  return items.filter((item) => !resolvedSet.has(item));
}

function finalizeEvidenceRequirements(
  requirements: EvalEvidenceRequirement[] | undefined,
  input: VisualEvidence & {
    diff: FamilyDiffProvenance;
    validationEvidence: FamilyObservabilityArtifact[];
    /** The files that make up the worker's report. */
    reportPaths: string[];
  },
): EvalEvidenceRequirement[] | undefined {
  if (!requirements) return undefined;
  const artifactPaths = new Set(input.validationEvidence.map((artifact) => artifact.path));
  return requirements.map((requirement) => {
    if (requirement.id === 'diff' && input.diff.available) {
      return {
        ...requirement,
        state: 'present',
        artifactPaths: input.diff.artifactPath
          ? [input.diff.artifactPath]
          : requirement.artifactPaths,
      };
    }
    if (requirement.id === 'report' && input.reportPaths.every((file) => artifactPaths.has(file))) {
      return { ...requirement, state: 'present', artifactPaths: input.reportPaths };
    }
    if (requirement.id === 'visuals' && input.visualEvidence.length > 0) {
      return {
        ...requirement,
        state: 'present',
        artifactPaths: input.visualEvidence.map((entry) => entry.artifact.path),
      };
    }
    if (requirement.id === 'visuals' && input.rejectedVisualEvidence) {
      const reasons = input.rejectedVisualEvidence.flatMap((m) => m.visualIntegrity?.reasons ?? []);
      return {
        ...requirement,
        state: 'failed',
        note: `Every visual was rejected: ${[...new Set(reasons)].join(', ')}`,
      };
    }
    return requirement;
  });
}

function isTemplateProvenanceRecord(value: unknown): value is TemplateProvenance {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record.kind === 'task-template' &&
    typeof record.templatePath === 'string' &&
    typeof record.templateName === 'string' &&
    typeof record.contentHash === 'string' &&
    typeof record.project === 'string' &&
    typeof record.renderedAt === 'string'
  );
}

function portableTemplateProvenance(provenance: TemplateProvenance): PortableTemplateProvenance {
  const { projectRepoPath: _projectRepoPath, ...portable } = provenance;
  const relativeTemplatePath =
    !path.isAbsolute(provenance.templatePath) &&
    !provenance.templatePath.split(/[\\/]/).includes('..')
      ? provenance.templatePath
      : provenance.templateName;
  return {
    ...portable,
    templatePath: provenance.executionTemplate?.relativePath ?? relativeTemplatePath,
  };
}

async function readTemplateProvenance(taskDir: string): Promise<TemplateProvenance | null> {
  const provenance = readTaskProvenance(taskDir);
  if (!provenance?.templateProvenance) return null;
  const parsed: unknown = {
    ...provenance.templateProvenance,
    ...(provenance.executionTemplate ? { executionTemplate: provenance.executionTemplate } : {}),
  };
  if (!isTemplateProvenanceRecord(parsed))
    throw new Error(
      `Invalid template provenance under ${path.join(taskDir, 'inputs')} (handoff.json or the legacy template-provenance.json)`,
    );
  return parsed;
}

function computeCaptureMissingData(
  currentMissingData: string[],
  input: {
    diffAvailable: boolean;
    hasValidationEvidence: boolean;
    visuals: VisualEvidence;
    hasTemplateProvenance: boolean;
  },
): string[] {
  const missingData = removeMissingData(currentMissingData, [
    'candidate-run-pending',
    ...(input.diffAvailable ? ['eval-diff-pending', 'eval-diff-missing'] : []),
    ...(input.hasValidationEvidence ? ['validation-evidence-missing'] : []),
    ...(input.visuals.visualEvidence.length > 0 ? ['visual-evidence-missing'] : []),
  ]);
  if (input.visuals.rejectedVisualEvidence) {
    missingData.push('visual-evidence-rejected');
    if (input.visuals.visualEvidence.length === 0) missingData.push('visual-evidence-missing');
  }
  if (!input.diffAvailable && !missingData.includes('eval-diff-missing'))
    missingData.push('eval-diff-missing');
  if (!input.hasValidationEvidence && !missingData.includes('validation-evidence-missing'))
    missingData.push('validation-evidence-missing');
  if (!input.hasTemplateProvenance && !missingData.includes('template-provenance-missing'))
    missingData.push('template-provenance-missing');
  return [...new Set(missingData)];
}

async function captureEvalPackage(
  run: Run,
  currentPackage: ResultPackageManifest,
  metrics = metricsForRun(run),
  artifactOptions?: ScanResultPackageArtifactsOptions & {
    frozenValidationEvidence?: FamilyObservabilityArtifact[];
  },
): Promise<ResultPackageManifest> {
  const link = run.engineState?.evalExperiment;
  if (!link || !run.taskFile) throw new Error('Eval package task is missing');
  const taskDir = path.dirname(run.taskFile);
  const diff =
    link.blind?.firstOutput?.diff ?? (await readTaskDiffProvenance(taskDir, 'eval-diff-missing'));
  const templateProvenance = await readTemplateProvenance(taskDir);
  const validationEvidence =
    artifactOptions?.frozenValidationEvidence ??
    (await scanResultPackageArtifacts(taskDir, run, false, artifactOptions));
  const visuals = await captureVisualEvidence(taskDir, run, validationEvidence, artifactOptions);
  const missingData = computeCaptureMissingData(currentPackage.missingData, {
    // A review leaves findings, so its empty diff is not missing.
    diffAvailable: diff.available || Boolean(link.blind?.reviewInput),
    hasValidationEvidence: validationEvidence.length > 0,
    visuals,
    hasTemplateProvenance: Boolean(templateProvenance),
  });

  const portableProvenance = templateProvenance
    ? portableTemplateProvenance(templateProvenance)
    : currentPackage.templateProvenance
      ? portableTemplateProvenance(currentPackage.templateProvenance)
      : undefined;
  const harnessProfile =
    run.harnessProfile ??
    (run.metrics.runner ? resolveHarnessProfile(run.metrics.runner) : undefined) ??
    currentPackage.harnessProfile;
  const resolvedRequestedModel =
    currentPackage.axes.model ??
    (run.metrics.model && run.metrics.model !== 'unknown'
      ? { name: run.metrics.model }
      : undefined);
  const resolvedActualModel =
    run.metrics.actualModel && run.metrics.actualModel !== 'unknown'
      ? { name: run.metrics.actualModel }
      : currentPackage.axes.actualModel;
  const resolvedRunnerAxis = run.metrics.runner
    ? { name: run.metrics.runner }
    : currentPackage.axes.runner;
  const finalizedAxes: EvalPackageAxes = {
    ...currentPackage.axes,
    ...(resolvedRunnerAxis ? { runner: resolvedRunnerAxis } : {}),
    ...(resolvedRequestedModel ? { model: resolvedRequestedModel } : {}),
    ...(resolvedActualModel ? { actualModel: resolvedActualModel } : {}),
    ...(portableProvenance
      ? {
          template: {
            ...currentPackage.axes.template,
            path: portableProvenance.templatePath,
            name:
              currentPackage.axes.template?.name ??
              portableProvenance.templateName.replace(/\.md$/, ''),
            hash: portableProvenance.contentHash,
            ref: portableProvenance.projectRepoHeadSha ?? currentPackage.axes.template?.ref,
          },
        }
      : {}),
  };
  return {
    ...currentPackage,
    ...withPinnedRecipeLibraries(currentPackage, taskDir),
    comparisonEligibility: trialComparisonEligibility(run, link.blind),
    ...(await (await import('./review-output.js')).reviewOutputRecord(run)),
    ...(link.blind?.firstOutput?.proofPackage
      ? { proofOutputSha256: link.blind.firstOutput.proofPackage.sha256 }
      : {}),
    status: 'final',
    finalizedAt: new Date().toISOString(),
    runId: run.id,
    familyId: run.familyId,
    diff,
    axes: finalizedAxes,
    templateProvenance: portableProvenance,
    ...(harnessProfile ? { harnessProfile } : {}),
    ...visuals,
    validationEvidence,
    evidenceRequirements: finalizeEvidenceRequirements(currentPackage.evidenceRequirements, {
      diff,
      validationEvidence,
      reportPaths: link.blind?.reviewInput
        ? [EVAL_REVIEW_REPORT, EVAL_REVIEW_COMMENTS]
        : ['artifacts/report.md'],
      ...visuals,
    }),
    metrics,
    missingData: [...new Set(missingData)],
  };
}

function firstOutputPackagePath(run: Run): string {
  const link = run.engineState?.evalExperiment;
  if (!link) throw new Error('Eval experiment is missing');
  return path.join(path.dirname(link.packagePath), 'first-output.result-package.json');
}

export async function readFrozenEvalFirstOutputPackage(
  run: Run,
): Promise<ResultPackageManifest | null> {
  const file = firstOutputPackagePath(run);
  if (!(await fileExists(file))) return null;
  const snapshot = await readResultPackageManifest(file);
  if (run.engineState?.evalExperiment?.blind?.proof) {
    const { readProofOutput } = await import('./proof-output.js');
    await readProofOutput(run);
  }
  const first = run.engineState?.evalExperiment?.blind?.firstOutput;
  if (
    !first ||
    snapshot.runId !== run.id ||
    snapshot.diff.headSha !== first.headSha ||
    (run.engineState?.evalExperiment?.blind?.proof &&
      snapshot.proofOutputSha256 !== first.proofPackage?.sha256) ||
    snapshot.reviewOutput?.sha256 !== first.reviewPackage?.sha256 ||
    snapshot.diff.baseSha !== first.diff.baseSha ||
    snapshot.packageHash !== computePackageHash(snapshot)
  )
    throw new Error('Frozen eval worker package differs from its first output');
  return snapshot;
}

export async function freezeEvalFirstOutputPackage(
  run: Run,
  metrics: ResultPackageMetrics,
  outcomeClaims: string[] = [],
): Promise<ResultPackageManifest> {
  const frozen = await readFrozenEvalFirstOutputPackage(run);
  if (frozen) return frozen;
  const link = run.engineState?.evalExperiment;
  if (!link?.blind?.firstOutput)
    throw new Error('Eval judging requires a verified frozen first output');
  const current = await readResultPackageManifest(link.packagePath);
  if (current.status === 'final')
    throw new Error('A finalized historical eval cannot be judged again');
  if (
    !link.blind.invalidReason &&
    run.agentContexts?.some(
      (context) =>
        context.role === 'review' &&
        (context.nativeSession || context.runnerSessionId || context.reviewResultValidatedAt),
    )
  )
    throw new Error('The worker package was not frozen before judging started');
  // Worker freezing preserves any already-pinned proof/first-output bundle and verified proof
  // inventory ahead of any subsequent capture so later disk edits cannot contaminate proof output.
  const { workerBundleRef, frozenValidationEvidence } = await resolveFirstOutputFreezeInputs(run);
  const snapshot = await captureEvalPackage(run, current, metrics, {
    bundleRef: workerBundleRef ?? null,
    ...(frozenValidationEvidence ? { frozenValidationEvidence } : {}),
  });
  const first = link.blind.firstOutput;
  if (workerBundleRef) {
    await pinFirstOutputBundleRef(run, link.packagePath, workerBundleRef);
  }
  return writeResultPackageManifest(firstOutputPackagePath(run), {
    ...snapshot,
    outcomeClaims: [...snapshot.outcomeClaims, ...outcomeClaims],
    finalizedAt: first.capturedAt,
    baseline: { source: 'local-git', baseSha: link.blind.baseSha, capturedAt: first.capturedAt },
    head: { source: 'local-git', headSha: first.headSha, capturedAt: first.capturedAt },
    // Contribution provenance is already frozen in diff; these are engine-owned outputs.
    validationEvidence: await pinJudgeSharedWorkerEvidence(
      path.dirname(run.taskFile!),
      snapshot.validationEvidence.filter(
        ({ path: file }) => !['artifacts/diff.txt', 'artifacts/diff-stat.json'].includes(file),
      ),
      link.blind.proof && workerBundleRef
        ? (relativePath) => resolveFrozenBundleSourcePath(run, workerBundleRef, relativePath)
        : undefined,
    ),
  });
}

async function finalizeFrozenFirstOutputSnapshot(
  run: Run,
  packagePath: string,
  frozen: ResultPackageManifest,
): Promise<ResultPackageManifest> {
  const taskDir = path.dirname(run.taskFile!);
  const blind = run.engineState?.evalExperiment?.blind;
  const workerBundleRef =
    blind?.firstOutput?.artifactBundle ??
    (await readFrozenFirstOutputBundleRef(packagePath)) ??
    run.output?.artifactBundle ??
    run.artifactBundle;
  const currentBundleRef = run.artifactBundle ?? run.output?.artifactBundle;
  // Verify frozen worker paths directly against disk + frozen bundle so judge artifacts
  // can never displace frozen evidence past the 2,000-file directory scan cap. For proof
  // trials, readProofOutput() already verified the frozen bundle, so prefer it over later disk edits.
  const frozenActual = await resolveResultPackageArtifactsByPath(
    taskDir,
    run,
    frozen.validationEvidence.map(({ path: file }) => file),
    {
      bundleRef: workerBundleRef ?? null,
      preferBundle: Boolean((blind?.proof || blind?.fixTurn) && workerBundleRef),
    },
  );
  const verified = verifyFrozenEvidence(frozen, frozenActual, Boolean(blind?.fixTurn));
  const review = run.steps.find(({ name }) => name === 'review')?.outputs;
  const invalidSkipped =
    frozen.comparisonEligibility?.status === 'invalid' &&
    review?.skipped === true &&
    review.reason === 'eval-first-output-invalid';
  // A worker that blocked itself has no output to judge; its reason is frozen.
  const blockedSkipped =
    review?.skipped === true &&
    review.reason === 'eval-first-output-blocked' &&
    frozen.outcomeClaims.includes(`Worker blocked: ${review.blockedReason}`);
  const configSkipped = review?.skipped === true && review.reason === 'disabled-for-project';
  if (
    !invalidSkipped &&
    !blockedSkipped &&
    !configSkipped &&
    review?.verdict !== 'pass' &&
    review?.verdict !== 'issues'
  )
    throw new Error('The eval first-output judge has no completed verdict');
  const reviewPaths = Array.isArray(review.attempts)
    ? review.attempts.flatMap((attempt: unknown) =>
        isRecord(attempt) && Array.isArray(attempt.artifactPaths)
          ? attempt.artifactPaths.filter(
              (file: unknown): file is string => typeof file === 'string',
            )
          : [],
      )
    : [];
  const reviewEvidence = reviewPaths.length
    ? await resolveResultPackageArtifactsByPath(taskDir, run, reviewPaths, {
        bundleRef: currentBundleRef ?? null,
      })
    : [];
  return {
    ...(blind?.fixTurn ? firstOutputAfterFixTurn(frozen, verified.validationEvidence) : frozen),
    ...verified,
    ...(blind?.fixTurn ? { fixTurn: evalFixTurnForPackage(blind.fixTurn) } : {}),
    reviewEvidence,
  };
}

export async function finalizeEvalResultPackageForRun(
  run: Run,
): Promise<ResultPackageManifest | null> {
  const link = run.engineState?.evalExperiment;
  if (!link) {
    const staleEvalPackage = Object.prototype.hasOwnProperty.call(
      run.engineState ?? {},
      'evalPackage',
    );
    if (staleEvalPackage) {
      throw new Error(
        `Run ${run.id} uses removed engineState.evalPackage eval schema; recreate the experiment trial with eval.trial.start`,
      );
    }
    return null;
  }
  if (!run.taskFile) return null;

  const currentPackage = await readResultPackageManifest(link.packagePath);
  let finalized = currentPackage;
  if (currentPackage.status !== 'final') {
    const frozen = link.blind?.firstOutput ? await readFrozenEvalFirstOutputPackage(run) : null;
    if (link.blind?.firstOutput && !frozen)
      throw new Error('The eval first-output worker package is missing');
    const snapshot = frozen
      ? await finalizeFrozenFirstOutputSnapshot(run, link.packagePath, frozen)
      : await captureEvalPackage(run, currentPackage);
    finalized = await writeResultPackageManifest(link.packagePath, {
      ...snapshot,
      finalizedAt: new Date().toISOString(),
    });
  }

  await updateEvalExperimentManifest(link.experimentManifestPath, ({ trials }) => ({
    trials: trials.map((trial) => {
      if (trial.trialId !== link.trialId || trial.runId !== run.id) return trial;
      return {
        ...trial,
        status:
          run.status === 'failed' || run.status === 'cancelled'
            ? ('failed' as const)
            : ('final' as const),
        packageHash: finalized.packageHash,
        comparisonEligibility: finalized.comparisonEligibility,
        packagePath: link.packagePath,
        completedAt: new Date().toISOString(),
        ...((finalized.harnessProfile ?? trial.harnessProfile)
          ? { harnessProfile: finalized.harnessProfile ?? trial.harnessProfile }
          : {}),
        missingData: finalized.missingData,
      };
    }),
  }));

  return finalized;
}
