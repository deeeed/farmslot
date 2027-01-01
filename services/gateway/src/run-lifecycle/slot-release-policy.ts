import {
  FLOW_STEPS,
  PipelineSteps as S,
  type Run,
  runOutputReviewEnabled,
  type SlotWorkspace,
} from '@farmslot/protocol';

import type { execOnSlot, SlotVars } from '../core/index.js';

import { workerMayHaveStarted } from './pre-worker-failure.js';
import { dropParkedBranch, parksBranchCommits } from './validation-run-commits.js';

export function shouldKeepUnstartedParkedBranch(
  parkOwner: Run | undefined,
  publicationStatus: string,
): boolean {
  return (
    Boolean(parkOwner) &&
    parkOwner!.status !== 'done' &&
    !parkOwner!.worktreeHeadAtDispatch &&
    !workerMayHaveStarted(parkOwner!) &&
    publicationStatus === 'not_published'
  );
}

export async function settleParkedBranch(
  parked: Parameters<typeof dropParkedBranch>[0],
  parkOwner: Run | undefined,
  vars: SlotVars,
  exec: typeof execOnSlot,
  pubStatus: (run: Run) => string,
): Promise<string> {
  const status = parkOwner ? pubStatus(parkOwner) : 'unknown';
  const kept = shouldKeepUnstartedParkedBranch(parkOwner, status)
    ? `kept branch ${parked.branch} (unstarted unpublished run)`
    : await dropParkedBranch(parked, vars, exec);
  return `Parked ${parked.commits.length} unpushed commit(s) of ${parked.branch} at ${parked.ref}${kept ? `; ${kept}` : '; branch dropped'}`;
}

export function resolveIdleReturnParkRunId(
  owner: Run | undefined,
  workspace: SlotWorkspace,
  recordedHead: string | undefined,
): string | undefined {
  if (
    parksBranchCommits(owner) &&
    owner.branch !== workspace.defaultBranch &&
    workspace.branch === owner.branch &&
    (workspace.currentRunId === owner.id || recordedHead === workspace.headSha)
  ) {
    return owner.id;
  }
  return undefined;
}

export function buildCleanupReentryPatch(
  reentersCleanupHold: boolean,
  runId: string,
): Record<string, unknown> {
  return reentersCleanupHold
    ? {
        agent: 'idle',
        current_run_id: runId,
        cleanup_run_id: null,
        lifecycle: 'busy',
        phase: null,
        held_reason: null,
      }
    : { agent: 'idle' };
}

export function cleanupFailureBlocker(
  preWorkerFailure: boolean,
  _reentersCleanupHold: boolean,
  reason: string,
): string {
  return `${preWorkerFailure ? 'Pre-worker' : 'Finished run'} checkout return failed: ${reason}`;
}

/** Whether a released cancelled run may have touched the checkout and must return to idle. */
export function needsCancelledCheckoutReturn(run: Run): boolean {
  if (run.status !== 'cancelled') return false;
  return Boolean(
    run.engineState?.evalExperiment?.blind?.firstOutput ||
    run.steps.some((step) => step.name === 'prepare') ||
    parksBranchCommits(run),
  );
}

export function shouldDeferCompleteSlotRelease(
  current: Pick<Run, 'flowType' | 'completionPolicy' | 'lane' | 'engineState' | 'reviewWorkspace'>,
  artifactOnly: boolean,
): boolean {
  const steps = FLOW_STEPS[current.flowType];
  return (
    steps[steps.length - 1] === S.COMPLETE || (artifactOnly && !runOutputReviewEnabled(current))
  );
}
