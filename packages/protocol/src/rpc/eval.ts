import type { EvalBenchComparison } from '../contracts/eval-bench.js';
import type { EvalReviewRange } from '../contracts/eval-review.js';
import type {
  EvalComparisonEligibility,
  EvalExperimentManifest,
  EvalPackageAxes,
  EvalTaskProfile,
  ResultPackageManifest,
} from '../contracts/evals.js';
import type { Run, SafetyTier } from '../contracts/index.js';
import type { QaInput } from '../contracts/qa.js';

import { Methods } from './registry.js';

export const EvalMethods = {
  benchComparisonGet: Methods.EVAL_BENCH_COMPARISON_GET,
  benchGet: Methods.EVAL_BENCH_GET,
  coveragePreflight: Methods.EVAL_COVERAGE_PREFLIGHT,
  experimentCreate: Methods.EVAL_EXPERIMENT_CREATE,
  trialStart: Methods.EVAL_TRIAL_START,
  trialDebrief: Methods.EVAL_TRIAL_DEBRIEF,
  trialResultGet: Methods.EVAL_TRIAL_RESULT_GET,
  suiteCapGet: Methods.EVAL_SUITE_CAP_GET,
  suiteCapUpdate: Methods.EVAL_SUITE_CAP_UPDATE,
} as const;

export type EvalExperimentSource =
  | { kind: 'merged-pr'; ref: string }
  | { kind: 'prior-run'; runId: string }
  | { kind: 'package'; packagePath: string }
  | {
      kind: 'git-ref';
      ref: string;
      repository?: string;
      baseRef?: string;
      baseSha?: string;
      headRef?: string;
      headSha?: string;
    };

/** `baseCommit` and `headCommit` pin the change a `review` case reads: both or, for other profiles, neither. */
export interface EvalExperimentCreateParams extends Partial<EvalReviewRange> {
  project: string;
  source: EvalExperimentSource;
  taskProfile: EvalTaskProfile;
  /** Required ordered task criteria for proof trials; no synthetic AC is added. */
  acceptanceCriteria?: string[];
  qaProfileId?: string;
  qaInputs?: Record<string, QaInput>;
  rubricId?: string;
  rubricVersion?: string;
  familyId?: string;
  objective?: string;
  objectiveHash?: string;
  datasetId?: string;
  datasetItemId?: string;
  /** `skip` freezes the case without checking that a host can install its native build. */
  nativeCoverage?: 'skip';
}

export interface EvalExperimentCreateResult {
  experimentId: string;
  experimentKey: string;
  familyId: string;
  experimentManifestPath: string;
  experimentManifest: EvalExperimentManifest;
  referencePackage: ResultPackageManifest;
  referencePackagePath: string;
}

export interface EvalTrialStartParams {
  project: string;
  experimentManifestPath: string;
  /** Candidate axes identify the package variant being tested: template, prompt, harness, base recipe, runner, and model. */
  axes: EvalPackageAxes;
  /** Trial-only Markdown file, absolute or relative to the experiment manifest directory. */
  candidateTemplatePath?: string;
  source?: EvalExperimentSource;
  /** Human-readable package label shown in eval tables. */
  label?: string;
  /** Optional replay checkout base for artifact-only candidate trials. */
  startRef?: string;
  runner?: string;
  /** Optional built-in harness profile id (e.g. `pi-stock` or `pi-farmslot-v1`). */
  harnessProfile?: string;
  model?: string;
  /** Defaults to native when the trial's named runner supports it, otherwise tmux. */
  transport?: import('../contracts/index.js').WorkerTransport;
  /** Optional configuration for this runner; another reviewer runner keeps its own default. */
  nativeProfile?: import('./native-profile.js').NativeProfileReference;
  /** Disable first-output judging for this trial; retained across retries and resumes. */
  review?: false;
  /** Optional judge reviewer override, resolved and frozen when the trial starts. */
  reviewRunner?: string;
  reviewModel?: string;
  /**
   * Opt in to worker fix rounds, each with a re-review, after the judge reports issues: an integer
   * from 0 (default, none) to 5. The run's review round budget also applies.
   */
  reviewMaxRetries?: number;
  effort?: string;
  app?: string;
  /** Overlay name. Blank matches the omitted default. A named domain is a separate trial. */
  domain?: string;
  /**
   * Recipe libraries this trial's worker may use, out of those the project declares for the trial's
   * domain. Installed skills, the domain and the review rubric do not change. A library the recipe
   * provider bundles cannot be left out of a non-empty list. `[]` = a no-recipe baseline: the worker
   * gets no library and no recipe harness, which needs the blind capsule. Omitted = every library of
   * the domain, or none for a `review` case, which takes no other value. A distinct set is a separate
   * trial.
   */
  recipeLibraries?: string[];
  /** Named prepare profile. Blank matches the omitted default. A named profile is a separate trial. */
  prepareProfile?: string;
  /** Absolute local Skills checkout for this trial, forwarded to `run.create`. A distinct value is a separate trial. */
  skillsSourceOverride?: string;
  /** Local Skills git ref for this trial, forwarded to `run.create`. A distinct value is a separate trial. */
  skillsRef?: string;
  slotId?: string;
  allowedSlots?: string[];
  safetyTier?: SafetyTier;
  /** Comparison-lane sibling label. Omitted = derived from label/axes fingerprint; never a mode or flow type. */
  variant?: string;
  /** Start a distinct trial for the same axes instead of idempotently reusing the existing candidate. */
  repeat?: boolean;
  /** Explicit idempotency key for repeated trials. */
  trialId?: string;
  /** Matrix/suite-wide cap group used by the shared dispatch scheduler. */
  capGroupId?: string;
  suiteId?: string;
  /**
   * Worker checkout for `dev`/`fix-bug`. Merged-PR sources default to `capsule`, which refuses
   * to start when it cannot be had. `exposed` runs on a normal slot and is excluded from scoring.
   */
  isolation?: import('../contracts/eval-isolation.js').EvalTrialIsolationRequest;
  /** `skip` starts the trial without checking that its hosts can install its native build. */
  nativeCoverage?: 'skip';
  /**
   * Record a read-only debrief of the worker's transcript as a `debrief` run interview once the
   * trial's package is final and its slot released. A judged trial's package waits for the
   * verdict; a `review:false` trial is graded elsewhere and is not waited for. Defaults to
   * true; `false` opts out. Never part of the candidate's identity, grade or timing.
   */
  postFreezeDebrief?: boolean;
}

/** The gateway answers a direct `eval.trial.start` by this deadline and creates no run past it. */
export const EVAL_TRIAL_START_DEADLINE_MS = 60_000;

/**
 * An `eval.trial.start` caller outlasts the gateway deadline. The gateway cannot see a request
 * the client dropped on an open connection, so a shorter client wait can miss a created run.
 */
export const EVAL_TRIAL_START_TIMEOUT_MS = EVAL_TRIAL_START_DEADLINE_MS + 30_000;

export interface EvalTrialStartResult {
  experimentId: string;
  experimentKey: string;
  deduped: boolean;
  strategyId: string;
  trialId: string;
  candidateStrategyFingerprint: string;
  experimentManifestPath: string;
  experimentManifest: EvalExperimentManifest;
  candidatePackage: ResultPackageManifest;
  candidatePackagePath: string;
  run?: Run;
  taskPath?: string;
  artifactDir?: string;
}

/** The trial by its run, or by a trial id that names one run only. */
export type EvalTrialDebriefParams =
  | { runId: string; trialId?: never }
  | { trialId: string; runId?: never };

/**
 * `queued` means the debrief runs behind the reply; calling again reports its outcome. Each end of
 * a trial gets one attempt, so a repeated call never starts a second one.
 */
export type EvalTrialDebriefResult = { runId: string } & (
  | { status: 'queued' }
  /** `file` is the run interview that holds the debrief. */
  | { status: 'recorded'; file: string }
  /** The slot is not released yet; nothing was queued. */
  | { status: 'waiting'; slotId: string }
  /** The attempt ended without an interview and is not repeated. `reason` cleared redaction. */
  | { status: 'failed'; reason: string }
  | { status: 'skipped'; reason: string }
);

export interface EvalTrialResultGetParams {
  runId: string;
}

export interface EvalTrialResultGetResult {
  run: Run;
  candidatePackage: ResultPackageManifest;
  candidatePackagePath: string;
  experimentManifest?: EvalExperimentManifest;
  comparisonEligibility?: EvalComparisonEligibility;
}

export interface EvalSuiteCapGetParams {
  capGroupId: string;
}

export interface EvalSuiteCapSummary {
  capGroupId: string;
  suiteId?: string;
  cap: number;
  active: number;
  dispatching: number;
  queued: number;
  total: number;
  /** Queued cells of a paused group stay queued until it is resumed. */
  paused?: boolean;
}

/** Sets the cap, the pause, or both; a field left out keeps its stored value. */
export interface EvalSuiteCapUpdateParams {
  capGroupId: string;
  cap?: number;
  paused?: boolean;
  suiteId?: string;
}

export type EvalSuiteCapGetResult = EvalSuiteCapSummary;
export type EvalSuiteCapUpdateResult = EvalSuiteCapSummary;

export interface EvalBenchComparisonGetParams {
  /** One or two distinct trial IDs from the configured benchmark index. */
  runIds: string[];
}
export type EvalBenchComparisonGetResult = EvalBenchComparison;

/** Cases one `eval.coverage.preflight` accepts. */
export const EVAL_COVERAGE_MAX_CASES = 200;

/** The gateway stops probing a host after this long and reports what is left as `unverified`. */
export const EVAL_COVERAGE_HOST_BUDGET_MS = 240_000;

/** An `eval.coverage.preflight` caller outlasts the gateway's per-host budget. */
export const EVAL_COVERAGE_PREFLIGHT_TIMEOUT_MS = EVAL_COVERAGE_HOST_BUDGET_MS + 30_000;

/**
 * `unverified` is not a verdict on the build: the host could not be asked (offline, timed out,
 * no login, commit absent from its checkouts).
 */
export type EvalNativeCoverageStatus = 'covered' | 'missing-native-build' | 'unverified';

export interface EvalCoverageCase {
  /** Caller's case name; the base commit when omitted. Unique within a request. */
  id?: string;
  /** Full commit id the trial starts from. */
  baseSha: string;
  /** Slot platform; every platform the project has slots for when omitted. */
  platform?: string;
  /** Hosts the case may run on; every host with a matching slot when omitted. */
  machines?: string[];
}

export interface EvalCoveragePreflightParams {
  project: string;
  cases: EvalCoverageCase[];
  /** Default for cases that name no platform. */
  platform?: string;
  /** Default for cases that name no machines. */
  machines?: string[];
}

/** The build a pinned prepare would install for a base commit. */
export interface EvalNativeArtifact {
  runId: string;
  /** Commit the build was made from. */
  revision: string;
  /** Built at the base, at an ancestor with the same native inputs, or keyed by fingerprint. */
  match: 'exact' | 'ancestor' | 'fingerprint';
  /** Where the project found it, for example `cache` or `github`. */
  source?: string;
}

export interface EvalHostCoverage {
  machine: string;
  /** Absent when the request named no platform and the machine has no matching slot. */
  platform?: string;
  status: EvalNativeCoverageStatus;
  /** Slot whose checkout answered. */
  slotId?: string;
  artifact?: EvalNativeArtifact;
  nativeFingerprint?: string;
  /** Why the host is not covered. */
  detail?: string;
}

export interface EvalCaseCoverage {
  id: string;
  baseSha: string;
  /** `covered` when at least one host is; start the trial on those hosts. */
  status: EvalNativeCoverageStatus;
  hosts: EvalHostCoverage[];
}

/** Cases that one native build would unblock. */
export interface EvalMissingNativeBuild {
  platform?: string;
  /** Absent when the project reported none. */
  nativeFingerprint?: string;
  machines: string[];
  caseIds: string[];
}

export interface EvalCoveragePreflightResult {
  project: string;
  /** True when every case is `covered`. */
  covered: boolean;
  cases: EvalCaseCoverage[];
  missingBuilds: EvalMissingNativeBuild[];
}
