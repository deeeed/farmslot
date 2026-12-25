import {
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  isStandaloneNativeSessionWaiting,
  Methods,
  type NativeSessionInfo,
  type NativeSessionLinksUpdateParams,
  type NativeSessionLinksUpdateResult,
  type NativeSessionListResult,
  nativeSessionSearchState,
  type SlotStatus,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { copilotStatusLine, copilotTerminalNotice } from '../features/copilot/copilot-status';
import { type GlobalFilters, normalizeFilters } from '../store/filters';

export type WorkerPaneFilter = 'adhoc' | 'all' | 'farmslot';
export type SessionStatusTone = 'ok' | 'warn' | 'muted';

export interface CopilotCardModel {
  title: string;
  statusLine: string;
  modelLine: string;
  statusLabel: string;
  statusTone: SessionStatusTone;
  active: boolean;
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

/** One `/native` screen per conversation; the launcher and new-session screens have no id. */
export function nativeConversationRouteId(
  _name: string,
  params: Record<string, string | string[] | undefined>,
): string | undefined {
  if (!params.sessionId) return undefined;
  const { sessionId, executionNodeId, runId, contextId, leaseId, generation } = params;
  return JSON.stringify(
    [sessionId, executionNodeId, runId, contextId, leaseId, generation].map((id) => id || ''),
  );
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

/**
 * Conversation snapshots come from the native host without gateway-owned links. Overlay the
 * session's `hierarchy`, `workLinks`, `project` and current `observableWork` from the owner-scoped
 * `native.session.list` inventory.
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
  if (!session || !listed) return session;
  const { hierarchy, workLinks, project, cwdGit, observableWork } = listed;
  if (!workLinks && !hierarchy && !project && !observableWork && !session.observableWork)
    return session;
  return {
    ...session,
    ...(hierarchy ? { hierarchy } : {}),
    ...(workLinks ? { workLinks } : {}),
    ...(project ? { project } : {}),
    ...(cwdGit ? { cwdGit } : {}),
    // The unit moves in the live list; the conversation keeps the one it was read with.
    observableWork,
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
