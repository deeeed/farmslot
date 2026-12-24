import path from 'node:path';

import type { ExperimentTrial, ResultPackageManifest, Run } from '@farmslot/protocol';

import { failedBeforeWorkerLaunch } from '../run-lifecycle/pre-worker-failure.js';
import { getRun } from '../runs/store.js';

import {
  fileExists,
  readResultPackageManifest,
  updateEvalExperimentManifest,
  writeResultPackageManifest,
} from './package-store.js';
import {
  FIRST_OUTPUT_PENDING,
  trialComparisonEligibility,
} from './trial-comparison-eligibility.js';
import { directoryLease } from './write-lease.js';

/** Marks a final package whose run failed before any worker got the task. A replay reopens it. */
const WORKER_NEVER_STARTED = 'worker-never-started';
/** What a trial start records as still to come, and what it became when no worker started. */
const NEVER_PRODUCED: ReadonlyArray<readonly [pending: string, missing: string]> = [
  ['candidate-run-pending', WORKER_NEVER_STARTED],
  ['eval-diff-pending', 'eval-diff-missing'],
];

/** What the package says it lacks, renamed in its list and its diff alike. */
function renameMissing(
  pkg: ResultPackageManifest,
  names: ReadonlyArray<readonly [from: string, to: string]>,
): Pick<ResultPackageManifest, 'diff' | 'missingData'> {
  const next = new Map(names);
  const reason = pkg.diff.missingReason && next.get(pkg.diff.missingReason);
  return {
    diff: reason ? { ...pkg.diff, missingReason: reason } : pkg.diff,
    missingData: pkg.missingData.map((entry) => next.get(entry) ?? entry),
  };
}

/** Change the trial's package and its experiment row together, after any earlier writer. */
async function rewriteTrial(
  runId: string,
  applies: (run: Run) => boolean,
  change: (
    run: Run,
    pkg: ResultPackageManifest,
  ) => { pkg: ResultPackageManifest | null; trial: Partial<ExperimentTrial> } | null,
): Promise<void> {
  const link = getRun(runId)?.engineState?.evalExperiment;
  if (!link) return;
  const candidate = directoryLease();
  try {
    // eval.trial.start holds this directory, the one above `artifacts/`, until it has recorded
    // the trial, and a run can fail before that.
    await candidate.acquire(path.resolve(path.dirname(link.packagePath), '../..'));
    if (!(await fileExists(link.packagePath))) return;
    const current = await readResultPackageManifest(link.packagePath);
    // A replay or another settlement may have taken the run while this one waited.
    const run = getRun(runId);
    const next = run && applies(run) ? change(run, current) : null;
    if (!next) return;
    const pkg = next.pkg ? await writeResultPackageManifest(link.packagePath, next.pkg) : current;
    await updateEvalExperimentManifest(link.experimentManifestPath, ({ trials }) => ({
      trials: trials.map((trial) =>
        trial.trialId === link.trialId && trial.runId === runId
          ? {
              ...trial,
              packageHash: pkg.packageHash,
              comparisonEligibility: pkg.comparisonEligibility,
              missingData: pkg.missingData,
              ...next.trial,
            }
          : trial,
      ),
    }));
  } finally {
    candidate.release();
  }
}

/**
 * End the trial of a run that failed before its worker started. No COMPLETE step will finalize it,
 * so its experiment would list it as running, with a draft package, forever. Does nothing for any
 * other run, and nothing the second time.
 */
export async function settlePreWorkerTrial(runId: string): Promise<void> {
  const run = getRun(runId);
  const link = run?.engineState?.evalExperiment;
  if (!run || !link || !failedBeforeWorkerLaunch(run)) return;
  await rewriteTrial(runId, failedBeforeWorkerLaunch, (failed, pkg) => {
    const completedAt = failed.completedAt ?? new Date().toISOString();
    return {
      pkg:
        pkg.status === 'final'
          ? null
          : {
              ...pkg,
              status: 'final',
              finalizedAt: completedAt,
              runId: failed.id,
              comparisonEligibility: trialComparisonEligibility(failed, link.blind),
              ...renameMissing(pkg, NEVER_PRODUCED),
            },
      trial: { status: 'failed', completedAt },
    };
  });
}

/**
 * A replay starts the run again, so a trial settled above goes back to waiting for its worker. It
 * takes the lease before it looks: a settlement that saw the failed run may still be writing.
 */
export async function reopenPreWorkerTrial(runId: string): Promise<void> {
  await rewriteTrial(
    runId,
    (run) => run.status !== 'failed',
    (_run, pkg) => {
      if (pkg.status !== 'final' || !pkg.missingData.includes(WORKER_NEVER_STARTED)) return null;
      const { finalizedAt: _finalizedAt, ...rest } = pkg;
      const pending = NEVER_PRODUCED.map(([from, to]) => [to, from] as const);
      return {
        pkg: {
          ...rest,
          status: 'draft',
          comparisonEligibility: FIRST_OUTPUT_PENDING,
          ...renameMissing(pkg, pending),
        },
        trial: { status: 'running', completedAt: undefined },
      };
    },
  );
}
