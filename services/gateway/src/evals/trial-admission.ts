// Blind trial admission: reference identities, worker problem text, checkout policy and the
// deadline after which eval.trial.start must not create its run.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  EvalBlindTrial,
  EvalCase,
  EvalProofInput,
  EvalTrialStartParams,
  ExperimentTrial,
  ResultPackageManifest,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { RunCreateInternalOptions } from '../methods/run/create-types.js';
import { resolveProjectSourceDiffFilter } from '../run-engine/diff-artifacts.js';
import { runnerRequiresNativeTransport } from '../runners/registry.js';
import { getArchivedRuns, getRun } from '../runs/store.js';

import {
  assertBlindProblem,
  referenceCommits,
  referenceInputMarkers,
  sourceComparisonDiff,
  stablePatchId,
} from './blind-inputs.js';
import { sha256Text } from './package-store.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

/** A direct eval.trial.start caller waits this long; past it the call fails and creates no run. */
export const EVAL_TRIAL_START_DEADLINE_MS = 60_000;

/** A direct RPC caller: its wait, and whether its connection is still open. */
export interface TrialStartCaller {
  deadlineMs: number;
  connected: () => boolean;
  /** Claims run creation; false once the caller was already answered with a timeout. */
  claim?: () => boolean;
}

const trialStartTimeout = (deadlineMs: number) =>
  new GatewayMethodError(
    'EVAL_TRIAL_START_TIMEOUT',
    `eval.trial.start gave up after ${Math.round(deadlineMs / 1000)}s before creating the trial run; no run was created. Retry: the candidate inputs are rewritten and no trial is recorded.`,
  );

/**
 * Answers a direct caller by its deadline, however long admission stalls before run creation.
 * Once that answer is sent the pending admission cannot create its run; a run whose creation
 * was claimed first is returned normally.
 */
export function boundTrialStart<T>(
  caller: TrialStartCaller | undefined,
  start: (caller: TrialStartCaller | undefined) => Promise<T>,
): Promise<T> {
  if (!caller) return start(undefined);
  let state: 'pending' | 'claimed' | 'answered' = 'pending';
  const claim = () => {
    if (state === 'pending') state = 'claimed';
    return state === 'claimed';
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (state === 'claimed') return;
      state = 'answered';
      reject(trialStartTimeout(caller.deadlineMs));
    }, caller.deadlineMs);
  });
  return Promise.race([start({ ...caller, claim }), expired]).finally(() => clearTimeout(timer));
}

/** eval.trial.start options for a live RPC connection. */
export const liveCaller = (connected: () => boolean) => ({
  caller: { deadlineMs: EVAL_TRIAL_START_DEADLINE_MS, connected },
});

// Refusals carry the validation prefix: a queued eval cell then fails once instead of retrying.
const EXPOSED_HINT =
  'Pass isolation: "exposed" to run it on a normal slot; the trial is then recorded as exposed and excluded from scoring.';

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

/**
 * Merged-PR sources default to the capsule; other before-fix sources keep the normal slot
 * unless the caller asks for the capsule. A capsule trial never falls back to a normal slot.
 */
/** Wire validation of `isolation`; runs before an idempotent start returns a retained trial. */
export function assertTrialIsolationRequest(
  params: EvalTrialStartParams,
  proof: EvalProofInput | undefined,
): void {
  const request = params.isolation;
  if (request !== undefined && request !== 'capsule' && request !== 'exposed')
    throw new Error(`${EVAL_TRIAL_START_VALIDATION_PREFIX} isolation must be capsule or exposed`);
  if (proof && request !== undefined)
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} proof trials always run in the blind capsule; omit isolation`,
    );
}

/** `runner` is the runner creation uses, including one selected only by the harness profile. */
export function trialExecutionPolicy(
  params: EvalTrialStartParams,
  evalCase: EvalCase,
  proof: EvalProofInput | undefined,
  runner: string | undefined = params.runner,
): Pick<EvalBlindTrial, 'executionPolicy' | 'exposed'> {
  assertTrialIsolationRequest(params, proof);
  const request = params.isolation;
  if (proof) return {};
  if (request === 'exposed') return { executionPolicy: 'normal-slot', exposed: true };
  if (request !== 'capsule' && evalCase.source.kind !== 'merged-pr')
    return { executionPolicy: 'normal-slot' };
  if (params.transport === 'native' || runnerRequiresNativeTransport(runner))
    throw new GatewayMethodError(
      'EVAL_CAPSULE_UNAVAILABLE',
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} blind capsule unavailable for this trial: native workers cannot start inside the capsule's sandbox. ${EXPOSED_HINT}`,
    );
  return {};
}

/**
 * An idempotent start cannot change a retained trial's exposure or capsule. The checkout
 * policy is read from the live or archived run; an explicit capsule request is refused when
 * neither holds it.
 */
export async function assertRetainedTrialIsolation(
  existing: ExperimentTrial | undefined,
  request: EvalTrialStartParams['isolation'],
): Promise<void> {
  if (!existing || request === undefined) return;
  const { runId } = existing;
  const retained = runId
    ? (getRun(runId) ?? (await getArchivedRuns()).find((run) => run.id === runId))
    : undefined;
  const blind = retained?.engineState?.evalExperiment?.blind;
  if (
    (request === 'exposed') !== (existing.exposed === true) ||
    (request === 'capsule' && (!blind || blind.executionPolicy === 'normal-slot'))
  )
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} isolation ${request} conflicts with retained trial ${existing.trialId}; start a new trial to change it.`,
    );
}

export async function admitBlindTrial(input: {
  params: EvalTrialStartParams;
  evalCase: EvalCase;
  referencePackage: ResultPackageManifest;
  proof: EvalProofInput | undefined;
  evalRoot: string;
  baseSha: string;
  runner: string | undefined;
}): Promise<{ blind: EvalBlindTrial; problem: string }> {
  const { params, evalCase, referencePackage, proof } = input;
  const policy = trialExecutionPolicy(params, evalCase, proof, input.runner);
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
  const rawDiff = await referenceDiffText(referencePackage, input.evalRoot);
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
    ...policy,
    baseSha: input.baseSha,
    problemDigest: sha256Text(problem),
    referenceCommits: commits,
    referencePatchId,
    forbiddenInputs: markers,
    ...(proof ? { proof } : {}),
  };
  return { blind, problem };
}

/**
 * Bound run creation by its direct caller. The check runs synchronously right before the
 * durable createRun, so a caller that timed out or disconnected never leaves a run behind.
 */
export function trialCreateGuards(
  startedAt: number,
  caller: TrialStartCaller | undefined,
  beforeCreate?: () => void,
): Pick<RunCreateInternalOptions, 'storageWaitMs' | 'beforeCreate'> {
  if (!caller) return { beforeCreate };
  const { deadlineMs } = caller;
  const deadline = startedAt + deadlineMs;
  return {
    storageWaitMs: Math.max(0, deadline - Date.now()),
    beforeCreate: () => {
      if (!caller.connected())
        throw new GatewayMethodError(
          'EVAL_TRIAL_START_CALLER_GONE',
          'eval.trial.start caller disconnected before the trial run was created; no run was created.',
        );
      if (Date.now() > deadline || (caller.claim && !caller.claim()))
        throw trialStartTimeout(deadlineMs);
      beforeCreate?.();
    },
  };
}
