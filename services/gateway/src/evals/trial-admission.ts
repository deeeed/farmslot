// Blind trial admission: reference identities, worker problem text, checkout policy and the
// deadline after which eval.trial.start must not create its run.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  EVAL_TRIAL_START_DEADLINE_MS,
  type EvalBlindTrial,
  type EvalCase,
  type EvalProofInput,
  type EvalTrialStartParams,
  type ExperimentTrial,
  type ResultPackageManifest,
  type WorkerTransport,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import type { RunCreateInternalOptions } from '../methods/run/create-types.js';
import { resolveProjectSourceDiffFilter } from '../run-engine/diff-artifacts.js';
import { getRunWithArchived } from '../runs/store.js';

import {
  assertBlindProblem,
  referenceCommits,
  referenceInputMarkers,
  sourceComparisonDiff,
  stablePatchId,
} from './blind-inputs.js';
import { assertTrialNativeCoverage, boundSlotId } from './native-coverage-guard.js';
import { assertTrialNativeHosts } from './native-host-guard.js';
import { sha256Text } from './package-store.js';
import { effectiveProofCommits } from './proof-scrubbed-commits.js';
import { reviewCommitMarkers } from './review-profile.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';
import { directoryLease } from './write-lease.js';

/**
 * The storage fence gives up this long before the caller's deadline, so a held reclamation is
 * answered with STORAGE_RECLAMATION_PENDING rather than the generic timeout.
 */
const STORAGE_ANSWER_MARGIN_MS = 1_000;

/** A direct RPC caller: its wait, and whether its connection is still open. */
export interface TrialStartCaller {
  deadlineMs: number;
  connected: () => boolean;
  /** Claims run creation; false once the caller was already answered with a timeout. */
  claim?: () => boolean;
  /** True once the caller was answered with a timeout. */
  answered?: () => boolean;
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
  const answered = () => state === 'answered';
  return Promise.race([start({ ...caller, claim, answered }), expired]).finally(() =>
    clearTimeout(timer),
  );
}

/** Refuses an admission whose caller disconnected or was already answered with a timeout. */
function assertCallerWaiting(caller: TrialStartCaller | undefined): void {
  if (!caller) return;
  if (!caller.connected())
    throw new GatewayMethodError(
      'EVAL_TRIAL_START_CALLER_GONE',
      'eval.trial.start caller disconnected before the trial run was created; no run was created.',
    );
  if (caller.answered?.()) throw trialStartTimeout(caller.deadlineMs);
}

/**
 * One writer at a time per candidate or experiment directory, held until it settles. An abandoned
 * start that resumes after a retry finished is refused before it rewrites the retry's inputs;
 * one that is still writing makes the retry wait, then the retry rewrites every input.
 */
export function candidateWriteLease() {
  const lease = directoryLease();
  return {
    async acquire(candidateDir: string, caller: TrialStartCaller | undefined): Promise<void> {
      await lease.acquire(candidateDir);
      assertCallerWaiting(caller);
    },
    release: lease.release,
  };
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

export function trialExecutionPolicy(
  params: EvalTrialStartParams,
  evalCase: EvalCase,
  proof: EvalProofInput | undefined,
): Pick<EvalBlindTrial, 'executionPolicy' | 'exposed'> {
  assertTrialIsolationRequest(params, proof);
  const request = params.isolation;
  const normalSlot =
    request === 'exposed' ||
    (!proof &&
      evalCase.taskProfile !== 'review' &&
      request !== 'capsule' &&
      evalCase.source.kind !== 'merged-pr');
  if (normalSlot && params.recipeLibraries?.length === 0)
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} recipeLibraries [] needs isolation capsule: only the capsule takes the recipe harness away from the worker`,
    );
  if (normalSlot)
    return { executionPolicy: 'normal-slot', ...(request === 'exposed' ? { exposed: true } : {}) };
  if (params.nativeProfile)
    throw new GatewayMethodError(
      'EVAL_CAPSULE_UNAVAILABLE',
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} blind capsule unavailable for this trial: a named native profile brings the operator's login and history, which the capsule leaves out. Omit nativeProfile.${proof ? '' : ` ${EXPOSED_HINT}`}`,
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
  const conflict = () =>
    new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} isolation ${request} conflicts with retained trial ${existing.trialId}; start a new trial to change it.`,
    );
  // Exposure is retained on the trial itself; only a capsule request needs the run's policy.
  if ((request === 'exposed') !== (existing.exposed === true)) throw conflict();
  if (request !== 'capsule') return;
  const retained = existing.runId ? await getRunWithArchived(existing.runId) : undefined;
  const blind = retained?.engineState?.evalExperiment?.blind;
  if (!blind || blind.executionPolicy === 'normal-slot') throw conflict();
}

/**
 * An idempotent start cannot change whether a retained trial is debriefed; dropping an explicit
 * request would hide it. Without one, the trial keeps what it started with.
 */
export async function assertRetainedTrialDebrief(
  existing: ExperimentTrial | undefined,
  requested: EvalTrialStartParams['postFreezeDebrief'],
): Promise<void> {
  if (!existing || requested === undefined) return;
  const retained = existing.runId ? await getRunWithArchived(existing.runId) : undefined;
  if (requested !== (retained?.engineState?.evalExperiment?.postFreezeDebrief === true))
    throw new Error(
      `${EVAL_TRIAL_START_VALIDATION_PREFIX} postFreezeDebrief: ${requested} conflicts with retained trial ${existing.trialId}; ${requested ? 'debrief it with eval.trial.debrief once it has ended' : 'start a new trial without a debrief'}.`,
    );
}

export async function admitBlindTrial(input: {
  params: EvalTrialStartParams;
  /** The transport the run is created with, resolved from the caller's or the runner's default. */
  transport: WorkerTransport;
  evalCase: EvalCase;
  referencePackage: ResultPackageManifest;
  proof: EvalProofInput | undefined;
  evalRoot: string;
  baseSha: string;
  /** A queued start's own pin, null for none; a direct start pins `params.slotId`. */
  requestedSlotId?: string | null;
}): Promise<{ blind: EvalBlindTrial; problem: string }> {
  const { params, evalCase, referencePackage, proof } = input;
  const { reviewInput } = evalCase;
  const supplied = proof ?? reviewInput;
  const policy = trialExecutionPolicy(params, evalCase, proof);
  const effective = supplied ? effectiveProofCommits(supplied) : undefined;
  const allowed = effective
    ? [effective.baseSha, effective.headSha].flatMap((sha) => [sha, sha.slice(0, 7)])
    : [];
  const markers = [
    ...new Set([
      ...referenceInputMarkers(
        referencePackage,
        params.experimentManifestPath,
        evalCase.referencePackagePath,
      ),
      ...(reviewInput ? reviewCommitMarkers(reviewInput) : []),
    ]),
  ].filter((marker) => !allowed.includes(marker));
  const problem = assertBlindProblem(evalCase.problemStatement, markers);
  const { sourceFilter } = await resolveProjectSourceDiffFilter(params.project);
  const rawDiff = await referenceDiffText(referencePackage, input.evalRoot);
  if (supplied && sha256Text(rawDiff) !== supplied.source.diffSha256)
    throw new Error(
      `Supplied implementation diff changed after ${proof ? 'proof' : 'review'} admission.`,
    );
  const referencePatchId = await stablePatchId(
    supplied ? rawDiff : sourceComparisonDiff(rawDiff, sourceFilter),
  );
  const commits = referenceCommits(referencePackage).filter(
    (sha) => !effective || ![effective.baseSha, effective.headSha].includes(sha),
  );
  if (!referencePatchId || (!supplied && commits.length === 0))
    throw new Error('A blind trial requires a nonempty reference patch and head identity.');
  const slotId =
    input.requestedSlotId === undefined
      ? params.slotId
      : boundSlotId(params.allowedSlots, input.requestedSlotId);
  if (input.transport === 'native')
    await assertTrialNativeHosts({
      project: params.project,
      slotId,
      allowedSlots: params.allowedSlots,
    });
  await assertTrialNativeCoverage({
    project: params.project,
    baseSha: input.baseSha,
    taskProfile: evalCase.taskProfile,
    prepareProfile: params.prepareProfile?.trim() || undefined,
    slotId,
    namedSlotId: input.requestedSlotId ?? undefined,
    allowedSlots: params.allowedSlots,
    nativeCoverage: params.nativeCoverage,
  });
  const blind: EvalBlindTrial = {
    version: 1,
    ...policy,
    baseSha: effective ? effective.headSha : input.baseSha,
    problemDigest: sha256Text(problem),
    referenceCommits: commits,
    referencePatchId,
    forbiddenInputs: markers,
    ...(proof ? { proof } : {}),
    ...(reviewInput ? { reviewInput } : {}),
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
    storageWaitMs: Math.max(0, deadline - STORAGE_ANSWER_MARGIN_MS - Date.now()),
    beforeCreate: () => {
      assertCallerWaiting(caller);
      if (Date.now() > deadline || (caller.claim && !caller.claim()))
        throw trialStartTimeout(deadlineMs);
      beforeCreate?.();
    },
  };
}
