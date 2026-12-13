import type { ParkedRunCommits } from './runs.js';
import type { SlotStatus } from './slots.js';

/** A bounded observation, not the full saved-work inventory. */
export interface SlotParkedWorkSummary {
  count: number | null;
  latestRef: string | null;
  latestAt: string | null;
}

export type SlotWorkPublication = 'baseline' | 'merged' | 'pushed' | 'unpushed' | 'unknown';
export type SlotRecoveryPhase = 'inspect' | 'cleanup' | 'reset' | 'fixtures' | 'verify';
export type SlotRecoveryRefusal =
  | 'dirty'
  | 'stale'
  | 'unpushed'
  | 'unknown'
  | 'identity-changed'
  | 'protected'
  | 'failed-phase';

/** Confirmation identity. A HEAD-only confirmation cannot authorize changed local files. */
export interface SlotWorkspaceIdentity {
  epoch: number;
  currentRunId: string | null;
  cleanupRunId: string | null;
  handoffRunId: string | null;
  branch: string;
  headSha: string;
  dirtyFingerprint: string;
  recoveryId: string | null;
}

export interface SlotRecovery {
  id: string;
  identity: SlotWorkspaceIdentity;
  completed: SlotRecoveryPhase[];
  phase: SlotRecoveryPhase;
  error?: string;
  /** What this recovery parked so far, kept across a failure and its retry. */
  parked?: SlotParkedCommits[];
}

export interface SlotWorkspace extends SlotWorkspaceIdentity {
  observedAt: string;
  defaultBranch?: string;
  localDefaultSha: string | null;
  defaultFetchedAt: string | null;
  remoteDefaultSha: string | null;
  remoteObservedAt: string | null;
  behind: number | null;
  remoteAdvanced: boolean;
  publication: SlotWorkPublication;
  dirtyCount: number;
  unpublishedCount: number;
  protectedReason?: string;
  terminalOwner?: boolean;
  /** The cleanup owner is a done or failed run; a pending recovery takes over its cleanup. */
  terminalCleanupOwner?: boolean;
  error?: string;
  pullRequest?: { repo: string; number: number; state: 'merged' };
  recovery?: SlotRecovery;
}

export interface SlotRecoveryEligibility {
  allowed: boolean;
  bulkAllowed: boolean;
  /** Opening a read-only review is safe while publication evidence refreshes. */
  bulkInspectable: boolean;
  confirmationRequired: boolean;
  reason?: SlotRecoveryRefusal;
  detail?: string;
}

/** Covers passive inspections under load while keeping old workspace evidence bounded.
 * Recovery commands still re-inspect and compare the exact content/owner identity.
 */
export const SLOT_WORKSPACE_MAX_AGE_MS = 120_000;

/** A cleanup or handoff owner holds the slot until recovery takes over a finished run's cleanup. */
function ownerHoldsSlot(
  owners: { cleanupRunId?: string | null; handoffRunId?: string | null },
  work: SlotWorkspace | undefined,
): boolean {
  return (
    !!owners.handoffRunId ||
    (!!owners.cleanupRunId && !(work?.recovery && work.terminalCleanupOwner))
  );
}

const outOfService = (slot: SlotStatus) => !slot.enabled || slot.lifecycle === 'disabled';

/** The gateway rechecks this same rule at execution; renderers never infer force authority. */
export function slotRecoveryEligibility(
  slot: SlotStatus | undefined,
  now = Date.now(),
): SlotRecoveryEligibility {
  let bulkInspectable = false;
  const blocked = (
    detail: string,
    reason: SlotRecoveryRefusal = 'protected',
  ): SlotRecoveryEligibility => ({
    allowed: false,
    bulkAllowed: false,
    bulkInspectable,
    confirmationRequired: false,
    reason,
    detail,
  });
  if (!slot || slot.missingFromPool) return blocked('Slot is missing from the pool');
  if (outOfService(slot)) return blocked(slot.repoBlocker ?? 'Slot is disabled');
  if (slot.health.ssh === 'FAIL') return blocked('Node is offline');
  if (slot.lifecycle === 'manual') return blocked('Slot is in manual mode');
  if (
    slot.agent === 'working' &&
    !(slot.workspace?.recovery && slot.workspace.terminalOwner && !slot.workspace.protectedReason)
  )
    return blocked('Slot is working');
  if (ownerHoldsSlot(slot, slot.workspace)) return blocked('Slot has a cleanup or handoff owner');
  bulkInspectable = slot.lifecycle === 'ready' && !slot.currentRunId;
  const work = slot.workspace;
  if (!work) return blocked(slot.workspaceError ?? 'Workspace has not been inspected', 'unknown');
  if (slot.workspaceError) return blocked(slot.workspaceError, 'unknown');
  const observed = Date.parse(work.observedAt);
  if (!Number.isFinite(observed) || now - observed > SLOT_WORKSPACE_MAX_AGE_MS)
    return blocked('Workspace inspection expired', 'unknown');
  bulkInspectable = slot.lifecycle === 'ready' && !work.currentRunId;
  // The named reason first: a busy slot's protection otherwise read only as "busy".
  if (work.protectedReason) {
    bulkInspectable = false;
    return blocked(work.protectedReason);
  }
  if (slot.lifecycle === 'busy' && !work.terminalOwner)
    return blocked(
      slot.phase === 'releasing' && !work.currentRunId
        ? 'Slot is returning to idle'
        : 'Slot is busy for an unfinished run',
    );
  if (ownerHoldsSlot(work, work)) {
    bulkInspectable = false;
    return blocked('Slot has a cleanup or handoff owner');
  }
  if (
    slot.lifecycle === 'held' &&
    !work.recovery &&
    !(work.terminalOwner && slot.phase !== 'occupied' && !slot.heldReason)
  )
    return blocked(slot.heldReason ?? 'Slot is held');
  // Readable local work is captured before reset even if remote publication is unknown.
  if (!work.headSha || !work.dirtyFingerprint)
    return blocked(work.error ?? 'Local workspace is unreadable', 'unknown');
  return {
    allowed: true,
    bulkInspectable,
    bulkAllowed: slot.lifecycle === 'ready' && !work.currentRunId && !work.recovery,
    confirmationRequired: false,
  };
}

/** Unowned work, including a terminal owner's interrupted recovery, is parked before reset. */
export function parksSlotCommits(
  work: Pick<SlotWorkspace, 'currentRunId' | 'publication' | 'terminalOwner' | 'recovery'>,
): boolean {
  return (
    work.publication === 'unpushed' &&
    (!work.currentRunId || Boolean(work.terminalOwner && work.recovery))
  );
}

/** Progress for local work retained before resetting the checkout. */
export interface SlotParkedCommits {
  kind?: 'worktree';
  ref: string;
  branch: string;
  commits: number;
}

export function slotParkedSummary(receipt: ParkedRunCommits): SlotParkedCommits {
  return {
    ref: receipt.ref,
    branch: receipt.branch,
    commits: receipt.commits.length,
    ...(receipt.kind === 'worktree' ? { kind: receipt.kind } : {}),
  };
}

export function slotParkedDetail(parked: readonly SlotParkedCommits[]): string {
  return parked
    .map((entry) =>
      entry.kind === 'worktree'
        ? `Saved working tree on ${entry.branch} at ${entry.ref}`
        : `Parked ${entry.commits} unpushed commit${entry.commits === 1 ? '' : 's'} of ${entry.branch} at ${entry.ref}`,
    )
    .join('; ');
}

export function slotWorkspaceIdentity(work: SlotWorkspaceIdentity): SlotWorkspaceIdentity {
  const {
    epoch,
    currentRunId,
    cleanupRunId,
    handoffRunId,
    branch,
    headSha,
    dirtyFingerprint,
    recoveryId,
  } = work;
  return {
    epoch,
    currentRunId,
    cleanupRunId,
    handoffRunId,
    branch,
    headSha,
    dirtyFingerprint,
    recoveryId,
  };
}

export function sameSlotWorkspace(
  left: SlotWorkspaceIdentity,
  right: SlotWorkspaceIdentity,
): boolean {
  return (
    JSON.stringify(slotWorkspaceIdentity(left)) === JSON.stringify(slotWorkspaceIdentity(right))
  );
}
