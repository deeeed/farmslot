import type { Run } from '@farmslot/protocol';

import { publicationStatusForRun } from '../run-completion/orchestrator.js';
import { workerMayHaveStarted } from '../run-lifecycle/pre-worker-failure.js';

export interface PrepareBranchReplayState {
  isPrepareReplay: boolean;
  branchIdentity: { slotId: string; branch: string } | undefined;
  shouldPersistIntent: boolean;
  allowMissingReplayBranch: (
    branchState: NonNullable<Run['engineState']>['prepareBranch'],
  ) => boolean;
}

export function resolvePrepareBranchReplayState(current: Run): PrepareBranchReplayState {
  const activeRecoveryAttempt = current.recoveryAttempts?.at(-1);
  const isPrepareReplay =
    activeRecoveryAttempt?.stepName === 'prepare' && activeRecoveryAttempt.status === 'started';
  const isFindSlotReplay =
    activeRecoveryAttempt?.stepName === 'find-slot' && activeRecoveryAttempt.status === 'started';
  const branchIdentity =
    current.slotId && current.branch
      ? { slotId: current.slotId, branch: current.branch }
      : undefined;
  const normalSlotTrial =
    current.engineState?.evalExperiment?.blind?.executionPolicy === 'normal-slot';
  const hasEstablishedBlindWorkspace = Boolean(
    current.engineState?.evalExperiment?.blind?.workspace,
  );
  // Unpublished runs whose worker never started have no candidate commits to lose.
  // Allowing missing-branch recreation lets find-slot/prepare replay recover cleanly
  // after a park timeout or slot move without erasing an established blind workspace.
  const unpublishedUnstartedReplay =
    (isPrepareReplay || isFindSlotReplay || normalSlotTrial) &&
    !workerMayHaveStarted(current) &&
    !hasEstablishedBlindWorkspace &&
    publicationStatusForRun(current) === 'not_published';
  const existingIntent = current.engineState?.prepareBranch;
  const shouldPersistIntent = Boolean(
    branchIdentity &&
    (((!isPrepareReplay || normalSlotTrial) && !existingIntent) ||
      (isFindSlotReplay &&
        unpublishedUnstartedReplay &&
        (existingIntent?.slotId !== current.slotId || existingIntent?.started !== false))),
  );
  return {
    isPrepareReplay,
    branchIdentity,
    shouldPersistIntent,
    allowMissingReplayBranch: (branchState) =>
      ((isPrepareReplay || normalSlotTrial) &&
        branchState?.slotId === current.slotId &&
        branchState.branch === current.branch &&
        branchState.started === false) ||
      unpublishedUnstartedReplay,
  };
}
