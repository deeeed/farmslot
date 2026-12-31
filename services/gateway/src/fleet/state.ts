// state.ts — Read/watch .farm-status.json, pool/*.json, projects/*/project.json
// Transforms raw JSON into protocol types
import { once } from 'node:events';
import { type BigIntStats, type FSWatcher, statSync, watch as fsWatch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { watch } from 'chokidar';

import {
  type ActiveResourcePointer,
  computeSummary,
  deepFreeze,
  type FleetPoolReadError,
  type FleetStatus,
  isScriptedCommandRuntime,
  normalizeProjectPRRepairGuardrails,
  normalizeProjectWorkflowDefaults,
  parseComputerUsePolicy,
  parsePrivacyTier,
  parseProjectComputerUse,
  parseProjectVisualClaimReviewPolicy,
  type PoolConfig,
  type ProjectConfig,
  type ReadinessRecord,
  type ResourceRollup,
  type SafetyTier,
  SLOT_LIFECYCLE,
  type SlotActionDefinition,
  type SlotHealth,
  type SlotLifecycle,
  type SlotPhase,
  type SlotStatus,
  type TmuxWorkerFilterConfig,
  validateQaConfig,
} from '@farmslot/protocol';
import { canonicalResourceJson } from '@farmslot/protocol/client-cache';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { readCachedPoolFile } from '@farmslot/protocol/node/slot-by-repo';
import { effectiveSlotMode, poolDirectory, projectsDirectory } from '@farmslot/slot-config';

import {
  declaredProjectNames,
  invalidateProjectVarsCache,
  isIgnoredPoolFile,
  normalizeRawMachineDispatch,
  normalizeRawProjectAutoRecovery,
  normalizeRawProjectBacklog,
  normalizeRawProjectDebrief,
  normalizeRawProjectPrepare,
  normalizeRawProjectRoadmap,
  normalizeRawReviewWorkspaces,
  normalizeRawRuntimeCapabilities,
  normalizeRawSlotSelection,
  normalizeRawStaticReview,
  projectPackRoot,
  projectSourceSelectionKey,
  type RawPoolJson,
  readJsonFile,
  readSourceRuntimeSettings,
  type SourceRuntimeSettings,
  usesRuntimeSettings,
} from '../core/config.js';
import { watchedEventPath } from '../core/file-observation.js';
import { lazyImport } from '../core/lazy-import.js';
import { committedStatusText, onStatusCommit, statusFileStamp } from '../core/state.js';
import {
  gatewayStorageRoots,
  gatewayStorageVolumeErrors,
  watchStorageVolumes,
} from '../core/storage-volume.js';
import { TriagePilotObservation } from '../intelligence/triage/pilot-observation.js';
import { getFarmslotStorePath, getOpenClawStorePath } from '../llm/auth-store.js';
import { invalidateLLMConfig } from '../llm/config.js';
import { farmslotRoot, resolveStatusFilePath } from '../projects/repo-root.js';
import { capabilityResourceChanges } from '../resources/capability-changes.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';
import { nativeCatalogChanges } from '../resources/native-catalog-changes.js';
import { resourceRevisions } from '../resources/revisions.js';
import {
  slotResourceChanges as slotResources,
  statusCheckedAt,
  statusSlotResources,
} from '../resources/slot-run-bindings.js';
import { publishWorkerResources } from '../resources/worker-changes.js';

import {
  machineDispatchPolicies,
  rememberPoolFile,
  resolveMachinePoolConfig,
} from './machine-pool.js';
import {
  invalidateMachinePoolSnapshot,
  observeMachinePoolSnapshot,
} from './machine-pool-snapshot.js';
import { manualReservationTransformField } from './manual-reservation.js';
import { enrichSlotHostLoad, getAllMachineHealth } from './node-health.js';
import { normalizeProjectWebhooks } from './project-webhooks.js';
import { getActiveResources, getCachedSlotResources } from './resource-manager.js';
import {
  bindSlotCheckouts,
  localSlotRepos,
  onSlotCheckoutsBound,
  onSlotStorageChange,
  publishSlotStorage,
  slotStorageError,
} from './slot-storage.js';

// These modules import this one (a cycle).
const loadPRRules = lazyImport(() => import('../methods/pr-rules.js'));
const loadDeviceInventory = lazyImport(() => import('./device-inventory.js'));
const loadFleetMethods = lazyImport(() => import('../methods/fleet.js'));

const VALID_SAFETY_TIERS: SafetyTier[] = ['sandboxed', 'full-auto', 'dangerous'];
export function isValidSafetyTier(value: unknown): value is SafetyTier {
  return typeof value === 'string' && (VALID_SAFETY_TIERS as string[]).includes(value);
}

export type StateChangeHandler = (fleet: FleetStatus) => void;

const statusFile = resolveStatusFilePath(farmslotRoot());

function normalizeProjectCICheckGroups(rawCi: any): ProjectConfig['ci']['checkGroups'] {
  const explicit = Array.isArray(rawCi?.check_groups) ? rawCi.check_groups : [];
  if (explicit.length > 0) {
    return explicit
      .filter(
        (group: any) =>
          typeof group?.name === 'string' &&
          group.name.length > 0 &&
          typeof group?.match === 'string' &&
          group.match.length > 0,
      )
      .map((group: any) => ({
        name: group.name,
        match: group.match,
        matchMode: group.match_mode ?? 'exact',
        aggregate: group.aggregate ?? 'all',
      }));
  }
  const legacy = Array.isArray(rawCi?.watch_checks) ? rawCi.watch_checks : [];
  return legacy
    .filter((name: unknown): name is string => typeof name === 'string' && name.length > 0)
    .map((name: string) => ({
      name,
      match: name,
      matchMode: 'includes' as const,
      aggregate: 'latest' as const,
    }));
}

function normalizeSlotActions(rawActions: any): Record<string, SlotActionDefinition> | undefined {
  if (!rawActions || typeof rawActions !== 'object' || Array.isArray(rawActions)) return undefined;
  const actions: Record<string, SlotActionDefinition> = {};
  for (const [id, raw] of Object.entries(rawActions)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const action = raw as Record<string, unknown>;
    if (typeof action.label !== 'string' || typeof action.command !== 'string') continue;
    actions[id] = {
      label: action.label,
      command: action.command,
      ...(typeof action.mode === 'string'
        ? { mode: action.mode as SlotActionDefinition['mode'] }
        : {}),
      ...(Array.isArray(action.placement)
        ? { placement: action.placement as SlotActionDefinition['placement'] }
        : {}),
      ...(typeof action.style === 'string'
        ? { style: action.style as SlotActionDefinition['style'] }
        : {}),
      ...(typeof action.confirm === 'string' ? { confirm: action.confirm } : {}),
      ...(typeof action.timeoutMs === 'number'
        ? { timeoutMs: action.timeoutMs }
        : typeof action.timeout_ms === 'number'
          ? { timeoutMs: action.timeout_ms }
          : {}),
      ...(Array.isArray(action.refresh)
        ? { refresh: action.refresh as SlotActionDefinition['refresh'] }
        : {}),
    };
  }
  return Object.keys(actions).length > 0 ? actions : undefined;
}

function normalizeProjectResources(rawResources: any): ProjectConfig['resources'] {
  if (!rawResources || typeof rawResources !== 'object' || Array.isArray(rawResources))
    return undefined;
  const resources: NonNullable<ProjectConfig['resources']> = {};
  for (const [id, raw] of Object.entries(rawResources)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const resource = raw as Record<string, unknown>;
    const actions = normalizeSlotActions(resource.actions);
    resources[id] = {
      type: (typeof resource.type === 'string' ? resource.type : 'device') as NonNullable<
        ProjectConfig['resources']
      >[string]['type'],
      ...(typeof resource.platform === 'string' ? { platform: resource.platform } : {}),
      label: typeof resource.label === 'string' ? resource.label : id,
      streamable: typeof resource.streamable === 'boolean' ? resource.streamable : true,
      controllable: typeof resource.controllable === 'boolean' ? resource.controllable : false,
      ...(resource.watch && typeof resource.watch === 'object' && !Array.isArray(resource.watch)
        ? { watch: resource.watch as NonNullable<ProjectConfig['resources']>[string]['watch'] }
        : {}),
      ...(resource.hooks && typeof resource.hooks === 'object' && !Array.isArray(resource.hooks)
        ? { hooks: resource.hooks as NonNullable<ProjectConfig['resources']>[string]['hooks'] }
        : {}),
      ...(actions ? { actions } : {}),
    };
  }
  return Object.keys(resources).length > 0 ? resources : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const TMUX_WORKER_FILTER_FIELDS = [
  'nodeId',
  'session',
  'target',
  'windowName',
  'pane',
  'paneId',
  'title',
  'cwd',
  'command',
  'linkedSlotId',
  'linkedRunId',
  'linkedFamilyId',
] as const;

const TMUX_WORKER_FILTER_FIELD_ALIASES: Record<string, (typeof TMUX_WORKER_FILTER_FIELDS)[number]> =
  {
    node_id: 'nodeId',
    window_name: 'windowName',
    pane_id: 'paneId',
    linked_slot_id: 'linkedSlotId',
    linked_run_id: 'linkedRunId',
    linked_family_id: 'linkedFamilyId',
  };

function normalizeTmuxWorkerFilterRule(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const rule: Record<string, string> = {};
  for (const field of TMUX_WORKER_FILTER_FIELDS) {
    const value = raw[field];
    if (typeof value === 'string' && value.length > 0) rule[field] = value;
  }
  for (const [alias, field] of Object.entries(TMUX_WORKER_FILTER_FIELD_ALIASES)) {
    if (rule[field]) continue;
    const value = raw[alias];
    if (typeof value === 'string' && value.length > 0) rule[field] = value;
  }
  return Object.keys(rule).length > 0 ? rule : undefined;
}

function normalizeTmuxWorkerFilterRuleList(raw: unknown): Record<string, string>[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules = raw
    .map((rule) => normalizeTmuxWorkerFilterRule(rule))
    .filter((rule): rule is Record<string, string> => Boolean(rule));
  return rules.length > 0 ? rules : undefined;
}

function normalizeTmuxWorkerFilters(raw: unknown): TmuxWorkerFilterConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const include = normalizeTmuxWorkerFilterRuleList(raw.include ?? raw.allow ?? raw.allowlist);
  const exclude = normalizeTmuxWorkerFilterRuleList(raw.exclude ?? raw.block ?? raw.blocklist);
  if (!include && !exclude) return undefined;
  return {
    ...(include ? { include } : {}),
    ...(exclude ? { exclude } : {}),
  };
}

function normalizeProjectScripted(rawScripted: unknown): ProjectConfig['scripted'] | undefined {
  if (!isRecord(rawScripted)) return undefined;
  const rawCommands = rawScripted.commands;
  if (!isRecord(rawCommands)) return undefined;
  const commands: NonNullable<ProjectConfig['scripted']>['commands'] = {};
  for (const [name, rawCommand] of Object.entries(rawCommands)) {
    if (!isRecord(rawCommand)) continue;
    const command = rawCommand.command;
    if (typeof command !== 'string' || !command.trim()) continue;
    const timeoutRaw = rawCommand.timeout_ms ?? rawCommand.timeoutMs;
    commands[name] = {
      command,
      ...(typeof timeoutRaw === 'number' && Number.isInteger(timeoutRaw) && timeoutRaw > 0
        ? { timeoutMs: timeoutRaw }
        : {}),
      ...(typeof rawCommand.cwd === 'string' && rawCommand.cwd.trim()
        ? { cwd: rawCommand.cwd }
        : {}),
      ...(isScriptedCommandRuntime(rawCommand.runtime) ? { runtime: rawCommand.runtime } : {}),
    };
  }
  return Object.keys(commands).length > 0 ? { commands } : undefined;
}

function normalizePublicationReview(
  raw: Record<string, unknown>,
): ProjectConfig['publicationReview'] | undefined {
  const cfg = raw.publication_review;
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return undefined;
  const normalized: ProjectConfig['publicationReview'] = {};
  for (const flow of ['fix-bug', 'dev'] as const) {
    const flowConfig = (cfg as Record<string, unknown>)[flow];
    if (!isRecord(flowConfig)) continue;
    const flowReview: NonNullable<ProjectConfig['publicationReview']>[typeof flow] = {};
    const minimumReviews = flowConfig.minimum_reviews;
    if (
      minimumReviews !== undefined &&
      (typeof minimumReviews !== 'number' ||
        !Number.isInteger(minimumReviews) ||
        minimumReviews < 0)
    ) {
      throw new Error(`publication_review.${flow}.minimum_reviews must be a non-negative integer`);
    }
    if (typeof minimumReviews === 'number') {
      flowReview.minimumReviews = minimumReviews;
    }
    normalized[flow] = flowReview;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

let cachedFleet: FleetStatus | null = null;
// A workspace overlay is bound to its row's recovery owner, which slot rows do not carry.
const workspaceRecoveryIds = new WeakMap<FleetStatus, ReadonlyMap<string, string | null>>();
let fleetReadVersion = 0;
onStatusCommit((snapshot) => {
  cachedFleet = null;
  fleetReadVersion++;
  try {
    // Entity sync serves the committed rows before their slot keys advance (ADR-071 Amd. 4).
    if (entityLiveIds) {
      // A JSON copy, exactly as a later read of the committed text would parse it.
      const raw: RawStatus = JSON.parse(JSON.stringify(snapshot));
      setEntityBase(markGhostSlots(transformFleet(raw), entityLiveIds), raw);
    }
    slotResources.observe(statusSlotResources(snapshot), statusCheckedAt(snapshot));
  } catch (error) {
    // The file committed, but cannot serve trustworthy slot facts or bindings.
    // Invalidate saved readers and propagate the owning writer's failure.
    slotResources.unavailable();
    throw error;
  }
});
const changeHandlers: StateChangeHandler[] = [];

// ─── Entity sync base (ADR-071 Amendment 4) ───
// The rows entity sync serves slot entities from. A status commit replaces them before its slot
// keys advance and a load replaces them too, so publication never waits for the next load.
let entityBase: { fleet: FleetStatus; recovery: ReadonlyMap<string, string | null> } | null = null;
let entityLiveIds: ReadonlySet<string> | undefined;

function setEntityBase(fleet: FleetStatus, raw?: RawStatus): void {
  entityBase = {
    fleet,
    recovery: raw
      ? new Map(
          raw.slots.map((s): [string, string | null] => [s.slot, s.workspace_recovery?.id ?? null]),
        )
      : (workspaceRecoveryIds.get(fleet) ?? new Map()),
  };
}

/** The committed fleet rows, before overlays; null until the first load. */
export function slotEntityBase(): FleetStatus | null {
  return entityBase?.fleet ?? null;
}

/** One base row with the in-memory overlays every fleet read applies, except host load. */
export function overlaySlotEntity(base: SlotStatus): SlotStatus {
  return overlaySlot(base, entityBase?.recovery);
}

/** Loads the fleet when no read since the last commit has; refused like a full read. */
export async function ensureFleetLoaded(): Promise<void> {
  if (!cachedFleet) await loadFleetStatus(false, true);
}

// ─── Task progress overlay (enriched by task-watcher, not persisted to disk) ───

interface TaskProgressOverlay {
  taskPhase: string; // e.g. "Validate 5/7"
  taskStepProgress: number; // 0.0-1.0
}

const taskProgressCache = new Map<string, TaskProgressOverlay>();

function setSlotOverlay<T>(cache: Map<string, T>, slotId: string, value: T | undefined): void {
  if (canonicalResourceJson(cache.get(slotId)) === canonicalResourceJson(value)) return;
  if (value === undefined) cache.delete(slotId);
  else cache.set(slotId, structuredClone(value));
  // Readers apply current overlays to the retained base rows. Fence an older in-flight file read.
  fleetReadVersion++;
  slotResources.overlayChanged(slotId);
}

export function setTaskProgressOverlay(
  slotId: string,
  phase: string | null,
  completed: number,
  total: number,
): void {
  if (!phase || total === 0) {
    clearTaskProgressOverlay(slotId);
    return;
  }
  setSlotOverlay(taskProgressCache, slotId, {
    taskPhase: `${phase} ${completed}/${total}`,
    taskStepProgress: completed / total,
  });
}

export function clearTaskProgressOverlay(slotId: string): void {
  setSlotOverlay(taskProgressCache, slotId, undefined);
}

// ─── PR Health overlay (populated by CI monitor ticks) ───

const prHealthCache = new Map<string, SlotStatus['prHealth']>();

export function setPrHealthOverlay(slotId: string, prHealth: SlotStatus['prHealth']): void {
  setSlotOverlay(prHealthCache, slotId, prHealth);
}

export function clearPrHealthOverlay(slotId: string): void {
  setSlotOverlay(prHealthCache, slotId, undefined);
}

// ─── Branch overlay (enriched by branch-watcher, not persisted to disk) ───

const branchOverlayCache = new Map<string, string>();
const workspaceOverlayCache = new Map<string, NonNullable<SlotStatus['workspace']>>();
export function setWorkspaceOverlay(slotId: string, workspace: SlotStatus['workspace']): void {
  setSlotOverlay(workspaceOverlayCache, slotId, workspace ?? undefined);
}

export function setBranchOverlay(slotId: string, branch: string): void {
  setSlotOverlay(branchOverlayCache, slotId, branch);
}

export function clearBranchOverlay(slotId: string): void {
  setSlotOverlay(branchOverlayCache, slotId, undefined);
}

// ─── Raw JSON shape from .farm-status.json ───

// Status-file rows are NOT guaranteed complete: a claim-created row
// (claimSlotStatusIf on a slot with no prior row) carries only ownership
// fields until the next fleet refresh hydrates it, and legacy rows predate
// newer fields. Optionality here reflects that honestly so transformSlot's
// defaults are compiler-enforced instead of hidden behind casts.
interface RawSlot {
  parked_work?: {
    namespace: string;
    repoKey: string;
    count: number;
    latestRef: string | null;
    latestAt: string | null;
  };
  workspace_error?: string | null;
  slot_epoch?: number;
  cleanup_run_id?: string | null;
  handoff_run_id?: string | null;
  manual_reservation?: unknown;
  workspace_recovery?: { id: string } | null;
  slot: string;
  machine?: string;
  platform?: string;
  project?: string;
  ssh?: string;
  dev?: string;
  devserver?: string;
  device?: string;
  cdp?: string;
  fixtures?: string;
  branch?: string;
  head_sha?: string;
  session?: string;
  repo?: string;
  linked_worktree?: boolean;
  /** Harness readiness record the last prepare read from the runtime dir; null when it found none. */
  readiness?: ReadinessRecord | null;
  agent?: string;
  enabled?: boolean;
  mode?: string;
  dispatchable?: boolean;
  repo_blocker?: string;
  /** When the probe behind `repo_blocker` started. */
  repo_observed_at?: string;
  config_error?: string;
  lifecycle?: string;
  phase?: string | null;
  warm?: boolean;
  /** Legacy pre-devserver field name still present in old status files. */
  metro?: string;
  task_id?: string | null;
  task_file?: string | null;
  current_run_id?: string | null;
  held_reason?: string;
  retained?: { items: number; bytes: number } | null;
  current_flow_type?: string | null;
  current_ticket_or_pr?: string | null;
  current_mode?: string | null;
  current_family_id?: string | null;
  current_lane?: string | null;
  current_variant?: string | null;
  agent_contexts?: SlotStatus['agentContexts'];
  dispatched_at?: string | null;
  completed_at?: string | null;
  runner?: string | null;
  model?: string | null;
  resources?: Record<string, Record<string, string | number | boolean>>;
}

interface RawStatus {
  checked_at: string;
  slots: RawSlot[];
  pool_errors?: FleetPoolReadError[];
}

// ─── Transform ───

// Map old lifecycle values from .farm-status.json to new 5-state model + phase
export function mapLifecycleAndPhase(
  rawLifecycle: string | undefined,
  rawMode: string | undefined,
): { lifecycle: SlotLifecycle; phase: SlotPhase; warm: boolean } {
  switch (rawLifecycle) {
    case 'ready':
      return { lifecycle: 'ready', phase: null, warm: true };
    case 'released':
      return { lifecycle: 'ready', phase: null, warm: false };
    case 'preparing':
      return { lifecycle: 'busy', phase: 'preparing', warm: false };
    case 'dispatching':
      return { lifecycle: 'busy', phase: 'dispatching', warm: false };
    case 'working':
      return { lifecycle: 'busy', phase: 'working', warm: false };
    case 'releasing':
      return { lifecycle: 'busy', phase: 'releasing', warm: false };
    case 'review-gate':
      return { lifecycle: 'busy', phase: 'review-gate', warm: false };
    case 'ci-watch':
      return { lifecycle: 'held', phase: 'ci-watch', warm: false };
    case 'custom':
      return { lifecycle: 'manual', phase: null, warm: false };
    case 'disabled':
      return { lifecycle: 'disabled', phase: null, warm: false };
    default:
      // Fallback: derive from pool mode
      if (rawMode === 'custom') return { lifecycle: 'manual', phase: null, warm: false };
      if (rawMode === 'disabled') return { lifecycle: 'disabled', phase: null, warm: false };
      return { lifecycle: 'ready', phase: null, warm: false };
  }
}

/** Health value for probes a row does not carry yet (claim-created or legacy rows). */
const HEALTH_UNKNOWN = '-';

/**
 * A status row's lifecycle as every fleet reader sees it: new rows carry it directly, old
 * rows (no `phase` key) map their legacy lifecycle. Claim writes use the same reading.
 */
export function statusRowLifecycle(raw: {
  readonly lifecycle?: unknown;
  readonly phase?: unknown;
  readonly warm?: unknown;
  readonly mode?: unknown;
}): { lifecycle: SlotLifecycle; phase: SlotPhase; warm: boolean } {
  const lifecycle = typeof raw.lifecycle === 'string' ? raw.lifecycle : undefined;
  if (raw.phase !== undefined)
    return {
      lifecycle: (lifecycle ?? SLOT_LIFECYCLE.ready) as SlotLifecycle,
      phase: (typeof raw.phase === 'string' ? raw.phase : null) as SlotPhase,
      warm: raw.warm === true,
    };
  return mapLifecycleAndPhase(lifecycle, typeof raw.mode === 'string' ? raw.mode : undefined);
}

/** The refresh does not probe a slot its pool disables, so a saved blocker there is stale. */
function savedRepoBlocker(raw: RawSlot): Pick<SlotStatus, 'repoBlocker'> {
  return raw.repo_blocker && raw.mode !== 'disabled' ? { repoBlocker: raw.repo_blocker } : {};
}

function transformSlot(raw: RawSlot): SlotStatus {
  // Claim-created rows may carry only ownership fields until the next fleet refresh hydrates them.
  const health: SlotHealth = {
    ssh: raw.ssh ?? HEALTH_UNKNOWN,
    device: raw.dev ?? HEALTH_UNKNOWN,
    devserver: raw.devserver ?? raw.metro ?? HEALTH_UNKNOWN,
    cdp: raw.cdp ?? HEALTH_UNKNOWN,
    fixtures: raw.fixtures ?? HEALTH_UNKNOWN,
  };
  const { lifecycle, phase, warm } = statusRowLifecycle(raw);
  return {
    slot: raw.slot,
    ...manualReservationTransformField(raw.manual_reservation),
    ...(raw.workspace_error ? { workspaceError: raw.workspace_error } : {}),
    machine: raw.machine ?? '',
    platform: raw.platform ?? '',
    project: raw.project ?? '',
    health,
    branch: raw.branch ?? '',
    ...(raw.head_sha ? { headSha: raw.head_sha } : {}),
    session: raw.session,
    repo: raw.repo,
    linkedWorktree: raw.linked_worktree ?? false,
    ...(raw.readiness !== undefined ? { readiness: raw.readiness } : {}),
    agent: (raw.agent as SlotStatus['agent']) ?? 'idle',
    enabled: raw.enabled ?? true,
    dispatchable: raw.dispatchable ?? false,
    ...savedRepoBlocker(raw),
    ...(raw.config_error ? { configError: raw.config_error } : {}),
    lifecycle,
    phase,
    warm,
    taskId: raw.task_id ?? null,
    taskFile: raw.task_file ?? null,
    currentRunId: raw.current_run_id ?? null,
    slotEpoch: Number(raw.slot_epoch) || 0,
    parkedWork: raw.parked_work
      ? {
          count: raw.parked_work.count,
          latestRef: raw.parked_work.latestRef,
          latestAt: raw.parked_work.latestAt,
        }
      : undefined,
    cleanupRunId: raw.cleanup_run_id ?? null,
    handoffRunId: raw.handoff_run_id ?? null,
    ...(raw.held_reason ? { heldReason: raw.held_reason } : {}),
    ...(raw.retained ? { retained: raw.retained } : {}),
    currentFlowType: raw.current_flow_type ?? null,
    currentTicketOrPr: raw.current_ticket_or_pr ?? null,
    currentMode: raw.current_mode ?? null,
    currentFamilyId: raw.current_family_id ?? null,
    currentLane: (raw.current_lane as SlotStatus['currentLane']) ?? null,
    currentVariant: raw.current_variant ?? null,
    dispatchedAt: raw.dispatched_at ?? null,
    completedAt: raw.completed_at ?? null,
    agentContexts: raw.agent_contexts ?? undefined,
    runner: raw.runner ?? null,
    model: raw.model ?? null,
    resources: raw.resources,
    deviceName: raw.device ?? null,
    taskPhase: null,
    taskStepProgress: null,
  };
}

function computeResourceRollup(slot: SlotStatus): ResourceRollup {
  const statuses = getCachedSlotResources(slot.slot);
  if (!statuses || statuses.size === 0) return 'none';
  const pointers = getActiveResources(slot.slot);
  let running = 0;
  let stopped = 0;
  let staleHits = 0;
  let ownedMismatch = false;
  for (const [resourceId, status] of statuses) {
    if (status === 'running') {
      running++;
      const ptr: ActiveResourcePointer | undefined = pointers?.get(resourceId);
      const ptrRunId = ptr?.runId ?? null;
      if (ptrRunId && slot.currentRunId && ptrRunId !== slot.currentRunId) {
        ownedMismatch = true;
      }
    } else if (status === 'stale') {
      // stale means the process is alive but owned by a prior run — count
      // toward `running` so the rollup lands on 'stale' (see line 259), not
      // 'none'. The staleHits counter drives the final verdict.
      staleHits++;
      running++;
    } else if (status === 'stopped' || status === 'error') {
      stopped++;
    }
  }
  if (running === 0) return 'none';
  if (staleHits > 0 || ownedMismatch) return 'stale';
  if (stopped > 0) return 'partial';
  return 'coherent';
}

/** A row's workspace overlay describes the slot for this long after it was observed. */
export const WORKSPACE_OVERLAY_MAX_AGE_MS = 30_000;

function overlaySlot(
  base: SlotStatus,
  recoveryIds: ReadonlyMap<string, string | null> | undefined,
): SlotStatus {
  const slot = { ...base };
  const workspace = workspaceOverlayCache.get(slot.slot);
  if (
    workspace &&
    (!slot.workspace || Date.parse(workspace.observedAt) > Date.parse(slot.workspace.observedAt)) &&
    Date.now() - Date.parse(workspace.observedAt) < WORKSPACE_OVERLAY_MAX_AGE_MS &&
    workspace.branch === slot.branch &&
    workspace.epoch === (slot.slotEpoch ?? 0) &&
    workspace.currentRunId === slot.currentRunId &&
    workspace.cleanupRunId === (slot.cleanupRunId ?? null) &&
    workspace.handoffRunId === (slot.handoffRunId ?? null) &&
    workspace.recoveryId === (recoveryIds?.get(slot.slot) ?? null) &&
    (!slot.headSha || slot.headSha === workspace.headSha)
  )
    slot.workspace = workspace;

  const overlay = taskProgressCache.get(slot.slot);
  if (overlay) {
    slot.taskPhase = overlay.taskPhase;
    slot.taskStepProgress = overlay.taskStepProgress;
  }
  const prHealth = prHealthCache.get(slot.slot);
  if (prHealth) {
    slot.prHealth = prHealth;
  }
  const branchOverride = branchOverlayCache.get(slot.slot);
  if (branchOverride) {
    slot.branch = branchOverride;
  }
  const storageError = slotStorageError(slot.slot);
  // A slot its pool disables stays disabled when the volume is back, so that is its reason.
  if (storageError && slot.lifecycle !== 'disabled') {
    slot.enabled = false;
    slot.dispatchable = false;
    slot.lifecycle = 'disabled';
    slot.repoBlocker = storageError;
  }
  slot.resourceRollup = computeResourceRollup(slot);
  return slot;
}

function withFleetOverlays(fleet: FleetStatus): FleetStatus {
  const recoveryIds = workspaceRecoveryIds.get(fleet);
  const slots = fleet.slots.map((base) => overlaySlot(base, recoveryIds));
  enrichSlotHostLoad(slots);
  return { ...fleet, slots, summary: computeSummary(slots), machines: getAllMachineHealth() };
}

function transformFleet(raw: RawStatus): FleetStatus {
  const slots = raw.slots.map(transformSlot);
  return {
    checkedAt: statusCheckedAt(raw) ?? '',
    slots,
    summary: computeSummary(slots),
    ...(raw.pool_errors?.length ? { poolErrors: raw.pool_errors } : {}),
  };
}

/**
 * Mark status-file slots that no longer resolve in live pool JSONs. Applied at
 * load time so every fleet consumer (fleet.status, dispatch selection, UI
 * events) sees the same truth: ghost slots must never be prepared/dispatched.
 */
export function markGhostSlots(fleet: FleetStatus, liveIds: ReadonlySet<string>): FleetStatus {
  if (fleet.slots.every((slot) => liveIds.has(slot.slot))) return fleet;
  return {
    ...fleet,
    slots: fleet.slots.map((slot) =>
      liveIds.has(slot.slot) ? slot : { ...slot, missingFromPool: true, dispatchable: false },
    ),
  };
}

/** Attach each slot's machine dispatch policy; machines without one keep the default. */
export function withMachineDispatch(fleet: FleetStatus, pools: readonly PoolConfig[]): FleetStatus {
  const policies = machineDispatchPolicies(pools);
  if (policies.size === 0) return fleet;
  return {
    ...fleet,
    slots: fleet.slots.map((slot) => {
      const machineDispatch = policies.get(slot.machine);
      return machineDispatch ? { ...slot, machineDispatch } : slot;
    }),
  };
}

// ─── Public API ───

/**
 * `newest`: a fleet about to be broadcast. It joins the shared read loop and resolves with
 * the newest read (see loadNewestFleetStatus); such reads are always fresh and non-strict.
 * An option rather than its own export, so the many module mocks of this file keep working.
 */
export type FleetReadOptions = { newest?: boolean };

/** The fleet from the status file and pools. */
export async function loadFleetStatus(
  forceRefresh = false,
  strictRead = false,
  options: FleetReadOptions = {},
): Promise<FleetStatus> {
  if (options.newest) {
    if (strictRead) throw new Error('A newest fleet read is a non-strict broadcast read');
    return loadNewestFleetStatus();
  }
  if (cachedFleet && !forceRefresh) return getCachedFleet()!;
  const version = ++fleetReadVersion;
  let next: FleetStatus;
  try {
    // The gateway's own last commit is served from memory; a version written by anyone else is
    // read from disk, so a newer outside write is never replaced by an older snapshot.
    const content =
      committedStatusText(statusFileStamp(await stat(statusFile))) ??
      (await readFile(statusFile, 'utf-8'));
    const raw: RawStatus = JSON.parse(content);
    const resources = statusSlotResources(raw);
    const pools = await loadPoolConfigs();
    const liveIds = new Set(pools.flatMap((pool) => pool.slots.map((slot) => slot.id)));
    if (version === fleetReadVersion) bindSlotCheckouts(pools);
    next = withMachineDispatch(markGhostSlots(transformFleet(raw), liveIds), pools);
    workspaceRecoveryIds.set(
      next,
      new Map(
        raw.slots.map((s): [string, string | null] => [s.slot, s.workspace_recovery?.id ?? null]),
      ),
    );
    if (version === fleetReadVersion) {
      cachedFleet = next;
      entityLiveIds = liveIds;
      setEntityBase(next);
      slotResources.observe(resources, statusCheckedAt(raw));
      slotResources.observePool(liveIds);
    }
  } catch (err) {
    if (version === fleetReadVersion) {
      cachedFleet = null;
      slotResources.unavailable();
    }
    if (strictRead) throw err;
    console.error(
      `[state] loadFleetStatus failed: ${(err as Error).message} — falling back to empty fleet`,
    );
    // Keep this bootstrap fallback out of the cache so strict queries still see the source error.
    next = {
      checkedAt: new Date().toISOString(),
      slots: [],
      summary: {
        total: 0,
        ready: 0,
        busy: 0,
        held: 0,
        manual: 0,
        disabled: 0,
        blocked: 0,
        warmCount: 0,
      },
    };
  }
  return withFleetOverlays(next);
}

export function getCachedFleet(): FleetStatus | null {
  // Connection health is live state, independent of the status-file snapshot.
  return cachedFleet ? withFleetOverlays(cachedFleet) : null;
}

export function setCachedFleetForTests(fleet: FleetStatus | null): void {
  if (process.env.NODE_TEST_CONTEXT !== '1') {
    throw new Error('setCachedFleetForTests is only available during tests');
  }
  cachedFleet = fleet;
  entityBase = fleet ? { fleet, recovery: new Map() } : null;
  slotResources.refreshEntities();
}

export function onStateChange(handler: StateChangeHandler): void {
  changeHandlers.push(handler);
}

/** Test-only: how many state-change handlers are registered (guards against duplicate init). */
export function stateChangeHandlerCountForTests(): number {
  if (process.env.NODE_TEST_CONTEXT !== '1') {
    throw new Error('stateChangeHandlerCountForTests is only available during tests');
  }
  return changeHandlers.length;
}

let newestFleetRead: Promise<FleetStatus> | undefined;
let newestFleetDirty = false;
/** The loop's capped last read is in flight: a call now cannot join it, it would miss its bytes. */
let newestFleetLastRead = false;
/** A fresh loop that starts when the current one ends, for calls during its last read. */
let newestFleetAfter: Promise<FleetStatus> | undefined;
/** Reads one shared loop makes at most; then it resolves with the last, so waiters are bounded. */
export const NEWEST_FLEET_READS = 5;

/**
 * The fleet to broadcast: what the newest read sees. A read overtaken by a newer read, a
 * commit or an overlay change returns its own, older snapshot and leaves the cache to the
 * newer one (readers tag that snapshot with its older revisions), so broadcasting it can
 * hand listeners an older fleet after a newer one. Callers share one read loop: a call
 * while it runs asks for one more read, and the loop resolves for everyone once a read
 * is neither overtaken nor asked to repeat, or after NEWEST_FLEET_READS reads with the
 * last (newest) of them. A call during that capped last read waits for a fresh loop
 * after it. Only this loop reads for broadcasts, so broadcasters cannot keep overtaking
 * each other.
 */
function loadNewestFleetStatus(): Promise<FleetStatus> {
  if (newestFleetRead && newestFleetLastRead) {
    // Start the fresh loop however the capped one ends, so a rejection cannot stay latched.
    const next = () => {
      newestFleetAfter = undefined;
      return loadNewestFleetStatus();
    };
    newestFleetAfter ??= newestFleetRead.then(next, next);
    return newestFleetAfter;
  }
  if (newestFleetRead) {
    newestFleetDirty = true;
    return newestFleetRead;
  }
  newestFleetRead = (async () => {
    try {
      for (let reads = 1; ; reads++) {
        newestFleetDirty = false;
        newestFleetLastRead = reads >= NEWEST_FLEET_READS;
        // loadFleetStatus(true) takes the next version synchronously, before its first await.
        const version = fleetReadVersion + 1;
        const fleet = await loadFleetStatus(true);
        const current = version === fleetReadVersion && !newestFleetDirty;
        if (current || reads >= NEWEST_FLEET_READS) return fleet;
      }
    } finally {
      newestFleetRead = undefined;
      newestFleetLastRead = false;
    }
  })();
  return newestFleetRead;
}

// Chokidar 4.0.3 emits `raw: rename` at 0 ms and `all: unlink` at ~100 ms on macOS;
// 200 ms coalesces paired deliveries into one native snapshot read while staying well below the 2 s fleet debounce.
export const NATIVE_POOL_CHANGE_COALESCE_MS = 200;

interface RecentFileEdit {
  stamp: string | undefined;
  timer: ReturnType<typeof setTimeout>;
}

type FileEditAction = 'pr-rules' | 'configuration' | 'pool-capabilities-and-workers';
type FileEditActions = Record<FileEditAction, () => void>;

/** Deliver the first observation immediately, even when Chokidar only emits raw. */
function createFileEditCoalescer(actions: FileEditActions) {
  const recent = new Map<string, RecentFileEdit>();
  return {
    deliver(file: string, ...edits: FileEditAction[]): void {
      let stats: BigIntStats | undefined;
      let readable = true;
      try {
        stats = statSync(file, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        if (!(error instanceof Error) || !('syscall' in error) || error.syscall !== 'stat')
          throw error;
        // When metadata is unreadable, let the owning reader handle the source failure.
        readable = false;
      }
      // Compare inode for replacements and timestamps for in-place edits.
      // An absent file is also an observable state, which pairs raw rename with all unlink.
      const stamp = stats
        ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
        : undefined;
      for (const action of edits) {
        const key = `${action}:${file}`;
        const previous = recent.get(key);
        if (readable && previous && previous.stamp === stamp) continue;
        clearTimeout(previous?.timer);
        if (readable) {
          const timer = setTimeout(() => recent.delete(key), NATIVE_POOL_CHANGE_COALESCE_MS);
          timer.unref();
          recent.set(key, { stamp, timer });
        } else {
          recent.delete(key);
        }
        actions[action]();
      }
    },
    dispose(): void {
      for (const { timer } of recent.values()) clearTimeout(timer);
      recent.clear();
    },
  };
}

export interface PoolWatcherHandlers {
  onAll: (event: string, file: string) => void;
  onRaw: (_event: string, filename: unknown, details: unknown) => void;
  dispose: () => void;
}

/**
 * Coalesces native observation pool notices across paired Chokidar `raw` and `all` deliveries for
 * the same pool edit so one edit produces one shared snapshot read, while preserving immediate
 * delivery to other fleet/config/worker watchers.
 */
export function createPoolWatcherHandlers(options: {
  directory: string;
  onPoolFileChanged: (file: string) => void;
  onNativePoolChanged: () => void;
  coalesceMs?: number;
}): PoolWatcherHandlers {
  const {
    directory,
    onPoolFileChanged,
    onNativePoolChanged,
    coalesceMs = NATIVE_POOL_CHANGE_COALESCE_MS,
  } = options;
  let nativePoolTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const handleFile = (file: string) => {
    if (
      path.dirname(file) !== directory ||
      !file.endsWith('.json') ||
      isIgnoredPoolFile(path.basename(file))
    )
      return;
    onPoolFileChanged(file);
    if (disposed) return;
    clearTimeout(nativePoolTimer);
    nativePoolTimer = setTimeout(() => {
      nativePoolTimer = undefined;
      if (!disposed) onNativePoolChanged();
    }, coalesceMs);
    nativePoolTimer.unref();
  };

  return {
    onAll(event: string, file: string) {
      if (['add', 'change', 'unlink'].includes(event)) handleFile(file);
    },
    onRaw(_event: string, filename: unknown, details: unknown) {
      const file = watchedEventPath(filename, details);
      if (file) handleFile(file);
    },
    dispose() {
      disposed = true;
      clearTimeout(nativePoolTimer);
      nativePoolTimer = undefined;
    },
  };
}

export function startFileWatcher() {
  // A file watch can lose an unlink immediately after a change on macOS.
  // Keep watching its directory across atomic replacements and recreation.
  const directory = path.dirname(statusFile);
  const prRulesFile = path.resolve(farmslotRoot(), '.pr-rules.json');
  const reloadPRRules = async () => {
    try {
      const { reloadPRRulesFromFile } = await loadPRRules();
      await reloadPRRulesFromFile();
    } catch (error) {
      // The owning store latches this failure and refuses reads/actions until a valid reload.
      console.error('[state] PR rule source reload failed:', error);
    }
  };
  const fileEdits = createFileEditCoalescer({
    'pr-rules': reloadPRRules,
    configuration: publishConfigurationResources,
    'pool-capabilities-and-workers': () => {
      capabilityResourceChanges.catalogChanged();
      publishWorkerResources();
    },
  });
  const prRulesChanged = () => fileEdits.deliver(prRulesFile, 'pr-rules');
  const watcher = watch(directory, {
    persistent: true,
    ignoreInitial: true,
    depth: 0,
    ignored: (file) => file !== directory && file !== statusFile && file !== prRulesFile,
  });
  watcher.on('all', async (event, file) => {
    if (event !== 'change' && event !== 'add' && event !== 'unlink') return;
    if (file === prRulesFile) {
      prRulesChanged();
      return;
    }
    const fleet = await loadNewestFleetStatus();
    for (const handler of changeHandlers) handler(fleet);
  });
  watcher.on('raw', (_event, filename: unknown, details: unknown) => {
    if (watchedEventPath(filename, details) === prRulesFile) prRulesChanged();
  });

  // Watch pool config changes — hot-reload without gateway restart
  let poolDebounce: ReturnType<typeof setTimeout> | undefined;
  const watchedPoolDirectory = poolDirectory();
  const poolWatcher = watch(watchedPoolDirectory, {
    persistent: true,
    ignoreInitial: true,
    depth: 0,
    ignored: (file) =>
      file !== watchedPoolDirectory &&
      (!file.endsWith('.json') || isIgnoredPoolFile(path.basename(file))),
  });
  const poolHandlers = createPoolWatcherHandlers({
    directory: watchedPoolDirectory,
    onPoolFileChanged: (file) => {
      invalidateMachinePoolSnapshot(watchedPoolDirectory);
      fileEdits.deliver(file, 'configuration', 'pool-capabilities-and-workers');
      clearTimeout(poolDebounce);
      poolDebounce = setTimeout(async () => {
        try {
          console.log('[state] pool config changed — triggering fleet refresh');
          // The device inventory labels each device with the slots that configure
          // it, which is read straight from pool JSON. Keeping a snapshot taken
          // before this edit would show an operator the OLD wiring for up to the
          // whole TTL, on the one surface whose job is telling them which slot
          // owns a device. Imported lazily to keep the fleet module out of the
          // inventory's import graph.
          const { clearDeviceInventoryCache } = await loadDeviceInventory();
          clearDeviceInventoryCache();
          const { fleetHealthRefresh } = await loadFleetMethods();
          await fleetHealthRefresh();
          const { getRuntimeCapabilityRegistryIfRegistered: registry } =
            await import('../runtime-capabilities/registry-handle.js');
          await registry()?.drainQueuedClaims(); // ADR-080 reload drain
        } catch (err) {
          console.error('[state] pool refresh failed:', (err as Error).message);
        }
      }, 2000);
    },
    onNativePoolChanged: () => {
      nativeCatalogChanges.poolChanged();
    },
  });
  let stopPoolSnapshot: (() => void) | undefined;
  poolWatcher.once('ready', () => {
    stopPoolSnapshot = observeMachinePoolSnapshot(watchedPoolDirectory);
  });
  poolWatcher.on('error', (error) => {
    stopPoolSnapshot?.();
    console.error('[state] pool watcher failed:', error);
  });
  poolWatcher.on('unlinkDir', (file) => {
    if (file === watchedPoolDirectory) invalidateMachinePoolSnapshot(watchedPoolDirectory);
  });
  poolWatcher.on('all', poolHandlers.onAll);
  poolWatcher.on('raw', poolHandlers.onRaw);
  const selectedHome = farmslotHome();
  const runtimeSettingsDir = path.join(selectedHome, 'sources', 'runtime-settings');
  // Watch only each project's config and the bounded runtime settings directory.
  // Source-bound immutable packs announce their new lock through the sources key.
  const llmConfigFile = path.join(selectedHome, 'llm-config.json');
  const assessmentFiles = [
    'assessment-config.json',
    'assessment-suggestion-policy.json',
    'decision-advice-policy.json',
    'triage-policy.json',
  ].map((name) => path.join(selectedHome, name));
  const triagePilotObservation = new TriagePilotObservation(selectedHome);
  const triagePilotReady = triagePilotObservation.refresh();
  const openClawStoreFile = getOpenClawStorePath();
  const registrationFiles = [llmConfigFile, getFarmslotStorePath()];
  const registrationParent = path.dirname(openClawStoreFile);
  const openClawStoreChanged = () => fileEdits.deliver(openClawStoreFile, 'configuration');
  // A missing optional root can finish Chokidar's multi-root readiness before
  // its other trees are armed. Give it an existing ancestor and its own owner.
  let registrationRoot = registrationParent;
  while (!statSync(registrationRoot, { throwIfNoEntry: false }))
    registrationRoot = path.dirname(registrationRoot);
  const registrationWatcher = watch(registrationRoot, {
    persistent: true,
    ignoreInitial: true,
    ignored: (file) =>
      file !== registrationRoot &&
      file !== openClawStoreFile &&
      !openClawStoreFile.startsWith(`${file}${path.sep}`),
  });
  registrationWatcher.on('all', (event, file) => {
    if (file === openClawStoreFile && ['add', 'change', 'unlink'].includes(event))
      openClawStoreChanged();
  });
  registrationWatcher.on('raw', (_event, filename: unknown, details: unknown) => {
    if (watchedEventPath(filename, details) === openClawStoreFile) openClawStoreChanged();
  });
  const projectWatcher = watch([projectsDirectory(), selectedHome], {
    persistent: true,
    ignoreInitial: true,
    depth: 4,
    ignored: (file, stats) => {
      if (assessmentFiles.includes(file)) return false;
      if (
        registrationFiles.includes(file) ||
        file === openClawStoreFile ||
        file === registrationParent
      )
        return false;
      if (file === projectsDirectory() || file === selectedHome || file === runtimeSettingsDir)
        return false;
      // Chokidar follows existing ancestors until a missing settings directory appears.
      if (runtimeSettingsDir.startsWith(`${file}${path.sep}`)) return false;
      const projectParts = path.relative(projectsDirectory(), file).split(path.sep);
      if (!projectParts[0].startsWith('..') && !path.isAbsolute(projectParts[0])) {
        if (projectParts.length === 1) return stats?.isFile() ?? false;
        if (projectParts.length === 2 && projectParts[1] === 'project.json') return false;
        if (projectParts[1] === 'templates') return stats?.isFile() ? !file.endsWith('.md') : false;
        if (projectParts[1] === 'recipes')
          return projectParts.length > 3 || (stats?.isFile() ? !file.endsWith('.json') : false);
        if (projectParts[1] === 'learnings')
          return (
            projectParts.length > 3 ||
            (stats?.isFile() ? projectParts[2] !== 'LEARNINGS.md' : false)
          );
        return true;
      }
      return path.dirname(file) !== runtimeSettingsDir || !file.endsWith('.json');
    },
  });
  const projectChanged = (file: string) => {
    if (file === openClawStoreFile) {
      openClawStoreChanged();
      return;
    }
    if (assessmentFiles.includes(file)) {
      if (file === path.join(selectedHome, 'triage-policy.json'))
        void triagePilotObservation.refresh();
      resourceRevisions.advance({ family: 'assessment', scope: 'farm' });
      return;
    }
    if (registrationFiles.includes(file)) {
      if (file === llmConfigFile) invalidateLLMConfig();
      publishConfigurationResources();
      return;
    }
    if (path.dirname(file) === runtimeSettingsDir && file.endsWith('.json')) {
      const project = path.basename(file, '.json');
      invalidateProjectVarsCache(project);
      publishConfigurationResources(project);
      capabilityResourceChanges.catalogChanged();
      publishWorkerResources();
      return;
    }
    const projectRelative = path.relative(projectsDirectory(), file).split(path.sep);
    if (projectRelative[0] === '..' || path.isAbsolute(projectRelative[0])) return;
    if (
      (projectRelative.length >= 3 && projectRelative[1] === 'templates' && file.endsWith('.md')) ||
      (projectRelative.length === 3 &&
        projectRelative[1] === 'recipes' &&
        file.endsWith('.json')) ||
      (projectRelative.length === 3 &&
        projectRelative[1] === 'learnings' &&
        projectRelative[2] === 'LEARNINGS.md')
    ) {
      invalidateProjectVarsCache(projectRelative[0]);
      publishConfigurationResources(projectRelative[0]);
      return;
    }
    if (projectRelative.length !== 2 || projectRelative[1] !== 'project.json') return;
    const project = projectRelative[0];
    invalidateProjectVarsCache(project);
    publishConfigurationResources(project);
    capabilityResourceChanges.catalogChanged();
    publishWorkerResources();
  };
  projectWatcher.on('all', (event, file) => {
    if (['add', 'change', 'unlink'].includes(event)) projectChanged(file);
  });
  projectWatcher.on('raw', (_event, filename: unknown, details: unknown) => {
    const file = watchedEventPath(filename, details);
    if (file) projectChanged(file);
  });
  // Share one stable metadata watcher across every slot/store on a volume.
  // Baseline includes unavailable roots, including when the gateway starts offline.
  let storeErrors = new Set(gatewayStorageVolumeErrors());
  for (const error of storeErrors) console.error(`[storage] ${error}`);
  const storageTargets = () => [...localSlotRepos(), ...gatewayStorageRoots()];
  const volumesWatcher = watchStorageVolumes(storageTargets(), () => {
    // Gateway stores do not depend on the fleet snapshot, so they are tracked before it.
    const currentErrors = new Set(gatewayStorageVolumeErrors());
    for (const error of currentErrors)
      if (!storeErrors.has(error)) console.error(`[storage] ${error}`);
    // A store volume came back: spooled run bundles can move to their cold store.
    if ([...storeErrors].some((error) => !currentErrors.has(error)))
      void import('../run-completion/retained-artifacts.js').then(
        ({ requestRunBundleSpoolFlush }) => requestRunBundleSpoolFlush('storage volume returned'),
      );
    storeErrors = currentErrors;
    publishSlotStorage();
  });
  const stopSlotStorage = onSlotStorageChange(({ lost, restored, unreported = [] }) => {
    for (const id of [...lost, ...restored, ...unreported]) slotResources.overlayChanged(id);
    const fleet = getCachedFleet();
    if (fleet) for (const handler of changeHandlers) handler(fleet);
  });
  publishSlotStorage();
  const repoDocWatchers = new Map<string, FSWatcher>();
  const repoDocFileNames = new Set(['AGENTS.md', 'CLAUDE.md', 'package.json', '.agents']);
  const resolveLocalWatchedRepo = (repo: string): string => {
    const trimmed = repo.trim();
    if (trimmed === '~' || trimmed.startsWith('~/')) {
      return path.join(os.homedir(), trimmed.slice(2));
    }
    if (trimmed === '.' || trimmed.startsWith('./') || trimmed.startsWith('../')) {
      return path.resolve(farmslotRoot(), trimmed);
    }
    return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(farmslotRoot(), trimmed);
  };
  const syncRepoDocWatchers = () => {
    const desired = new Set<string>();
    for (const rawRepo of localSlotRepos()) {
      if (!rawRepo) continue;
      const repo = resolveLocalWatchedRepo(rawRepo);
      desired.add(repo);
      desired.add(path.join(repo, '.agents'));
      desired.add(path.join(repo, '.agents', 'skills'));
    }
    for (const [dir, handle] of repoDocWatchers) {
      if (!desired.has(dir)) {
        handle.close();
        repoDocWatchers.delete(dir);
      }
    }
    for (const dir of desired) {
      if (repoDocWatchers.has(dir)) continue;
      const isSkillsDir = dir.endsWith(`${path.sep}.agents${path.sep}skills`);
      const isAgentsDir = dir.endsWith(`${path.sep}.agents`);
      try {
        const handle = fsWatch(dir, (_event, filename) => {
          const name = typeof filename === 'string' ? filename : '';
          if (isSkillsDir) {
            publishConfigurationResources();
          } else if (isAgentsDir) {
            if (!name || name === 'skills') {
              syncRepoDocWatchers();
              publishConfigurationResources();
            }
          } else if (!name || repoDocFileNames.has(name)) {
            if (!name || name === '.agents') syncRepoDocWatchers();
            publishConfigurationResources();
          }
        });
        handle.on('error', () => {
          handle.close();
          repoDocWatchers.delete(dir);
        });
        repoDocWatchers.set(dir, handle);
      } catch {
        // Directory not yet present or unmounted; parent watch or next storage refresh retries.
      }
    }
  };
  syncRepoDocWatchers();
  const refreshStorageBindings = () => {
    volumesWatcher.refresh(storageTargets());
    syncRepoDocWatchers();
  };
  const stopStorageBindings = onSlotCheckoutsBound(refreshStorageBindings);
  return {
    ready: Promise.all([
      once(watcher, 'ready'),
      once(poolWatcher, 'ready'),
      once(projectWatcher, 'ready'),
      once(registrationWatcher, 'ready'),
      triagePilotReady,
    ]),
    // Native receipts let tests prove each directory is armed before its first mutation.
    onFileEvent(listener: (event: string, file: string) => void): void {
      triagePilotObservation.onFileEvent(listener);
      for (const owner of [watcher, poolWatcher, projectWatcher, registrationWatcher]) {
        owner.on('all', listener);
        owner.on('raw', (_event, filename: unknown, details: unknown) => {
          const file = watchedEventPath(filename, details);
          if (file) listener('raw', file);
        });
      }
    },
    assertTriagePilotObserved: (directory: string) => triagePilotObservation.assertReady(directory),
    async close(): Promise<void> {
      clearTimeout(poolDebounce);
      poolHandlers.dispose();
      fileEdits.dispose();
      stopPoolSnapshot?.();
      stopStorageBindings();
      stopSlotStorage();
      for (const handle of repoDocWatchers.values()) handle.close();
      repoDocWatchers.clear();
      volumesWatcher.close();
      await Promise.all([
        watcher.close(),
        poolWatcher.close(),
        projectWatcher.close(),
        registrationWatcher.close(),
        triagePilotObservation.close(),
      ]);
    },
  };
}

// ─── Pool configs ───

/** A pool file as written, including the legacy camel-case tmux worker key. */
type RawPoolFile = RawPoolJson & { tmux_workers?: unknown; tmuxWorkers?: unknown };

/** The config built from each cached pool file version, frozen and shared like the file. */
const poolConfigCache = new WeakMap<RawPoolFile, PoolConfig>();

export async function loadPoolConfigs(directory = poolDirectory()): Promise<PoolConfig[]> {
  const pools: PoolConfig[] = [];
  try {
    const files = await readdir(directory);
    for (const file of files) {
      if (isIgnoredPoolFile(file)) continue;
      try {
        // Unchanged pool files come from the stat-checked cache, one file at a time.
        const entry = readCachedPoolFile<RawPoolFile>(path.join(directory, file));
        if (!entry) throw new Error('it is missing, not valid JSON or not a JSON object');
        const raw = entry.pool;
        const cached = poolConfigCache.get(raw);
        if (cached) {
          pools.push(cached);
          continue;
        }
        const tmuxWorkers = normalizeTmuxWorkerFilters(raw.tmux_workers ?? raw.tmuxWorkers);
        const reviewWorkspaces = normalizeRawReviewWorkspaces(
          raw.review_workspaces,
          path.join(directory, file),
        );
        const dispatch = normalizeRawMachineDispatch(raw, path.join(directory, file));
        const computerUsePolicy = parseComputerUsePolicy(
          raw.computer_use,
          `${path.join(directory, file)}: computer_use`,
        );
        const pool: PoolConfig = deepFreeze({
          machine: raw.machine,
          project: raw.project,
          platform: raw.platform,
          os: raw.os,
          host: raw.host,
          sshUser: raw.ssh_user,
          ...(tmuxWorkers ? { tmuxWorkers } : {}),
          ...(reviewWorkspaces ? { reviewWorkspaces } : {}),
          ...(raw.computer_use !== undefined ? { computerUse: { policy: computerUsePolicy } } : {}),
          ...(dispatch ? { dispatch } : {}),
          ...(raw.registration ? { registration: raw.registration } : {}),
          slots: (raw.slots || []).map((s: any) => ({
            id: s.id,
            enabled: s.enabled,
            mode: effectiveSlotMode(s),
            project: s.project || raw.project,
            repo: s.repo,
            session: s.session,
            ...(typeof s.app === 'string' && s.app ? { app: s.app } : {}),
            resources: s.resources,
            ...(s.fixture_overrides ? { fixtureOverrides: s.fixture_overrides } : {}),
            ...(s.vars ? { vars: s.vars } : {}),
          })),
        });
        rememberPoolFile(pool, file);
        poolConfigCache.set(raw, pool);
        pools.push(pool);
      } catch (error) {
        // Reject this pool so malformed capacity cannot authorize reviewer admission.
        // Other machine configs remain available, and the operator sees the failure.
        console.error(
          `[state] pool ${file}: skipped, its config could not be loaded: ${(error as Error).message}`,
        );
      }
    }
  } catch {
    /* pool dir might not exist */
  }

  // Warn on duplicate session names within the same machine
  const sessionsByMachine = new Map<string, Map<string, string>>();
  for (const pool of pools) {
    const machine =
      pool.host === 'localhost' || pool.host === '127.0.0.1' ? '_local_' : pool.machine;
    if (!sessionsByMachine.has(machine)) sessionsByMachine.set(machine, new Map());
    const seen = sessionsByMachine.get(machine)!;
    for (const slot of pool.slots) {
      if (slot.session && seen.has(slot.session)) {
        console.warn(
          `[pool] session name collision: "${slot.session}" used by both ${seen.get(slot.session)} and ${slot.id} on machine ${pool.machine}`,
        );
      }
      if (slot.session) seen.set(slot.session, slot.id);
    }
  }

  return pools;
}

export async function loadPoolConfig(machine: string): Promise<PoolConfig | null> {
  const pools = await loadPoolConfigs();
  return resolveMachinePoolConfig(pools, machine);
}

// ─── Project configs ───

/** The config normalized from one version of a project's project.json and runtime settings. */
interface CachedProjectConfig {
  selectionKey: string;
  generation: number;
  configPath: string;
  document: unknown;
  settings: SourceRuntimeSettings | undefined;
  config: ProjectConfig;
}
/** By project directory. Timers and watchers load every project's config many times a minute. */
const projectConfigCache = new Map<string, CachedProjectConfig>();
/** Monotonic per-project load generation so overlapping loads cannot publish or clear out of order. */
let nextProjectLoadGeneration = 0;
const latestProjectLoadGeneration = new Map<string, number>();

/**
 * The pack root the last config load resolved for `project`'s current source selection, without
 * source work: readers that only need its files reuse what timers already materialized. Undefined
 * until the current source selection has loaded, whenever the selection transitions, or once a
 * load of it fails.
 */
export function observedProjectPackRoot(project: string): string | undefined {
  const cached = projectConfigCache.get(project);
  if (!cached) return undefined;
  const legacyRoot = path.join(projectsDirectory(), project);
  if (cached.selectionKey !== projectSourceSelectionKey(project, legacyRoot)) return undefined;
  return path.dirname(cached.configPath);
}

/** Observed runtime settings for `project`'s current loaded config without triggering source materialization. */
export function observedProjectRuntimeSettings(project: string): SourceRuntimeSettings | undefined {
  const cached = projectConfigCache.get(project);
  if (!cached) return undefined;
  const legacyRoot = path.join(projectsDirectory(), project);
  if (cached.selectionKey !== projectSourceSelectionKey(project, legacyRoot)) return undefined;
  return cached.settings;
}

/**
 * Every project's config. The configs are frozen and shared: each is normalized again only when
 * readJsonFile hands back another version of its project.json or runtime settings. The array is
 * new on each call.
 */
/** Decode optional `prRepair` / `pr_repair` guardrails into a ProjectConfig spread without branching in loadProjectConfigs. */
function extractProjectPRRepairField(
  raw: { prRepair?: unknown; pr_repair?: unknown },
  configPath: string,
): { prRepair?: import('@farmslot/protocol').PRRepairResourceGuardrails } {
  const prRepair = normalizeProjectPRRepairGuardrails(raw.prRepair ?? raw.pr_repair, configPath);
  return prRepair ? { prRepair } : {};
}

function computerUseField(
  raw: { computer_use?: unknown },
  configPath: string,
): Pick<ProjectConfig, 'computerUse'> {
  const computerUse = parseProjectComputerUse(raw.computer_use, `${configPath}: computer_use`);
  return computerUse ? { computerUse } : {};
}

const leadRunMode = (value: unknown): Pick<ProjectConfig, 'defaultLeadRunMode'> =>
  value === 'interactive' ? { defaultLeadRunMode: value } : {};

export async function loadProjectConfigs(strictRead = false): Promise<ProjectConfig[]> {
  const projects: ProjectConfig[] = [];
  try {
    // Resolved once per call: path resolution showed up in profiles at two calls per project.
    const projectsDir = projectsDirectory();
    const dirs = declaredProjectNames() ?? (await readdir(projectsDir));
    for (const dir of dirs) {
      const legacyRoot = path.join(projectsDir, dir);
      const selectionKey = projectSourceSelectionKey(dir, legacyRoot);
      const generation = ++nextProjectLoadGeneration;
      latestProjectLoadGeneration.set(dir, generation);
      const isCurrentLoad = (): boolean =>
        latestProjectLoadGeneration.get(dir) === generation &&
        projectSourceSelectionKey(dir, legacyRoot) === selectionKey;
      try {
        const configPath = path.join(await projectPackRoot(dir, legacyRoot), 'project.json');
        const document = await readJsonFile(configPath);
        const settings = (await usesRuntimeSettings(dir))
          ? await readSourceRuntimeSettings(dir)
          : undefined;
        const cached = projectConfigCache.get(dir);
        if (
          cached &&
          cached.configPath === configPath &&
          cached.document === document &&
          cached.settings === settings
        ) {
          if (cached.selectionKey !== selectionKey && isCurrentLoad()) {
            projectConfigCache.set(dir, { ...cached, selectionKey, generation });
          }
          projects.push(cached.config);
          continue;
        }
        // The cached document is shared and frozen: settings merge into a shallow copy of it.
        // Untyped like the JSON.parse result it replaces; the normalizers below check each field.
        const raw: any =
          document === null || typeof document !== 'object' ? document : { ...document };
        if (settings) {
          Object.assign(raw, settings);
          // Delegation is operator policy, not an authorization grant shipped by a pack.
          raw.visual_claim_review = settings.visual_claim_review;
        }
        const staticReview = normalizeRawStaticReview(
          raw.static_review,
          configPath,
          raw.reference_repos,
        );
        const workflowDefaults = normalizeProjectWorkflowDefaults(raw.workflow_defaults);
        if (raw.qa !== undefined) validateQaConfig(raw.qa);
        const ciCheckGroups = normalizeProjectCICheckGroups(raw.ci);
        const resources = normalizeProjectResources(raw.resources);
        const slotActions = normalizeSlotActions(raw.slot_actions);
        if (typeof raw.ci?.pr_title_prefix === 'string') {
          // Legacy key from before the suffix rename — silently ignored by the schema (which
          // only knows pr_title_suffix), so PRs would ship without the human-gate marker.
          console.warn(
            `[state] project ${dir}: ci.pr_title_prefix is no longer supported — rename to ci.pr_title_suffix`,
          );
        }
        const autoRecovery = normalizeRawProjectAutoRecovery(raw.auto_recovery);
        const backlog = normalizeRawProjectBacklog(raw.backlog);
        const slotSelection = normalizeRawSlotSelection(raw.slot_selection, configPath);
        const roadmap = normalizeRawProjectRoadmap(raw.roadmap);
        const debrief = normalizeRawProjectDebrief(raw.debrief, configPath);
        const scripted = normalizeProjectScripted(raw.scripted);
        const prepare = normalizeRawProjectPrepare(raw.prepare, raw.name || dir);
        const publicationReview = normalizePublicationReview(raw);
        const recipeRunSupportsPlaybackSlow = raw.recipe_run_supports_playback_slow === true;
        const recipeRunSupportsVideoRecording = raw.recipe_run_supports_video_recording === true;
        // Declared on ProjectConfig and read by consumers (host-pressure
        // admission among them); without this the field is a type that nothing
        // ever produces, and every reader silently sees `undefined`.
        const runtimeCapabilities = normalizeRawRuntimeCapabilities(raw.runtime_capabilities);
        const config: ProjectConfig = deepFreeze({
          name: raw.name || dir,
          visualClaimReview: parseProjectVisualClaimReviewPolicy(raw.visual_claim_review),
          repoUrl: raw.repo_url || '',
          defaultBranch: raw.default_branch || 'main',
          slotTrackingBranch:
            typeof raw.slot_tracking_branch === 'string' ? raw.slot_tracking_branch : undefined,
          ...(slotSelection ? { slotSelection } : {}),
          privacyTier: parsePrivacyTier(raw.privacy_tier, `${configPath}: privacy_tier`),
          worktreeBase: typeof raw.worktree_base === 'string' ? raw.worktree_base : undefined,
          apps: Array.isArray(raw.apps)
            ? raw.apps.filter(
                (app: unknown): app is string => typeof app === 'string' && app.length > 0,
              )
            : undefined,
          paths: {
            runtimeDir: raw.paths?.runtime_dir || '',
            artifactDir: raw.paths?.artifact_dir || '',
          },
          defaults: raw.defaults || {},
          ...(raw.review
            ? {
                review: {
                  runner: raw.review.runner,
                  model: raw.review.model,
                  effort: raw.review.effort,
                  mode: raw.review.mode,
                },
              }
            : {}),
          hooks: raw.hooks || {},
          health: raw.health || {},
          ci: {
            repo: raw.ci?.repo || '',
            prLabels: Array.isArray(raw.ci?.pr_labels)
              ? raw.ci.pr_labels.filter(
                  (label: unknown): label is string =>
                    typeof label === 'string' && label.length > 0,
                )
              : undefined,
            prTitleSuffix:
              typeof raw.ci?.pr_title_suffix === 'string' ? raw.ci.pr_title_suffix : undefined,
            watchChecks: ciCheckGroups.map((group) => group.name),
            checkGroups: ciCheckGroups,
            botPatterns: (raw.ci?.bot_patterns || []).map(
              (bp: {
                author: string;
                label: string;
                default_action: 'nudge_worker' | 'alert_only';
                actions?: Array<{
                  body_match: string;
                  action: 'nudge_worker' | 'alert_only';
                  label?: string;
                }>;
              }) => ({
                author: bp.author,
                label: bp.label,
                defaultAction: bp.default_action,
                ...(bp.actions
                  ? {
                      actions: bp.actions.map((a) => ({
                        bodyMatch: a.body_match,
                        action: a.action,
                        ...(a.label ? { label: a.label } : {}),
                      })),
                    }
                  : {}),
              }),
            ),
          },
          jira: {
            project: raw.jira?.project || '',
            base_url: raw.jira?.base_url,
            email_env: raw.jira?.email_env,
            api_token_env: raw.jira?.api_token_env,
          },
          ...(isValidSafetyTier(raw.default_safety_tier)
            ? { defaultSafetyTier: raw.default_safety_tier }
            : {}),
          ...leadRunMode(raw.default_lead_run_mode),
          ...(resources ? { resources } : {}),
          ...(slotActions ? { slotActions } : {}),
          ...(raw.webhooks ? { webhooks: normalizeProjectWebhooks(raw.webhooks) } : {}),
          ...(raw.ci_watch
            ? {
                ci_watch: {
                  poll_interval_s: raw.ci_watch.poll_interval_s,
                  max_hold_min: raw.ci_watch.max_hold_min,
                  auto_dispatch: raw.ci_watch.auto_dispatch
                    ? {
                        test_failures: raw.ci_watch.auto_dispatch.test_failures,
                        merge_conflicts: raw.ci_watch.auto_dispatch.merge_conflicts,
                        bot_comments: raw.ci_watch.auto_dispatch.bot_comments,
                      }
                    : undefined,
                },
              }
            : {}),
          ...(raw.auto_recycle ? { auto_recycle: raw.auto_recycle } : {}),
          ...(autoRecovery ? { autoRecovery } : {}),
          ...(backlog ? { backlog } : {}),
          ...(roadmap ? { roadmap } : {}),
          ...(debrief ? { debrief } : {}),
          ...(prepare ? { prepare } : {}),
          ...(scripted ? { scripted } : {}),
          ...(publicationReview ? { publicationReview } : {}),
          ...(recipeRunSupportsPlaybackSlow ? { recipeRunSupportsPlaybackSlow: true } : {}),
          ...(recipeRunSupportsVideoRecording ? { recipeRunSupportsVideoRecording: true } : {}),
          ...(runtimeCapabilities ? { runtimeCapabilities } : {}),
          ...computerUseField(raw, configPath),
          ...extractProjectPRRepairField(raw, configPath),
          ...(staticReview ? { staticReview } : {}),
          ...(raw.traces ? { traces: { enabled: raw.traces.enabled !== false } } : {}),
          ...(raw.qa ? { qa: raw.qa } : {}),
          ...(workflowDefaults ? { workflowDefaults } : {}),
          ...(raw.execution_templates &&
          typeof raw.execution_templates === 'object' &&
          !Array.isArray(raw.execution_templates)
            ? { executionTemplates: raw.execution_templates }
            : {}),
        });
        if (isCurrentLoad()) {
          projectConfigCache.set(dir, {
            selectionKey,
            generation,
            configPath,
            document,
            settings,
            config,
          });
        }
        projects.push(config);
      } catch (error) {
        // Its last successful load no longer describes the current source: readers of the
        // observation (observedProjectPackRoot) must not grade an older pack. Only the latest
        // load may clear the cache so a stale failure cannot evict a newer successful load.
        if (latestProjectLoadGeneration.get(dir) === generation) {
          projectConfigCache.delete(dir);
        }
        // Still skipped — one bad project must not take the fleet down — but no
        // longer silently: a project.json that fails to parse would otherwise
        // drop its entire config, including its host_pressure_admission block,
        // with no way to tell it apart from a project that never declared one.
        // An entry with no project.json at all — a bare directory, or a plain
        // file like README.md — is not a project and is not worth reporting.
        const code = (error as NodeJS.ErrnoException).code;
        // Client observations must not turn a failed decode into authoritative empty membership.
        if (strictRead && code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          console.error(
            `[state] project ${dir}: skipped, its project.json could not be loaded: ${(error as Error).message}`,
          );
        }
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (strictRead && code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    /* projects dir might not exist */
  }
  return projects;
}

export async function loadProjectConfig(
  project: string,
  strictRead = false,
): Promise<ProjectConfig | null> {
  const projects = await loadProjectConfigs(strictRead);
  return projects.find((p) => p.name === project) ?? null;
}

export { farmslotRoot, statusFile };
