import {
  buildSessionControlPlaneView,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  DEFAULT_SESSION_GROUP,
  isStandaloneNativeSessionWaiting,
  Methods,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateParams,
  type NativeSessionLinksUpdateResult,
  type NativeSessionListResult,
  type NativeSessionSearchResult,
  nativeSessionSearchState,
  type SessionGroupMode,
  type SessionRollup,
  type SessionSearchAnswer,
  sessionSearchAnswer,
  type SessionSearchResults,
  type SessionTreeNode,
  type SlotStatus,
  type TmuxWorkerWatchEntry,
} from '@farmslot/protocol';
import {
  nativeObservationQuery,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';

import { copilotStatusLine, copilotTerminalNotice } from '../features/copilot/copilot-status';
import { type GlobalFilters, normalizeFilters } from '../store/filters';
import type { ResolvedWatchlistItem } from '../store/watchlist-model';

import type { LabelledReadObservation } from './resource-read-status';
import type { TmuxWorkerListItem } from './tmux-workers';

export type SessionTransportFilter = 'all' | 'native' | 'tmux';
export type WorkerPaneFilter = 'adhoc' | 'all' | 'farmslot';
export type SessionStatusTone = 'ok' | 'warn' | 'muted';

export interface CopilotCardModel {
  title: string;
  statusLine: string;
  modelLine: string;
  statusLabel: string;
  statusTone: SessionStatusTone;
  active: boolean;
  pathname: '/(tabs)/copilot';
}

export type SessionListItem =
  | { type: 'copilot-pinned'; card: CopilotCardModel }
  | { type: 'native-header'; count: number; waitingCount?: number }
  | { type: 'native-group'; key: string; label: string; rollup: SessionRollup }
  | {
      type: 'native-session';
      session: NativeSessionInfo;
      /** Tree depth and the rollup over child lanes; absent outside the Tree grouping. */
      depth?: number;
      /** Why the session matched the search when its title does not show it. */
      cue?: string;
      lanes?: { count: number; rollup: SessionRollup };
    }
  | { type: 'watch-header'; count: number }
  | { type: 'orchestrator-watch'; entry: ResolvedWatchlistItem }
  | { type: 'watch-entry'; entry: TmuxWorkerWatchEntry }
  | TmuxWorkerListItem;

export function shouldObserveNativeSessions(
  focused: boolean,
  transportFilter: SessionTransportFilter,
): boolean {
  return focused && transportFilter !== 'tmux';
}

/**
 * Combines the active Sessions read observations into a single list so the screen
 * mounts at most one collapsible status strip instead of stacking multiple empty slots.
 */
export function buildSessionReadObservations(params: {
  transportFilter: SessionTransportFilter;
  workersObservation: ResourceQueryState;
  nativeObservation: ResourceQueryState;
  hasNativeQuery: boolean;
}): LabelledReadObservation[] {
  const reads: LabelledReadObservation[] = [];
  if (params.transportFilter !== 'native') {
    reads.push({ observation: params.workersObservation, label: 'workers' });
  }
  if (params.transportFilter !== 'tmux' && params.hasNativeQuery) {
    reads.push({ observation: params.nativeObservation, label: 'Chat sessions' });
  }
  return reads;
}

export function isCopilotSessionActive(
  runtime: Pick<CopilotRuntimeSession, 'status'> | null | undefined,
): boolean {
  if (!runtime) return false;
  return ['starting', 'running', 'reconnecting'].includes(runtime.status);
}

export function isCopilotNativeSession(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null,
): boolean {
  const copilotTarget = copilot?.nativeSession;
  if (!copilotTarget) return false;
  const copilotNode = copilotTarget.executionNodeId || 'local';
  const sessionNode = session.executionNodeId || 'local';
  return session.id === copilotTarget.sessionId && sessionNode === copilotNode;
}

export function resolveLocalGatewayMachine(
  slots: readonly Pick<SlotStatus, 'machine' | 'health'>[] | undefined,
): string | undefined {
  return slots?.find((slot) => slot.health.ssh === 'LOCAL')?.machine;
}

export function buildCopilotCardModel(
  runtime: CopilotRuntimeSession | null,
  connected: boolean,
  loading: boolean,
): CopilotCardModel {
  const active = isCopilotSessionActive(runtime);
  const statusLabel =
    runtime?.status ?? (connected ? (loading ? 'checking' : 'unavailable') : 'offline');
  const statusTone: SessionStatusTone =
    runtime?.status === 'running' || runtime?.status === 'starting'
      ? 'ok'
      : runtime?.status === 'reconnecting' ||
          runtime?.status === 'stopping' ||
          runtime?.status === 'ambiguous' ||
          runtime?.status === 'failed'
        ? 'warn'
        : 'muted';
  const modelLine = runtime
    ? [runtime.runner, runtime.model, runtime.effort].filter(Boolean).join(' · ')
    : '';
  const baseStatusLine = copilotStatusLine(runtime, connected, loading);
  const terminalReason = copilotTerminalNotice(runtime)?.reason;
  const statusLine =
    terminalReason && baseStatusLine ? `${baseStatusLine} · ${terminalReason}` : baseStatusLine;
  return {
    title: 'Co-Pilot',
    statusLine,
    modelLine,
    statusLabel,
    statusTone,
    active,
    pathname: '/(tabs)/copilot',
  };
}

export function isLiveNativeSession(session: Pick<NativeSessionInfo, 'state'>): boolean {
  return nativeSessionSearchState(session.state) === 'active';
}

export function filterStandaloneNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null,
  localGatewayMachine?: string,
  options?: { includeClosed?: boolean },
): NativeSessionInfo[] {
  const includeClosed = options?.includeClosed ?? false;
  const normalized = normalizeFilters(filters);
  return sessions
    .filter((session) => {
      if (session.workerManaged) return false;
      if (!includeClosed && !isLiveNativeSession(session)) return false;
      if (isCopilotNativeSession(session, copilot)) return false;
      if (normalized.machines.length > 0) {
        const matchesNode = normalized.machines.includes(session.executionNodeId);
        const matchesLocalGateway =
          session.executionNodeId === 'local' &&
          Boolean(localGatewayMachine && normalized.machines.includes(localGatewayMachine));
        if (!matchesNode && !matchesLocalGateway) return false;
      }
      return true;
    })
    .slice()
    .reverse();
}

export const INBOX_COPILOT_STATUS_QUERY = resourceQuery<CopilotStatusResult>(
  Methods.COPILOT_STATUS,
  {},
);

const standaloneNativeListQueries = new Map<
  string,
  ReturnType<typeof nativeObservationQuery<NativeSessionListResult>>
>();

export function createStandaloneNativeListQuery(owner: string | null | undefined) {
  if (!owner) return undefined;
  let query = standaloneNativeListQueries.get(owner);
  if (!query) {
    query = nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner);
    standaloneNativeListQueries.set(owner, query);
  }
  return query;
}

export function standaloneListQueryForPrincipal(
  principalId: string | null | undefined,
  resolveOwner: () => string | null | undefined,
) {
  return principalId !== undefined ? createStandaloneNativeListQuery(resolveOwner()) : undefined;
}

export function inboxWaitingSessions(
  sessions: readonly NativeSessionInfo[] | undefined,
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null,
  slots?: readonly Pick<SlotStatus, 'machine' | 'health'>[],
): NativeSessionInfo[] {
  return filterWaitingStandaloneNativeSessions(
    sessions ?? [],
    filters,
    copilot,
    resolveLocalGatewayMachine(slots),
  );
}

export function nativeSessionHref(session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) {
  return { pathname: '/native' as const, params: nativeSessionRouteParams(session) };
}

export function filterWaitingStandaloneNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null,
  localGatewayMachine?: string,
): NativeSessionInfo[] {
  return filterStandaloneNativeSessions(sessions, filters, copilot, localGatewayMachine).filter(
    (session) => isStandaloneNativeSessionWaiting(session, copilot?.nativeSession),
  );
}

export function partitionStandaloneNativeSessions(
  sessions: readonly NativeSessionInfo[],
  filters: GlobalFilters,
  copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null,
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

export function nativeSessionTitle(
  session: Pick<NativeSessionInfo, 'runner' | 'model' | 'observedModel'>,
): string {
  return `${session.runner} · ${session.observedModel ?? session.model ?? 'Default model'}`;
}

export function nativeSessionStateTone(state: NativeSessionInfo['state']): SessionStatusTone {
  if (state === 'running' || state === 'idle') return 'ok';
  if (state === 'waiting' || state === 'starting') return 'warn';
  return 'muted';
}

export function nativeSessionRouteParams(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
): { sessionId: string; executionNodeId: string } {
  return {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
  };
}

export type NativePickerSessionRoute =
  | { pathname: '/(tabs)/copilot'; params?: { draft: string } }
  | {
      pathname: '/native';
      params: { sessionId: string; executionNodeId: string; draft?: string };
    };

export function resolveNativePickerSessionRoute(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  options?: {
    copilot?: Pick<CopilotRuntimeSession, 'nativeSession'> | null;
    draft?: string;
  },
): NativePickerSessionRoute {
  if (isCopilotNativeSession(session, options?.copilot)) {
    return options?.draft
      ? { pathname: '/(tabs)/copilot', params: { draft: options.draft } }
      : { pathname: '/(tabs)/copilot' };
  }
  return {
    pathname: '/native',
    params: {
      ...nativeSessionRouteParams(session),
      ...(options?.draft ? { draft: options.draft } : {}),
    },
  };
}

export function sessionTransportCounts(params: {
  copilotActive: boolean;
  nativeCount: number;
  tmuxCount: number;
}): Record<SessionTransportFilter, number> {
  const native = params.nativeCount + (params.copilotActive ? 1 : 0);
  return {
    all: native + params.tmuxCount,
    native,
    tmux: params.tmuxCount,
  };
}

/** ADR-079: the shared session tree flattened into list rows, with group headers for Repo and PR / Work. */
export function nativeSessionTreeItems(
  sessions: readonly NativeSessionInfo[],
  mode: SessionGroupMode = DEFAULT_SESSION_GROUP,
  search?: Pick<SessionSearchResults<NativeSessionInfo>, 'ranked' | 'cues'>,
): SessionListItem[] {
  const view = buildSessionControlPlaneView(sessions, mode, search?.ranked);
  const headed = view.mode === 'project' || view.mode === 'work';
  const rows = (node: SessionTreeNode<NativeSessionInfo>): SessionListItem[] => [
    {
      type: 'native-session',
      session: node.session,
      depth: node.depth,
      ...(search?.cues.has(node.key) ? { cue: search.cues.get(node.key) } : {}),
      ...(node.children.length
        ? { lanes: { count: node.children.length, rollup: node.rollup } }
        : {}),
    },
    ...node.children.flatMap(rows),
  ];
  return view.groups.flatMap((group) => [
    ...(headed
      ? [
          {
            type: 'native-group' as const,
            key: group.key,
            label: group.label,
            rollup: group.rollup,
          },
        ]
      : []),
    ...group.nodes.flatMap(rows),
  ]);
}

export function buildSessionListItems(params: {
  transportFilter: SessionTransportFilter;
  copilotCard: CopilotCardModel;
  nativeSessions: readonly NativeSessionInfo[];
  nativeSearch?: Pick<SessionSearchResults<NativeSessionInfo>, 'ranked' | 'cues'>;
  sessionGroup?: SessionGroupMode;
  closedNativeCount?: number;
  orchestratorWatchItems?: readonly ResolvedWatchlistItem[];
  watchEntries: readonly TmuxWorkerWatchEntry[];
  workerRows: readonly TmuxWorkerListItem[];
}): SessionListItem[] {
  const items: SessionListItem[] = [];
  if (params.transportFilter !== 'tmux') {
    items.push({ type: 'copilot-pinned', card: params.copilotCard });
  }

  const visibleOrchestratorWatch =
    params.transportFilter === 'tmux' ? [] : (params.orchestratorWatchItems ?? []);
  const visibleTmuxWatch = params.transportFilter === 'native' ? [] : params.watchEntries;
  const totalWatchCount = visibleOrchestratorWatch.length + visibleTmuxWatch.length;
  if (totalWatchCount > 0) {
    items.push({ type: 'watch-header', count: totalWatchCount });
    for (const entry of visibleOrchestratorWatch) {
      items.push({ type: 'orchestrator-watch', entry });
    }
    for (const entry of visibleTmuxWatch) {
      items.push({ type: 'watch-entry', entry });
    }
  }

  if (params.transportFilter !== 'tmux') {
    if (
      params.nativeSessions.length > 0 ||
      (params.closedNativeCount ?? 0) > 0 ||
      params.transportFilter === 'native'
    ) {
      const waitingCount = params.nativeSessions.filter((session) =>
        isStandaloneNativeSessionWaiting(session),
      ).length;
      items.push({ type: 'native-header', count: params.nativeSessions.length, waitingCount });
      items.push(
        ...nativeSessionTreeItems(params.nativeSessions, params.sessionGroup, params.nativeSearch),
      );
    }
  }
  if (params.transportFilter !== 'native') {
    items.push(...params.workerRows);
  }
  return items;
}

export function sessionsEmptyText(params: {
  connected: boolean;
  transportFilter: SessionTransportFilter;
  workerFilter: WorkerPaneFilter;
  totalNodeCount: number;
  filteredNodeCount: number;
}): string {
  if (!params.connected) return '';
  if (params.transportFilter === 'native') {
    return 'No standalone Farmslot Chat sessions reported.';
  }
  if (params.totalNodeCount > 0 && params.filteredNodeCount === 0) {
    return 'No tmux sessions match the current filters.';
  }
  if (params.workerFilter === 'adhoc') {
    return 'No non-Farmslot tmux panes reported by registered nodes.';
  }
  return 'No tmux panes reported by registered nodes.';
}

export const NATIVE_SESSION_SEARCH_DEBOUNCE_MS = 250;

/** The newest search answer and failure, each tied to the exact request that produced it. */
export interface NativeSessionSearchState {
  answer: SessionSearchAnswer | null;
  failure: { request: string; message: string } | null;
}

export type NativeSessionSearchRequest = (request: string) => Promise<NativeSessionSearchResult>;

/** Runs one debounced search; `onResult` never fires after cancel. */
export function scheduleNativeSessionSearch(
  request: string,
  search: NativeSessionSearchRequest,
  onResult: (state: NativeSessionSearchState) => void,
  delayMs = NATIVE_SESSION_SEARCH_DEBOUNCE_MS,
): () => void {
  let live = true;
  const timer = setTimeout(() => {
    search(request).then(
      (result) => {
        if (live) onResult({ answer: sessionSearchAnswer(request, result), failure: null });
      },
      (error: unknown) => {
        // A rejected qualifier or an older gateway leaves local text matching in place.
        const message = error instanceof Error ? error.message : String(error);
        if (live) onResult({ answer: null, failure: { request, message } });
      },
    );
  }, delayMs);
  return () => {
    live = false;
    clearTimeout(timer);
  };
}

/**
 * Conversation snapshots come from the native host without gateway-owned links. Overlay the
 * session's `hierarchy` and `workLinks` from the owner-scoped `native.session.list` inventory.
 */
export function withInventoryWorkLinks<T extends NativeSessionInfo>(
  session: T | undefined,
  inventory: readonly NativeSessionInfo[] | undefined,
): T | undefined {
  const listed = session
    ? inventory?.find(
        (item) => item.id === session.id && item.executionNodeId === session.executionNodeId,
      )
    : undefined;
  if (!session || !listed || (!listed.workLinks && !listed.hierarchy)) return session;
  return {
    ...session,
    ...(listed.hierarchy ? { hierarchy: listed.hierarchy } : {}),
    ...(listed.workLinks ? { workLinks: listed.workLinks } : {}),
  };
}

export function requestNativeSessionLinksUpdate(
  client: { request<T>(method: string, params?: unknown): Promise<T> },
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>,
  change: Pick<NativeSessionLinksUpdateParams, 'add' | 'remove'>,
): Promise<NativeSessionLinksUpdateResult> {
  return client.request<NativeSessionLinksUpdateResult>(Methods.NATIVE_SESSION_LINKS_UPDATE, {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    ...change,
  });
}
