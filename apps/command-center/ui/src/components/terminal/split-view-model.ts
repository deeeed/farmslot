import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  RunStatus,
  SlotStatus,
  TmuxWorkerRef,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
  TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import {
  hasUnsettledRunExecution,
  refreshTmuxWorkerWatchItem,
  tmuxWorkerWatchId,
  viewListField,
  viewToggleField,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { GlobalFilters } from '../../state.js';
import {
  defaultNativeSessionPinLabel,
  type PinnedNativeSessionPreference,
} from '../../utils/pinned-slots.js';

/** Stable pane ordering when multiple active runs share a slot. */
const ACTIVE_RUN_TERMINAL_PRIORITY: Partial<Record<RunStatus, number>> = {
  blocked: 7,
  'human-gating': 7,
  monitoring: 6,
  reviewing: 5,
  completing: 5,
  'ci-watching': 4,
  paused: 4,
  preparing: 3,
  dispatching: 3,
  'slot-finding': 2,
  'writing-task': 2,
  grading: 2,
  created: 1,
  failed: 1,
};

const ACTIVE_RUN_SLOT_LIMIT = 8;

export type LayoutMode = 'auto' | '1x1' | '2x1' | '2x2' | '3x2' | '4x2';

export function layoutCapacity(layout: LayoutMode): number {
  switch (layout) {
    case 'auto':
      return 8;
    case '1x1':
      return 1;
    case '2x1':
      return 2;
    case '2x2':
      return 4;
    case '3x2':
      return 6;
    case '4x2':
      return 8;
  }
}

export function ensureLayoutFitsPanes(layout: LayoutMode, requiredCount: number): LayoutMode {
  return requiredCount > layoutCapacity(layout) ? 'auto' : layout;
}

export function isSessionsRoute(route: string): boolean {
  return (
    route === 'terminal' ||
    route === 'sessions' ||
    route.startsWith('terminal/') ||
    route.startsWith('sessions/')
  );
}

export const STORAGE_KEY = 'farmslot:split-view:slots';
export const LAYOUT_KEY = 'farmslot:split-view:layout';
export const WORKER_WATCHLIST_KEY = 'farmslot:terminal-watchlist:v1';
export const WORKER_PANES_KEY = 'farmslot:split-view:worker-panes';
export const NATIVE_PANES_KEY = 'farmslot:split-view:native-panes';
export const RUN_PANES_KEY = 'farmslot:split-view:run-panes';
export const WORKER_FILTER_KEY = 'farmslot:terminal-worker-filter';
export const SESSION_TRANSPORT_FILTER_KEY = 'farmslot:sessions-transport-filter';
export const SHOW_CLOSED_NATIVE_FIELD = viewToggleField('panels', 'sessions-show-closed', false);
export const NATIVE_PANES_FIELD = viewListField('nativePanes');

export interface NativeSessionPaneRef {
  sessionId: string;
  executionNodeId: string;
  label?: string;
  copilot?: boolean;
}

export type TerminalPane =
  | { type: 'native'; ref: NativeSessionPaneRef }
  | { type: 'worker'; ref: TmuxWorkerRef }
  | { type: 'run'; runId: string }
  | { type: 'slot'; slotId: string; index: number };
export type WorkerPaneFilter = 'adhoc' | 'all' | 'farmslot';
export type SessionTransportFilter = 'all' | 'native' | 'tmux';

interface WorkerTerminalInventory {
  ready: boolean;
  status: ResourceQueryState['status'];
  targetPresent: boolean;
  mountedOnCurrentConnection: boolean;
}

export function shouldRenderWorkerTerminal(inventory: WorkerTerminalInventory): boolean {
  return (
    inventory.targetPresent &&
    (inventory.ready || (inventory.status === 'stale' && inventory.mountedOnCurrentConnection))
  );
}

export function selectWorkspaceRuns(
  runs: readonly RunListRow[],
  filters: GlobalFilters,
): RunListRow[] {
  return runs
    .filter(
      (run) =>
        run.reviewWorkspace &&
        !run.reviewWorkspace.cleanedAt &&
        hasUnsettledRunExecution(run) &&
        (!filters.projects.length || filters.projects.includes(run.project)) &&
        (!filters.machines.length || filters.machines.includes(run.reviewWorkspace.machine)),
    )
    .sort(compareTerminalRuns);
}

export function parseWorkerRefs(raw: string | null): TmuxWorkerRef[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isTmuxWorkerRef);
}

export function isTmuxWorkerRef(value: unknown): value is TmuxWorkerRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as TmuxWorkerRef).nodeId === 'string' &&
    typeof (value as TmuxWorkerRef).session === 'string' &&
    typeof (value as TmuxWorkerRef).target === 'string'
  );
}

export function isNativeSessionPaneRef(value: unknown): value is NativeSessionPaneRef {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.sessionId === 'string' &&
    candidate.sessionId.trim().length > 0 &&
    typeof candidate.executionNodeId === 'string' &&
    candidate.executionNodeId.trim().length > 0 &&
    (candidate.label === undefined || typeof candidate.label === 'string') &&
    (candidate.copilot === undefined || typeof candidate.copilot === 'boolean')
  );
}

export function encodeNativePaneKey(
  ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): string {
  return `native:${ref.executionNodeId}:${ref.sessionId}`;
}

export function encodeNativePaneUrlEntry(
  ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): string {
  return `${encodeURIComponent(ref.executionNodeId)}:${encodeURIComponent(ref.sessionId)}`;
}

export function decodeNativePaneUrlEntry(raw: string): NativeSessionPaneRef | null {
  const at = raw.indexOf(':');
  if (at <= 0 || at >= raw.length - 1) return null;
  try {
    const executionNodeId = decodeURIComponent(raw.slice(0, at)).trim();
    const sessionId = decodeURIComponent(raw.slice(at + 1)).trim();
    if (!executionNodeId || !sessionId) return null;
    return { executionNodeId, sessionId };
  } catch {
    return null;
  }
}

export function reconcileNativePanesFromUrl(
  urlEntries: readonly string[],
  current: readonly NativeSessionPaneRef[],
): NativeSessionPaneRef[] {
  const existing = new Map(current.map((item) => [encodeNativePaneKey(item), item]));
  const seen = new Set<string>();
  const out: NativeSessionPaneRef[] = [];
  for (const raw of urlEntries) {
    const decoded = decodeNativePaneUrlEntry(raw);
    if (!decoded) continue;
    const key = encodeNativePaneKey(decoded);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(existing.get(key) ?? decoded);
  }
  return out;
}

export function sameNativeSessionPane(
  left: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
  right: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): boolean {
  return left.sessionId === right.sessionId && left.executionNodeId === right.executionNodeId;
}

export function parseNativeSessionPanes(raw: string | null): NativeSessionPaneRef[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: NativeSessionPaneRef[] = [];
  for (const item of parsed) {
    if (!isNativeSessionPaneRef(item)) continue;
    const normalized: NativeSessionPaneRef = {
      sessionId: item.sessionId.trim(),
      executionNodeId: item.executionNodeId.trim(),
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      ...(item.copilot ? { copilot: true } : {}),
    };
    const key = encodeNativePaneKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export function toggleNativeSessionPane(
  current: readonly NativeSessionPaneRef[],
  target: NativeSessionPaneRef,
  limit = ACTIVE_RUN_SLOT_LIMIT,
): NativeSessionPaneRef[] {
  if (current.some((item) => sameNativeSessionPane(item, target))) {
    return removeNativeSessionPane(current, target);
  }
  return [target, ...current].slice(0, Math.max(1, limit));
}

export function removeNativeSessionPane(
  current: readonly NativeSessionPaneRef[],
  target: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): NativeSessionPaneRef[] {
  return current.filter((item) => !sameNativeSessionPane(item, target));
}

export function selectPinnedNativeSessionPanes(
  pins: readonly PinnedNativeSessionPreference[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'status' | 'nativeSession'> | null,
  localGatewayMachine?: string,
  limit = ACTIVE_RUN_SLOT_LIMIT,
): NativeSessionPaneRef[] {
  const copilotTarget = isCopilotSessionActive(copilot) ? copilot?.nativeSession : undefined;
  const copilotNode = copilotTarget?.executionNodeId ?? 'local';
  return pins
    .filter((pin) => {
      if (filters.machines.length === 0) return true;
      if (filters.machines.includes(pin.executionNodeId)) return true;
      return (
        pin.executionNodeId === 'local' &&
        Boolean(localGatewayMachine && filters.machines.includes(localGatewayMachine))
      );
    })
    .slice(0, Math.max(0, limit))
    .map((pin) => {
      const isCopilot = Boolean(
        copilotTarget &&
        pin.nativeSessionId === copilotTarget.sessionId &&
        pin.executionNodeId === copilotNode,
      );
      return {
        sessionId: pin.nativeSessionId,
        executionNodeId: pin.executionNodeId,
        ...(pin.label ? { label: pin.label } : {}),
        ...(isCopilot ? { copilot: true } : {}),
      };
    });
}

export interface NativePaneHeaderInfo {
  title: string;
  badge: 'Co-Pilot' | 'Native';
  statusLabel: string;
  statusColor: string;
  href: string;
  isCopilot: boolean;
  pinLabel: string;
}

export function resolveNativePaneHeaderInfo(
  ref: NativeSessionPaneRef,
  sessions: readonly NativeSessionInfo[],
  copilot?: Pick<CopilotRuntimeSession, 'status' | 'runner' | 'model' | 'nativeSession'> | null,
): NativePaneHeaderInfo {
  const session = sessions.find(
    (candidate) =>
      candidate.id === ref.sessionId && candidate.executionNodeId === ref.executionNodeId,
  );
  const copilotActive = isCopilotSessionActive(copilot);
  const isCopilot = Boolean(
    copilotActive &&
    copilot?.nativeSession?.sessionId === ref.sessionId &&
    (copilot.nativeSession.executionNodeId ?? 'local') === ref.executionNodeId,
  );
  const statusLabel = isCopilot
    ? (session?.state ?? copilot?.status ?? 'running')
    : (session?.state ?? 'offline');
  const statusColor =
    statusLabel === 'running' || statusLabel === 'idle'
      ? '#00ff88'
      : statusLabel === 'waiting' || statusLabel === 'starting' || statusLabel === 'reconnecting'
        ? '#ffcc00'
        : statusLabel === 'failed'
          ? '#ff4444'
          : '#8888a0';
  const title = isCopilot
    ? ['Co-Pilot', copilot?.runner, copilot?.model].filter(Boolean).join(' · ')
    : session
      ? `${nativeSessionTitle(session)} · ${session.cwd.split('/').filter(Boolean).at(-1) || session.id.slice(0, 8)}`
      : ref.label || `Native ${ref.sessionId.slice(0, 8)}`;
  const pinLabel = isCopilot
    ? 'Co-Pilot'
    : session
      ? defaultNativeSessionPinLabel(session, false)
      : ref.label || `Native ${ref.sessionId.slice(0, 8)}`;
  const href = isCopilot
    ? '#copilot'
    : nativeSessionHref({ id: ref.sessionId, executionNodeId: ref.executionNodeId });
  return {
    title,
    badge: isCopilot ? 'Co-Pilot' : 'Native',
    statusLabel,
    statusColor,
    href,
    isCopilot,
    pinLabel,
  };
}

/** Window labels and indices describe the pane, but do not address its stream. */
export function encodeWorkerTerminalRef({ nodeId, session, target }: TmuxWorkerRef): string {
  return JSON.stringify({ nodeId, session, target });
}

/** A watched session has its own action target even when another session links the pane. */
export function reconcileTerminalWatchlist(
  items: readonly TmuxWorkerWatchItem[],
  workers: readonly TmuxWorkerSummary[],
): TmuxWorkerWatchEntry[] {
  const live = new Map(workers.map((worker) => [encodeWorkerTerminalRef(worker.ref), worker]));
  return items.map((item) => {
    const id = encodeWorkerTerminalRef(item.ref);
    const worker = live.get(id);
    const current = worker ? refreshTmuxWorkerWatchItem(item, worker) : item;
    return { id, ref: current.ref, item: current, worker, live: Boolean(worker) };
  });
}

/** Keep exact session cards, but open just one terminal per pane. */
export function selectWatchlistTerminalRefs(
  entries: readonly TmuxWorkerWatchEntry[],
  isCurrentSession: (ref: TmuxWorkerRef) => boolean,
): TmuxWorkerRef[] {
  const panes = new Map<string, TmuxWorkerRef>();
  for (const { ref } of entries) {
    const id = tmuxWorkerWatchId(ref);
    const selected = panes.get(id);
    if (!selected || (!isCurrentSession(selected) && isCurrentSession(ref))) panes.set(id, ref);
  }
  return [...panes.values()].slice(0, 4);
}

export function encodeWorkerRouteParam(ref: TmuxWorkerRef): string {
  return JSON.stringify(ref);
}

export function parseWorkerRouteParam(raw: string | null): TmuxWorkerRef | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isTmuxWorkerRef(parsed) ? parsed : null;
  } catch {
    // Route state is optional and user-editable; malformed worker params are ignored.
    return null;
  }
}

export function parseWatchItems(raw: string | null): TmuxWorkerWatchItem[] {
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is TmuxWorkerWatchItem =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as TmuxWorkerWatchItem).id === 'string' &&
      typeof (item as TmuxWorkerWatchItem).nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).target === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.nodeId === 'string' &&
      typeof (item as TmuxWorkerWatchItem).ref?.target === 'string',
  );
}

export function tmuxRefTitle(ref: TmuxWorkerRef): string {
  const window = ref.window ?? '0';
  const pane = ref.pane ?? ref.paneId ?? ref.target;
  const paneLabel = pane.startsWith('%') ? pane : `${window}:${pane}`;
  return `${ref.session} · ${paneLabel}`;
}

export function workerTitle(worker: TmuxWorkerSummary): string {
  return tmuxRefTitle(worker.ref);
}

export function watchEntryTitle(entry: TmuxWorkerWatchEntry): string {
  return tmuxRefTitle(entry.worker?.ref ?? entry.ref);
}

export function meaningfulPaneTitle(
  title: string | undefined,
  context: { cwd?: string; nodeId: string; session: string },
): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const cwdParts = context.cwd?.split('/').filter(Boolean) ?? [];
  const cwdBase = cwdParts[cwdParts.length - 1];
  const lowSignal = new Set([
    context.nodeId,
    context.session,
    cwdBase,
    'ad-hoc',
    'ad hoc',
    'ad-hoc codex',
    'ad hoc codex',
    'bash',
    'zsh',
    'sh',
    'fish',
    'tmux',
  ]);
  return lowSignal.has(trimmed.toLowerCase()) || lowSignal.has(trimmed) ? null : trimmed;
}

export function workerDescription(worker: TmuxWorkerSummary): string {
  const title = meaningfulPaneTitle(worker.title, {
    cwd: worker.cwd,
    nodeId: worker.ref.nodeId,
    session: worker.ref.session,
  });
  return [
    title,
    worker.status.requiresAttention ? 'needs attention' : null,
    worker.status.label,
    worker.branch,
    worker.cwd,
    worker.command ? `cmd:${worker.command}` : null,
    `${worker.ref.nodeId} ${worker.ref.target}`,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
}

export function watchEntryDescription(entry: TmuxWorkerWatchEntry): string {
  if (entry.worker) return workerDescription(entry.worker);
  const title = meaningfulPaneTitle(entry.item.title, {
    cwd: entry.item.cwd,
    nodeId: entry.ref.nodeId,
    session: entry.ref.session,
  });
  return [
    entry.live ? 'live' : 'stale',
    title,
    entry.item.statusLabel,
    entry.item.branch,
    entry.item.cwd,
    entry.item.command ? `cmd:${entry.item.command}` : null,
    `${entry.ref.nodeId} ${entry.ref.target}`,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
}

export function isWorkerPaneFilter(value: string | null): value is WorkerPaneFilter {
  return value === 'adhoc' || value === 'all' || value === 'farmslot';
}

export function isSessionTransportFilter(value: string | null): value is SessionTransportFilter {
  return value === 'all' || value === 'native' || value === 'tmux';
}

export function isCopilotSessionActive(
  session: Pick<CopilotRuntimeSession, 'status'> | null | undefined,
): boolean {
  if (!session) return false;
  return ['starting', 'running', 'reconnecting'].includes(session.status);
}

export function resolveLocalGatewayMachine(
  slots: readonly Pick<SlotStatus, 'machine' | 'health'>[] | undefined,
): string | undefined {
  return slots?.find((slot) => slot.health.ssh === 'LOCAL')?.machine;
}

export function isLiveNativeSession(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return session.state !== 'closed' && session.state !== 'failed';
}

export function filterStandaloneNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'status' | 'nativeSession'> | null,
  localGatewayMachine?: string,
  options?: { includeClosed?: boolean },
): NativeSessionInfo[] {
  const includeClosed = options?.includeClosed ?? false;
  const copilotTarget = isCopilotSessionActive(copilot) ? copilot?.nativeSession : undefined;
  const copilotNode = copilotTarget?.executionNodeId ?? 'local';
  return sessions
    .filter((session) => {
      if (session.workerManaged) return false;
      if (!includeClosed && !isLiveNativeSession(session)) return false;
      if (
        copilotTarget &&
        session.id === copilotTarget.sessionId &&
        session.executionNodeId === copilotNode
      ) {
        return false;
      }
      if (filters.machines.length > 0) {
        const matchesNode = filters.machines.includes(session.executionNodeId);
        const matchesLocalGateway =
          session.executionNodeId === 'local' &&
          Boolean(localGatewayMachine && filters.machines.includes(localGatewayMachine));
        if (!matchesNode && !matchesLocalGateway) return false;
      }
      return true;
    })
    .slice()
    .reverse();
}

export function partitionStandaloneNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'status' | 'nativeSession'> | null,
  localGatewayMachine?: string,
): { active: NativeSessionInfo[]; closed: NativeSessionInfo[] } {
  const all = filterStandaloneNativeSessions(sessions, filters, copilot, localGatewayMachine, {
    includeClosed: true,
  });
  const active: NativeSessionInfo[] = [];
  const closed: NativeSessionInfo[] = [];
  for (const session of all) {
    if (isLiveNativeSession(session)) active.push(session);
    else closed.push(session);
  }
  return { active, closed };
}

export function nativeSessionHref(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
): string {
  return `#native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=${encodeURIComponent(session.executionNodeId)}`;
}

export function nativeSessionTitle(
  session: Pick<NativeSessionInfo, 'name' | 'runner' | 'model' | 'observedModel'>,
): string {
  const model = session.observedModel || session.model;
  const base = model ? `${session.runner} · ${model}` : session.runner;
  const alias = session.name?.trim();
  return alias ? `${alias} (${base})` : base;
}

export function nativeSessionSearchText(
  session: Pick<
    NativeSessionInfo,
    'id' | 'name' | 'runner' | 'model' | 'observedModel' | 'executionNodeId' | 'cwd' | 'state'
  >,
): string {
  return [
    'native',
    session.name,
    session.runner,
    session.observedModel,
    session.model,
    session.executionNodeId,
    session.state,
    session.cwd,
    session.id,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' ');
}

export function sessionsEmptyMessage(transport: SessionTransportFilter): string {
  if (transport === 'native') return 'No native sessions match these filters.';
  if (transport === 'tmux') return 'No tmux sessions match these filters.';
  return 'No native or tmux sessions match these filters.';
}

export function isFarmslotWorker(worker: TmuxWorkerSummary): boolean {
  return Boolean(worker.linkedSlotId || worker.linkedRunId || worker.linkedFamilyId);
}

export function isFarmslotWatchEntry(entry: TmuxWorkerWatchEntry): boolean {
  return entry.worker
    ? isFarmslotWorker(entry.worker)
    : Boolean(entry.item.linkedSlotId || entry.item.linkedRunId || entry.item.linkedFamilyId);
}

export function filterSlotsByGlobalFilters(
  slots: readonly SlotStatus[],
  filters: GlobalFilters,
): SlotStatus[] {
  const { projects, machines } = filters;
  return slots.filter((slot) => {
    if (projects.length > 0 && !projects.includes(slot.project)) return false;
    if (machines.length > 0 && !machines.includes(slot.machine)) return false;
    return true;
  });
}

function runById(runs: readonly RunListRow[]): Map<string, RunListRow> {
  return new Map(runs.map((run) => [run.id, run]));
}

function activeRunTerminalPriority(status: RunStatus): number {
  return ACTIVE_RUN_TERMINAL_PRIORITY[status] ?? 0;
}

function compareTerminalRuns(a: RunListRow, b: RunListRow): number {
  const priorityDiff = activeRunTerminalPriority(b.status) - activeRunTerminalPriority(a.status);
  if (priorityDiff !== 0) return priorityDiff;
  return Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt);
}

function activeRunForSlot(
  slot: SlotStatus,
  runs: readonly RunListRow[],
  runsById: Map<string, RunListRow>,
): RunListRow | null {
  let best: RunListRow | null = null;
  for (const run of runs) {
    if (run.slotId !== slot.slot || !hasUnsettledRunExecution(run)) continue;
    if (!best || compareTerminalRuns(run, best) > 0) best = run;
  }
  if (best) return best;

  if (slot.currentRunId) {
    const linked = runsById.get(slot.currentRunId);
    if (linked && hasUnsettledRunExecution(linked)) return linked;
  }

  for (const context of slot.agentContexts ?? []) {
    if (!context.runId) continue;
    const contextRun = runsById.get(context.runId);
    if (!contextRun || !hasUnsettledRunExecution(contextRun)) continue;
    if (!best || compareTerminalRuns(contextRun, best) > 0) best = contextRun;
  }
  return best;
}

export function slotHasActiveRunTerminal(
  slot: SlotStatus,
  runsById: Map<string, RunListRow>,
): boolean {
  if (slot.currentRunId) {
    const run = runsById.get(slot.currentRunId);
    if (run) return hasUnsettledRunExecution(run);
  }
  for (const context of slot.agentContexts ?? []) {
    if (!context.runId) continue;
    const run = runsById.get(context.runId);
    if (run && hasUnsettledRunExecution(run)) return true;
  }
  return slot.lifecycle === 'busy' && slot.phase === 'working';
}

export function isActiveRunTerminalSlot(
  slot: SlotStatus,
  runs: readonly RunListRow[],
  runsById: Map<string, RunListRow> = runById(runs),
): boolean {
  if (slot.lifecycle === 'manual') {
    return Boolean(slot.taskFile && slot.agent === 'working');
  }
  if (slot.lifecycle === 'disabled') return false;

  if (activeRunForSlot(slot, runs, runsById)) return true;
  return slotHasActiveRunTerminal(slot, runsById);
}

function activeRunSlotSortKey(
  slot: SlotStatus,
  runs: readonly RunListRow[],
  runsById: Map<string, RunListRow>,
): [priority: number, updatedAt: number] {
  if (slot.lifecycle === 'manual') return [0, 0];

  const run = activeRunForSlot(slot, runs, runsById);
  if (run) {
    return [activeRunTerminalPriority(run.status), Date.parse(run.updatedAt || run.createdAt)];
  }
  if (slotHasActiveRunTerminal(slot, runsById)) {
    // Fleet snapshot shows an in-flight worker before run.list catches up.
    return [4, 0];
  }
  return [0, 0];
}

function compareActiveRunSlots(
  a: SlotStatus,
  b: SlotStatus,
  runs: readonly RunListRow[],
  runsById: Map<string, RunListRow>,
): number {
  const [priorityA, updatedA] = activeRunSlotSortKey(a, runs, runsById);
  const [priorityB, updatedB] = activeRunSlotSortKey(b, runs, runsById);
  if (priorityA !== priorityB) return priorityB - priorityA;
  if (updatedA !== updatedB) return updatedB - updatedA;
  return a.slot.localeCompare(b.slot);
}

export function selectActiveRunSlotIds(
  slots: readonly SlotStatus[],
  runs: readonly RunListRow[],
  filters: GlobalFilters,
  limit = ACTIVE_RUN_SLOT_LIMIT,
): string[] {
  const runsById = runById(runs);
  return filterSlotsByGlobalFilters(slots, filters)
    .filter((slot) => isActiveRunTerminalSlot(slot, runs, runsById))
    .sort((a, b) => compareActiveRunSlots(a, b, runs, runsById))
    .slice(0, limit)
    .map((slot) => slot.slot);
}

export function selectPinnedSlotIds(
  slots: readonly SlotStatus[],
  pinnedSlotIds: readonly string[],
  filters: GlobalFilters,
  limit = ACTIVE_RUN_SLOT_LIMIT,
): string[] {
  const visible = new Set(filterSlotsByGlobalFilters(slots, filters).map((slot) => slot.slot));
  return pinnedSlotIds.filter((slotId) => visible.has(slotId)).slice(0, limit);
}
