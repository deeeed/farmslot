import {
  parksSlotCommits,
  type SlotRecoveryEligibility,
  slotRecoveryEligibility,
  type SlotStatus,
} from '@farmslot/protocol';

export interface FleetWorkspaceRow {
  slotId: string;
  branch: string;
  owner: string;
  publication: string;
  behind: string;
  referenceTime: string;
  action: string;
  warning: string;
  eligibility: SlotRecoveryEligibility;
}

/** The checked-out branch: the workspace observation's when the slot has one. */
export function fleetSlotBranch(slot: Pick<SlotStatus, 'branch' | 'workspace'>): string {
  return slot.workspace?.branch ?? slot.branch;
}

/**
 * "3 behind main" from the slot's workspace observation; null when the distance is unknown. A
 * releasable slot's expired observation is unknown. A busy or manual slot keeps its last
 * observed distance, since its eligibility is refused before the age check.
 */
export function fleetBehindDefault(
  slot: SlotStatus,
  eligibility: SlotRecoveryEligibility = slotRecoveryEligibility(slot),
): string | null {
  const work = slot.workspace;
  if (eligibility.reason === 'unknown' || work?.behind == null) return null;
  return `${work.behind} behind ${work.defaultBranch ?? 'main'}${work.remoteAdvanced ? ' · remote advanced' : ''}`;
}

/** The fleet's own label: nothing for a slot level with its default branch. */
export function fleetBehindDefaultIfBehind(slot: SlotStatus): string | null {
  const work = slot.workspace;
  if (work?.behind === 0 && !work.remoteAdvanced) return null;
  return fleetBehindDefault(slot);
}

/** One row for the Command Center and Companion release reviews. */
export function fleetWorkspaceRow(slot: SlotStatus): FleetWorkspaceRow {
  const work = slot.workspace;
  const defaultBranch = work?.defaultBranch ?? 'main';
  const currentRun = work ? work.currentRunId : slot.currentRunId;
  const eligibility = slotRecoveryEligibility(slot);
  const owners = [
    currentRun ? `Run ${currentRun.slice(0, 8)}` : null,
    (work ? work.cleanupRunId : slot.cleanupRunId)
      ? `Cleanup ${(work ? work.cleanupRunId : slot.cleanupRunId)!.slice(0, 8)}`
      : null,
    (work ? work.handoffRunId : slot.handoffRunId)
      ? `Handoff ${(work ? work.handoffRunId : slot.handoffRunId)!.slice(0, 8)}`
      : null,
  ].filter((value): value is string => !!value);
  return {
    slotId: slot.slot,
    branch: fleetSlotBranch(slot) ?? 'Unknown branch',
    owner: owners.length ? owners.join(' / ') : 'Unowned',
    publication: eligibility.reason === 'unknown' ? 'unknown' : (work?.publication ?? 'unknown'),
    behind: fleetBehindDefault(slot, eligibility) ?? `Behind ${defaultBranch} unknown`,
    referenceTime:
      work?.defaultFetchedAt && Number.isFinite(Date.parse(work.defaultFetchedAt))
        ? `Fetched ${new Date(work.defaultFetchedAt).toISOString().slice(0, 16).replace('T', ' ')}Z`
        : 'Fetch time unknown',
    action:
      eligibility.reason === 'unknown' && (!work || work.publication === 'unknown')
        ? 'Inspect workspace'
        : work?.recovery
          ? 'Retry release and update to main'
          : 'Release and update to main',
    warning:
      eligibility.allowed && work?.dirtyCount
        ? `${work.dirtyCount} changed files on ${work.branch} will be parked before the update`
        : eligibility.allowed && work && parksSlotCommits(work)
          ? `${work.unpublishedCount} unpushed commit${work.unpublishedCount === 1 ? '' : 's'} on ${work.branch} will be parked under refs/farmslot/parked before the update`
          : (eligibility.detail ?? slot.workspaceError ?? ''),
    eligibility,
  };
}

export function fleetRecoverySummary(slots: readonly SlotStatus[]): {
  count: number;
  canInspect: boolean;
} {
  const eligibility = slots.map((slot) => slotRecoveryEligibility(slot));
  return {
    count: eligibility.filter((row) => row.bulkAllowed).length,
    canInspect: eligibility.some((row) => row.bulkInspectable),
  };
}

/**
 * Both fleet renderers consume only the held bounded inventory summary. Only a
 * probed, non-zero count renders: an unprobed or empty slot stays quiet.
 */
export function fleetSlotParkedWork(slot: SlotStatus): string | null {
  if (slot.enabled === false || slot.lifecycle === 'disabled') return null;
  const count = slot.parkedWork?.count;
  return count ? `${count} parked snapshot${count === 1 ? '' : 's'}` : null;
}
