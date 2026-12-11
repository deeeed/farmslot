import type { EvalBenchComparison } from '../contracts/eval-bench.js';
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
  experimentCreate: Methods.EVAL_EXPERIMENT_CREATE,
  trialStart: Methods.EVAL_TRIAL_START,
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

export interface EvalExperimentCreateParams {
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
  /** Opt in to structured execution without changing runner/model identity. Defaults to tmux. */
  transport?: import('../contracts/index.js').WorkerTransport;
  /** Optional configuration for this runner; another reviewer runner keeps its own default. */
  nativeProfile?: import('./native-profile.js').NativeProfileReference;
  /** Disable first-output judging for this trial; retained across retries and resumes. */
  review?: false;
  /** Optional judge reviewer override, resolved and frozen when the trial starts. */
  reviewRunner?: string;
  reviewModel?: string;
  effort?: string;
  app?: string;
  /** Overlay name. Blank matches the omitted default. A named domain is a separate trial. */
  domain?: string;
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
}

export interface EvalSuiteCapUpdateParams {
  capGroupId: string;
  cap: number;
  suiteId?: string;
}

export type EvalSuiteCapGetResult = EvalSuiteCapSummary;
export type EvalSuiteCapUpdateResult = EvalSuiteCapSummary;

export interface EvalBenchComparisonGetParams {
  /** One or two distinct trial IDs from the configured benchmark index. */
  runIds: string[];
}
export type EvalBenchComparisonGetResult = EvalBenchComparison;
