import type {
  FleetPoolReadError,
  FleetStatus,
  FleetSummary,
  MachineHealth,
  SlotEntity,
  SlotParkedCommits,
  SlotRecoveryRefusal,
  SlotWorkspaceIdentity,
} from '../contracts/index.js';

import { Methods } from './registry.js';

export const FleetMethods = {
  status: Methods.FLEET_STATUS,
  refresh: Methods.FLEET_REFRESH,
  refreshSlots: Methods.FLEET_REFRESH_SLOTS,
  refreshSlotsCancel: Methods.FLEET_REFRESH_SLOTS_CANCEL,
  prSummary: Methods.FLEET_PR_SUMMARY,
  worktreesPrune: Methods.FLEET_WORKTREES_PRUNE,
} as const;

/**
 * `fleet.worktrees.prune`: operator-triggered removal of dead linked worktrees on the gateway
 * host. A dry run (the default) only lists what would go. A worktree is removed only when its
 * branch's pull request is merged or closed and nothing protects it: no open pull request for
 * the branch, not the primary checkout, not locked, not a farm slot, no process (tmux pane,
 * session, shell) working inside it, and no tracked or untracked changes.
 */
export interface FleetWorktreesPruneParams {
  /** Any checkout of the repository; defaults to the gateway's own checkout. */
  repo?: string;
  /** Remove the candidates. Without it the call is a dry run. */
  apply?: boolean;
}

export interface FleetWorktreePruneEntry {
  path: string;
  branch?: string;
  /** Why it is kept, or which pull request made it removable. */
  reason: string;
}

export interface FleetWorktreesPruneResult {
  machine: string;
  /** Primary checkout of the repository the worktrees belong to. */
  repo: string;
  apply: boolean;
  /** Removable worktrees (dry run) or the ones removed (apply). */
  removed: FleetWorktreePruneEntry[];
  kept: FleetWorktreePruneEntry[];
  /** Removal attempts git refused; the worktree is still there. */
  failed: FleetWorktreePruneEntry[];
  diskFreeBeforeBytes?: number;
  diskFreeAfterBytes?: number;
}

export interface FleetStatusParams {
  forceRefresh?: boolean;
  /** Entity sync: the slot id/version listing and the fleet's non-entity fields, no slot bodies. */
  versions?: true;
  /** Entity sync: only these slots, as `FleetEntityPage`. */
  ids?: string[];
}

/** `fleet.status { versions: true }`. */
export interface FleetVersionsResult {
  versions: Array<{ id: string; version: string }>;
  summary: FleetSummary;
  machines?: MachineHealth[];
  checkedAt: string;
  poolErrors?: FleetPoolReadError[];
  /** The snapshot is past the freshness threshold: the client applies `staleFleet`. */
  stale?: true;
  /** The farm slots key's membership marker this listing reflects. */
  membershipRevision: number;
}

/** `fleet.status { ids }`: the requested slots that exist, in request order, with their versions. */
export interface FleetEntityPage {
  entities: SlotEntity[];
  versions: Array<{ id: string; version: string }>;
}
export type FleetRefreshSlotStatus =
  | 'pending'
  | 'running'
  | 'refreshed'
  | 'skipped'
  | 'failed'
  | 'cancelled';

export interface FleetRefreshSlotsParams {
  slots: FleetRefreshSlotRequest[];
  /** Pre-allocated bulk request id; same race-closing pattern as slot.refresh. */
  requestId?: string;
}

export interface FleetRefreshSlotRequest {
  slotId: string;
  mode: 'safe' | 'force';
  release?: boolean;
  expectedWorkspace?: SlotWorkspaceIdentity;
}

export interface FleetRefreshSlotsResult {
  /** Bulk request id. Subscribe to fleet.refresh.* events with this id. */
  requestId: string;
  /** Number of slots accepted into the run (after de-dup). */
  scheduled: number;
  /**
   * Map of slotId → per-slot requestId used by the underlying slot.refresh
   * call. Subscribe to script.output / script.complete with these to render
   * a per-row live log.
   */
  perSlotRequestIds: Record<string, string>;
}

export interface FleetRefreshSlotsCancelParams {
  requestId: string;
}

export interface FleetRefreshSlotsCancelResult {
  cancelled: boolean;
  /** Reason when cancelled=false (e.g. requestId not found, already complete). */
  reason?: string;
}

export interface FleetPrSummaryParams {
  slotIds: string[];
}

export interface FleetPrSummaryEntry {
  prNumber: number | null;
  /** Open / closed / merged when known; null when no PR data was available. */
  state: 'open' | 'closed' | 'merged' | null;
  repo: string | null;
}

export interface FleetPrSummaryResult {
  /** slotId → entry. Slots with no data are present with all-null fields. */
  entries: Record<string, FleetPrSummaryEntry>;
}

// Event payloads for fleet.refresh.* (emitted by FLEET_REFRESH_SLOTS).

export interface FleetRefreshScheduledEvent {
  requestId: string;
  total: number;
  perSlotRequestIds: Record<string, string>;
}

export interface FleetRefreshSlotUpdateEvent {
  reason?: SlotRecoveryRefusal;
  requestId: string;
  slotId: string;
  status: FleetRefreshSlotStatus;
  /** Free-form context: skip reason, dirty/stale, error message, sha7. */
  detail?: string;
  /** HEAD sha (short) when status=refreshed. */
  sha?: string;
  mode?: 'safe' | 'force';
  /**
   * True when the slot was a safe-mode failure that a force-mode retry
   * could recover (dirty tree / stale branch). UI gates the inline Force
   * button on this typed flag rather than substring-matching `detail`.
   */
  recoverableViaForce?: boolean;
  /** Unpushed commits the release parked before resetting, including a failed attempt's. */
  parked?: SlotParkedCommits[];
}

export interface FleetRefreshSummaryEvent {
  requestId: string;
  refreshed: number;
  skipped: number;
  failed: number;
  cancelled: number;
  durationMs: number;
}
export interface FleetStatusResult {
  fleet: FleetStatus;
}
