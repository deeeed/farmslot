import { DEFAULT_BRANCH, isTerminalRunStatus, type SlotPrepareParams } from '@farmslot/protocol';
import { resolveEffectiveDomain } from '@farmslot/slot-config';

import { getProjectField, type ProjectVars, type SlotVars } from '../../core/index.js';
import { isBlindReviewRun } from '../../evals/trial-policy.js';
import {
  assertExecutionReadiness,
  needsExecutionReadiness,
  type ReadinessTarget,
} from '../../run-engine/execution-readiness.js';
import { getRun } from '../../runs/store.js';

import { acquireBrowserPreparePermit } from './browser-prepare-gate.js';
import { assertPrerequisitesPassed, checkProjectPrerequisites } from './prerequisites.js';
import type { SlotPrepareInternalOptions } from './shared.js';

/** The commit prepare will put the checkout on; undefined when that is the default branch. */
export function readinessTarget(
  params: Pick<SlotPrepareParams, 'branch' | 'forceNewBranch'>,
  opts: SlotPrepareInternalOptions | undefined,
): ReadinessTarget | undefined {
  // A proof trial's blind base is built during isolation; its files are the pinned real commit's.
  const blindCommit = opts?.pinnedPrepareBaseSha ?? opts?.blindBaseSha;
  if (blindCommit) return { remoteRef: blindCommit, required: true };
  const requested = opts?.startRef?.requestedRef ?? opts?.stackBase?.requestedRef;
  if (requested)
    return {
      remoteRef: requested.replace(/^(?:refs\/remotes\/)?origin\//, 'refs/heads/'),
      required: true,
    };
  if (!params.branch || params.forceNewBranch) return undefined;
  const localRef = `refs/heads/${params.branch}`;
  // A preserved branch is used as the slot holds it; any other is reset to origin's copy.
  return opts?.preserveBranch ? { localRef } : { remoteRef: localRef, localRef };
}

/**
 * Whether this prepare serves a live blind review run that names no profile of its own. Its worker
 * only reads code, so the prepare is the built-in git-only one and needs no runtime of the slot.
 */
export function preparesBlindReview(
  params: Pick<SlotPrepareParams, 'runId' | 'prepareProfile'>,
): boolean {
  if (!params.runId || params.prepareProfile) return false;
  const run = getRun(params.runId);
  return Boolean(run && !isTerminalRunStatus(run.status) && isBlindReviewRun(run));
}

interface SlotPrepareAdmission {
  params: SlotPrepareParams;
  opts?: SlotPrepareInternalOptions;
  vars: SlotVars;
  projectVars?: ProjectVars;
  signal: AbortSignal;
  stream: { step(name: string, detail: string): void };
}

/**
 * Everything that can refuse a prepare from the slot's own state, before prepare changes it. The
 * readiness gate goes first: a project's prerequisites hook may itself install a toolchain. Only
 * the engine's own prepare is gated: binding a run to a slot, or preparing by hand, starts no worker.
 *
 * A browser slot first queues for its host's prepare permit, so the checks describe the slot as
 * prepare will find it. Returns the permit's release, which the caller runs when prepare ends.
 * A git-only blind review prepare starts no browser, so it takes no permit.
 */
export async function admitSlotPrepare(input: SlotPrepareAdmission): Promise<() => void> {
  const { params, vars, signal, stream } = input;
  if (!vars.slotEnabled) return () => {};
  const release = preparesBlindReview(params)
    ? () => {}
    : await acquireBrowserPreparePermit({
        vars,
        params,
        signal,
        onStep: (detail) => stream.step('browser-permit', detail),
      });
  try {
    if (signal.aborted) throw new Error('Prepare cancelled');
    await assertSlotAdmits(input);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

async function assertSlotAdmits(input: SlotPrepareAdmission): Promise<void> {
  const { params, opts, vars, projectVars, signal, stream } = input;
  const projectJson = projectVars?.projectJson ?? {};
  const blindReview = preparesBlindReview(params);
  const run = params.runId && opts?.requireRunOwnership ? getRun(params.runId) : undefined;
  if (run && needsExecutionReadiness(run))
    await assertExecutionReadiness({
      run,
      vars,
      projectVars,
      defaultBranch: getProjectField(projectJson, 'default_branch') || DEFAULT_BRANCH,
      target: readinessTarget(params, opts),
      readOnly: blindReview,
      signal,
      onStep: (detail) => stream.step('readiness', detail),
    });
  // The project's prerequisites are those of its toolchain and runtime.
  if (blindReview) return;
  const prerequisites = await checkProjectPrerequisites(
    vars,
    projectJson,
    projectVars,
    resolveEffectiveDomain(params.domain, vars.domain),
  );
  if (prerequisites) {
    stream.step('prerequisites', prerequisites.detail);
    assertPrerequisitesPassed(prerequisites);
  }
}
