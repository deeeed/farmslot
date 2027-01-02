import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  buildEvalRunDisplay,
  type CandidateStrategy,
  type EvalExperimentCreateParams,
  type EvalExperimentCreateResult,
  type EvalExperimentManifest,
  type EvalExperimentSource,
  type EvalPackageAxes,
  type EvalPackageSource,
  type EvalProofInput,
  type EvalReviewInput,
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
  isEvalTaskProfile,
  type ResultPackageManifest,
  type Run,
  type RunStartRefSource,
  type TemplateProvenance,
  toPortableSkillsSourceOverride,
} from '@farmslot/protocol';

import { broadcastQueue, listEvalQueueItems, tryDispatchNext } from '../backlog/dispatch-queue.js';
import { EVAL_TASK_FLOW, loadProjectVars, loadSlotVars } from '../core/config.js';
import { getOrchestratorTaskRoot } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { FULL_COMMIT } from '../evals/blind-inputs.js';
import {
  assertCaseNativeCoverage,
  assertNativeCoverageRequest,
} from '../evals/native-coverage-guard.js';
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
  updateEvalExperimentManifest,
  visualEvidenceFromArtifacts,
  writeEvalExperimentManifest,
  writeJsonFile,
  writeResultPackageManifest,
} from '../evals/package-store.js';
import { settlePreWorkerTrial } from '../evals/pre-worker-trial.js';
import { resolveProofInput } from '../evals/proof-profile.js';
import {
  effectiveProofCommits,
  ensureProofScrubbedCommits,
  validateStoredProofCase,
} from '../evals/proof-scrubbed-commits.js';
import {
  assertReviewCaseRange,
  resolveReviewInput,
  reviewCaseSource,
  reviewDiffProvenance,
  reviewTrialParams,
  storedReviewInput,
} from '../evals/review-profile.js';
import { evalSuiteCapUsage, updateEvalSuiteCap } from '../evals/suite-cap-store.js';
import {
  admitBlindTrial,
  assertRetainedTrialDebrief,
  assertRetainedTrialIsolation,
  assertTrialIsolationRequest,
  boundTrialStart,
  candidateWriteLease,
  trialCreateGuards,
  type TrialStartCaller,
} from '../evals/trial-admission.js';
import {
  FIRST_OUTPUT_PENDING,
  packageComparisonEligibility,
} from '../evals/trial-comparison-eligibility.js';
import {
  assertProofKeepsRecipes,
  resolveTrialRecipeLibraries,
} from '../evals/trial-recipe-libraries.js';
import { trialRunTransport } from '../evals/trial-transport.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from '../evals/trial-validation.js';
import { resolveSkillsSourceOverrideForPlacement } from '../host-services/skills-override-placement.js';
import { buildSmartBranch, ticketSlug } from '../intelligence/engine.js';
import { resolveReviewRunnerModel } from '../review/orchestrator.js';
import { getReviewConfig } from '../review/templates.js';
import { isKnownRunner, resolveRequestedHarnessProfile } from '../runners/registry.js';
import { getRun, getRunWithArchived, updateRun } from '../runs/store.js';
import { TEMPLATE_PROVENANCE_INPUT } from '../tasks/writer.js';

import {
  axesForTrialTransport,
  axesWithExecutionDefaults,
  harnessLifecycleForAxes,
  resolveCandidateTemplateProvenance,
} from './eval/candidate-setup.js';
import { DEFAULT_RUBRIC_ID, DEFAULT_RUBRIC_VERSION, defaultRubric } from './eval/rubric.js';
import {
  type ResolvedEvalSource,
  resolveEvalSource,
  writeMergedPrInputs,
} from './eval/source-resolution.js';
import { buildBlindTicketData, evalReplaySummary } from './eval/ticket-data.js';
import {
  assertEvalTrialStartParams,
  assertTrialReviewRetries,
  trialDomain,
  trialPrepareProfile,
  trialReviewChoice,
  trialSkillsSource,
} from './eval/trial-params.js';
import { runCreate } from './run.js';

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
  const { reviewInput } = referencePackage;
  // A review starts on its neutral head, which prepare and the capsule both check.
  const base = reviewInput
    ? effectiveProofCommits(reviewInput).headSha
    : (proof?.source.headSha ?? packagedReferenceBase(referencePackage));
  if (!base || !FULL_COMMIT.test(base))
    throw new Error("A blind trial requires the reference package's verified full base commit.");
  if (params.startRef?.trim() && params.startRef.trim() !== base)
    throw new Error("A blind trial must start at the reference package's verified base commit.");
  return { requestedRef: base, source: { kind: 'manual' }, auto: !params.startRef?.trim() };
}

function buildReferencePackage(input: {
  project: string;
  familyId: string;
  objectiveHash: string;
  taskProfile: EvalExperimentCreateParams['taskProfile'];
  proof?: EvalProofInput;
  reviewInput?: EvalReviewInput;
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
    ...(input.reviewInput ? { reviewInput: input.reviewInput } : {}),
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

function validateExperimentInput(params: EvalExperimentCreateParams) {
  if ('qaDeltaPolicy' in params)
    throw new GatewayMethodError(
      'QA_DELTA_POLICY_REFUSED',
      'Blind evals cannot select a QA delta policy: every case must be proved at the trial head.',
    );
  if ('qaMode' in params || 'priorQaRunId' in params || 'priorQa' in params)
    throw new Error('Blind evals cannot select prior QA inputs');
  if (!params.project) throw new Error('Missing required field: project');
  if (!params.source) throw new Error('Missing required field: source');
  if (!isEvalTaskProfile(params.taskProfile))
    throw new Error('taskProfile must be dev, fix-bug, proof or review');
  assertReviewCaseRange(params);
  assertNativeCoverageRequest(params.nativeCoverage, 'Invalid eval.experiment.create params:');
  if (
    params.taskProfile !== 'proof' &&
    (params.acceptanceCriteria !== undefined ||
      params.qaProfileId !== undefined ||
      params.qaInputs !== undefined)
  )
    throw new Error('acceptanceCriteria and QA selection are only valid for proof evals.');
}

/**
 * The experiment an earlier create froze under this key, with this request's dataset labels. The
 * caller holds the experiment's write lease: trials may be starting in it.
 */
async function reuseExperiment(
  experimentManifestPath: string,
  experimentKey: string,
  params: EvalExperimentCreateParams,
): Promise<EvalExperimentCreateResult> {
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

/** Writes the reference package and the manifest; the caller holds the experiment's write lease. */
async function freezeExperiment(input: {
  params: EvalExperimentCreateParams;
  resolved: ResolvedEvalSource;
  existingPackage: ResultPackageManifest | undefined;
  proof: EvalProofInput | undefined;
  reviewInput: EvalReviewInput | undefined;
  evalRoot: string;
  experimentManifestPath: string;
  referencePackagePath: string;
  experimentId: string;
  experimentKey: string;
  familyId: string;
  evalCaseId: string;
  objectiveHash: string;
  rubricId: string;
  rubricVersion: string;
}): Promise<EvalExperimentCreateResult> {
  const { params, resolved, existingPackage, proof, reviewInput, evalRoot, objectiveHash } = input;
  const { experimentManifestPath, referencePackagePath, rubricId, rubricVersion } = input;
  const { experimentId, experimentKey, familyId, evalCaseId } = input;
  await mkdir(path.join(evalRoot, 'artifacts', RESULT_PACKAGE_DIR), { recursive: true });
  const contextArtifacts = await writeMergedPrInputs(
    evalRoot,
    resolved,
    params.taskProfile === 'review',
  );

  const referencePackage = await writeResultPackageManifest(
    referencePackagePath,
    buildReferencePackage({
      project: params.project,
      familyId,
      objectiveHash,
      taskProfile: params.taskProfile,
      proof,
      reviewInput,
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
      ...(reviewInput ? { reviewInput } : {}),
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

export async function evalExperimentCreate(
  params: EvalExperimentCreateParams,
): Promise<EvalExperimentCreateResult> {
  validateExperimentInput(params);
  const { resolved, package: existingPackage } = await resolveEvalSource(
    params.project,
    reviewCaseSource(params),
  );
  const review =
    params.taskProfile === 'review' ? await resolveReviewInput(params, resolved.source) : undefined;
  if (review) {
    const { reviewInput, diffText, repository } = review;
    resolved.diffText = diffText;
    resolved.diff = reviewDiffProvenance(reviewInput, diffText, repository);
  }
  const reviewInput = review?.reviewInput;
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
    reviewInput,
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

  // Eval creation currently runs through a single gateway writer. If eval dispatch becomes
  // distributed, replace this lease with an atomic create-or-read primitive.
  const writes = candidateWriteLease();
  try {
    await writes.acquire(evalRoot, undefined);
    if (await fileExists(experimentManifestPath))
      return await reuseExperiment(experimentManifestPath, experimentKey, params);
    await assertCaseNativeCoverage({
      project: params.project,
      baseSha: existingPackage
        ? packagedReferenceBase(existingPackage)
        : (sourceBaseSha(resolved.source) ?? resolved.diff.baseSha),
      taskProfile: params.taskProfile,
      nativeCoverage: params.nativeCoverage,
    });
    return await freezeExperiment({
      params,
      resolved,
      existingPackage,
      proof,
      reviewInput,
      evalRoot,
      experimentManifestPath,
      referencePackagePath,
      experimentId,
      experimentKey,
      familyId,
      evalCaseId,
      objectiveHash,
      rubricId,
      rubricVersion,
    });
  } finally {
    writes.release();
  }
}

function strategyIdFor(candidateStrategyFingerprint: string): string {
  return `strategy-${candidateStrategyFingerprint.slice(0, 12)}`;
}

function trialIdFor(candidateStrategyFingerprint: string, trialSuffix?: string): string {
  const suffix = trialSuffix ? `-${trialSuffix}` : '';
  return `trial-${candidateStrategyFingerprint.slice(0, 12)}${suffix}`;
}

/**
 * The trial's worker-visible variant, which names its branch and task directory. It never
 * carries the operator's label, variant or trial id, which can name the source PR; those stay
 * in the experiment manifest.
 */
export function candidateVariant(
  candidateStrategyFingerprint: string,
  trialSuffix?: string,
): string {
  const trial = trialSuffix ? `-${sha256Text(`eval-trial:${trialSuffix}`).slice(0, 8)}` : '';
  return `eval-${candidateStrategyFingerprint.slice(0, 8)}${trial}`;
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

/** The retained trial's start result, refusing a reviewer or isolation change; undefined to create it. */
async function retainedTrialStart(input: {
  params: EvalTrialStartParams;
  explicitTrialId: string | undefined;
  experimentManifest: EvalExperimentManifest;
  caseId: string;
  strategyId: string;
  trialId: string;
  candidateStrategyFingerprint: string;
  reviewer: { reviewRunner: string; model?: string } | undefined;
}): Promise<EvalTrialStartResult | undefined> {
  const { params, reviewer, trialId } = input;
  const existingTrial = input.experimentManifest.trials.find(
    (trial) =>
      trial.caseId === input.caseId &&
      trial.strategyId === input.strategyId &&
      trial.trialId === trialId,
  );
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
  assertTrialReviewRetries(
    params.reviewMaxRetries,
    input.experimentManifest.case.taskProfile === 'proof',
    existingTrial,
  );
  await assertRetainedTrialIsolation(existingTrial, params.isolation);
  await assertRetainedTrialDebrief(existingTrial, params.postFreezeDebrief);
  return existingTrialStartResult({ ...input, existingTrial });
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

type EvalTrialStartOptions = {
  /** The queued row's own slot pin; `params.slotId` is then only the scheduler's pick. */
  requestedSlotId?: string | null;
  beforeCreate?: () => void;
  /** Sync stamp immediately after in-memory createRun (before awaitPersist). */
  afterCreateSync?: (run: import('@farmslot/protocol').Run) => void;
  /** Await durable queue stamp after afterCreateSync, before run JSON persist. */
  durableStamp?: (run: import('@farmslot/protocol').Run) => void | Promise<void>;
  /** Await run JSON write after create (queue claim handoff). */
  awaitPersist?: boolean;
  /** Called after durable createRun succeeds, before post-create package writes. */
  afterCreate?: (run: import('@farmslot/protocol').Run) => void | Promise<void>;
  /** A direct RPC caller; once it times out or disconnects, no run is created. */
  caller?: TrialStartCaller;
};

export function evalTrialStart(
  params: EvalTrialStartParams,
  emit: (event: string, payload: unknown) => void,
  options: EvalTrialStartOptions = {},
): Promise<EvalTrialStartResult> {
  return boundTrialStart(options.caller, (caller) => {
    const writes = candidateWriteLease();
    return startTrial(params, emit, { ...options, caller }, writes).finally(writes.release);
  });
}

async function startTrial(
  requested: EvalTrialStartParams,
  emit: (event: string, payload: unknown) => void,
  options: EvalTrialStartOptions,
  writes: ReturnType<typeof candidateWriteLease>,
): Promise<EvalTrialStartResult> {
  const startedAt = Date.now();
  assertEvalTrialStartParams(requested);
  let params = requested;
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
  const runner = params.runner ?? requestedHarness?.runner;
  const transport = trialRunTransport(params.transport, runner);
  if (params.nativeProfile !== undefined && transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  let experimentManifest = await readEvalExperimentManifest(params.experimentManifestPath);
  if (experimentManifest.project !== params.project)
    throw new Error(
      `Experiment manifest project mismatch: expected ${params.project}, got ${experimentManifest.project}`,
    );
  const evalCase = experimentManifest.case;
  assertProofKeepsRecipes(params, evalCase.taskProfile);
  params = reviewTrialParams(params, evalCase.taskProfile);
  const referencePackage = await readResultPackageManifest(evalCase.referencePackagePath);
  const storedProof = validateStoredProofCase(experimentManifest, referencePackage, params);
  const reviewInput = storedReviewInput(experimentManifest, referencePackage);
  const candidateStartRef = candidateStartRefForReferencePackage(
    params,
    referencePackage,
    storedProof,
  );
  const axesDefaults = axesWithExecutionDefaults(params.axes, params);
  const domain = trialDomain(params);
  const libraries = await resolveTrialRecipeLibraries(params);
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
    storedProof,
    params.candidateTemplatePath
      ? path.resolve(path.dirname(params.experimentManifestPath), params.candidateTemplatePath)
      : undefined,
    domain,
    skillsSourceOverride,
  );
  const axes = axesForTrialTransport(templateResolution.axes, transport);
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
    ...libraries,
    ...(requestedHarness ? { harnessProfile: requestedHarness.profile.id } : {}),
    ...(skillsSourceOverride
      ? { skillsSource: toPortableSkillsSourceOverride(skillsSourceOverride) }
      : {}),
  });
  const explicitTrialId = params.trialId?.trim() || undefined;
  const strategyId = strategyIdFor(candidateStrategyFingerprint);
  const trialSuffix = trialSuffixFor(params, explicitTrialId);
  const trialId = trialIdFor(candidateStrategyFingerprint, trialSuffix);
  const variant = candidateVariant(candidateStrategyFingerprint, trialSuffix);

  const reviewer =
    params.reviewRunner !== undefined || params.reviewModel !== undefined
      ? resolveReviewRunnerModel(await getReviewConfig(params.project), {
          reviewRunner: params.reviewRunner,
          model: params.reviewModel,
        })
      : undefined;
  const reviewOverride = trialReviewChoice(params, reviewer);

  assertTrialIsolationRequest(params, storedProof);
  const retained = {
    params,
    explicitTrialId,
    caseId: evalCase.caseId,
    strategyId,
    trialId,
    candidateStrategyFingerprint,
    reviewer,
  };
  const dedupedResult = await retainedTrialStart({ ...retained, experimentManifest });
  if (dedupedResult) return dedupedResult;

  const proof = await ensureProofScrubbedCommits(storedProof, evalCase.source, referencePackage);
  const evalRoot = path.dirname(path.dirname(params.experimentManifestPath));
  const { blind, problem } = await admitBlindTrial({
    params,
    transport,
    evalCase,
    referencePackage,
    proof,
    evalRoot,
    baseSha: candidateStartRef.requestedRef,
    requestedSlotId: options.requestedSlotId,
  });
  const candidateDir = path.join(
    evalRoot,
    'candidates',
    candidateDirectoryName(candidateStrategyFingerprint, trialSuffix),
  );
  const artifactsDir = path.join(candidateDir, 'artifacts');
  const packageDir = path.join(artifactsDir, RESULT_PACKAGE_DIR);
  const candidatePackagePath = path.join(packageDir, CANDIDATE_PACKAGE_FILENAME);
  await writes.acquire(candidateDir, options.caller);
  // A start of the same trial may have recorded it while this one waited for the lease.
  experimentManifest = await readEvalExperimentManifest(params.experimentManifestPath);
  const recordedResult = await retainedTrialStart({ ...retained, experimentManifest });
  if (recordedResult) return recordedResult;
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
    comparisonEligibility: FIRST_OUTPUT_PENDING,
    createdAt: new Date().toISOString(),
    project: params.project,
    familyId: experimentManifest.familyId,
    objectiveHash: evalCase.objectiveHash,
    taskProfile: evalCase.taskProfile,
    ...(proof ? { proof } : {}),
    ...(reviewInput ? { reviewInput } : {}),
    source: candidateSource ?? referencePackage.source,
    productRef: {
      requestedRef: candidateStartRef.requestedRef,
      source: candidateStartRef.auto ? 'eval-reference' : 'eval-candidate',
    },
    role: 'candidate',
    ...libraries,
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
      ...libraries,
      ...(params.postFreezeDebrief === false ? {} : { postFreezeDebrief: true as const }),
      ...((params.candidateTemplatePath || reviewInput) && templateResolution.executionTemplate
        ? {
            candidateTemplate: {
              path: path.join(candidateDir, 'inputs', 'candidate-template.md'),
              reference: templateResolution.executionTemplate,
            },
          }
        : {}),
      display: buildEvalRunDisplay(evalCase, { label: params.label, ...libraries, blind }),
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
      runner,
      ...(requestedHarness ? { harnessProfile: requestedHarness.profile.id } : {}),
      model: params.model,
      effort: params.effort,
      transport,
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
      nativeCoverageAdmitted: true,
      expectedExecutionTemplate: params.slotId ? templateResolution.executionTemplate : undefined,
      ...(skillsSourceOverride ? { expectedSkillsSourceOverride: skillsSourceOverride } : {}),
      ...trialCreateGuards(startedAt, options.caller, options.beforeCreate),
      afterCreateSync: (run) => {
        run.summary = evalReplaySummary(
          flowType,
          candidateStrategyFingerprint,
          experimentManifest,
          problem,
        );
        if (proof) run.qaSource = effectiveProofCommits(proof);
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
    ...libraries,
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
    ...(blind.exposed ? { exposed: true as const } : {}),
    missingData: candidatePackage.missingData,
  };
  const updatedEvalExperimentManifest = await updateEvalExperimentManifest(
    params.experimentManifestPath,
    ({ candidateStrategies, trials }) => ({
      candidateStrategies: candidateStrategies.some((known) => known.strategyId === strategyId)
        ? candidateStrategies
        : [...candidateStrategies, candidateStrategy],
      trials: [...trials, trial],
    }),
  );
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
  // Also ends trials whose run failed before the engine did this, or while it was down.
  await settlePreWorkerTrial(runId);
  const candidatePackage = await readResultPackageManifest(link.packagePath);
  const experimentManifest = await readEvalExperimentManifest(link.experimentManifestPath);
  return {
    run,
    candidatePackage,
    comparisonEligibility: await packageComparisonEligibility(
      candidatePackage,
      getRunWithArchived,
      run.id,
    ),
    candidatePackagePath: link.packagePath,
    experimentManifest,
  };
}

export function evalSuiteCapGet(params: EvalSuiteCapGetParams): EvalSuiteCapGetResult {
  return evalSuiteCapUsage(params.capGroupId, listEvalQueueItems());
}

export async function evalSuiteCapUpdate(
  params: EvalSuiteCapUpdateParams,
): Promise<EvalSuiteCapUpdateResult> {
  await updateEvalSuiteCap(params);
  broadcastQueue();
  tryDispatchNext().catch((error) => {
    console.error(`[eval-cap] dispatch after cap update failed: ${(error as Error).message}`);
  });
  return evalSuiteCapUsage(params.capGroupId, listEvalQueueItems());
}
