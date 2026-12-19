import { isSlotIdleBranch, type SlotWorkspace } from '@farmslot/protocol';

/** The branches a recovered checkout may idle on. */
export interface RecoveredCheckoutBranches {
  targetBranch: string;
  tracking: string;
  defaultBranch: string;
  linked: boolean;
}

/** Why a recovered checkout is not ready yet; empty when it is. */
export function recoveryVerificationFailures(
  verified: SlotWorkspace,
  { targetBranch, tracking, defaultBranch, linked }: RecoveredCheckoutBranches,
  currentRunId: string | null,
  fixtures: string,
): string[] {
  const failures: string[] = [];
  if (verified.headSha !== verified.remoteDefaultSha)
    failures.push(`headSha=${verified.headSha}, remoteDefaultSha=${verified.remoteDefaultSha}`);
  if (!isSlotIdleBranch(verified.branch, tracking, defaultBranch, linked))
    failures.push(`branch=${verified.branch}, expected=${targetBranch}`);
  if (verified.dirtyCount) failures.push(`dirtyCount=${verified.dirtyCount}`);
  if (verified.currentRunId !== currentRunId)
    failures.push(`currentRunId=${verified.currentRunId}, expected=${currentRunId}`);
  if (verified.cleanupRunId) failures.push(`cleanupRunId=${verified.cleanupRunId}`);
  if (verified.handoffRunId) failures.push(`handoffRunId=${verified.handoffRunId}`);
  if (!['OK', 'not-required'].includes(fixtures)) failures.push(`fixtures=${fixtures}`);
  return failures;
}
