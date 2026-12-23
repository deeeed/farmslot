// promotion-hold.ts — freeze a hold-for-promotion run's branch at COMPLETE.
import { DEFAULT_BRANCH, type Run, type RunArtifactBundleRef } from '@farmslot/protocol';

import { withFarmGitConfig } from '../core/farm-git.js';
import {
  execOnSlot,
  getProjectField,
  loadProjectVars,
  loadSlotVars,
  type SlotVars,
} from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { assertRunCommitSignatures } from '../run-completion/commit-signatures.js';
import { readRetainedBundleFor } from '../run-completion/retained-artifacts.js';
import { unretainedArtifacts } from '../run-completion/unretained-artifacts.js';
import { ownsRunBranch, parkRunBranchCommits } from '../run-lifecycle/validation-run-commits.js';
import { getRun } from '../runs/store.js';
import { isNoCodeTerminalDisposition } from '../tasks/worker-signals.js';

import { inspectWorktreeWithRetry, stateSatisfiesMode } from './push-verification.js';

const INSPECTION_BUDGET_MS = 60_000;

/** What a person promotes: the ref is created once and never moves, whatever the branch does. */
export interface HeldCandidate {
  slotId: string;
  branch: string;
  baseSha: string;
  headSha: string;
  ref: string;
  commitCount: number;
}

/** The candidate with the retained result package it was judged by. */
export interface HeldResult extends HeldCandidate {
  output: { manifestDigest: string; bundleDigest: string; reportPath: string };
}

function refuse(
  run: Run,
  message: string,
  userAction = `Commit the task changes on ${run.branch ?? 'the run branch'}, then replay complete on this run.`,
): never {
  throw new GatewayMethodError(
    'RUN_GATE_NOT_READY',
    `Run ${run.id.slice(0, 8)} has no candidate to hold for promotion: ${message}`,
    { userAction },
  );
}

/** Freeze the branch in `vars`' checkout. Uncommitted work and an empty branch are refused. */
export async function freezeCandidateBranch(
  run: Run,
  vars: SlotVars,
  defaultBranch: string,
  exec: typeof execOnSlot = execOnSlot,
): Promise<HeldCandidate> {
  if (!ownsRunBranch(run) || run.branch === defaultBranch)
    refuse(run, 'it does not own a branch with a recorded dispatch baseline');
  const state = await inspectWorktreeWithRetry(
    run.branch!,
    'commit',
    (command) => exec(vars, withFarmGitConfig(command), { timeout: 30_000 }),
    Date.now() + INSPECTION_BUDGET_MS,
  );
  if (state === 'aborted' || !stateSatisfiesMode(state, 'commit'))
    refuse(
      run,
      state !== 'aborted' && state.offBranch
        ? `the checkout is not on ${run.branch}`
        : 'tracked changes are not committed',
    );
  const parked = await parkRunBranchCommits(run, vars, exec, {
    defaultBranch,
    dataOnly: true,
    ownedCheckout: true,
  });
  if (!parked?.commits.length) refuse(run, `${run.branch} has no commits of its own`);
  return {
    slotId: vars.slotId,
    branch: parked.branch,
    baseSha: parked.baseSha,
    headSha: parked.headSha,
    ref: parked.ref,
    commitCount: parked.commits.length,
  };
}

/**
 * The frozen candidate of a hold-for-promotion run, or undefined for any other run and for a
 * worker that ended without a change to promote. Review fixes land after the worker's own commit
 * check, so the branch is checked again here.
 */
export async function freezeHeldCandidate(runId: string): Promise<HeldCandidate | undefined> {
  const run = getRun(runId);
  if (!run || run.completionPolicy !== 'hold-for-promotion') return undefined;
  const { disposition } = run.metrics;
  if (isNoCodeTerminalDisposition(disposition) || ['blocked', 'failed'].includes(disposition ?? ''))
    return undefined;
  if (!run.slotId) refuse(run, 'it has no slot');
  await assertRunCommitSignatures(run);
  const [vars, project] = await Promise.all([
    loadSlotVars(run.slotId),
    loadProjectVars(run.project),
  ]);
  return freezeCandidateBranch(
    run,
    vars,
    getProjectField(project.projectJson, 'default_branch') || DEFAULT_BRANCH,
  );
}

async function readRetainedReport(run: Run, bundle: RunArtifactBundleRef, reportPath: string) {
  await (await readRetainedBundleFor(bundle, run.id)).resolveEntry(reportPath);
}

/**
 * Name the retained output beside the frozen commit. Call it after COMPLETE captured the output:
 * the slot is released next, so an artifact the bundle does not hold would be lost with it.
 */
export async function bindHeldResult(
  run: Run | undefined,
  candidate: HeldCandidate | undefined,
  readReport: typeof readRetainedReport = readRetainedReport,
): Promise<HeldResult | undefined> {
  if (!run || !candidate) return undefined;
  const action =
    'Restore the report and free space for the artifacts, then replay complete on this run.';
  const { output } = run;
  const bundle = output?.artifactBundle;
  if (!output || output.captureError || !bundle)
    refuse(run, output?.captureError ?? 'its result package was not retained', action);
  const { reportPath } = output;
  if (!reportPath) refuse(run, 'its result has no worker report', action);
  const missing = unretainedArtifacts(output.retentionMissingData ?? []);
  if (missing.length) refuse(run, `artifacts were not retained: ${missing.join(', ')}`, action);
  try {
    await readReport(run, bundle, reportPath);
  } catch (error) {
    refuse(run, `its report cannot be read back: ${(error as Error).message}`, action);
  }
  return {
    ...candidate,
    output: {
      manifestDigest: output.manifestDigest,
      bundleDigest: bundle.bundleDigest,
      reportPath,
    },
  };
}
