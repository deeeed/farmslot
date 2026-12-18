// resource-manager.ts — resolve slot resources + execute resource control hooks + health polling
// Supports both push-based (agent watches) and pull-based (60s poll reconciliation)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ActiveResourcePointer,
  Events,
  type ResourceControlAction,
  type ResourceDefinition,
  type ResourceRelaunchedPayload,
  type ResourceSidecarMeta,
  type ResourceStateUpdate,
  type ResourceStatus,
  type ResourceStreamStatus,
  type ResourceWatchProvider,
  type ResourceWatchSetEnabledResult,
  type ResourceWatchType,
  type RuntimeCapabilityLease,
  type SlotResource,
  type SlotStatus,
} from '@farmslot/protocol';
import { canonicalResourceJson } from '@farmslot/protocol/client-cache';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { withSourceEnvironment } from '@farmslot/slot-config';

// ─── Placeholder helpers ───
import { loadProjectVars, loadSlotVars, type RawProjectJson, resolveSlot } from '../core/config.js';
import { execLocal } from '../core/exec.js';
import { expandTemplate } from '../core/hooks.js';
import { lazyImport } from '../core/lazy-import.js';
import { withProjectMachineEnv } from '../core/project-env.js';
import { runtimeBootTimeoutMs } from '../core/project-timeouts.js';
import { reportSlotResourceLifecycle } from '../core/resource-lifecycle-log.js';
import { slotFileExists, slotReadFile } from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';
import { controlWaitOpts } from '../node-support/delivery-wait.js';
import { resolveRemoteFarmCommand } from '../node-support/remote-command.js';
import { slotResourceChanges } from '../resources/slot-run-bindings.js';
import { sharedHookRefusal as sharedRefusal } from '../runtime-capabilities/shared-devices/gateway-runtime.js';

import { deviceControlVerdict } from './device-inventory.js';
import { getAllNodes, getNode } from './machine-registry.js';
import { getSlotLocality, sendNodeRequest } from './node-rpc.js';
import { execResourceCommand, type ResourceCommandExec } from './resource-exec.js';
import { probeResourceProcess } from './resource-process.js';
import { getCachedFleet, loadFleetStatus } from './state.js';

export function findUnresolvedPlaceholders(expanded: string): string[] {
  const matches = expanded.match(/\{\{[^}]+\}\}/g);
  return matches ? matches.map((m) => m.slice(2, -2)) : [];
}

export function hasUnresolvedPlaceholders(expanded: string): boolean {
  return /\{\{[^}]+\}\}/.test(expanded);
}

export function isSlotResourceConfigured(
  configuredResources: Record<string, unknown> | undefined,
  resourceId: string,
): boolean {
  return Object.prototype.hasOwnProperty.call(configuredResources ?? {}, resourceId);
}

// ─── Status cache ───

// slotId → resourceId → status
const statusCache = new Map<string, Map<string, ResourceStatus>>();
const streamStatusCache = new Map<string, Map<string, ResourceStreamStatus>>();
// slotId/resourceId → times the resource stopped being observed running or stale. The idle
// dev-server cap restarts a window whose count moved, even between two sweeps.
const observationLosses = new Map<string, number>();

function noteResourceStatus(slotId: string, resourceId: string, status: ResourceStatus): void {
  if (status === 'running' || status === 'stale') return;
  const key = `${slotId}/${resourceId}`;
  observationLosses.set(key, (observationLosses.get(key) ?? 0) + 1);
}

export function resourceObservationLosses(slotId: string, resourceId: string): number {
  return observationLosses.get(`${slotId}/${resourceId}`) ?? 0;
}
// slotId → resourceId → ActiveResourcePointer. In-memory only; reconstructs
// from the next `running` events after gateway restart.
const activeResource = new Map<string, Map<string, ActiveResourcePointer>>();
const slotProjectionFingerprints = new Map<string, string>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let broadcastFn: ((event: string, payload: unknown) => void) | null = null;
const RESOURCE_POLL_CONCURRENCY = 4;
let pollAllInFlight = false;
let idleSweepTimer: ReturnType<typeof setInterval> | null = null;
let idleSweepInFlight = false;
const warnedUnconfiguredResources = new Map<string, string>();
const loggedLegacySharedProviderInferences = new Set<string>();

// Both modules import this one (a cycle).
const loadSourcesRuntime = lazyImport(() => import('../sources/runtime.js'));
const loadIdleDevServer = lazyImport(() => import('../run-lifecycle/idle-devserver-service.js'));

function publishSlotResourceObservation(slotId: string): void {
  // Fleet coherence depends on resource status and run ownership, not PID or stream frames.
  const fingerprint = canonicalResourceJson(
    Object.fromEntries(
      [...(statusCache.get(slotId) ?? [])].map(([id, status]) => [
        id,
        {
          status,
          runId: activeResource.get(slotId)?.get(id)?.runId ?? null,
        },
      ]),
    ),
  );
  if ((slotProjectionFingerprints.get(slotId) ?? '{}') === fingerprint) return;
  slotProjectionFingerprints.set(slotId, fingerprint);
  slotResourceChanges.overlayChanged(slotId);
}

export function purgeRemovedSlotWarnings(
  warnings: Map<string, string>,
  activeSlotIds: ReadonlySet<string>,
): void {
  for (const slotId of warnings.keys()) {
    if (!activeSlotIds.has(slotId)) warnings.delete(slotId);
  }
}

// Track which machines have active resource watches
function resourceWatchStateFile(): string {
  return currentFarmPaths('gateway').state.resourceWatchState;
}
const persistedResourceWatchState = loadPersistedResourceWatchState();
let resourceWatchAutoStartEnabled =
  readEnvResourceWatchEnabled() ?? persistedResourceWatchState?.enabled ?? true;
let resourceWatchStateUpdatedAt: string | null = persistedResourceWatchState?.updatedAt ?? null;

export function shouldAutoStartResourceWatches(): boolean {
  return resourceWatchAutoStartEnabled;
}

export function getResourceWatchRuntimeState(): { enabled: boolean; updatedAt: string | null } {
  return { enabled: resourceWatchAutoStartEnabled, updatedAt: resourceWatchStateUpdatedAt };
}

function readEnvResourceWatchEnabled(): boolean | undefined {
  if (process.env.FARMSLOT_RESOURCE_WATCHES === undefined) return undefined;
  return (
    process.env.FARMSLOT_RESOURCE_WATCHES !== '0' &&
    process.env.FARMSLOT_RESOURCE_WATCHES !== 'false'
  );
}

function loadPersistedResourceWatchState(): { enabled: boolean; updatedAt: string | null } | null {
  if (!existsSync(resourceWatchStateFile())) return null;
  try {
    const parsed = JSON.parse(readFileSync(resourceWatchStateFile(), 'utf8')) as {
      enabled?: unknown;
      updatedAt?: unknown;
    };
    if (typeof parsed.enabled !== 'boolean') return null;
    return {
      enabled: parsed.enabled,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch (err) {
    // Corrupt local runtime state should not prevent the gateway from starting;
    // env/default state remains authoritative until the operator toggles again.
    console.warn(
      `[resource-manager] ignoring invalid resource watch state file: ${(err as Error).message}`,
    );
    return null;
  }
}

function persistResourceWatchState(enabled: boolean, updatedAt: string): void {
  mkdirSync(path.dirname(resourceWatchStateFile()), { recursive: true });
  writeFileSync(resourceWatchStateFile(), JSON.stringify({ enabled, updatedAt }, null, 2));
}

/**
 * Get cached resource status for a slot+resource. Returns 'unknown' if not cached.
 */
export function getCachedResourceStatus(slotId: string, resourceId: string): ResourceStatus {
  return statusCache.get(slotId)?.get(resourceId) ?? 'unknown';
}

/**
 * Get all cached resource statuses for a slot.
 */
export function getCachedSlotResources(slotId: string): Map<string, ResourceStatus> | undefined {
  return statusCache.get(slotId);
}

// ─── Sticky ActiveResource pointer ───
// Maintained by the gateway so stream/screen consumers rebind across relaunches
// instead of pinning a dead pid captured at subscribe time.

export function getActiveResource(
  slotId: string,
  resourceId: string,
): ActiveResourcePointer | undefined {
  return activeResource.get(slotId)?.get(resourceId);
}

export function getActiveResources(slotId: string): Map<string, ActiveResourcePointer> | undefined {
  return activeResource.get(slotId);
}

export function slotHasActiveRun(slot: Pick<SlotStatus, 'currentRunId' | 'lifecycle'>): boolean {
  return Boolean(slot.currentRunId && (slot.lifecycle === 'busy' || slot.lifecycle === 'held'));
}

export function isSimulatorDeviceProbe(
  resourceDef: Pick<ResourceDefinition, 'type' | 'platform'> & {
    watch?: Pick<NonNullable<ResourceDefinition['watch']>, 'type' | 'cmd' | 'provider'>;
    hooks?: Pick<NonNullable<ResourceDefinition['hooks']>, 'health'>;
  },
): boolean {
  if (resourceDef.type !== 'device' || resourceDef.platform !== 'ios') return false;
  if (resourceDef.watch?.provider === 'ios-simulator-inventory') return true;
  const probeCommand = `${resourceDef.watch?.cmd ?? ''}\n${resourceDef.hooks?.health ?? ''}`;
  return /\bsimctl\b/.test(probeCommand);
}

export function inferSharedProcessPollProvider(
  resourceDef: Pick<ResourceDefinition, 'type' | 'platform'> & {
    watch?: Pick<NonNullable<ResourceDefinition['watch']>, 'type' | 'provider'>;
  },
  expandedCommand: string,
  expectedLegacyTarget: string,
): ResourceWatchProvider | undefined {
  if (resourceDef.watch?.provider) {
    return resourceDef.watch.type === 'process-poll' &&
      resourceDef.type === 'device' &&
      resourceDef.platform === 'ios'
      ? resourceDef.watch.provider
      : undefined;
  }
  const legacyCommandMatch = expandedCommand
    .trim()
    .match(
      /^xcrun\s+simctl\s+list\s+devices\s+booted\s+2>\/dev\/null\s*\|\s*grep\s+-q\s+'([^']+)'$/,
    );
  if (
    resourceDef.watch?.type === 'process-poll' &&
    resourceDef.type === 'device' &&
    resourceDef.platform === 'ios' &&
    legacyCommandMatch?.[1] === expectedLegacyTarget
  ) {
    // Migration bridge: current project configs already use this canonical
    // command. New configs declare provider explicitly; old nodes ignore the
    // additive provider/target fields and keep executing the command fallback.
    return 'ios-simulator-inventory';
  }
  return undefined;
}

export function isEmptyIosSimulatorProbe(
  resourceDef: Pick<ResourceDefinition, 'type' | 'platform'> & {
    watch?: Pick<NonNullable<ResourceDefinition['watch']>, 'type'>;
  },
  expandedCommand: string,
): boolean {
  return (
    resourceDef.watch?.type === 'process-poll' &&
    resourceDef.type === 'device' &&
    resourceDef.platform === 'ios' &&
    /^xcrun\s+simctl\s+list\s+devices\s+booted\s+2>\/dev\/null\s*\|\s*grep\s+-q\s+'\s*'$/.test(
      expandedCommand.trim(),
    )
  );
}

export function shouldProbeResourceForSlot(
  slot: Pick<SlotStatus, 'currentRunId' | 'lifecycle'> | undefined,
  resourceDef: Pick<ResourceDefinition, 'type' | 'platform'> & {
    watch?: Pick<NonNullable<ResourceDefinition['watch']>, 'type' | 'cmd'>;
    hooks?: Pick<NonNullable<ResourceDefinition['hooks']>, 'health'>;
  },
): boolean {
  if (!isSimulatorDeviceProbe(resourceDef)) return true;
  return Boolean(slot && slotHasActiveRun(slot));
}

export function setActiveResource(
  slotId: string,
  resourceId: string,
  pointer: ActiveResourcePointer,
): void {
  let slotMap = activeResource.get(slotId);
  if (!slotMap) {
    slotMap = new Map();
    activeResource.set(slotId, slotMap);
  }
  slotMap.set(resourceId, pointer);
  publishSlotResourceObservation(slotId);
}

export function deleteActiveResource(slotId: string, resourceId: string): void {
  const slotMap = activeResource.get(slotId);
  if (!slotMap) return;
  slotMap.delete(resourceId);
  if (slotMap.size === 0) activeResource.delete(slotId);
  publishSlotResourceObservation(slotId);
}

// ─── Relaunch listener registry ───
// Local in-process subscription so consumers like screen-session can rebind
// active capture sessions to the new pid instead of pinning the old one until
// the viewer reconnects. Kept separate from the WS broadcast so we can invoke
// it synchronously before any client-side frame handling runs.
type ResourceRelaunchedListener = (payload: ResourceRelaunchedPayload) => void;
const relaunchListeners = new Set<ResourceRelaunchedListener>();

export function onResourceRelaunched(listener: ResourceRelaunchedListener): () => void {
  relaunchListeners.add(listener);
  return () => {
    relaunchListeners.delete(listener);
  };
}

function emitRelaunched(payload: ResourceRelaunchedPayload): void {
  for (const fn of relaunchListeners) {
    try {
      fn(payload);
    } catch (err) {
      console.warn(`[resource-manager] relaunch listener threw: ${(err as Error).message}`);
    }
  }
}

function getStreamStatusMap(slotId: string): Map<string, ResourceStreamStatus> {
  let slotCache = streamStatusCache.get(slotId);
  if (!slotCache) {
    slotCache = new Map();
    streamStatusCache.set(slotId, slotCache);
  }
  return slotCache;
}

export function getCachedStreamStatus(
  slotId: string,
  resourceId: string,
): ResourceStreamStatus | undefined {
  return streamStatusCache.get(slotId)?.get(resourceId);
}

export function setCachedResourceStatus(
  slotId: string,
  resourceId: string,
  status: ResourceStatus,
  opts?: { broadcast?: boolean },
): void {
  let slotCache = statusCache.get(slotId);
  if (!slotCache) {
    slotCache = new Map();
    statusCache.set(slotId, slotCache);
  }
  const prev = slotCache.get(resourceId);
  if (prev === status) return;
  slotCache.set(resourceId, status);
  noteResourceStatus(slotId, resourceId, status);
  if (status !== 'running') {
    resetStreamStateIfInactiveLifecycle(slotId, resourceId, status);
  }
  publishSlotResourceObservation(slotId);
  if (opts?.broadcast !== false) {
    broadcastSlotResources(slotId, [{ id: resourceId, status }]);
  }
}

function buildResourceUpdates(
  slotId: string,
  resources: Array<{ id: string; status: ResourceStatus }>,
): ResourceStateUpdate[] {
  return resources.map((resource) => ({
    ...resource,
    stream: getCachedStreamStatus(slotId, resource.id),
  }));
}

function broadcastSlotResources(
  slotId: string,
  resources: Array<{ id: string; status: ResourceStatus }>,
): void {
  publishSlotResourceObservation(slotId);
  if (!broadcastFn) return;
  broadcastFn('resource.status.updated', {
    slotId,
    resources: buildResourceUpdates(slotId, resources),
  });
}

function resetStreamStateIfInactiveLifecycle(
  slotId: string,
  resourceId: string,
  status: ResourceStatus,
): boolean {
  // `stale` means the process is alive but owned by a different run — the
  // stream/screen feed is still capturable, so preserve state like `running`.
  if (status === 'running' || status === 'stale') return false;
  const slotCache = streamStatusCache.get(slotId);
  if (!slotCache?.has(resourceId)) return false;
  const prev = slotCache.get(resourceId);
  if (prev?.state === 'unknown' && !prev.detail) return false;
  slotCache.set(resourceId, { state: 'unknown', updatedAt: new Date().toISOString() });
  return true;
}

export function setResourceStreamState(
  slotId: string,
  resourceId: string,
  stream: ResourceStreamStatus,
): void {
  const slotCache = getStreamStatusMap(slotId);
  const prev = slotCache.get(resourceId);
  if (prev?.state === stream.state && prev?.detail === stream.detail) return;
  slotCache.set(resourceId, stream);
  const status = getCachedResourceStatus(slotId, resourceId);
  broadcastSlotResources(slotId, [{ id: resourceId, status }]);
}

export function clearResourceStreamState(slotId: string, resourceId: string): void {
  const slotCache = streamStatusCache.get(slotId);
  if (!slotCache?.has(resourceId)) return;
  slotCache.set(resourceId, { state: 'unknown', updatedAt: new Date().toISOString() });
  const status = getCachedResourceStatus(slotId, resourceId);
  broadcastSlotResources(slotId, [{ id: resourceId, status }]);
}

/**
 * Resolve available resources for a slot.
 * Reads definitions from project.json, limited to resources configured by the slot.
 * Uses cached status if available.
 */
export async function resolveSlotResources(slotId: string): Promise<SlotResource[]> {
  const { pool, slot } = await resolveSlot(slotId);
  const projectName = slot.project ?? pool.project;
  const projectVars = await loadProjectVars(projectName);
  const projectJson = projectVars.projectJson;

  if (!projectJson.resources) return [];

  const slotCache = statusCache.get(slotId);
  const streamCache = streamStatusCache.get(slotId);

  const resourceEntries = Object.entries(projectJson.resources);
  const droppedIds = resourceEntries
    .map(([id]) => id)
    .filter((id) => !isSlotResourceConfigured(slot.resources, id));
  const warningSignature = droppedIds.join(',');
  if (droppedIds.length === 0) {
    warnedUnconfiguredResources.delete(slotId);
  } else if (warnedUnconfiguredResources.get(slotId) !== warningSignature) {
    warnedUnconfiguredResources.set(slotId, warningSignature);
    console.warn(
      `[resource-manager] slot ${slotId} does not configure project resource(s): ${droppedIds.join(', ')}`,
    );
  }

  return resourceEntries
    .filter(([id]) => isSlotResourceConfigured(slot.resources, id))
    .map(([id, def]) => ({
      id,
      definition: {
        type: (def.type ?? 'device') as ResourceDefinition['type'],
        platform: def.platform,
        label: def.label ?? id,
        streamable: def.streamable ?? true,
        controllable: def.controllable ?? false,
        watch: def.watch
          ? {
              type: def.watch.type as ResourceWatchType,
              path: def.watch.path,
              port: def.watch.port,
              cmd: def.watch.cmd,
              provider: def.watch.provider,
              target: def.watch.target,
              intervalMs: def.watch.intervalMs,
            }
          : undefined,
        hooks: def.hooks as ResourceDefinition['hooks'],
        actions: def.actions as ResourceDefinition['actions'],
      },
      status: (slotCache?.get(id) ?? 'unknown') as ResourceStatus,
      stream: def.streamable ? (streamCache?.get(id) ?? { state: 'unknown' }) : undefined,
    }));
}

/**
 * Run a resource's health hook. Returns ok:true if healthy or no hook defined.
 * Prefers agent-mediated execution for remote machines.
 */
export async function executeResourceHealth(
  slotId: string,
  resourceId: string,
  /** See `executeResourceControl`: the leased device identity wins over slot resources. */
  extraVars?: Record<string, string>,
): Promise<{ ok: boolean; detail?: string }> {
  const { withSlotSources } = await loadSourcesRuntime();
  return withSlotSources(slotId, () =>
    executeResourceHealthWithSources(slotId, resourceId, extraVars),
  );
}

async function executeResourceHealthWithSources(
  slotId: string,
  resourceId: string,
  extraVars?: Record<string, string>,
): Promise<{ ok: boolean; detail?: string }> {
  const { pool, slot } = await resolveSlot(slotId);
  if (!isSlotResourceConfigured(slot.resources, resourceId)) {
    return { ok: false, detail: `Resource '${resourceId}' is not configured for slot '${slotId}'` };
  }
  const projectName = slot.project ?? pool.project;
  const projectVars = await loadProjectVars(projectName);
  const projectJson = projectVars.projectJson;
  const slotVars = await loadSlotVars(slotId);

  const resourceDef = projectJson.resources?.[resourceId];
  if (!resourceDef) {
    return { ok: false, detail: `Resource '${resourceId}' not found in project config` };
  }

  const hookCmd = resourceDef.hooks?.health;
  if (!hookCmd) {
    // No health hook — assume running (can't tell)
    return { ok: true };
  }

  const expanded = expandTemplate(hookCmd, slotVars, projectVars, extraVars);

  // Skip if required placeholders couldn't be resolved
  if (hasUnresolvedPlaceholders(expanded)) {
    const unresolved = findUnresolvedPlaceholders(expanded);
    return { ok: false, detail: `skipped (${unresolved.join(', ')} not configured)` };
  }

  const command = withProjectMachineEnv(expanded, slotVars, projectJson, projectVars);
  const result = await execResourceCommand(slotId, slotVars.repo, command, 5_000);
  if (result.exitCode === 0) {
    if (resourceDef.type !== 'browser') return { ok: true };
    const owned = await verifyBrowserPidFileOwnsCdp(slotId, resourceDef, slotVars, projectVars);
    if (owned.ok) return owned;
  }

  const fallback = await recoverBrowserPidFromCdp(
    slotId,
    resourceId,
    resourceDef,
    slotVars,
    projectVars,
  );
  if (fallback.ok) return fallback;

  if (resourceDef.type === 'browser' && result.exitCode === 0) {
    return { ok: false, detail: 'browser pid does not own its CDP port and CDP recovery failed' };
  }

  return { ok: false, detail: result.stderr?.trim() || `exit ${result.exitCode}` };
}

async function verifyBrowserPidFileOwnsCdp(
  slotId: string,
  resourceDef: NonNullable<RawProjectJson['resources']>[string],
  slotVars: Awaited<ReturnType<typeof loadSlotVars>>,
  projectVars: Awaited<ReturnType<typeof loadProjectVars>>,
): Promise<{ ok: boolean; detail?: string }> {
  const pidPath = browserPidPath(resourceDef, slotVars, projectVars);
  if (!pidPath) return { ok: false };
  const result = await execResourceCommand(
    slotId,
    slotVars.repo,
    withProjectMachineEnv(
      buildBrowserPidFileOwnsCdpCommand(pidPath, parseCdpPort(slotVars.resourceVars.cdp_port)),
      slotVars,
      projectVars.projectJson,
      projectVars,
    ),
    5_000,
  );
  return result.exitCode === 0 ? { ok: true } : { ok: false };
}

function browserPidPath(
  resourceDef: NonNullable<RawProjectJson['resources']>[string],
  slotVars: Awaited<ReturnType<typeof loadSlotVars>>,
  projectVars: Awaited<ReturnType<typeof loadProjectVars>>,
): string | null {
  const rawPidPath = resourceDef.watch?.path;
  if (!rawPidPath) return null;
  const expandedPidPath = expandTemplate(rawPidPath, slotVars, projectVars);
  if (hasUnresolvedPlaceholders(expandedPidPath)) return null;
  return expandedPidPath.startsWith('/')
    ? expandedPidPath
    : `${slotVars.remoteRepo}/${expandedPidPath}`;
}

function parseCdpPort(raw: string | undefined): number | null {
  const port = raw ? Number(raw) : NaN;
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

export function buildBrowserPidFileOwnsCdpCommand(pidPath: string, cdpPort: number | null): string {
  return [
    'set -e',
    buildBrowserOwnsCdpFunction(cdpPort),
    `pid_file=${shellQuote(pidPath)}`,
    'pid="$(cat "$pid_file")"',
    '[ -n "$pid" ]',
    'browser_owns_cdp "$pid"',
  ].join('\n');
}

/**
 * Shell functions proving that pid `$1` is alive and, when the slot has a CDP
 * port, owns a listener on it. The known PID must narrow the kernel query;
 * discovering a missing owner separately still requires a unique listener.
 * Liveness used to be proven with
 * `capture-helper resolve`, which goes through ScreenCaptureKit. macOS keys
 * ScreenCaptureKit clients by executable path, so each probe exiting stopped
 * every capture-helper recording on the machine (SCStreamErrorDomain -3805).
 */
function buildBrowserOwnsCdpFunction(cdpPort: number | null): string {
  if (cdpPort === null) {
    return ['browser_owns_cdp() {', '  kill -0 "$1" 2>/dev/null', '}'].join('\n');
  }
  return [
    'cdp_listeners() {',
    '  lsof_bin="$(command -v lsof 2>/dev/null || true)"',
    '  [ -n "$lsof_bin" ] || lsof_bin=/usr/sbin/lsof',
    '  if [ ! -x "$lsof_bin" ]; then',
    `    echo "lsof is required to prove which process holds CDP :${cdpPort}" >&2`,
    '    return 127',
    '  fi',
    '  if [ -n "${1:-}" ]; then',
    `    "$lsof_bin" -nP -a -p "$1" -iTCP:${cdpPort} -sTCP:LISTEN -t 2>/dev/null | sort -u`,
    '  else',
    `    "$lsof_bin" -nP -iTCP:${cdpPort} -sTCP:LISTEN -t 2>/dev/null | sort -u`,
    '  fi',
    '}',
    'browser_owns_cdp() {',
    '  kill -0 "$1" 2>/dev/null || return 1',
    '  [ "$(cdp_listeners "$1")" = "$1" ]',
    '}',
    // A host-wide lsof walks every process's descriptors. An idle slot's watch ran one
    // every poll for a port nothing listened on, on a node with 1,685 processes (F309).
    'cdp_port_open() {',
    '  nc_bin="$(command -v nc 2>/dev/null || true)"',
    '  [ -n "$nc_bin" ] || return 0',
    `  "$nc_bin" -z 127.0.0.1 ${cdpPort} >/dev/null 2>&1 || "$nc_bin" -z ::1 ${cdpPort} >/dev/null 2>&1`,
    '}',
  ].join('\n');
}

async function recoverBrowserPidFromCdp(
  slotId: string,
  resourceId: string,
  resourceDef: NonNullable<RawProjectJson['resources']>[string],
  slotVars: Awaited<ReturnType<typeof loadSlotVars>>,
  projectVars: Awaited<ReturnType<typeof loadProjectVars>>,
): Promise<{ ok: boolean; detail?: string }> {
  if (resourceDef.type !== 'browser') return { ok: false };

  const cdpPort = parseCdpPort(slotVars.resourceVars.cdp_port);
  if (cdpPort === null) return { ok: false };

  const pidPath = browserPidPath(resourceDef, slotVars, projectVars);
  if (!pidPath) return { ok: false };
  const pidDir = path.dirname(pidPath);
  const cmd = buildBrowserPidRecoveryCommand(cdpPort, pidDir);
  const command = withProjectMachineEnv(cmd, slotVars, projectVars.projectJson, projectVars);
  const result = await execResourceCommand(slotId, slotVars.repo, command, 5_000);
  if (result.exitCode !== 0) return { ok: false };

  return { ok: true, detail: `${resourceId} pid repaired from cdp_port ${cdpPort}` };
}

function buildBrowserPidRecoverySteps(pidDir: string): string[] {
  return [
    `pid_dir=${shellQuote(pidDir)}`,
    'cdp_port_open',
    'pid="$(cdp_listeners)"',
    '[ -n "$pid" ]',
    'browser_owns_cdp "$pid"',
    'mkdir -p "$pid_dir"',
    'printf "%s\\n" "$pid" > "$pid_dir/browser.pid"',
    'printf "%s\\n" "$pid" > "$pid_dir/chromium.pid"',
  ];
}

export function buildBrowserPidRecoveryCommand(cdpPort: number, pidDir: string): string {
  return [
    'set -e',
    buildBrowserOwnsCdpFunction(cdpPort),
    ...buildBrowserPidRecoverySteps(pidDir),
  ].join('\n');
}

export function buildBrowserNodeWatchCommand(pidPath: string, cdpPortRaw?: string): string {
  const cdpPort = parseCdpPort(cdpPortRaw);
  const pidFileCheck = [
    `pid_file=${shellQuote(pidPath)}`,
    'if [ -f "$pid_file" ]; then',
    '  pid="$(cat "$pid_file" 2>/dev/null || true)"',
    '  if [ -n "$pid" ] && browser_owns_cdp "$pid"; then',
    '    exit 0',
    '  fi',
    'fi',
  ];

  if (cdpPort === null) {
    return ['set -e', buildBrowserOwnsCdpFunction(null), ...pidFileCheck, 'exit 1'].join('\n');
  }

  return [
    'set -e',
    buildBrowserOwnsCdpFunction(cdpPort),
    ...pidFileCheck,
    ...buildBrowserPidRecoverySteps(path.dirname(pidPath)),
  ].join('\n');
}

/**
 * The status a resource is in, given its definition and what its health hook
 * returned. One rule, shared by the slot-wide poll and the single-resource
 * probe, so a re-targeted capability lease (ADR-054 item 3) is never judged by a
 * looser rule than the slot's own resources are. A resource with no health hook
 * is `unknown` — the hook's absence is not evidence that it is running.
 */
export function resourceStatusFromHealth(
  definition: { hooks?: { health?: string } } | undefined,
  health: { ok: boolean } | undefined,
): ResourceStatus {
  if (!definition) return 'unknown';
  if (!definition.hooks?.health) return 'unknown';
  if (!health) return 'error';
  return health.ok ? 'running' : 'stopped';
}

/**
 * One resource's observed status, derived exactly as `pollSlotResources` derives
 * it: a resource with no health hook is `unknown`, never `running`.
 *
 * The capability layer needs this for a re-targeted lease (ADR-054 item 3),
 * where the slot-wide poll is the wrong question — it answers for the slot's
 * CONFIGURED device. Trusting the health hook's exit code directly would have
 * called a provider with no health hook healthy, which the default path never
 * does. The only behaviour the slot-wide poll keeps to itself is refreshing the
 * status cache every client renders from, which an override must not write to.
 */
export async function probeResourceStatus(
  slotId: string,
  resourceId: string,
  extraVars?: Record<string, string>,
): Promise<{ status: ResourceStatus; detail?: string }> {
  const resources = await resolveSlotResources(slotId);
  const resource = resources.find((candidate) => candidate.id === resourceId);
  if (!resource) return { status: 'unknown', detail: `resource '${resourceId}' is not configured` };
  if (!resource.definition.hooks?.health) {
    return {
      status: resourceStatusFromHealth(resource.definition, undefined),
      detail: `resource '${resourceId}' has no health hook`,
    };
  }
  const health = await executeResourceHealth(slotId, resourceId, extraVars);
  return {
    status: resourceStatusFromHealth(resource.definition, health),
    ...(health.detail ? { detail: health.detail } : {}),
  };
}

/** Whether a probe on this slot can run now: this machine, or a connected node. */
export async function slotProbeReachable(slotId: string): Promise<boolean> {
  const { isLocal, machine } = await getSlotLocality(slotId);
  return isLocal || Boolean(getNode(machine));
}

/**
 * Poll all resources for a single slot. Updates cache and returns results.
 */
export async function pollSlotResources(
  slotId: string,
  opts?: { probeInactiveSimulators?: boolean },
): Promise<ResourceStateUpdate[]> {
  const resources = await resolveSlotResources(slotId);
  if (resources.length === 0) return [];
  const slot = getCachedFleet()?.slots.find((s) => s.slot === slotId);

  const results: Array<{ id: string; status: ResourceStatus }> = [];

  await Promise.all(
    resources.map(async (r) => {
      if (!opts?.probeInactiveSimulators && !shouldProbeResourceForSlot(slot, r.definition)) {
        results.push({ id: r.id, status: getCachedResourceStatus(slotId, r.id) });
        return;
      }
      if (!r.definition.hooks?.health) {
        results.push({ id: r.id, status: resourceStatusFromHealth(r.definition, undefined) });
        return;
      }
      try {
        const health = await executeResourceHealth(slotId, r.id);
        results.push({ id: r.id, status: resourceStatusFromHealth(r.definition, health) });
      } catch {
        // A probe that threw says the resource is in an error state, which is
        // what `resourceStatusFromHealth` returns for an absent result. The
        // reason is not discarded: the poll's job is the status column, and the
        // single-resource probe used by the capability layer lets it propagate.
        results.push({ id: r.id, status: resourceStatusFromHealth(r.definition, undefined) });
      }
    }),
  );

  // Update cache and detect changes
  let changed = false;
  if (!statusCache.has(slotId)) {
    statusCache.set(slotId, new Map());
  }
  const slotCache = statusCache.get(slotId)!;

  for (const r of results) {
    const prev = slotCache.get(r.id);
    if (prev !== r.status) {
      changed = true;
      slotCache.set(r.id, r.status);
      noteResourceStatus(slotId, r.id, r.status);
    }
    changed = resetStreamStateIfInactiveLifecycle(slotId, r.id, r.status) || changed;
  }

  // Broadcast if any status changed
  if (changed) {
    broadcastSlotResources(slotId, results);
  }

  return buildResourceUpdates(slotId, results);
}

/**
 * Poll all slots in the fleet for resource health.
 */
async function pollAllResources(): Promise<void> {
  if (pollAllInFlight) return;
  pollAllInFlight = true;
  try {
    const fleet = await loadFleetStatus();
    const slotIds = fleet.slots.map((s) => s.slot);
    purgeRemovedSlotWarnings(warnedUnconfiguredResources, new Set(slotIds));
    const failures: string[] = [];
    await mapWithConcurrency(slotIds, RESOURCE_POLL_CONCURRENCY, async (id) => {
      try {
        await pollSlotResources(id);
      } catch (err) {
        failures.push(`${id}: ${(err as Error).message}`);
      }
    });
    if (failures.length > 0) {
      const suffix = failures.length > 5 ? `; +${failures.length - 5} more` : '';
      console.warn(
        `[resource-manager] ${failures.length}/${slotIds.length} slot resource polls failed: ${failures.slice(0, 5).join('; ')}${suffix}`,
      );
    }
  } catch (err) {
    console.error(`[resource-manager] poll error: ${(err as Error).message}`);
  } finally {
    pollAllInFlight = false;
  }
}

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}

/**
 * Start periodic resource health polling.
 */
export function startResourcePolling(
  broadcast: (event: string, payload: unknown) => void,
  intervalMs = 60_000,
): void {
  broadcastFn = broadcast;
  // Initial poll after a short delay (let fleet state load first)
  const initialTimer = setTimeout(() => pollAllResources(), 3_000);
  initialTimer.unref();
  pollTimer = setInterval(() => pollAllResources(), intervalMs);
  pollTimer.unref();
  console.log(`[resource-manager] polling started (interval=${intervalMs}ms)`);
}

/**
 * Run the idle dev-server cap on its own timer. Full-fleet health polling is opt-in, and node
 * pushes keep resource status current without it.
 */
async function sweepIdleDevServers(): Promise<void> {
  if (idleSweepInFlight) return;
  idleSweepInFlight = true;
  try {
    const { forgetIdleDevServers, reapIdleDevServers, reapIdlePrepareScopes } =
      await loadIdleDevServer();
    const slots = (await loadFleetStatus()).slots;
    const slotIds = slots
      .map((slot) => slot.slot)
      .filter((id) => {
        const live = [...(statusCache.get(id)?.values() ?? [])].some(
          (status) => status === 'running' || status === 'stale',
        );
        if (!live) forgetIdleDevServers(id);
        return live;
      });
    const failures: string[] = [];
    await mapWithConcurrency(slotIds, RESOURCE_POLL_CONCURRENCY, async (id) => {
      if (!idleSweepTimer) return; // Stopped (shutdown): queued slots do not start.
      try {
        await reapIdleDevServers(id);
      } catch (err) {
        failures.push(`${id}: ${(err as Error).message}`);
      }
    });
    if (failures.length > 0) {
      const suffix = failures.length > 5 ? `; +${failures.length - 5} more` : '';
      console.warn(
        `[idle-devserver] ${failures.length}/${slotIds.length} slot sweeps failed: ${failures.slice(0, 5).join('; ')}${suffix}`,
      );
    }
    // A prepare scope can outlive its dev server, and a simulator or browser left up must not
    // hide it: every slot is offered; the scope pass decides from its dev servers alone.
    if (idleSweepTimer) await reapIdlePrepareScopes(slots);
  } catch (err) {
    console.error(`[idle-devserver] sweep error: ${(err as Error).message}`);
  } finally {
    idleSweepInFlight = false;
  }
}

export function startIdleDevServerSweep(intervalMs = 60_000): void {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => sweepIdleDevServers(), intervalMs);
  idleSweepTimer.unref();
}

export function stopIdleDevServerSweep(): void {
  if (idleSweepTimer) clearInterval(idleSweepTimer);
  idleSweepTimer = null;
}

/**
 * Stop periodic resource health polling.
 */
export function stopResourcePolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  broadcastFn = null;
}

// ─── Agent push-based resource monitoring ───

/**
 * Handle an inbound resource status change from an agent.
 * Updates cache and broadcasts to UI clients.
 */

// Best-effort current-run lookup for stale detection. Uses the cached fleet
// to avoid re-hitting disk on every resource event.
function currentRunIdForSlot(slotId: string): string | null {
  const fleet = getCachedFleet();
  if (!fleet) return null;
  const slot = fleet.slots.find((s) => s.slot === slotId);
  return slot?.currentRunId ?? null;
}

export function handleNodeResourceChanged(payload: {
  machine: string;
  slotId: string;
  resourceId: string;
  status: string;
  pid?: number;
  oldPid?: number;
  newPid?: number;
  at?: string;
  meta?: ResourceSidecarMeta;
}): void {
  const { slotId, resourceId, status } = payload;

  // Relaunch: swap sticky pointer atomically; do NOT drop stream sessions; keep
  // cached status as running. Broadcast a dedicated relaunch event so consumers
  // can rebind to the new pid without re-subscribing.
  if (status === 'relaunched') {
    const oldPid = payload.oldPid ?? payload.pid ?? 0;
    const newPid = payload.newPid ?? payload.pid ?? 0;
    const at = payload.at ?? new Date().toISOString();
    // Mirror the running-branch stale detection: a relaunch whose sidecar meta
    // declares a runId that doesn't match the slot's current run is stale,
    // regardless of whether the new pid is up. Without this, a relaunch event
    // for a prior run's resource races ahead of the normal running push and
    // locks the cache into 'running' — masking the mismatch until the next
    // status push (which may never come for a dead run).
    let effectiveStatus: ResourceStatus = 'running';
    if (newPid > 0) {
      const prev = getActiveResource(slotId, resourceId);
      const meta = payload.meta ?? prev?.meta;
      setActiveResource(slotId, resourceId, {
        pid: newPid,
        startedAt: at,
        runId: payload.meta?.runId ?? prev?.runId ?? null,
        cdpPort: prev?.cdpPort,
        ...(meta ? { meta } : {}),
      });
      if (payload.meta?.runId) {
        const slotRunId = currentRunIdForSlot(slotId);
        if (slotRunId !== null && payload.meta.runId !== slotRunId) {
          effectiveStatus = 'stale';
        }
      }
    }
    if (!statusCache.has(slotId)) statusCache.set(slotId, new Map());
    const slotCache = statusCache.get(slotId)!;
    const prevStatus = slotCache.get(resourceId);
    slotCache.set(resourceId, effectiveStatus);
    noteResourceStatus(slotId, resourceId, effectiveStatus);
    console.log(
      `[resource-manager] relaunched: ${slotId}/${resourceId} oldPid=${oldPid} newPid=${newPid} status=${effectiveStatus}`,
    );
    const relaunchPayload: ResourceRelaunchedPayload = { slotId, resourceId, oldPid, newPid, at };
    emitRelaunched(relaunchPayload);
    if (broadcastFn) {
      broadcastFn(Events.RESOURCE_RELAUNCHED, relaunchPayload);
    }
    // Broadcast the rollup update so the UI's status pills reflect stale
    // detection on relaunch. Without this, RESOURCE_RELAUNCHED flips the pid
    // but consumers that rely on RESOURCE_STATUS_UPDATED (slot rollup, badge)
    // keep showing the old status.
    if (prevStatus !== effectiveStatus) {
      broadcastSlotResources(slotId, [{ id: resourceId, status: effectiveStatus }]);
    }
    return;
  }

  const validStatus = (['running', 'stopped', 'unknown', 'error'] as ResourceStatus[]).includes(
    status as ResourceStatus,
  )
    ? (status as ResourceStatus)
    : 'unknown';

  let effectiveStatus: ResourceStatus = validStatus;

  if (validStatus === 'running' && typeof payload.pid === 'number' && payload.pid > 0) {
    const prev = getActiveResource(slotId, resourceId);
    const metaForPointer = payload.meta ?? prev?.meta;
    setActiveResource(slotId, resourceId, {
      pid: payload.pid,
      startedAt: payload.at ?? new Date().toISOString(),
      runId: payload.meta?.runId ?? prev?.runId ?? null,
      cdpPort: prev?.cdpPort,
      ...(metaForPointer ? { meta: metaForPointer } : {}),
    });
    // Stale detection: sidecar declares a runId that is not the slot's current
    // run. We only flag stale on an actual runId mismatch — a null
    // currentRunId is the normal keep-warm state (resetSlot(slotId, true)
    // clears currentRunId but deliberately leaves resources alive for the
    // next dispatch), so treating it as stale would tear down every warm
    // slot's resources on the next running event.
    if (payload.meta?.runId) {
      const slotRunId = currentRunIdForSlot(slotId);
      if (slotRunId !== null && payload.meta.runId !== slotRunId) {
        effectiveStatus = 'stale';
      }
    }
  } else if (validStatus === 'stopped') {
    deleteActiveResource(slotId, resourceId);
  }

  if (!statusCache.has(slotId)) {
    statusCache.set(slotId, new Map());
  }
  const slotCache = statusCache.get(slotId)!;
  const prev = slotCache.get(resourceId);

  const streamChanged = resetStreamStateIfInactiveLifecycle(slotId, resourceId, effectiveStatus);
  if (prev === effectiveStatus && !streamChanged) return; // no change

  slotCache.set(resourceId, effectiveStatus);
  noteResourceStatus(slotId, resourceId, effectiveStatus);
  console.log(
    `[resource-manager] node push: ${slotId}/${resourceId} ${prev ?? 'unknown'} → ${effectiveStatus}`,
  );

  const resources = Array.from(slotCache.entries()).map(([id, s]) => ({ id, status: s }));
  broadcastSlotResources(slotId, resources);
}

/**
 * Send resource watch instructions to an agent for all slots on its machine.
 * Called when an agent connects.
 */
export async function sendWatchInstructions(machine: string): Promise<void> {
  if (!resourceWatchAutoStartEnabled) return;

  const node = getNode(machine);
  if (!node) return;

  try {
    const fleet = await loadFleetStatus();
    const machineSlots = fleet.slots.filter((s) => s.machine === machine && s.enabled);

    let totalWatches = 0;
    for (const slot of machineSlots) {
      try {
        const { withSlotSources } = await loadSourcesRuntime();
        await withSlotSources(slot.slot, async () => {
          const { pool, slot: slotCfg } = await resolveSlot(slot.slot);
          const projectName = slotCfg.project ?? pool.project;
          const projectVars = await loadProjectVars(projectName);
          const projectJson = projectVars.projectJson;
          const slotVars = await loadSlotVars(slot.slot);

          const watchInstructions: Array<{
            id: string;
            watch: {
              type: string;
              path?: string;
              port?: number;
              cmd?: string;
              cwd?: string;
              provider?: ResourceWatchProvider;
              target?: string;
              intervalMs?: number;
            };
          }> = [];

          for (const [id, def] of Object.entries(projectJson.resources ?? {})) {
            if (!isSlotResourceConfigured(slotCfg.resources, id)) continue;
            if (!def.watch) continue;

            const expandedWatch: {
              type: string;
              path?: string;
              port?: number;
              cmd?: string;
              cwd?: string;
              provider?: ResourceWatchProvider;
              target?: string;
              intervalMs?: number;
            } = { type: def.watch.type };

            if (def.watch.path) {
              const expanded = expandTemplate(def.watch.path, slotVars, projectVars);
              if (hasUnresolvedPlaceholders(expanded)) continue;
              // Make path absolute relative to repo
              expandedWatch.path = expanded.startsWith('/')
                ? expanded
                : `${slotVars.remoteRepo}/${expanded}`;
            }

            if (def.watch.port) {
              const expanded = expandTemplate(def.watch.port, slotVars, projectVars);
              if (hasUnresolvedPlaceholders(expanded)) continue;
              const port = parseInt(expanded, 10);
              if (isNaN(port)) continue;
              expandedWatch.port = port;
            }

            if (def.watch.cmd) {
              const expanded = expandTemplate(def.watch.cmd, slotVars, projectVars);
              if (hasUnresolvedPlaceholders(expanded)) continue;
              expandedWatch.cmd = expanded;
              expandedWatch.cwd = slotVars.remoteRepo;
            }

            const watchDefinition = {
              type: def.type as ResourceDefinition['type'],
              platform: def.platform,
              watch: {
                type: def.watch.type as ResourceWatchType,
                provider: def.watch.provider,
              },
            };
            if (isEmptyIosSimulatorProbe(watchDefinition, expandedWatch.cmd ?? '')) continue;

            const sharedProvider = inferSharedProcessPollProvider(
              watchDefinition,
              expandedWatch.cmd ?? '',
              String(slotVars.resourceVars.simulator ?? ''),
            );
            if (sharedProvider) {
              const targetTemplate =
                def.watch.target ??
                (sharedProvider === 'ios-simulator-inventory'
                  ? String(slotVars.resourceVars.simulator ?? '')
                  : '');
              const target = expandTemplate(targetTemplate, slotVars, projectVars).trim();
              if (target && !hasUnresolvedPlaceholders(target)) {
                expandedWatch.provider = sharedProvider;
                expandedWatch.target = target;
                if (!def.watch.provider) {
                  const inferenceKey = `${projectName}:${id}`;
                  if (!loggedLegacySharedProviderInferences.has(inferenceKey)) {
                    loggedLegacySharedProviderInferences.add(inferenceKey);
                    console.log(
                      `[resource-manager] inferred shared ${sharedProvider} provider for legacy ${inferenceKey}; declare watch.provider + watch.target in project.json`,
                    );
                  }
                }
              } else if (def.watch.provider) {
                continue;
              }
            }

            if (def.watch.intervalMs) {
              expandedWatch.intervalMs = def.watch.intervalMs;
            }

            if (def.type === 'browser' && expandedWatch.path) {
              // Keep pid-file watch semantics so node events still carry pid,
              // sidecar meta, and relaunch coalescing. The command only repairs
              // stale/missing pid files from CDP before the pid-file watcher
              // re-reads the canonical file.
              expandedWatch.cmd = buildBrowserNodeWatchCommand(
                expandedWatch.path,
                slotVars.resourceVars.cdp_port,
              );
              expandedWatch.cwd = slotVars.remoteRepo;
              delete expandedWatch.port;
            }

            // The node runs watch commands itself, so resolve farm refs now. The
            // bundle is immutable: the watch keeps working after a later fast-
            // forward and moves to the new bundle with the next watch set.
            if (expandedWatch.cmd) {
              try {
                expandedWatch.cmd = withSourceEnvironment(
                  await resolveRemoteFarmCommand(slotVars, expandedWatch.cmd),
                );
              } catch (err) {
                // Leave this watch out rather than run the node's stale copy, and
                // keep the slot's other watches: the set is only re-sent on
                // reconnect or a toggle, so failing it whole would blind them all.
                console.log(
                  `[resource-manager] watch ${id} on ${slot.slot} not started: ${(err as Error).message}`,
                );
                continue;
              }
            }
            watchInstructions.push({ id, watch: expandedWatch });
          }

          // The node treats this as the complete watch set for the slot, so send
          // an empty set too. Omitting the request would leave removed watches alive.
          await sendNodeRequest(
            node,
            'resource.watch.start',
            {
              slotId: slot.slot,
              resources: watchInstructions,
            },
            { requireSameConnection: true },
          );
          totalWatches += watchInstructions.length;
        });
      } catch (err) {
        console.log(
          `[resource-manager] failed to send watch for ${slot.slot}: ${(err as Error).message}`,
        );
      }
    }

    if (totalWatches > 0) {
      console.log(`[resource-manager] sent ${totalWatches} watch instructions to node ${machine}`);
    }
  } catch (err) {
    console.error(
      `[resource-manager] sendWatchInstructions error for ${machine}: ${(err as Error).message}`,
    );
  }
}

export async function setResourceWatchesEnabled(
  enabled: boolean,
): Promise<ResourceWatchSetEnabledResult> {
  resourceWatchAutoStartEnabled = enabled;
  resourceWatchStateUpdatedAt = new Date().toISOString();
  persistResourceWatchState(enabled, resourceWatchStateUpdatedAt);

  const fleet = await loadFleetStatus();
  const connectedMachines = new Set(getAllNodes().map((node) => node.machine));
  const affectedMachines = Array.from(
    new Set(
      fleet.slots
        .filter((slot) => slot.enabled && connectedMachines.has(slot.machine))
        .map((slot) => slot.machine),
    ),
  ).sort();
  const affectedSlots = fleet.slots
    .filter((slot) => slot.enabled && affectedMachines.includes(slot.machine))
    .map((slot) => slot.slot)
    .sort();

  if (enabled) {
    for (const machine of affectedMachines) {
      await sendWatchInstructions(machine);
    }
    return { ok: true, enabled, affectedMachines, affectedSlots };
  }

  for (const slot of fleet.slots) {
    if (!slot.enabled || !affectedMachines.includes(slot.machine)) continue;
    const node = getNode(slot.machine);
    if (!node) continue;
    await sendNodeRequest(
      node,
      'resource.watch.stop',
      { slotId: slot.slot },
      { requireSameConnection: true },
    );
  }

  for (const machine of affectedMachines) {
    await clearMachineResourceStatus(machine);
  }
  return { ok: true, enabled, affectedMachines, affectedSlots };
}

/**
 * Mark all resources for a machine as 'unknown' when its agent disconnects.
 */
export async function clearMachineResourceStatus(machine: string): Promise<void> {
  try {
    const fleet = await loadFleetStatus();
    const machineSlots = fleet.slots.filter((s) => s.machine === machine);

    for (const slot of machineSlots) {
      const slotCache = statusCache.get(slot.slot);
      if (!slotCache) continue;

      let changed = false;
      for (const [resourceId, status] of slotCache) {
        if (status !== 'unknown') {
          slotCache.set(resourceId, 'unknown');
          noteResourceStatus(slot.slot, resourceId, 'unknown');
          changed = true;
        }
      }

      for (const resourceId of slotCache.keys()) {
        changed =
          resetStreamStateIfInactiveLifecycle(
            slot.slot,
            resourceId,
            slotCache.get(resourceId) ?? 'unknown',
          ) || changed;
      }

      if (changed) {
        const resources = Array.from(slotCache.entries()).map(([id, s]) => ({ id, status: s }));
        broadcastSlotResources(slot.slot, resources);
      }
    }

    console.log(`[resource-manager] cleared resource status for machine ${machine}`);
  } catch (err) {
    console.error(`[resource-manager] clearMachineResourceStatus error: ${(err as Error).message}`);
  }
}

/**
 * The device identity a control hook was expanded with: the lease's own
 * parameters first, then the slot's configured resources — the same precedence
 * `expandTemplate` gives `extraVars`, so the state we read back belongs to the
 * device the hook actually touched.
 */
export function deviceIdentityForControl(
  resourceVars: Record<string, string> | undefined,
  extraVars: Record<string, string> | undefined,
): { simulator?: string; udid?: string; adb_serial?: string } {
  const pick = (key: 'simulator' | 'udid' | 'adb_serial') =>
    extraVars?.[key] ?? resourceVars?.[key];
  const identity: { simulator?: string; udid?: string; adb_serial?: string } = {};
  for (const key of ['simulator', 'udid', 'adb_serial'] as const) {
    const value = pick(key);
    if (value) identity[key] = value;
  }
  return identity;
}

/**
 * What a boot or shutdown hook that exited non-zero really did.
 *
 * This used to be a regex over the tool's stderr: a message matching
 * `Unable to (shutdown|boot) device in current state` was reported as success.
 * That is the tool's prose, it changes between releases, and a device caught
 * mid-transition took the same path — after which the provider's health check
 * was the only thing between it and an acquire over a device that never booted.
 *
 * Now the device itself is asked. Success is reported ONLY when the tool says
 * the device reached the state the action wanted. No verdict — an unsupported
 * platform, no identity to ask about, a tool that did not answer — keeps the
 * failure, because a boot we cannot confirm is not a boot.
 */
export async function reconcileFailedDeviceControl(input: {
  slotId: string;
  cwd: string;
  platform: string | undefined;
  action: ResourceControlAction;
  identity: { simulator?: string; udid?: string; adb_serial?: string };
  failure: string;
  /** Injectable so the rule is testable without a machine. */
  exec?: ResourceCommandExec;
}): Promise<{ ok: boolean; detail?: string }> {
  // A relaunch is asked the same question as a boot: it ends with the device up,
  // and the old regex covered it because the shutdown half is what printed the
  // matching message.
  const wanted = input.action === 'shutdown' ? 'shutdown' : 'boot';
  const verdict = await deviceControlVerdict({
    slotId: input.slotId,
    cwd: input.cwd,
    platform: input.platform,
    action: wanted,
    identity: input.identity,
    ...(input.exec ? { exec: input.exec } : {}),
  });
  if (!verdict) return { ok: false, detail: input.failure };
  if (!verdict.ok) return { ok: false, detail: `${input.failure} (${verdict.detail})` };
  return {
    ok: true,
    detail: `${wanted === 'shutdown' ? 'already stopped' : 'already running'}: ${verdict.detail}`,
  };
}

export function resourceControlTimeoutMs(
  resourceType: string,
  action: ResourceControlAction,
  bootTimeoutMs = 0,
): number {
  if (action === 'boot' && Number.isFinite(bootTimeoutMs) && bootTimeoutMs > 0)
    return Math.max(resourceType === 'device' ? 120_000 : 30_000, bootTimeoutMs);
  return resourceType === 'device' && action === 'boot' ? 120_000 : 30_000;
}

interface ResourceControlResult {
  ok: boolean;
  detail?: string;
  providerProcesses?: RuntimeCapabilityLease['providerProcesses'];
}

type ResourceControlOptions = { bootTimeoutMs?: number; capabilityDispatch?: boolean };

/** Execute a control hook and immediately re-poll the slot's resources. */
export async function executeResourceControl(
  slotId: string,
  resourceId: string,
  action: ResourceControlAction,
  /**
   * Template variables that take precedence over the slot's resource fields.
   * The runtime capability layer passes the acquiring lease's device identity
   * here (ADR-054 item 3), so `{{simulator}}`/`{{avd}}`/`{{adb_serial}}` resolve
   * to the leased device before falling back to the slot's configured one.
   */
  extraVars?: Record<string, string>,
  ownerRunId?: string,
  options?: ResourceControlOptions,
): Promise<ResourceControlResult> {
  const { withSlotSources } = await loadSourcesRuntime();
  return withSlotSources(slotId, () =>
    executeResourceControlWithSources(slotId, resourceId, action, extraVars, ownerRunId, options),
  );
}

async function executeResourceControlWithSources(
  slotId: string,
  resourceId: string,
  action: ResourceControlAction,
  extraVars?: Record<string, string>,
  ownerRunId?: string,
  options?: ResourceControlOptions,
): Promise<ResourceControlResult> {
  const { pool, slot } = await resolveSlot(slotId);
  if (!isSlotResourceConfigured(slot.resources, resourceId)) {
    return { ok: false, detail: `Resource '${resourceId}' is not configured for slot '${slotId}'` };
  }
  const projectName = slot.project ?? pool.project;
  const projectVars = await loadProjectVars(projectName);
  const projectJson = projectVars.projectJson;
  const slotVars = await loadSlotVars(slotId);

  const resourceDef = projectJson.resources?.[resourceId];
  if (!resourceDef) {
    return { ok: false, detail: `Resource '${resourceId}' not found in project config` };
  }

  const hookCmd = resourceDef.hooks?.[action];
  if (!hookCmd) {
    return { ok: false, detail: `No '${action}' hook defined for resource '${resourceId}'` };
  }

  const expanded = expandTemplate(hookCmd, slotVars, projectVars, extraVars);
  const refused = await sharedRefusal(slotId, slotVars, projectVars, hookCmd, extraVars, options);
  if (refused) return { ok: false, detail: refused }; // ADR-080 B3.4: `$shared` needs its window
  const timeoutMs = resourceControlTimeoutMs(
    resourceDef.type,
    action,
    options?.bootTimeoutMs ??
      (resourceDef.type === 'dev-server' && action === 'boot'
        ? runtimeBootTimeoutMs(projectJson)
        : undefined),
  );

  if (hasUnresolvedPlaceholders(expanded)) {
    const unresolved = findUnresolvedPlaceholders(expanded);
    return { ok: true, detail: `skipped (${unresolved.join(', ')} not configured)` };
  }

  const watchPath =
    action === 'boot' && resourceDef.watch?.type === 'pid-file' && resourceDef.watch.path
      ? expandTemplate(resourceDef.watch.path, slotVars, projectVars)
      : undefined;
  const pidPath =
    watchPath && !hasUnresolvedPlaceholders(watchPath)
      ? watchPath.startsWith('/')
        ? watchPath
        : `${slotVars.remoteRepo}/${watchPath}`
      : undefined;
  const pidBeforeBoot =
    pidPath && (await slotFileExists(slotVars, pidPath))
      ? Number((await slotReadFile(slotVars, pidPath)).trim())
      : undefined;
  // An empty or truncated PID file has no prior identity; shutdown verification stays strict.
  const processBeforeBoot =
    pidBeforeBoot !== undefined && Number.isSafeInteger(pidBeforeBoot) && pidBeforeBoot > 0
      ? await probeResourceProcess(slotVars, pidBeforeBoot)
      : undefined;

  // A stopped primary service can leave its helpers alive. Always run its
  // shutdown hook for browsers and dev servers, including their helper processes.
  if (action === 'shutdown' && resourceDef.hooks?.health) {
    const health = await executeResourceHealth(slotId, resourceId, extraVars);
    if (!health.ok && resourceDef.type !== 'dev-server' && resourceDef.type !== 'browser') {
      return { ok: true, detail: 'already stopped' };
    }
  }

  const { isLocal, machine } = await getSlotLocality(slotId);
  let result: ResourceControlResult;

  if (!isLocal) {
    const node = getNode(machine);
    if (!node) {
      return { ok: false, detail: `No node connected for ${machine}` };
    }
    try {
      const command = withProjectMachineEnv(expanded, slotVars, projectJson, projectVars);
      const cmd = await resolveRemoteFarmCommand(slotVars, command, controlWaitOpts(timeoutMs));
      const execResult = (await sendNodeRequest(
        node,
        'exec',
        { cmd, cwd: slotVars.repo, timeout: timeoutMs },
        { timeout: timeoutMs + 10_000, requireSameConnection: true },
      )) as { stdout: string; stderr: string; exitCode: number };
      if (execResult.exitCode === 0) {
        result = { ok: true, detail: execResult.stdout?.trim() || undefined };
      } else {
        result = await reconcileFailedDeviceControl({
          slotId,
          cwd: slotVars.repo,
          platform: resourceDef.platform,
          action,
          identity: deviceIdentityForControl(slotVars.resourceVars, extraVars),
          failure: execResult.stderr?.trim() || `exit ${execResult.exitCode}`,
        });
      }
    } catch (err) {
      result = { ok: false, detail: (err as Error).message };
    }
  } else {
    const command = withProjectMachineEnv(expanded, slotVars, projectJson, projectVars);
    const execResult = await execLocal(command, { cwd: slotVars.repo, timeout: timeoutMs });
    if (execResult.exitCode === 0) {
      result = { ok: true, detail: execResult.stdout.trim() || undefined };
    } else {
      result = await reconcileFailedDeviceControl({
        slotId,
        cwd: slotVars.repo,
        platform: resourceDef.platform,
        action,
        identity: deviceIdentityForControl(slotVars.resourceVars, extraVars),
        failure: execResult.stderr || `exit ${execResult.exitCode}`,
      });
    }
  }

  // Say what was run, before any of the bookkeeping below. This is the one
  // place a slot resource's boot/shutdown/relaunch hook actually executes, so
  // it is the only honest place to record that it happened — including when a
  // capability acquire is what reached it.
  reportSlotResourceLifecycle({
    slotId,
    resourceId,
    action,
    ok: result.ok,
    ...(result.detail ? { detail: result.detail } : {}),
  });

  // After a successful boot, write a sidecar `<pidPath>.meta` next to the
  // watched pidfile so downstream readers (resource-watch.ts, ResourceRollup,
  // stale-orphan detection) can identify which run owns the process. Without
  // this, every launched resource arrives at the gateway without meta, so
  // currentRunIdForSlot-based stale detection never triggers and a previous
  // run's leaked process keeps reporting `running` against the new run.
  if (result.ok && pidPath) {
    // sendWatchInstructions (:563) resolves relative watch.path against
    // slotVars.remoteRepo before handing it to the node watcher. Mirror that
    // resolution here so `<pidPath>.meta` lands next to the ACTUAL watched
    // pidfile. Without this, relative paths like `{{runtime_dir}}/browser.pid`
    // cause the gateway to write the sidecar under the gateway/node CWD while
    // the node reads `<remoteRepo>/<runtime_dir>/browser.pid.meta` — meta
    // never reaches readSidecarMeta and the stale/rollup path stays dark.
    const runId = ownerRunId ?? currentRunIdForSlot(slotId);
    // Skip the sidecar entirely when the slot has no active run (keep-warm
    // boot, detached reconcile). node-side readSidecarMeta rejects any
    // sidecar whose runId is empty, so writing `runId: ''` would just leave
    // a stale file from a prior boot masquerading as current. Without a
    // run, there is nothing for stale-orphan detection to mismatch against
    // anyway — the sidecar is re-emitted on the next boot that has a run.
    if (runId) {
      const process = (await slotFileExists(slotVars, pidPath))
        ? await probeResourceProcess(
            slotVars,
            Number((await slotReadFile(slotVars, pidPath)).trim()),
          )
        : undefined;
      // An idempotent boot must not claim an operator's existing server.
      // Existing proven sidecars remain intact; warm reuse transfers lease identity.
      if (
        process &&
        (process.pid !== processBeforeBoot?.pid ||
          process.identity !== processBeforeBoot?.identity ||
          process.group !== processBeforeBoot?.group)
      ) {
        const meta: ResourceSidecarMeta = {
          runId,
          slotId,
          startedAt: new Date().toISOString(),
          process,
        };
        const metaPath = `${pidPath}.meta`;
        result.providerProcesses = [{ ...process, resourceId }];
        try {
          await writeSidecarMeta(slotId, metaPath, meta);
        } catch (error) {
          // Boot succeeded physically. Return its identity with the failed outcome
          // so lease rollback can stop that exact process despite the missing sidecar.
          result = {
            ok: false,
            detail: `Provider started but ownership metadata failed: ${error instanceof Error ? error.message : String(error)}`,
            providerProcesses: [{ ...process, resourceId }],
          };
        }
      }
    }
  }

  // Immediate re-poll after control action
  pollSlotResources(slotId).catch((err) => {
    console.warn(
      `[resource-manager] immediate resource poll failed for ${slotId}: ${(err as Error).message}`,
    );
  });

  return result;
}

async function writeSidecarMeta(
  slotId: string,
  metaPath: string,
  meta: ResourceSidecarMeta,
): Promise<void> {
  const content = JSON.stringify(meta);
  const { isLocal, machine } = await getSlotLocality(slotId);
  if (isLocal) {
    await mkdir(path.dirname(metaPath), { recursive: true });
    await writeFile(metaPath, content, 'utf-8');
    return;
  }
  const node = getNode(machine);
  if (!node) {
    // Node not connected — skip silently. resource-watch on the remote host
    // simply won't see a sidecar; stale detection degrades to "coherent"
    // rather than failing closed on an offline node.
    return;
  }
  // Ensure the pidfile's parent dir exists before the sidecar write, matching
  // the local branch's recursive mkdir. Remote pidfile paths typically live
  // under a preflight-created runtime dir, but for first-boot edge cases or
  // projects that nest the pidfile deeper, skipping mkdir would ENOENT the
  // fs.write and drop the sidecar.
  const metaDir = path.dirname(metaPath);
  await sendNodeRequest(
    node,
    'fs.mkdir',
    { root: metaDir, relPath: '.' },
    { requireSameConnection: true },
  );
  await sendNodeRequest(
    node,
    'fs.write',
    {
      root: metaDir,
      relPath: path.basename(metaPath),
      content,
    },
    { requireSameConnection: true },
  );
}
