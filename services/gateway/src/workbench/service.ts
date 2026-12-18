// ADR-080 Part A: Live gateway workbench projection service (`workbench.list`, `workbench.get`).
import {
  type CopilotRuntimeSession,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSummary,
  normalizeWorkbenchGetParams,
  normalizeWorkbenchListParams,
  type Principal,
  type PRMonitor,
  type Run,
  type SlotStatus,
  type TmuxWorkerSummary,
  type WorkbenchGetResult,
  type WorkbenchListResult,
  workbenchRowKey,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus } from '../fleet/state.js';
import { copilotStatus } from '../methods/copilot-runtime.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { tmuxWorkerObservedList } from '../methods/tmux-workers.js';
import {
  onSessionLinksSaved,
  sessionLinks,
  sessionLinksRevision,
} from '../native-control/session-links.js';
import { getActivePRMonitoringService } from '../pr-monitoring/service.js';
import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
import { resourceRevisions } from '../resources/revisions.js';
import { listNativeExecutions } from '../runners/native/node.js';
import { getAllRuns, getRunWithArchived } from '../runs/store.js';
import type { RuntimeCapabilityStoreSnapshot } from '../runtime-capabilities/store.js';
import { localNativeOwner } from '../security/native-owner.js';
import { isStandaloneAdmin, standaloneOwners } from '../security/native-standalone.js';
import { loadedWorkGraphRuntime } from '../work-graph/runtime-registry.js';
import { listWorkGraphs } from '../work-graph/store.js';

import { buildWorkbenchDetail, type WorkbenchDetailLookup } from './detail.js';
import { buildWorkbenchProjection } from './projection.js';
import { queryWorkbenchProjection } from './query.js';
import type {
  WorkbenchPrincipalScope,
  WorkbenchProjectionInputs,
  WorkbenchProjectionSnapshot,
} from './types.js';

export interface WorkbenchLiveSourcesOverride {
  runs?: () => readonly Run[];
  archivedRun?: (runId: string) => Run | undefined;
  liveNativeSessions?: (
    principal: Principal | undefined,
  ) => Promise<readonly NativeSessionSummary[]>;
  copilotSession?: () => Promise<CopilotRuntimeSession | null>;
  tmuxWorkers?: () => Promise<readonly TmuxWorkerSummary[]>;
  capabilitySnapshot?: () => Promise<RuntimeCapabilityStoreSnapshot>;
  prMonitors?: (principal: Principal | undefined) => readonly PRMonitor[];
  slots?: () => Promise<readonly SlotStatus[]>;
  revision?: () => string;
}

let sourcesOverride: WorkbenchLiveSourcesOverride | undefined;

onAnyNativeSessionChange(() => {
  resourceRevisions.advance({ family: 'workbench', scope: 'list' });
});

onSessionLinksSaved((record) => {
  resourceRevisions.advance({ family: 'workbench', scope: 'list' });
  resourceRevisions.advance({
    family: 'workbench',
    rowKey: workbenchRowKey({
      entity: 'native',
      executionNodeId: record.executionNodeId,
      sessionId: record.sessionId,
    }),
  });
});

export function setWorkbenchLiveSourcesForTests(
  override: WorkbenchLiveSourcesOverride | undefined,
): void {
  sourcesOverride = override;
}

export function resolveWorkbenchPrincipalScope(
  principal: Principal | undefined,
): WorkbenchPrincipalScope {
  if (!principal) {
    return { callerAuthorized: true };
  }
  const owned = new Set<string>([principal.id]);
  if (isStandaloneAdmin(principal)) {
    for (const ownerId of standaloneOwners(principal).values()) {
      owned.add(ownerId);
    }
  }
  return {
    callerPrincipalId: principal.id,
    ownedPrincipalIds: owned,
    callerAuthorized: true,
  };
}

function defaultRevision(): string {
  const sample = resourceRevisions.sample([
    { family: 'runs', scope: 'farm' },
    { family: 'slots', scope: 'farm' },
    { family: 'workers', scope: 'farm' },
    { family: 'capabilities' },
    { family: 'capability-claims' },
    { family: 'copilot', ownerId: 'gateway-copilot' },
    { family: 'pr-automation', scope: 'farm' },
    { family: 'planning', collection: 'work-graphs' },
    { family: 'workbench', scope: 'list' },
  ]);
  return `${sample.epoch}:${sample.dependencies.map((d) => d.revision).join('.')}:${sessionLinksRevision()}`;
}

async function readCapabilitySnapshotSafe(): Promise<RuntimeCapabilityStoreSnapshot> {
  if (sourcesOverride?.capabilitySnapshot) return sourcesOverride.capabilitySnapshot();
  const { getRuntimeCapabilityRegistryIfRegistered } =
    await import('../runtime-capabilities/registry-handle.js');
  const registry = getRuntimeCapabilityRegistryIfRegistered();
  if (!registry) return { version: 1, leases: [], proofPlans: {}, events: [] };
  return registry.snapshot();
}

async function readCopilotSessionSafe(): Promise<CopilotRuntimeSession | null> {
  if (sourcesOverride?.copilotSession) return sourcesOverride.copilotSession();
  try {
    const status = await copilotStatus();
    return status.session ?? null;
  } catch {
    // Copilot runtime may be stopped or uninitialized; workbench omits the copilot row cleanly.
    return null;
  }
}

async function readTmuxWorkersSafe(): Promise<readonly TmuxWorkerSummary[]> {
  if (sourcesOverride?.tmuxWorkers) return sourcesOverride.tmuxWorkers();
  try {
    const observed = await tmuxWorkerObservedList({ includeDisconnected: false });
    return observed.nodes.flatMap((node) => node.workers);
  } catch {
    // Disconnected or unobserved worker nodes simply contribute zero terminal rows.
    return [];
  }
}

async function readLiveNativeSessions(
  principal: Principal | undefined,
): Promise<readonly NativeSessionSummary[]> {
  if (sourcesOverride?.liveNativeSessions) return sourcesOverride.liveNativeSessions(principal);
  if (principal) {
    if (!isStandaloneAdmin(principal) && !localNativeOwner()) return [];
    const listed = (await nativeSessionRoute(
      Methods.NATIVE_SESSION_LIST,
      {},
      principal,
    )) as NativeSessionListResult;
    return listed.sessions;
  }
  const local = localNativeOwner();
  if (!local) return [];
  const listed = await listNativeExecutions(local);
  return listed.sessions.filter((session) => !session.workerManaged);
}

async function readSlotsSafe(): Promise<readonly SlotStatus[]> {
  if (sourcesOverride?.slots) return sourcesOverride.slots();
  const fleet = await loadFleetStatus(false, false);
  return fleet.slots;
}

function readPrMonitorsSafe(principal: Principal | undefined): readonly PRMonitor[] {
  if (sourcesOverride?.prMonitors) return sourcesOverride.prMonitors(principal);
  const prService = getActivePRMonitoringService();
  if (!prService || !principal) return [];
  return prService.store.list(principal.id);
}

function buildWorkGraphIndex(): Map<string, { workGraphId: string; afkEnvelopeId?: string }> {
  const map = new Map<string, { workGraphId: string; afkEnvelopeId?: string }>();
  if (!loadedWorkGraphRuntime()) return map;
  const { graphs } = listWorkGraphs({});
  for (const snapshot of graphs) {
    const afkEnvelopeId =
      snapshot.graph.executionPolicy?.state === 'active' ? `afk:${snapshot.graph.id}` : undefined;
    for (const node of snapshot.nodes) {
      if (node.kind !== 'session' || !node.session || node.session.role !== 'lead') continue;
      const key = `${node.session.executionNodeId}/${node.session.nativeSessionId}`;
      map.set(key, {
        workGraphId: snapshot.graph.id,
        ...(afkEnvelopeId ? { afkEnvelopeId } : {}),
      });
    }
  }
  return map;
}

async function collectProjection(
  principal: Principal | undefined,
): Promise<{ snapshot: WorkbenchProjectionSnapshot; inputs: WorkbenchProjectionInputs }> {
  const scope = resolveWorkbenchPrincipalScope(principal);
  const [liveNativeSessions, copilotSession, tmuxWorkers, capabilitySnapshot, slots] =
    await Promise.all([
      readLiveNativeSessions(principal),
      readCopilotSessionSafe(),
      readTmuxWorkersSafe(),
      readCapabilitySnapshotSafe(),
      readSlotsSafe(),
    ]);
  const runs = sourcesOverride?.runs ? sourcesOverride.runs() : getAllRuns();
  const prMonitors = readPrMonitorsSafe(principal);
  const revision = sourcesOverride?.revision ? sourcesOverride.revision() : defaultRevision();

  const inputs: WorkbenchProjectionInputs = {
    revision,
    runs,
    sessionLinks: sessionLinks().store.all(),
    liveNativeSessions,
    copilotSession,
    tmuxWorkers,
    capabilitySnapshot,
    prMonitors,
    slots,
    workGraphBySessionKey: buildWorkGraphIndex(),
    scope,
  };
  return { snapshot: buildWorkbenchProjection(inputs), inputs };
}

export async function workbenchList(
  rawParams: unknown,
  principal: Principal | undefined,
): Promise<WorkbenchListResult> {
  const parsed = normalizeWorkbenchListParams(rawParams);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const { snapshot } = await collectProjection(principal);
  const result = queryWorkbenchProjection(snapshot, parsed.value);
  if ('invalidCursor' in result) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Invalid workbench pagination cursor');
  }
  return result;
}

export async function workbenchGet(
  rawParams: unknown,
  principal: Principal | undefined,
): Promise<WorkbenchGetResult> {
  const parsed = normalizeWorkbenchGetParams(rawParams);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const { key, ref } = parsed.value;
  const { snapshot, inputs } = await collectProjection(principal);

  let item = snapshot.byKey.get(key);
  let archivedRun: Run | undefined;
  if (!item && ref.entity === 'run') {
    archivedRun = sourcesOverride?.archivedRun
      ? sourcesOverride.archivedRun(ref.runId)
      : await getRunWithArchived(ref.runId);
    if (archivedRun) {
      const augmented = buildWorkbenchProjection({
        ...inputs,
        runs: [...inputs.runs, archivedRun],
      });
      item = augmented.byKey.get(key);
      if (item) {
        return buildWorkbenchDetail(item, augmented, {
          runById: (id) =>
            id === archivedRun!.id ? archivedRun : inputs.runs.find((r) => r.id === id),
          slotRootPath: (slotId) => inputs.slots.find((s) => s.slot === slotId)?.repo,
        });
      }
    }
  }
  if (!item) {
    throw new GatewayMethodError('NOT_FOUND', `Workbench entity not found: ${key}`);
  }

  const liveByKey = new Map(
    inputs.liveNativeSessions.map((session) => [
      `${session.executionNodeId}/${session.id}`,
      session,
    ]),
  );
  const lookup: WorkbenchDetailLookup = {
    runById: (id) => inputs.runs.find((r) => r.id === id),
    linkRecordBySession: (nodeId, sessionId) =>
      sessionLinks().store.get({ executionNodeId: nodeId, sessionId }),
    liveSessionByKey: (nodeId, sessionId) => liveByKey.get(`${nodeId}/${sessionId}`),
    slotRootPath: (slotId) => inputs.slots.find((s) => s.slot === slotId)?.repo,
  };
  return buildWorkbenchDetail(item, snapshot, lookup);
}
