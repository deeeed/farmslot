// ADR-080 Part A: Live gateway workbench projection service (`workbench.list`, `workbench.get`).
import {
  type CopilotRuntimeSession,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSummary,
  normalizeWorkbenchAttentionResolve,
  normalizeWorkbenchGetParams,
  normalizeWorkbenchListParams,
  type Principal,
  type PRMonitor,
  type Run,
  type SlotStatus,
  type TmuxWorkerSummary,
  type WorkbenchAttentionResolveResult,
  type WorkbenchGetResult,
  type WorkbenchListResult,
  type WorkbenchRecord,
  workbenchRowKey,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { isNodeTransportUnavailableError } from '../fleet/node-rpc.js';
import { loadFleetStatus } from '../fleet/state.js';
import { copilotStatus } from '../methods/copilot-runtime.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { tmuxWorkerObservedList } from '../methods/tmux-workers.js';
import {
  onSessionLinksSaved,
  sessionLinks,
  sessionLinksRevision,
} from '../native-control/session-links.js';
import { readNativeSessionTask, type SessionTaskRead } from '../native-control/session-task.js';
import { type TmuxInventory, withTmuxLiveness } from '../native-control/session-tmux-links.js';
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

import {
  answerAttention,
  type AttentionPorts,
  type LiveAttention,
  readNativeAttention,
  runAttentionDetail,
} from './attention.js';
import { buildWorkbenchDetail } from './detail.js';
import { buildWorkbenchProjection } from './projection.js';
import { queryWorkbenchProjection } from './query.js';
import type {
  WorkbenchPrincipalScope,
  WorkbenchProjectedItem,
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

async function readTmuxInventorySafe(): Promise<TmuxInventory> {
  if (sourcesOverride?.tmuxWorkers) {
    const workers = await sourcesOverride.tmuxWorkers();
    return { workers, nodes: new Map(workers.map(({ ref }) => [ref.nodeId, { hidden: false }])) };
  }
  try {
    const observed = await tmuxWorkerObservedList({ includeDisconnected: false });
    const current = observed.nodes.filter((node) => node.ok);
    return {
      workers: current.flatMap((node) => node.workers),
      nodes: new Map(
        current.map((node) => [node.nodeId, { hidden: (node.hiddenWorkers ?? 0) > 0 }]),
      ),
    };
  } catch {
    // Disconnected or unobserved worker nodes contribute no terminal rows and no link liveness.
    return { workers: [], nodes: new Map() };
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
  const [liveNativeSessions, copilotSession, tmux, capabilitySnapshot, slots] = await Promise.all([
    readLiveNativeSessions(principal),
    readCopilotSessionSafe(),
    readTmuxInventorySafe(),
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
    tmux,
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

/** Live parts of one chat: its task files and its open request. Each is optional on its own. */
async function readLiveChat(
  record: WorkbenchRecord,
  principal: Principal | undefined,
): Promise<{ task?: SessionTaskRead; live?: LiveAttention }> {
  if (record.ref.entity !== 'native' || record.foreignRedacted) return {};
  const { executionNodeId, sessionId } = record.ref;
  const links = sessionLinks().store.get({ executionNodeId, sessionId });
  // An offline or older node answers neither; the row's cached values stay, without an action.
  const unavailable = (error: unknown): undefined => {
    if (error instanceof GatewayMethodError || isNodeTransportUnavailableError(error)) return;
    throw error;
  };
  const [task, live] = await Promise.all([
    links?.task ? readNativeSessionTask(links).catch(unavailable) : undefined,
    principal && record.attention.direct
      ? readNativeAttention(record.ref, principal).catch(unavailable)
      : undefined,
  ]);
  return { ...(task ? { task } : {}), ...(live ? { live } : {}) };
}

async function buildLiveDetail(
  item: WorkbenchProjectedItem,
  snapshot: WorkbenchProjectionSnapshot,
  inputs: WorkbenchProjectionInputs,
  principal: Principal | undefined,
  runs: readonly Run[],
): Promise<WorkbenchGetResult> {
  const { task, live } = await readLiveChat(item.record, principal);
  const run = ({ ref }: WorkbenchRecord) =>
    ref.entity === 'run' ? runs.find((candidate) => candidate.id === ref.runId) : undefined;
  const sessionOf = (nodeId: string, sessionId: string) =>
    inputs.liveNativeSessions.find(
      (session) => session.executionNodeId === nodeId && session.id === sessionId,
    );
  const result = buildWorkbenchDetail(item, snapshot, {
    runById: (id) => runs.find((candidate) => candidate.id === id),
    linkRecordBySession: (nodeId, sessionId) =>
      sessionLinks().store.get({ executionNodeId: nodeId, sessionId }),
    liveSessionByKey: sessionOf,
    slotRootPath: (slotId) => inputs.slots.find((s) => s.slot === slotId)?.repo,
    tmuxLiveness: (links) => withTmuxLiveness(links, inputs.tmux),
    ...(task ? { chatTask: task } : {}),
  });
  const { direct: rowAttention, ...attention } = result.record.attention;
  const direct = live ? live.attention : rowAttention;
  const detail = live
    ? live.detail
    : runAttentionDetail(direct, run(result.record), inputs.capabilitySnapshot);
  return {
    record: { ...result.record, attention: { ...attention, ...(direct ? { direct } : {}) } },
    detail: { ...result.detail, ...(detail ? { attention: detail } : {}) },
  };
}

export async function workbenchGet(
  rawParams: unknown,
  principal: Principal | undefined,
): Promise<WorkbenchGetResult> {
  const parsed = normalizeWorkbenchGetParams(rawParams);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const { key, ref } = parsed.value;
  const { snapshot, inputs } = await collectProjection(principal);

  const item = snapshot.byKey.get(key);
  if (item) return buildLiveDetail(item, snapshot, inputs, principal, inputs.runs);
  if (ref.entity === 'run') {
    const archivedRun = sourcesOverride?.archivedRun
      ? sourcesOverride.archivedRun(ref.runId)
      : await getRunWithArchived(ref.runId);
    if (archivedRun) {
      const runs = [...inputs.runs, archivedRun];
      const augmented = buildWorkbenchProjection({ ...inputs, runs });
      const archivedItem = augmented.byKey.get(key);
      if (archivedItem) return buildLiveDetail(archivedItem, augmented, inputs, principal, runs);
    }
  }
  throw new GatewayMethodError('NOT_FOUND', `Workbench entity not found: ${key}`);
}

/** Answers what a row is waiting for, after reading that row again as this caller. */
export async function workbenchAttentionResolve(
  rawParams: unknown,
  principal: Principal,
  ports: AttentionPorts,
): Promise<WorkbenchAttentionResolveResult> {
  const parsed = normalizeWorkbenchAttentionResolve(rawParams);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const { key } = parsed.value;
  const { snapshot, inputs } = await collectProjection(principal);
  const record = snapshot.byKey.get(key)?.record;
  if (!record || record.foreignRedacted)
    throw new GatewayMethodError('NOT_FOUND', `Workbench entity not found: ${key}`);
  const { ref } = record;
  const attention =
    ref.entity === 'native'
      ? (await readNativeAttention(ref, principal)).attention
      : record.attention.direct;
  const run = ref.entity === 'run' ? inputs.runs.find(({ id }) => id === ref.runId) : undefined;
  return answerAttention(
    parsed.value,
    { action: attention?.action, run, snapshot: inputs.capabilitySnapshot },
    ports,
  );
}
