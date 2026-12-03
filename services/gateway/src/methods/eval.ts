import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type CandidateStrategy,
  type EvalBlindTrial,
  evalComparisonEligibility,
  type EvalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalExperimentManifest,
  type EvalExperimentSource,
  type EvalPackageAxes,
  type EvalPackageSource,
  type EvalProofInput,
  type EvalRubricManifest,
  type EvalSuiteCapGetParams,
  type EvalSuiteCapGetResult,
  type EvalSuiteCapUpdateParams,
  type EvalSuiteCapUpdateResult,
  evalTaskProfileFlow,
  type EvalTrialResultGetParams,
  type EvalTrialResultGetResult,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  type ExperimentTrial,
  type FamilyDiffProvenance,
  type FamilyInputCommitMetadata,
  type FamilyObservabilityArtifact,
  isEvalPackageAxes,
  isNativeProfileReference,
  isValidDomainName,
  normalizeSkillsSourceOverrideInput,
  type ResultPackageManifest,
  type Run,
  type RunStartRefSource,
  type SkillsSourceOverride,
  type TemplateProvenance,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';

import { getQueueSnapshot, tryDispatchNext } from '../backlog/dispatch-queue.js';
import { EVAL_TASK_FLOW, loadProjectVars, loadSlotVars } from '../core/config.js';
import { getOrchestratorTaskRoot } from '../core/index.js';
import {
  assertBlindProblem,
  FULL_COMMIT,
  referenceCommits,
  referenceInputMarkers,
  sourceComparisonDiff,
  stablePatchId,
} from '../evals/blind-inputs.js';
import {
  CANDIDATE_PACKAGE_FILENAME,
  computeCandidateStrategyFingerprint,
  computeExperimentKey,
  computeObjectiveHash,
  EXPERIMENT_MANIFEST_FILENAME,
  fileExists,
  packageIdFor,
  readEvalExperimentManifest,
  readResultPackageManifest,
  REFERENCE_PACKAGE_FILENAME,
  RESULT_PACKAGE_DIR,
  sha256Text,
  syntheticEvalTicket,
  unavailableDiff,
  visualEvidenceFromArtifacts,
  writeEvalExperimentManifest,
  writeJsonFile,
  writeResultPackageManifest,
} from '../evals/package-store.js';
import { resolveProofInput } from '../evals/proof-profile.js';
import { evalSuiteCapUsage, setEvalSuiteCap } from '../evals/suite-cap-store.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from '../evals/trial-validation.js';
import { resolveSkillsSourceOverrideForPlacement } from '../host-services/skills-source-override.js';
import { buildSmartBranch, ticketSlug } from '../intelligence/engine.js';
import { resolveReviewRunnerModel } from '../review/orchestrator.js';
import { getReviewConfig } from '../review/templates.js';
import { resolveProjectSourceDiffFilter } from '../run-engine/diff-artifacts.js';
import { isKnownRunner, resolveRequestedHarnessProfile } from '../runners/registry.js';
import { getRun, updateRun } from '../runs/store.js';
import { TEMPLATE_PROVENANCE_INPUT } from '../tasks/writer.js';

import {
  axesForTrialTransport,
  axesWithExecutionDefaults,
  harnessLifecycleForAxes,
  resolveCandidateTemplateProvenance,
} from './eval/candidate-setup.js';
import {
  type ResolvedEvalSource,
  resolveEvalSource,
  writeMergedPrInputs,
} from './eval/source-resolution.js';
import { buildBlindTicketData } from './eval/ticket-data.js';
import { runCreate } from './run.js';

const DEFAULT_RUBRIC_ID = 'eval-default';
const DEFAULT_RUBRIC_VERSION = '1';

function sourceSlug(source: EvalPackageSource): string {
  if (source.kind === 'merged-pr') return ticketSlug(`${source.repo}#${source.prNumber}`);
  if (source.kind === 'prior-run') return `run-${source.runId.slice(0, 8)}`;
  if (source.kind === 'package') return `package-${source.packageId.slice(0, 16)}`;
  return (
    ticketSlug(source.ref)
      .replace(/[^a-zA-Z0-9_.-]/g, '-')
      .slice(0, 80) || 'git-ref'
  );
}

function defaultRubric(
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  rubricId = DEFAULT_RUBRIC_ID,
  rubricVersion = DEFAULT_RUBRIC_VERSION,
): EvalRubricManifest {
  return {
    taskProfile,
    rubricId,
    rubricVersion,
    requiredEvidence: [
      { id: 'diff', label: 'Local diff captured', state: 'missing' },
      { id: 'report', label: 'Worker report captured', state: 'missing' },
      { id: 'visuals', label: 'Visual evidence captured when applicable', state: 'missing' },
    ],
  };
}

function commitMetadataFromDiff(diff: FamilyDiffProvenance): FamilyInputCommitMetadata | undefined {
  if (!diff.baseSha && !diff.headSha && !diff.baseRef && !diff.headRef) return undefined;
  const metadata: FamilyInputCommitMetadata = {
    ...(diff.repository ? { repository: diff.repository } : {}),
    ...(diff.baseRef ? { baseRef: diff.baseRef } : {}),
    ...(diff.baseSha ? { baseSha: diff.baseSha } : {}),
    ...(diff.headRef ? { headRef: diff.headRef } : {}),
    ...(diff.headSha ? { headSha: diff.headSha } : {}),
    capturedAt: diff.capturedAt ?? new Date().toISOString(),
    source: diff.repository || diff.prNumber ? 'github-pr' : 'local-git',
    ...(diff.missingReason ? { missingReason: diff.missingReason } : {}),
    ...(diff.error ? { error: diff.error } : {}),
  };
  if (typeof diff.prNumber === 'number') metadata.prNumber = diff.prNumber;
  return metadata;
}

function sourceBaseSha(source: EvalPackageSource): string | undefined {
  if (source.kind === 'merged-pr' || source.kind === 'git-ref') return source.baseSha;
  return undefined;
}

function packagedReferenceBase(referencePackage: ResultPackageManifest): string | undefined {
  return (
    referencePackage.baseline?.baseSha ??
    sourceBaseSha(referencePackage.source) ??
    referencePackage.diff.baseSha
  );
}

function candidateStartRefForReferencePackage(
  params: Pick<EvalTrialStartParams, 'startRef'>,
  referencePackage: ResultPackageManifest,
  proof?: EvalProofInput,
): { requestedRef: string; source: RunStartRefSource; auto: boolean } {
  const base = proof?.source.headSha ?? packagedReferenceBase(referencePackage);
  if (!base || !FULL_COMMIT.test(base))
    throw new Error("A blind trial requires the reference package's verified full base commit.");
  if (params.startRef?.trim() && params.startRef.trim() !== base)
    throw new Error("A blind trial must start at the reference package's verified base commit.");
  return { requestedRef: base, source: { kind: 'manual' }, auto: !params.startRef?.trim() };
}

async function referenceDiffText(
  reference: ResultPackageManifest,
  evalRoot: string,
): Promise<string> {
  if (!reference.diff.artifactPath)
    throw new Error('A native reference diff is required for a blind trial.');
  const roots = [evalRoot];
  if (reference.source.kind === 'package' && reference.source.packagePath)
    roots.push(path.dirname(path.dirname(path.dirname(reference.source.packagePath))));
  if (reference.source.kind === 'prior-run' && reference.source.taskFile)
    roots.push(path.dirname(reference.source.taskFile));
  for (const root of roots) {
    const file = path.resolve(root, reference.diff.artifactPath);
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error('Reference diff must be a retained package artifact.');
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('The retained reference diff is unavailable; recreate the reference package.');
}

function buildReferencePackage(input: {
  project: string;
  familyId: string;
  objectiveHash: string;
  taskProfile: EvalExperimentCreateParams['taskProfile'];
  proof?: EvalProofInput;
  experimentKey: string;
  resolved: ResolvedEvalSource;
  contextArtifacts: FamilyObservabilityArtifact[];
  existingPackage?: ResultPackageManifest;
}): ResultPackageManifest {
  if (input.existingPackage) {
    return {
      ...input.existingPackage,
      packageId: packageIdFor({ experimentKey: input.experimentKey, role: 'reference' }),
      packageHash: '',
      role: 'reference',
      source: input.resolved.source,
      project: input.project,
      familyId: input.familyId,
      objectiveHash: input.objectiveHash,
      taskProfile: input.taskProfile,
      ...(input.proof ? { proof: input.proof } : {}),
      baseline: input.existingPackage.baseline ?? commitMetadataFromDiff(input.resolved.diff),
      head: input.existingPackage.head,
      validationEvidence: [...input.contextArtifacts, ...input.existingPackage.validationEvidence],
    };
  }
  const commitMetadata = commitMetadataFromDiff(input.resolved.diff);
  const visualEvidence = visualEvidenceFromArtifacts(input.resolved.packageArtifacts, {
    id: 'eval-reference',
  });
  const missingData = ['rubric-unreviewed'];
  if (input.resolved.diff.available === false) missingData.unshift('reference-diff-missing');
  if (visualEvidence.length === 0)
    missingData.splice(missingData.length - 1, 0, 'visual-evidence-missing');
  return {
    version: 1,
    kind: 'result-package',
    packageId: packageIdFor({ experimentKey: input.experimentKey, role: 'reference' }),
    packageHash: '',
    status: 'final',
    createdAt: new Date().toISOString(),
    finalizedAt: new Date().toISOString(),
    project: input.project,
    familyId: input.familyId,
    objectiveHash: input.objectiveHash,
    taskProfile: input.taskProfile,
    ...(input.proof ? { proof: input.proof } : {}),
    source: input.resolved.source,
    role: 'reference',
    ...(commitMetadata ? { baseline: commitMetadata } : {}),
    diff: input.resolved.diff,
    axes: {},
    visualEvidence,
    validationEvidence: [...input.contextArtifacts, ...input.resolved.packageArtifacts],
    reviewEvidence: [],
    outcomeClaims: [],
    evidenceRequirements: defaultRubric(input.taskProfile).requiredEvidence,
    missingData,
  };
}

function caseIdFor(
  source: EvalPackageSource,
  objectiveHash: string,
  datasetItemId?: string,
): string {
  if (datasetItemId?.trim()) return ticketSlug(datasetItemId).slice(0, 80);
  return `case-${sourceSlug(source).slice(0, 40)}-${objectiveHash.slice(0, 8)}`;
}

function buildEvalRoot(
  project: string,
  projectJson: Record<string, unknown>,
  source: EvalPackageSource,
  experimentKey: string,
): string {
  return path.join(
    getOrchestratorTaskRoot(project, projectJson),
    EVAL_TASK_FLOW,
    `${sourceSlug(source)}-${experimentKey.slice(0, 12)}`,
  );
}

export async function evalExperimentCreate(
  params: EvalExperimentCreateParams,
): Promise<EvalExperimentCreateResult> {
  if (!params.project) throw new Error('Missing required field: project');
  if (!params.source) throw new Error('Missing required field: source');
  if (!['dev', 'fix-bug', 'proof'].includes(params.taskProfile))
    throw new Error('taskProfile must be dev, fix-bug or proof');
  if (
    params.taskProfile !== 'proof' &&
    (params.acceptanceCriteria !== undefined ||
      params.qaProfileId !== undefined ||
      params.qaInputs !== undefined)
  )
    throw new Error('acceptanceCriteria and QA selection are only valid for proof evals.');

  const { resolved, package: existingPackage } = await resolveEvalSource(
    params.project,
    params.source,
  );
  const proofResolution =
    params.taskProfile === 'proof'
      ? await resolveProofInput(params, resolved, existingPackage)
      : undefined;
  const proof = proofResolution?.proof;
  if (proofResolution) {
    resolved.diffText = proofResolution.diffText;
    resolved.diff = {
      ...resolved.diff,
      available: true,
      source: 'artifact',
      baseSha: proofResolution.proof.source.baseSha,
      headSha: proofResolution.proof.source.headSha,
      artifactPath: 'inputs/reference-diff.txt',
    };
  }
  const rubricId = params.rubricId ?? DEFAULT_RUBRIC_ID;
  const rubricVersion = params.rubricVersion ?? DEFAULT_RUBRIC_VERSION;
  const objectiveHash =
    params.objectiveHash ??
    computeObjectiveHash({
      project: params.project,
      source: resolved.source,
      taskProfile: params.taskProfile,
      objective: params.objective,
    });
  const experimentKey = computeExperimentKey({
    project: params.project,
    source: resolved.source,
    taskProfile: params.taskProfile,
    objectiveHash,
    rubricId,
    rubricVersion,
    proof,
    datasetId: params.datasetId,
    datasetItemId: params.datasetItemId,
  });

  const experimentId = `experiment-${experimentKey.slice(0, 20)}`;
  const familyId = params.familyId ?? experimentId;
  const evalCaseId = caseIdFor(resolved.source, objectiveHash, params.datasetItemId);
  const projectVars = await loadProjectVars(params.project);
  const evalRoot = buildEvalRoot(
    params.project,
    projectVars.projectJson as Record<string, unknown>,
    resolved.source,
    experimentKey,
  );
  const experimentManifestPath = path.join(evalRoot, 'artifacts', EXPERIMENT_MANIFEST_FILENAME);
  const referencePackagePath = path.join(
    evalRoot,
    'artifacts',
    RESULT_PACKAGE_DIR,
    REFERENCE_PACKAGE_FILENAME,
  );

  // Eval creation currently runs through a single gateway writer. If eval
  // dispatch becomes distributed, replace this read path with an atomic
  // create-or-read primitive.
  if (await fileExists(experimentManifestPath)) {
    const experimentManifest = await readEvalExperimentManifest(experimentManifestPath);
    if (experimentManifest.experimentKey !== experimentKey) {
      throw new Error(
        `Existing eval experiment manifest at ${experimentManifestPath} has stale experimentKey ${experimentManifest.experimentKey}; expected ${experimentKey}. Delete the stale eval experiment directory and recreate it with eval.experiment.create.`,
      );
    }
    let currentManifest = experimentManifest;
    if (
      currentManifest.datasetId !== params.datasetId ||
      currentManifest.datasetItemId !== params.datasetItemId ||
      (!currentManifest.case.problemStatement && Boolean(params.objective?.trim()))
    ) {
      currentManifest = {
        ...currentManifest,
        datasetId: params.datasetId,
        datasetItemId: params.datasetItemId,
        case: {
          ...currentManifest.case,
          problemStatement: currentManifest.case.problemStatement ?? params.objective?.trim(),
        },
        updatedAt: new Date().toISOString(),
      };
      await writeEvalExperimentManifest(experimentManifestPath, currentManifest);
    }
    return {
      experimentId: currentManifest.experimentId,
      experimentKey: currentManifest.experimentKey,
      familyId: currentManifest.familyId,
      experimentManifestPath,
      experimentManifest: currentManifest,
      referencePackage: await readResultPackageManifest(currentManifest.case.referencePackagePath),
      referencePackagePath: currentManifest.case.referencePackagePath,
    };
  }

  await mkdir(path.join(evalRoot, 'artifacts', RESULT_PACKAGE_DIR), { recursive: true });
  const contextArtifacts = await writeMergedPrInputs(evalRoot, resolved);

  const referencePackage = await writeResultPackageManifest(
    referencePackagePath,
    buildReferencePackage({
      project: params.project,
      familyId,
      objectiveHash,
      taskProfile: params.taskProfile,
      proof,
      experimentKey,
      resolved,
      contextArtifacts,
      existingPackage,
    }),
  );

  const experimentManifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId,
    experimentKey,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    project: params.project,
    familyId,
    datasetId: params.datasetId,
    datasetItemId: params.datasetItemId,
    case: {
      caseId: evalCaseId,
      source: resolved.source,
      taskProfile: params.taskProfile,
      ...(proof ? { proof } : {}),
      objectiveHash,
      problemStatement: params.objective?.trim() || undefined,
      referencePackageId: referencePackage.packageId,
      referencePackageHash: referencePackage.packageHash,
      referencePackagePath,
      label: resolved.referenceLabel,
    },
    rubric: defaultRubric(params.taskProfile, rubricId, rubricVersion),
    candidateStrategies: [],
    trials: [],
    missingData: referencePackage.missingData,
  };
  await writeEvalExperimentManifest(experimentManifestPath, experimentManifest);

  return {
    experimentId,
    experimentKey,
    familyId,
    experimentManifestPath,
    experimentManifest,
    referencePackage,
    referencePackagePath,
  };
}

function strategyIdFor(candidateStrategyFingerprint: string): string {
  return `strategy-${candidateStrategyFingerprint.slice(0, 12)}`;
}

function trialIdFor(candidateStrategyFingerprint: string, trialSuffix?: string): string {
  const suffix = trialSuffix ? `-${trialSuffix}` : '';
  return `trial-${candidateStrategyFingerprint.slice(0, 12)}${suffix}`;
}

export function candidateVariant(
  params: Pick<EvalTrialStartParams, 'variant' | 'label'>,
  candidateStrategyFingerprint: string,
  trialId?: string,
): string {
  const requested = (params.variant ?? params.label)?.trim();
  const fingerprintSuffix = candidateStrategyFingerprint.slice(0, 8);
  const trialSlug = trialId
    ? ticketSlug(trialId)
        .replace(/[^a-zA-Z0-9_.-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[_.-]+|[_.-]+$/g, '')
        .slice(0, 16)
    : '';
  const trialSegment = trialSlug ? `-${trialSlug}` : '';
  const invariantSuffix = `-${fingerprintSuffix}${trialSegment}`;
  const baseBudget = Math.max(1, 48 - invariantSuffix.length);
  const base =
    (requested ? ticketSlug(requested) : 'eval')
      .replace(/[^a-zA-Z0-9_.-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^[_.-]+|[_.-]+$/g, '')
      .slice(0, baseBudget)
      .replace(/[_.-]+$/g, '') || 'eval';
  return `${base}${invariantSuffix}`;
}

// Keep strict admission in sync with the protocol, including queued trial payloads.
const EVAL_TRIAL_START_PARAMS: Record<keyof EvalTrialStartParams, true> = {
  project: true,
  experimentManifestPath: true,
  axes: true,
  candidateTemplatePath: true,
  source: true,
  label: true,
  startRef: true,
  runner: true,
  harnessProfile: true,
  model: true,
  transport: true,
  nativeProfile: true,
  review: true,
  reviewRunner: true,
  reviewModel: true,
  effort: true,
  app: true,
  domain: true,
  prepareProfile: true,
  skillsSourceOverride: true,
  skillsRef: true,
  slotId: true,
  allowedSlots: true,
  safetyTier: true,
  variant: true,
  repeat: true,
  trialId: true,
  capGroupId: true,
  suiteId: true,
};

function assertEvalTrialStartParams(params: EvalTrialStartParams): void {
  if (!params || typeof params !== 'object' || Array.isArray(params))
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} expected an object`);
  if (
    params.candidateTemplatePath !== undefined &&
    (typeof params.candidateTemplatePath !== 'string' || !params.candidateTemplatePath.trim())
  )
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} candidateTemplatePath must be a non-empty string`,
    );
  const unknown = Object.keys(params).filter((key) => !Object.hasOwn(EVAL_TRIAL_START_PARAMS, key));
  if (unknown.length)
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} unknown key(s): ${unknown.join(', ')}; allowed: ${Object.keys(EVAL_TRIAL_START_PARAMS).join(', ')}`,
    );
  if (params.review !== undefined && params.review !== false)
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} review must be false`);
  if (
    params.review === false &&
    (params.reviewRunner !== undefined || params.reviewModel !== undefined)
  )
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} review:false cannot be combined with reviewRunner or reviewModel`,
    );
  if (!params.project?.trim())
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing project`);
  if (!params.experimentManifestPath?.trim())
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing experimentManifestPath`);
  if (!params.axes || typeof params.axes !== 'object')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} missing axes`);
  if (!isEvalPackageAxes(params.axes))
    throw new Error('Invalid candidate axes: expected EvalPackageAxes');
  if (
    params.transport !== undefined &&
    params.transport !== 'tmux' &&
    params.transport !== 'native'
  )
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} transport must be tmux or native`);
  if (params.nativeProfile !== undefined && params.transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  if (params.nativeProfile !== undefined && !isNativeProfileReference(params.nativeProfile))
    throw new Error('Invalid native profile reference');
  trialPrepareProfile(params);
  trialDomain(params);
  trialSkillsSource(params);
}

/** Same fail-closed normalization as `run.create`; the trial accepts only the path string form. */
function trialSkillsSource(params: EvalTrialStartParams): SkillsSourceOverride | undefined {
  if (params.skillsSourceOverride !== undefined && typeof params.skillsSourceOverride !== 'string')
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} skillsSourceOverride must be an absolute local path string`,
    );
  try {
    return normalizeSkillsSourceOverrideInput(params);
  } catch (error) {
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} ${(error as Error).message}`, {
      cause: error,
    });
  }
}

function trialDomain(params: EvalTrialStartParams): string | undefined {
  if (params.domain === undefined) return undefined;
  if (typeof params.domain !== 'string')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} domain must be a string`);
  const domain = params.domain.trim();
  if (!domain) return undefined;
  if (!isValidDomainName(domain))
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} domain must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)`,
    );
  return domain;
}

function trialPrepareProfile(params: EvalTrialStartParams): string | undefined {
  if (params.prepareProfile === undefined) return undefined;
  if (typeof params.prepareProfile !== 'string')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} prepareProfile must be a string`);
  const profile = params.prepareProfile.trim();
  return profile || undefined;
}

async function resolveCandidateSource(
  project: string,
  source: EvalExperimentSource | undefined,
): Promise<EvalPackageSource | undefined> {
  if (!source) return undefined;
  return (await resolveEvalSource(project, source)).resolved.source;
}

function trialSuffixFor(
  params: EvalTrialStartParams,
  explicitTrialId: string | undefined,
): string | undefined {
  if (explicitTrialId) return ticketSlug(explicitTrialId).slice(0, 40);
  if (params.repeat) return randomUUID().slice(0, 8);
  return undefined;
}

async function existingTrialStartResult(input: {
  existingTrial: ExperimentTrial | undefined;
  params: EvalTrialStartParams;
  explicitTrialId: string | undefined;
  experimentManifest: EvalExperimentManifest;
  strategyId: string;
  trialId: string;
  candidateStrategyFingerprint: string;
}): Promise<EvalTrialStartResult | undefined> {
  if (!input.existingTrial) return undefined;
  if (input.params.repeat && !input.explicitTrialId) return undefined;

  const existingRun = input.existingTrial.runId ? getRun(input.existingTrial.runId) : undefined;
  const existingTaskPath = existingRun?.taskFile ?? undefined;
  if (!input.existingTrial.packagePath) {
    throw new Error(`Existing trial has no package path: ${input.existingTrial.trialId}`);
  }
  return {
    experimentId: input.experimentManifest.experimentId,
    experimentKey: input.experimentManifest.experimentKey,
    deduped: true,
    strategyId: input.strategyId,
    trialId: input.trialId,
    candidateStrategyFingerprint: input.candidateStrategyFingerprint,
    experimentManifestPath: input.params.experimentManifestPath,
    experimentManifest: input.experimentManifest,
    candidatePackage: await readResultPackageManifest(input.existingTrial.packagePath),
    candidatePackagePath: input.existingTrial.packagePath,
    run: existingRun,
    taskPath: existingTaskPath,
    artifactDir: existingTaskPath
      ? path.join(path.dirname(existingTaskPath), 'artifacts')
      : undefined,
  };
}

function candidateDirectoryName(
  candidateStrategyFingerprint: string,
  trialSuffix?: string,
): string {
  const suffix = trialSuffix ? `-${trialSuffix}` : '';
  return `${candidateStrategyFingerprint.slice(0, 12)}${suffix}`;
}

function candidateMissingData(axes: EvalPackageAxes, templateMissingData: string[]): string[] {
  const missingData = [
    'candidate-run-pending',
    'eval-diff-pending',
    'visual-evidence-missing',
    'rubric-unreviewed',
  ];
  if (axes.harness) {
    missingData.push(
      'harness-install-pending',
      'harness-verify-pending',
      'harness-cleanup-pending',
    );
  }
  missingData.push(...templateMissingData);
  return missingData;
}

async function writeCandidateInputs(input: {
  candidateDir: string;
  experimentManifestPath: string;
  referencePackagePath: string;
  referencePackageHash: string;
  candidatePackagePath: string;
  strategyId: string;
  trialId: string;
  candidateStrategyFingerprint: string;
  startRef: string;
  startRefAuto: boolean;
  axes: EvalPackageAxes;
  templateContent?: string;
  templateProvenance?: TemplateProvenance;
}): Promise<void> {
  await writeJsonFile(path.join(input.candidateDir, 'inputs', 'eval-source.json'), {
    experimentManifestPath: input.experimentManifestPath,
    referencePackagePath: input.referencePackagePath,
    referencePackageHash: input.referencePackageHash,
    candidatePackagePath: input.candidatePackagePath,
    strategyId: input.strategyId,
    trialId: input.trialId,
    candidateStrategyFingerprint: input.candidateStrategyFingerprint,
    startRef: input.startRef,
  });
  await writeJsonFile(path.join(input.candidateDir, 'inputs', 'candidate-axes.json'), input.axes);
  if (input.templateContent) {
    await writeFile(
      path.join(input.candidateDir, 'inputs', 'candidate-template.md'),
      input.templateContent,
      'utf-8',
    );
  }
  if (input.templateProvenance) {
    await writeJsonFile(
      path.join(input.candidateDir, TEMPLATE_PROVENANCE_INPUT),
      input.templateProvenance,
    );
  }
  if (input.startRef) {
    await writeJsonFile(path.join(input.candidateDir, 'inputs', 'candidate-start-ref.json'), {
      requestedRef: input.startRef,
      source: input.startRefAuto ? 'eval-reference' : 'eval-candidate',
    });
  }
}

export async function evalTrialStart(
  params: EvalTrialStartParams,
  emit: (event: string, payload: unknown) => void,
  options: {
    beforeCreate?: () => void;
    /** Sync stamp immediately after in-memory createRun (before awaitPersist). */
    afterCreateSync?: (run: import('@farmslot/protocol').Run) => void;
    /** Await durable queue stamp after afterCreateSync, before run JSON persist. */
    durableStamp?: (run: import('@farmslot/protocol').Run) => void | Promise<void>;
    /** Await run JSON write after create (queue claim handoff). */
    awaitPersist?: boolean;
    /** Called after durable createRun succeeds, before post-create package writes. */
    afterCreate?: (run: import('@farmslot/protocol').Run) => void | Promise<void>;
  } = {},
): Promise<EvalTrialStartResult> {
  assertEvalTrialStartParams(params);
  for (const key of ['reviewRunner', 'reviewModel'] as const) {
    const value = params[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim()))
      throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} ${key} must be a non-empty string`);
  }
  if (params.reviewRunner !== undefined && !isKnownRunner(params.reviewRunner))
    throw new Error(`Unknown review runner: ${params.reviewRunner}`);
  const requestedHarness =
    params.harnessProfile !== undefined
      ? resolveRequestedHarnessProfile(
          params.runner ?? params.axes.runner?.name,
          params.harnessProfile,
        )
      : undefined;
  const experimentManifest = await readEvalExperimentManifest(params.experimentManifestPath);
  if (experimentManifest.project !== params.project)
    throw new Error(
      `Experiment manifest project mismatch: expected ${params.project}, got ${experimentManifest.project}`,
    );
  const evalCase = experimentManifest.case;
  const referencePackage = await readResultPackageManifest(evalCase.referencePackagePath);
  const proof = evalCase.proof;
  if (evalCase.taskProfile === 'proof') {
    if (!proof || !isDeepStrictEqual(proof, referencePackage.proof))
      throw new Error('Frozen proof admission differs from its reference input.');
    if (params.source)
      throw new Error('Proof trials cannot override the supplied implementation source.');
    if (params.skillsSourceOverride !== undefined || params.skillsRef !== undefined)
      throw new Error('Proof trials cannot override the Skills source.');
    const expected = computeExperimentKey({
      project: experimentManifest.project,
      source: evalCase.source,
      taskProfile: evalCase.taskProfile,
      proof,
      objectiveHash: evalCase.objectiveHash,
      rubricId: experimentManifest.rubric.rubricId,
      rubricVersion: experimentManifest.rubric.rubricVersion,
      datasetItemId: experimentManifest.datasetItemId,
    });
    if (expected !== experimentManifest.experimentKey)
      throw new Error('Frozen proof experiment input identity changed.');
  }
  const candidateStartRef = candidateStartRefForReferencePackage(params, referencePackage, proof);
  const axesDefaults = axesWithExecutionDefaults(params.axes, params);
  const domain = trialDomain(params);
  const skillsSource = trialSkillsSource(params);
  // Resolve once so the candidate template, package provenance and run share one snapshot.
  const skillsSourceOverride = skillsSource
    ? await resolveSkillsSourceOverrideForPlacement(skillsSource, {
        project: params.project,
        allowedSlots: params.allowedSlots,
        slotVars: params.slotId ? await loadSlotVars(params.slotId) : undefined,
      })
    : undefined;
  const templateResolution = await resolveCandidateTemplateProvenance(
    params.project,
    evalCase.taskProfile,
    axesDefaults,
    proof,
    params.candidateTemplatePath
      ? path.resolve(path.dirname(params.experimentManifestPath), params.candidateTemplatePath)
      : undefined,
    domain,
    skillsSourceOverride,
  );
  const axes = axesForTrialTransport(templateResolution.axes, params.transport);
  if (!isEvalPackageAxes(axes)) throw new Error('Invalid candidate axes: expected EvalPackageAxes');
  const harnessLifecycle = harnessLifecycleForAxes(params.project, axes);
  const candidateSource = await resolveCandidateSource(params.project, params.source);
  const prepareProfile = trialPrepareProfile(params);
  const candidateStrategyFingerprint = computeCandidateStrategyFingerprint({
    axes,
    source: candidateSource,
    startRef: candidateStartRef.requestedRef,
    taskProfile: evalCase.taskProfile,
    prepareProfile,
    domain,
    ...(requestedHarness ? { harnessProfile: requestedHarness.profile.id } : {}),
    ...(skillsSourceOverride
      ? { skillsSource: toPortableSkillsSourceOverride(skillsSourceOverride) }
      : {}),
  });
  const explicitTrialId = params.trialId?.trim() || undefined;
  const strategyId = strategyIdFor(candidateStrategyFingerprint);
  const trialSuffix = trialSuffixFor(params, explicitTrialId);
  const trialId = trialIdFor(candidateStrategyFingerprint, trialSuffix);
  const variant = candidateVariant(params, candidateStrategyFingerprint, trialSuffix);

  const existingTrial = experimentManifest.trials.find(
    (trial) =>
      trial.caseId === evalCase.caseId &&
      trial.strategyId === strategyId &&
      trial.trialId === trialId,
  );
  const reviewer =
    params.reviewRunner !== undefined || params.reviewModel !== undefined
      ? resolveReviewRunnerModel(await getReviewConfig(params.project), {
          reviewRunner: params.reviewRunner,
          model: params.reviewModel,
        })
      : undefined;
  const reviewOverride = reviewer
    ? { reviewRunner: reviewer.reviewRunner, reviewModel: reviewer.model }
    : params.review === false
      ? { review: false as const }
      : {};

  if (
    existingTrial &&
    ((params.review === false && existingTrial.review !== false) ||
      (reviewer &&
        (existingTrial.review === false ||
          existingTrial.reviewRunner !== reviewer.reviewRunner ||
          existingTrial.reviewModel !== reviewer.model)))
  )
    throw new Error(
      `Reviewer override conflicts with retained trial ${trialId}; start a new trial to change its reviewer.`,
    );
  const dedupedResult = await existingTrialStartResult({
    existingTrial,
    params,
    explicitTrialId,
    experimentManifest,
    strategyId,
    trialId,
    candidateStrategyFingerprint,
  });
  if (dedupedResult) return dedupedResult;

  const evalRoot = path.dirname(path.dirname(params.experimentManifestPath));
  const allowed = proof
    ? [proof.source.baseSha, proof.source.headSha].flatMap((sha) => [sha, sha.slice(0, 7)])
    : [];
  const markers = referenceInputMarkers(
    referencePackage,
    params.experimentManifestPath,
    evalCase.referencePackagePath,
  ).filter((marker) => !allowed.includes(marker));
  const problem = assertBlindProblem(evalCase.problemStatement, markers);
  const { sourceFilter } = await resolveProjectSourceDiffFilter(params.project);
  const rawDiff = await referenceDiffText(referencePackage, evalRoot);
  if (proof && sha256Text(rawDiff) !== proof.source.diffSha256)
    throw new Error('Supplied implementation diff changed after proof admission.');
  const referencePatchId = await stablePatchId(
    proof ? rawDiff : sourceComparisonDiff(rawDiff, sourceFilter),
  );
  const commits = referenceCommits(referencePackage).filter(
    (sha) => !proof || ![proof.source.baseSha, proof.source.headSha].includes(sha),
  );
  if (!referencePatchId || (!proof && commits.length === 0))
    throw new Error('A blind trial requires a nonempty reference patch and head identity.');
  const blind: EvalBlindTrial = {
    version: 1,
    ...(proof ? {} : { executionPolicy: 'normal-slot' }),
    baseSha: candidateStartRef.requestedRef,
    problemDigest: sha256Text(problem),
    referenceCommits: commits,
    referencePatchId,
    forbiddenInputs: markers,
    ...(proof ? { proof } : {}),
  };
  const candidateDir = path.join(
    evalRoot,
    'candidates',
    candidateDirectoryName(candidateStrategyFingerprint, trialSuffix),
  );
  const artifactsDir = path.join(candidateDir, 'artifacts');
  const packageDir = path.join(artifactsDir, RESULT_PACKAGE_DIR);
  const candidatePackagePath = path.join(packageDir, CANDIDATE_PACKAGE_FILENAME);
  await mkdir(packageDir, { recursive: true });

  const candidatePackageDraft = await writeResultPackageManifest(candidatePackagePath, {
    version: 1,
    kind: 'result-package',
    packageId: packageIdFor({
      experimentKey: experimentManifest.experimentKey,
      role: 'candidate',
      candidateStrategyFingerprint,
      trialId,
    }),
    packageHash: '',
    status: 'draft',
    comparisonEligibility: { status: 'pending', reason: 'First output has not been captured.' },
    createdAt: new Date().toISOString(),
    project: params.project,
    familyId: experimentManifest.familyId,
    objectiveHash: evalCase.objectiveHash,
    taskProfile: evalCase.taskProfile,
    ...(proof ? { proof } : {}),
    source: candidateSource ?? referencePackage.source,
    productRef: {
      requestedRef: candidateStartRef.requestedRef,
      source: candidateStartRef.auto ? 'eval-reference' : 'eval-candidate',
    },
    role: 'candidate',
    diff: unavailableDiff('eval-diff-pending'),
    axes,
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    evidenceRequirements: experimentManifest.rubric.requiredEvidence,
    templateProvenance: templateResolution.provenance,
    harnessLifecycle,
    missingData: candidateMissingData(axes, templateResolution.missingData),
  });

  await writeCandidateInputs({
    candidateDir,
    experimentManifestPath: params.experimentManifestPath,
    referencePackagePath: evalCase.referencePackagePath,
    referencePackageHash: referencePackage.packageHash,
    candidatePackagePath,
    strategyId,
    trialId,
    candidateStrategyFingerprint,
    startRef: candidateStartRef.requestedRef,
    startRefAuto: candidateStartRef.auto,
    axes,
    templateContent: templateResolution.templateContent,
    templateProvenance: templateResolution.provenance,
  });

  const flowType = evalTaskProfileFlow(evalCase.taskProfile);
  const ticketOrPr = syntheticEvalTicket(experimentManifest.experimentKey);
  const branch = buildSmartBranch(
    flowType,
    ticketOrPr,
    `eval-${candidateStrategyFingerprint.slice(0, 8)}`,
    undefined,
    variant,
  );
  const ticketData = buildBlindTicketData(problem, proof?.acceptanceCriteria);
  const evalEngineState = {
    evalExperiment: {
      ...reviewOverride,
      ...(params.candidateTemplatePath && templateResolution.executionTemplate
        ? {
            candidateTemplate: {
              path: path.join(candidateDir, 'inputs', 'candidate-template.md'),
              reference: templateResolution.executionTemplate,
            },
          }
        : {}),
      blind,
      capGroupId: params.capGroupId,
      suiteId: params.suiteId,
      experimentId: experimentManifest.experimentId,
      experimentKey: experimentManifest.experimentKey,
      experimentManifestPath: params.experimentManifestPath,
      packagePath: candidatePackagePath,
      candidateStrategyFingerprint,
      trialId,
    },
  };

  const result = await runCreate(
    {
      flowType,
      ...(proof ? { qaProfileId: proof.qa.profile.id, qaInputs: proof.qa.inputs } : {}),
      project: params.project,
      ticketOrPr,
      familyId: experimentManifest.familyId,
      familyRootTicketOrPr: ticketOrPr,
      branch,
      ticketData,
      engineState: evalEngineState,
      // QA prepare derives its checkout ref from the frozen qaSource below;
      // caller startRef is reserved for dev/fix-bug comparison admission.
      ...(proof
        ? {}
        : {
            startRef: candidateStartRef.requestedRef,
            startRefSource: candidateStartRef.source,
          }),
      completionPolicy: 'artifact-only',
      lane: 'comparison',
      variant,
      slotId: params.slotId,
      allowedSlots: params.allowedSlots,
      runner: params.runner ?? requestedHarness?.runner,
      ...(requestedHarness ? { harnessProfile: requestedHarness.profile.id } : {}),
      model: params.model,
      effort: params.effort,
      ...(params.transport ? { transport: params.transport } : {}),
      ...(params.nativeProfile ? { nativeProfile: params.nativeProfile } : {}),
      ...(prepareProfile ? { prepareProfile } : {}),
      ...(domain ? { domain } : {}),
      ...(skillsSource ? { skillsSourceOverride: skillsSource } : {}),
      app: params.app,
      safetyTier: params.safetyTier,
      // A blind trial has no operator to answer a gate, whatever its template's default mode.
      mode: 'autonomous',
      executionTemplateId: templateResolution.executionTemplate?.id,
      taskTemplate: templateResolution.taskTemplate?.variant
        ? templateResolution.taskTemplate
        : undefined,
    },
    emit,
    {
      ...(proof
        ? {
            expectedQa: {
              profileId: proof.qa.profile.id,
              profile: proof.qa.profile,
              templateId: proof.qa.profile.template_id,
              inputs: proof.qa.inputs,
            },
          }
        : {}),
      expectedExecutionTemplate: params.slotId ? templateResolution.executionTemplate : undefined,
      ...(skillsSourceOverride ? { expectedSkillsSourceOverride: skillsSourceOverride } : {}),
      beforeCreate: options.beforeCreate,
      afterCreateSync: (run) => {
        if (proof) run.qaSource = { baseSha: proof.source.baseSha, headSha: proof.source.headSha };
        // A queued trial has no slot yet. Retain the selected snapshot so final
        // admission and task writing can reject a changed template later.
        if (templateResolution.executionTemplate)
          run.executionTemplate = structuredClone(templateResolution.executionTemplate);
        options.afterCreateSync?.(run);
      },
      durableStamp: options.durableStamp,
      awaitPersist: options.awaitPersist,
    },
  );

  // Handoff complete: drop the queue claim/row before package-manifest awaits so a
  // post-create failure cannot re-release a row and redispatch a second run.
  await options.afterCreate?.(result.run);

  const run = updateRun(result.run.id, {
    summary: `${flowType === 'fix-bug' ? 'Bugfix' : 'Dev'} eval replay ${candidateStrategyFingerprint.slice(0, 8)} for ${experimentManifest.experimentId}`,
    templateProvenance: templateResolution.provenance ?? null,
  });

  const resolvedHarnessProfile = run.harnessProfile;
  const candidatePackage = await writeResultPackageManifest(candidatePackagePath, {
    ...candidatePackageDraft,
    runId: run.id,
    familyId: run.familyId,
    ...(resolvedHarnessProfile ? { harnessProfile: resolvedHarnessProfile } : {}),
  });
  const candidateStrategy: CandidateStrategy = {
    strategyId,
    label: params.label ?? `candidate ${candidateStrategyFingerprint.slice(0, 8)}`,
    axes,
    candidateStrategyFingerprint,
  };
  const trial: ExperimentTrial = {
    ...reviewOverride,
    trialId,
    strategyId,
    caseId: evalCase.caseId,
    status: 'running',
    runId: run.id,
    packageId: candidatePackage.packageId,
    packageHash: candidatePackage.packageHash,
    packagePath: candidatePackagePath,
    startedAt: run.createdAt,
    ...(resolvedHarnessProfile ? { harnessProfile: resolvedHarnessProfile } : {}),
    missingData: candidatePackage.missingData,
  };
  const updatedEvalExperimentManifest: EvalExperimentManifest = {
    ...experimentManifest,
    updatedAt: new Date().toISOString(),
    candidateStrategies: experimentManifest.candidateStrategies.some(
      (strategy) => strategy.strategyId === strategyId,
    )
      ? experimentManifest.candidateStrategies
      : [...experimentManifest.candidateStrategies, candidateStrategy],
    trials: [...experimentManifest.trials, trial],
  };
  await writeEvalExperimentManifest(params.experimentManifestPath, updatedEvalExperimentManifest);
  await writeEvalExperimentManifest(
    path.join(artifactsDir, EXPERIMENT_MANIFEST_FILENAME),
    updatedEvalExperimentManifest,
  );

  return {
    experimentId: updatedEvalExperimentManifest.experimentId,
    experimentKey: updatedEvalExperimentManifest.experimentKey,
    deduped: false,
    strategyId,
    trialId,
    candidateStrategyFingerprint,
    experimentManifestPath: params.experimentManifestPath,
    experimentManifest: updatedEvalExperimentManifest,
    candidatePackage,
    candidatePackagePath,
    run,
    taskPath: run.taskFile ?? undefined,
    artifactDir: run.taskFile ? path.join(path.dirname(run.taskFile), 'artifacts') : artifactsDir,
  };
}

export async function evalTrialResultGet(
  params: EvalTrialResultGetParams,
): Promise<EvalTrialResultGetResult> {
  const runId = params.runId?.trim();
  if (!runId) throw new Error('Invalid eval.trial.result.get params: missing runId');
  const run = getRun(runId);
  if (!run) throw new Error(`Eval trial run not found: ${runId}`);
  const link = run.engineState?.evalExperiment;
  if (!link) throw new Error(`Run ${runId} is not linked to an eval experiment`);
  const candidatePackage = await readResultPackageManifest(link.packagePath);
  const experimentManifest = await readEvalExperimentManifest(link.experimentManifestPath);
  return {
    run,
    candidatePackage,
    comparisonEligibility: evalComparisonEligibility(candidatePackage),
    candidatePackagePath: link.packagePath,
    experimentManifest,
  };
}

export function evalSuiteCapGet(params: EvalSuiteCapGetParams): EvalSuiteCapGetResult {
  return evalSuiteCapUsage(params.capGroupId, getQueueSnapshot());
}

export async function evalSuiteCapUpdate(
  params: EvalSuiteCapUpdateParams,
): Promise<EvalSuiteCapUpdateResult> {
  await setEvalSuiteCap(params.capGroupId, params.cap, params.suiteId);
  tryDispatchNext().catch((error) => {
    console.error(`[eval-cap] dispatch after cap update failed: ${(error as Error).message}`);
  });
  return evalSuiteCapUsage(params.capGroupId, getQueueSnapshot());
}
