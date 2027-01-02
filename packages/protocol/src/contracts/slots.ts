import type { RecipeRuntimeCapabilityDeclaration } from '../recipe/common.js';

import type { AgentContextSummary, SlotAgent } from './agents.js';
import type { MachineDispatchPolicy } from './config.js';
import type { ReadinessRecord } from './readiness.js';
import type { ResourceRollup, ResourceWatchRuntimeStats } from './resources.js';
import type { RunLane } from './runs.js';
import type { SlotParkedWorkSummary, SlotWorkspace } from './slot-recovery.js';

export type SlotLifecycle =
  | 'ready' // Idle, dispatchable.
  | 'busy' // Gateway or worker actively using this slot.
  | 'held' // Worker done, slot reserved for PR (affinity, CI monitoring).
  | 'manual' // Human working on slot — blocks dispatch, easy UI toggle to release.
  | 'disabled'; // Offline or excluded from all operations.

/**
 * Canonical SlotLifecycle values for runtime logic. String literals at call
 * sites drift silently when the union changes; reference these instead.
 */
export const SLOT_LIFECYCLE = {
  ready: 'ready',
  busy: 'busy',
  held: 'held',
  manual: 'manual',
  disabled: 'disabled',
} as const satisfies { [K in SlotLifecycle]: K };

// Sub-state detail for UI display. Not used for dispatch logic.
export type SlotPhase =
  | 'preparing' // busy: Gateway running prepare-slot.sh
  | 'dispatching' // busy: Gateway launching worker agent
  | 'working' // busy: Worker agent executing TASK.md
  | 'releasing' // busy: Gateway cleaning up
  | 'review-gate' // busy: Blocked on human decision
  | 'ci-watch' // held: Monitoring CI status
  | 'pr-watch' // held: Waiting for PR events (merge, review)
  | 'occupied' // held: Cleanup deferred around another workspace occupant
  | null; // ready/manual/disabled — no active phase
export type PoolSlotMode = 'dispatch' | 'custom' | 'disabled';

/**
 * Slot-lifecycle operations that run destructive git (`reset --hard` / `clean
 * -fd`) on a slot's repo. Used to label the operator-root safety guard so the
 * operation name is a typed constant, not a free-form string at each call site.
 */
export const SLOT_DESTRUCTIVE_OPS = {
  idleReset: 'idle-reset',
  refresh: 'refresh',
  prepare: 'prepare',
  release: 'release',
} as const;
export type SlotDestructiveOp = (typeof SLOT_DESTRUCTIVE_OPS)[keyof typeof SLOT_DESTRUCTIVE_OPS];

export type HealthStatus = 'ok' | 'warn' | 'fail' | 'unknown';

export interface SlotHealth {
  ssh: string; // LOCAL | OK | FAIL
  device: string; // emu:OK | sim:OK | emu:OFF | -
  devserver: string; // OK | OFF | -
  cdp: string; // Wallet | OFF | FAIL | -
  fixtures: string; // OK | 2/3 | -
}

export interface SlotManualReservation {
  sessionId: string;
  executionNodeId: string;
  principalId?: string;
  claimedAt: string;
  note?: string;
}

export interface SlotStatus {
  workspace?: SlotWorkspace;
  parkedWork?: SlotParkedWorkSummary;
  workspaceError?: string;
  /** Active manual interactive session reservation that blocks automated dispatch. */
  manualReservation?: SlotManualReservation | null;
  /** Current ownership topology, independent of cached Git observations. */
  slotEpoch?: number;
  cleanupRunId?: string | null;
  handoffRunId?: string | null;
  slot: string;
  machine: string;
  /** The machine's dispatch policy from its pool file, attached when the fleet is read. */
  machineDispatch?: MachineDispatchPolicy;
  platform: string;
  project: string;
  health: SlotHealth;
  branch: string;
  /**
   * The commit HEAD points at, as the last fleet refresh saw it. Recorded
   * alongside `branch` because a detached checkout reports `branch` as the
   * literal `HEAD`, which identifies nothing on its own — dispatch needs the
   * commit to tell one detached slot from another.
   */
  headSha?: string;
  /**
   * Base commit SHA last prepared on this slot (e.g. from `startRef` or `stackBase`).
   * Used for warm build/cache affinity when scoring free slots.
   */
  lastPreparedBaseSha?: string;
  /** Pool tmux/session id — used to resolve slot_tracking_branch templates. */
  session?: string;
  /** Slot checkout path from pool config. */
  repo?: string;
  /** True when the slot repo is a linked git worktree (.git file), probed at fleet refresh. */
  linkedWorktree?: boolean;
  agent: SlotAgent;
  enabled: boolean;
  dispatchable: boolean;
  /**
   * Why prepare cannot check out the project's default branch in this repo
   * (see `defaultBranchRepoBlocker`), probed at fleet refresh. Or, live, that the
   * volume holding the checkout is not mounted: such a slot also reads disabled
   * until it is back. Dispatch never selects a slot that carries one.
   */
  repoBlocker?: string;
  /** Why the gateway could not load this slot's config at the last refresh; the row keeps its pool resources but is not probed or dispatchable. */
  configError?: string;
  /** True when this slot id no longer resolves in live pool JSONs — a status-file ghost. Never prepare/dispatch it. */
  missingFromPool?: boolean;
  lifecycle: SlotLifecycle;
  phase: SlotPhase;
  /** Why completed ownership was released while the workspace remains occupied. */
  heldReason?: string;
  /**
   * Nested checkouts releases moved aside on the slot host instead of deleting, and their total
   * size there, as of the last release that moved one. Cleared only by an operator.
   */
  retained?: { items: number; bytes: number };
  warm: boolean;
  taskId: string | null;
  taskFile: string | null;
  currentRunId?: string | null;
  currentFlowType?: string | null;
  currentTicketOrPr?: string | null;
  currentMode?: string | null;
  currentFamilyId?: string | null;
  currentLane?: RunLane | null;
  currentVariant?: string | null;
  activeTaskFile?: string; // currently active task md (TASK.md, REVIEW.md, REVIEW-FIX.md)
  agentContexts?: AgentContextSummary[];
  dispatchedAt: string | null;
  completedAt: string | null;
  runner: string | null; // claude | codex | cursor | grok | opencode | pi | custom
  model: string | null; // sonnet | opus | haiku | gpt-6.2-astra | gpt-6.2-sol | gpt-6-astra | gpt-6.1-sol | gpt-6-sol | gpt-5.6-sol | gpt-5.6-terra | gpt-5.6-luna | gpt-5.5 | cursor-grok-4.6-high-fast | grok-4.7-xhigh | grok-4.6 | grok-4.7 | custom
  resources?: Record<string, Record<string, string | number | boolean>>;
  deviceName: string | null;
  taskPhase: string | null; // e.g. "Validate 5/7"
  taskStepProgress: number | null; // 0.0-1.0
  hostLoad?: {
    cpuPercent: number;
    memoryPercent: number;
    diskPercent: number;
    headroom: string;
    diskFreeBytes?: number;
    diskFloorBytes?: number;
  };
  /** Composite coherence verdict across all watched resources. Computed by gateway in fleet-state builder. */
  resourceRollup?: ResourceRollup;
  /**
   * Harness readiness record the last prepare read from the slot's runtime dir
   * (`sandbox.json`, written by `mm-harness prepare`). `null` when that prepare
   * found none; absent when no prepare has run since the field existed.
   */
  readiness?: ReadinessRecord | null;
  /** PR health for held slots (populated by CI monitor) */
  prHealth?: {
    pr: number;
    conflict: boolean;
    ciPassed: number;
    ciFailed: number;
    ciPending: number;
    ciTotal: number;
    updatedAt: string;
  };
}

/**
 * Slot entity for entity-sync (ADR-071 Amendment 4).
 * SlotStatus with hostLoad excluded — hostLoad is derived from MachineHealth
 * and re-attached by the client cache from the machines array.
 */
export type SlotEntity = Omit<SlotStatus, 'hostLoad'>;

export interface FleetSummary {
  total: number;
  ready: number;
  busy: number;
  held: number;
  manual: number;
  disabled: number;
  blocked: number; // ready but health != ok
  warmCount: number; // ready slots with warm build
}

export interface FleetStatus {
  checkedAt: string;
  slots: SlotStatus[];
  summary: FleetSummary;
  machines?: MachineHealth[];
  /**
   * True when checkedAt is older than the gateway freshness threshold. Consumers
   * must not surface prepare/dispatch suggestions from a stale fleet snapshot.
   */
  stale?: boolean;
  /** Pool files the last refresh could not parse; their slots keep the rows of the last good read. */
  poolErrors?: FleetPoolReadError[];
}

/** A pool file a fleet refresh could not parse, and the parse error. */
export interface FleetPoolReadError {
  file: string;
  error: string;
}

// Slot contracts include resource/action shapes used by slot UI and gateway actions.
export type {
  ActiveResourcePointer,
  SlotActionDefinition,
  SlotActionMode,
  SlotActionPlacement,
  SlotActionRefreshTarget,
  SlotActionStyle,
  SlotActionSummary,
  SlotResource,
} from './resources.js';
export type { SlotRunHistoryEntry } from './runs.js';

// ─── Node Health ───

export type ThermalPressure = 'nominal' | 'fair' | 'serious' | 'critical';
export type Headroom = 'green' | 'yellow' | 'red';

export interface NodePressureRatios {
  cpu: number;
  memory: number;
  disk: number;
  load1?: number;
  load5?: number;
}

/** Ownership-safe process data: executable name/path only, never argv or environment. */
export interface NodeProcessSample {
  pid: number;
  ppid: number;
  cpuPercent: number;
  rssBytes: number;
  elapsedSeconds: number;
  executable: string;
}

export interface NodeProcessSamplerHealth {
  attempts: number;
  executions: number;
  failures: number;
  skippedBusy: number;
  skippedCadence: number;
  lastDurationMs: number | null;
  lastError?: string;
}

export interface NodeProcessInventory {
  generation: string;
  sampleId: number;
  collectedAt: string;
  processes: NodeProcessSample[];
  totalProcesses: number;
  maxEntries: number;
  truncated: boolean;
  ancestryTruncated?: boolean;
  /** Health-only failed attempt; does not represent a process census. */
  failed?: boolean;
  health: NodeProcessSamplerHealth;
}

export interface NodeTcpSnapshot {
  established: number;
  timeWait: number;
  total: number;
  /** Kernel-wide TCP PCB count used as an upper bound when macOS netstat is unprivileged. */
  pcbCount?: number;
  ephemeralFirst: number;
  ephemeralLast: number;
  ephemeralCapacity: number;
  warningThreshold: number;
  criticalThreshold: number;
  severity: 'ok' | 'warning' | 'critical';
  topProcesses: Array<{ pid: number; command: string; connections: number }>;
  collectedAt: string;
}

export type NodeTcpMetrics =
  | NodeTcpSnapshot
  | {
      severity: 'unknown';
      error: string;
      /** True when a partial unprivileged census (e.g. macOS lsof) observed open sockets. */
      partial?: boolean;
      established?: number;
      timeWait?: number;
      total?: number;
      ephemeralFirst?: number;
      ephemeralLast?: number;
      ephemeralCapacity?: number;
      warningThreshold?: number;
      criticalThreshold?: number;
      topProcesses?: Array<{ pid: number; command: string; connections: number }>;
      collectedAt: string;
    };

/** One mounted volume behind a farm path, read with statfs. */
export interface NodeDiskVolume {
  /** First probed farm path on this volume (not necessarily its mount point). */
  path: string;
  freeBytes: number;
  totalBytes: number;
  usedPercent: number;
}

/** One outbound reachability probe; a failure names the stage it stopped at and an error code. */
export interface NodeEgressTarget {
  target: string;
  ok: boolean;
  stage?: 'dns' | 'connect' | 'tls';
  error?: string;
}

/** Outbound network health of a host: `down` when no probe target answered. */
export interface NodeEgressHealth {
  status: 'ok' | 'degraded' | 'down';
  targets: NodeEgressTarget[];
  checkedAt: string;
}

export interface NodeSystemMetrics {
  cpuPercent: number; // 0-100
  memoryPercent: number; // 0-100
  memoryUsedGb: number;
  memoryTotalGb: number;
  diskPercent: number; // 0-100
  /**
   * Free bytes on the tightest probed farm volume. In MachineHealth, the tightest volume the
   * dispatch floor is held against: the gateway leaves out a small root beside the workload volumes.
   */
  diskFreeBytes?: number;
  /** Size of the tightest probed farm volume in bytes. */
  diskTotalBytes?: number;
  /** Used percent (0-100) of the tightest probed farm volume. */
  diskUsedPercent?: number;
  /** Every distinct volume behind the probed farm paths, tightest first. */
  diskVolumes?: NodeDiskVolume[];
  loadAvg1: number;
  loadAvg5: number;
  cpuCores?: number;
  pressure?: NodePressureRatios;
  thermalPressure?: ThermalPressure; // macOS only
  resourceWatches?: ResourceWatchRuntimeStats;
  tcp?: NodeTcpMetrics;
  /** Outbound network canary; absent when it is off or has not finished its first check. */
  egress?: NodeEgressHealth;
  collectedAt: string;
}

export interface ProviderCliHealth {
  root: string;
  packageName: string;
  expectedVersion: string;
  ok: boolean;
  status?: 'verified' | 'version-mismatch' | 'probe-timeout' | 'probe-error';
  loadAvg1?: number;
  retryAttempted?: boolean;
  confirmedMismatch?: { checkedAt: string; reason: string };
  checkedAt: string;
  reason?: string;
  binaries: Array<{ name: string; path: string; scope: string; version: string }>;
}

export interface WorkerCliHealth {
  ok: boolean;
  checkedAt: string;
  reason?: string;
}

/** Private node→gateway sample; process census is never part of MachineHealth.system. */
export interface NodeMetricsSample extends NodeSystemMetrics {
  processInventory?: NodeProcessInventory;
  providerCliHealth?: ProviderCliHealth[];
  workerCliHealth?: WorkerCliHealth;
}

export interface MachineHealth {
  machine: string;
  providerCliHealth?: ProviderCliHealth[];
  workerCliHealth?: WorkerCliHealth;
  /** Absent until the node was probed; `policy: off` machines are never probed. */
  computerUse?: import('./computer-use.js').NodeComputerUseHealth;
  online: boolean;
  capabilities?: RecipeRuntimeCapabilityDeclaration[];
  system?: NodeSystemMetrics;
  capacity?: { maxSlots: number; activeSlots: number; cpuCores: number };
  headroom: Headroom;
  /** Gateway dispatch disk floor in bytes (FARMSLOT_DISPATCH_DISK_FLOOR_GB); 0 = off. */
  diskFloorBytes?: number;
}
