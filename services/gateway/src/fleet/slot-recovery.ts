import type { SlotParkedCommits, SlotRecovery } from '@farmslot/protocol';
import { isRecord } from '@farmslot/protocol/recipe';

function isParkedCommits(value: unknown): value is SlotParkedCommits {
  return (
    isRecord(value) &&
    typeof value.ref === 'string' &&
    typeof value.branch === 'string' &&
    typeof value.commits === 'number'
  );
}

export function recoveryFromRow(row: Readonly<Record<string, unknown>>): SlotRecovery | undefined {
  const recovery = row.workspace_recovery;
  if (
    !isRecord(recovery) ||
    typeof recovery.id !== 'string' ||
    !isRecord(recovery.identity) ||
    !Array.isArray(recovery.completed) ||
    typeof recovery.phase !== 'string'
  ) {
    return undefined;
  }
  // Internal persisted data is still checked at the boundary, including the identity tuple.
  const { identity, completed, phase } = recovery;
  if (
    typeof identity.epoch !== 'number' ||
    !['branch', 'headSha', 'dirtyFingerprint'].every((key) => typeof identity[key] === 'string') ||
    !['currentRunId', 'cleanupRunId', 'handoffRunId', 'recoveryId'].every(
      (key) => identity[key] === null || typeof identity[key] === 'string',
    )
  ) {
    return undefined;
  }
  const phases = ['inspect', 'cleanup', 'reset', 'fixtures', 'verify'] as const;
  if (
    !phases.some((value) => value === phase) ||
    !completed.every((item) => phases.some((value) => item === value))
  ) {
    return undefined;
  }
  return {
    id: recovery.id,
    identity: {
      epoch: identity.epoch,
      branch: String(identity.branch),
      headSha: String(identity.headSha),
      dirtyFingerprint: String(identity.dirtyFingerprint),
      currentRunId: typeof identity.currentRunId === 'string' ? identity.currentRunId : null,
      cleanupRunId: typeof identity.cleanupRunId === 'string' ? identity.cleanupRunId : null,
      handoffRunId: typeof identity.handoffRunId === 'string' ? identity.handoffRunId : null,
      recoveryId: typeof identity.recoveryId === 'string' ? identity.recoveryId : null,
    },
    completed: phases.filter((item) => completed.includes(item)),
    phase: phases.find((item) => item === phase)!,
    ...(typeof recovery.error === 'string' ? { error: recovery.error } : {}),
    ...(Array.isArray(recovery.parked) ? { parked: recovery.parked.filter(isParkedCommits) } : {}),
  };
}
