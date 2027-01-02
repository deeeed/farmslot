import type {
  ReadinessRecord,
  SlotLifecycle,
  SlotPhase,
  SlotRecovery,
  SlotStatus,
} from '@farmslot/protocol';

/**
 * Persisted slot row shape in `.farm-status.json`.
 *
 * Rows may be sparse (e.g. a row newly created by `claimSlotStatusIf` before
 * the next fleet refresh hydrates machine/branch metadata), so every field is
 * optional. Keep all canonical `.farm-status.json` slot keys declared here so
 * typoed reads and writes fail at compile time.
 */
export interface FarmStatusSlotRow {
  slot?: string;
  machine?: string;
  platform?: string;
  project?: string;
  app?: string | null;
  ssh?: string;
  dev?: string;
  devserver?: string;
  device?: string;
  cdp?: string;
  fixtures?: string;
  branch?: string | null;
  head_sha?: string | null;
  last_prepared_base_sha?: string | null;
  session?: string;
  repo?: string;
  linked_worktree?: boolean;
  readiness?: ReadinessRecord | null;
  agent?: string | null;
  enabled?: boolean;
  mode?: string | null;
  dispatchable?: boolean;
  repo_blocker?: string | null;
  repo_observed_at?: string | null;
  config_error?: string | null;
  last_error_at?: string | null;
  last_error_msg?: string | null;
  lifecycle?: SlotLifecycle | (string & {}) | null;
  phase?: SlotPhase | (string & {});
  status?: string | null;
  warm?: boolean;
  metro?: string;
  task_id?: string | null;
  task_file?: string | null;
  active_task_file?: string | null;
  current_run_id?: string | null;
  held_reason?: string | null;
  retained?: { items: number; bytes: number } | null;
  current_flow_type?: string | null;
  current_ticket_or_pr?: string | null;
  current_mode?: string | null;
  current_family_id?: string | null;
  current_lane?: string | null;
  current_variant?: string | null;
  agent_contexts?: SlotStatus['agentContexts'] | null;
  dispatched_at?: string | null;
  completed_at?: string | null;
  runner?: string | null;
  model?: string | null;
  resources?: Record<string, Record<string, string | number | boolean>> | null;
  workspace?: SlotStatus['workspace'] | null;
  idle_devserver_epoch?: number | null;
  idle_devservers?: unknown;
  idle_prepare_scope?: { scope: string; epoch?: number; since: number } | null;
  parked_work?: {
    namespace: string;
    repoKey: string;
    count: number;
    latestRef: string | null;
    latestAt: string | null;
  } | null;
  workspace_error?: string | null;
  slot_epoch?: number;
  cleanup_run_id?: string | null;
  cleanup_release_token?: string | null;
  cleanup_stop_unconfirmed?: boolean | null;
  /** The run whose cleanup waits for its volume to be reported mounted (see SLOT_CLEANUP_AWAITING_MOUNT). */
  cleanup_awaiting_mount?: string | null;
  releasing_since?: string | null;
  release_gateway_instance?: string | null;
  handoff_run_id?: string | null;
  manual_reservation?: unknown;
  /** The lead close that changes this slot's checkout (ADR-088). Outlives the gateway that set it. */
  close_fence?: SlotCloseFence | null;
  workspace_recovery?: SlotRecovery | { id: string } | null;
}

/** `token` names the close's one cleanup command on the slot's host. */
export interface SlotCloseFence {
  run_id: string;
  token: string;
  since: string;
}

export type FarmStatusSlotUpdate = Partial<FarmStatusSlotRow>;

/**
 * Names the run whose cleanup was deferred because the slot's volume was away. Its hold is not
 * retried until the volume is reported mounted. A flag naming another run is stale.
 */
export const SLOT_CLEANUP_AWAITING_MOUNT = 'cleanup_awaiting_mount' as const;

export interface FarmStatusFile {
  checked_at?: string;
  slots?: FarmStatusSlotRow[];
  pool_errors?: unknown[];
  [key: string]: unknown;
}

export function slotRowField(
  row: Readonly<FarmStatusSlotRow> | null | undefined,
  field: string,
): unknown {
  if (!row || !Object.hasOwn(row, field)) return undefined;
  return (row as Record<string, unknown>)[field];
}

export function snapshotSlotFields(
  row: Readonly<FarmStatusSlotRow>,
  fields: FarmStatusSlotUpdate,
): Record<string, unknown> {
  return Object.fromEntries(Object.keys(fields).map((k) => [k, slotRowField(row, k) ?? null]));
}

/** A reserved successor may write its task before worker ownership transfers. */
export function ownsRunTaskWrite(row: Readonly<FarmStatusSlotRow> | null, runId: string): boolean {
  return Boolean(row && (row.current_run_id === runId || row.handoff_run_id === runId));
}

/** A deferred teardown retains its identity without retaining run occupancy. */
export function ownsRunSlotCleanup(
  row: Readonly<FarmStatusSlotRow> | null,
  runId: string,
): boolean {
  return Boolean(
    row && (row.current_run_id === runId || (!row.current_run_id && row.cleanup_run_id === runId)),
  );
}

/** The runs a row names: its owner, a reserved successor, and one whose teardown or close is unfinished. */
export const slotRowRunIds = (row: Readonly<FarmStatusSlotRow>): string[] =>
  [
    row.current_run_id,
    row.handoff_run_id,
    row.cleanup_run_id,
    row.cleanup_awaiting_mount,
    row.close_fence?.run_id,
  ].filter((id): id is string => typeof id === 'string' && id !== '');
