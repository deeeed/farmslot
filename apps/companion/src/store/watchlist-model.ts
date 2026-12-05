import {
  deriveRunLifecycleView,
  isTerminalRunStatus,
  liveGateParkView,
  type NativeSessionInfo,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../lib/artifact-url';
import { runDisplayTitle } from '../lib/run-display';
import { companionRunStatusLabel } from '../lib/run-status-display';
import {
  isLiveNativeSession,
  nativeSessionRouteParams,
  nativeSessionStateTone,
  nativeSessionTitle,
} from '../lib/sessions-screen';

export const ORCHESTRATOR_WATCHLIST_STORAGE_KEY = 'farmslot:orchestrator-watchlist:v1';

export interface RunWatchlistItem {
  kind: 'run';
  id: string;
  runId: string;
  slotId?: string;
  title: string;
  project?: string;
  addedAt: string;
}

export interface NativeWatchlistItem {
  kind: 'native';
  id: string;
  sessionId: string;
  executionNodeId: string;
  title: string;
  slotId?: string;
  runId?: string;
  addedAt: string;
}

export type WatchlistItem = RunWatchlistItem | NativeWatchlistItem;

export interface ToggleRunWatchInput {
  runId: string;
  slotId?: string | null;
  title: string;
  project?: string | null;
}

export interface ToggleNativeWatchInput {
  sessionId: string;
  executionNodeId: string;
  title: string;
  slotId?: string | null;
  runId?: string | null;
}

export type WatchlistDestinationHref =
  | {
      pathname: '/workspace/slot/[slotId]/slot';
      params: {
        slotId: string;
        runId: string;
        recipeRun: string;
        mode: 'chat' | 'terminal' | 'timeline';
      };
    }
  | {
      pathname: '/workspace/run/[runId]/timeline';
      params: {
        runId: string;
        recipeRun: string;
      };
    }
  | {
      pathname: '/native';
      params: {
        sessionId: string;
        executionNodeId: string;
        runId?: string;
      };
    };

export type WatchlistStatusTone = 'ok' | 'warn' | 'fail' | 'running' | 'muted';

export interface ResolvedWatchlistItem {
  item: WatchlistItem;
  title: string;
  subtitle: string;
  live: boolean;
  pulsing: boolean;
  statusLabel: string;
  statusTone: WatchlistStatusTone;
  talkHref: WatchlistDestinationHref;
  timelineHref?: WatchlistDestinationHref;
}

export function runWatchlistId(runId: string): string {
  return `run:${runId.trim()}`;
}

export function nativeWatchlistId(executionNodeId: string, sessionId: string): string {
  return `native:${executionNodeId.trim() || 'local'}:${sessionId.trim()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeWatchlistItem(value: unknown): WatchlistItem | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const addedAt = nonEmptyString(value.addedAt) ?? new Date(0).toISOString();

  if (kind === 'run') {
    const runId = nonEmptyString(value.runId);
    const title = nonEmptyString(value.title);
    if (!runId || !title) return null;
    const slotId = nonEmptyString(value.slotId);
    const project = nonEmptyString(value.project);
    return {
      kind: 'run',
      id: runWatchlistId(runId),
      runId,
      ...(slotId ? { slotId } : {}),
      title,
      ...(project ? { project } : {}),
      addedAt,
    };
  }

  if (kind === 'native') {
    const sessionId = nonEmptyString(value.sessionId);
    const executionNodeId = nonEmptyString(value.executionNodeId);
    const title = nonEmptyString(value.title);
    if (!sessionId || !executionNodeId || !title) return null;
    const slotId = nonEmptyString(value.slotId);
    const runId = nonEmptyString(value.runId);
    return {
      kind: 'native',
      id: nativeWatchlistId(executionNodeId, sessionId),
      sessionId,
      executionNodeId,
      title,
      ...(slotId ? { slotId } : {}),
      ...(runId ? { runId } : {}),
      addedAt,
    };
  }

  return null;
}

export function parseWatchlistStorage(raw: string | null): {
  items: WatchlistItem[];
  corrupt: boolean;
} {
  if (!raw) return { items: [], corrupt: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { items: [], corrupt: true };
  }
  if (!Array.isArray(parsed)) {
    return { items: [], corrupt: true };
  }
  const seen = new Set<string>();
  const items: WatchlistItem[] = [];
  for (const candidate of parsed) {
    const normalized = normalizeWatchlistItem(candidate);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    items.push(normalized);
  }
  return { items, corrupt: false };
}

export function toggleRunWatchItem(
  items: readonly WatchlistItem[],
  input: ToggleRunWatchInput,
  nowIso: string = new Date().toISOString(),
): WatchlistItem[] {
  const runId = input.runId.trim();
  if (!runId) return items.slice();
  const id = runWatchlistId(runId);
  if (items.some((item) => item.id === id)) {
    return items.filter((item) => item.id !== id);
  }
  const slotId = input.slotId?.trim() || undefined;
  const project = input.project?.trim() || undefined;
  const title = input.title.trim() || runId;
  const created: RunWatchlistItem = {
    kind: 'run',
    id,
    runId,
    ...(slotId ? { slotId } : {}),
    title,
    ...(project ? { project } : {}),
    addedAt: nowIso,
  };
  return [created, ...items];
}

export function toggleNativeWatchItem(
  items: readonly WatchlistItem[],
  input: ToggleNativeWatchInput,
  nowIso: string = new Date().toISOString(),
): WatchlistItem[] {
  const sessionId = input.sessionId.trim();
  const executionNodeId = input.executionNodeId.trim() || 'local';
  if (!sessionId) return items.slice();
  const id = nativeWatchlistId(executionNodeId, sessionId);
  if (items.some((item) => item.id === id)) {
    return items.filter((item) => item.id !== id);
  }
  const slotId = input.slotId?.trim() || undefined;
  const runId = input.runId?.trim() || undefined;
  const title = input.title.trim() || sessionId;
  const created: NativeWatchlistItem = {
    kind: 'native',
    id,
    sessionId,
    executionNodeId,
    title,
    ...(slotId ? { slotId } : {}),
    ...(runId ? { runId } : {}),
    addedAt: nowIso,
  };
  return [created, ...items];
}

export function removeWatchlistItem(items: readonly WatchlistItem[], id: string): WatchlistItem[] {
  return items.filter((item) => item.id !== id);
}

export function isRunInWatchlist(items: readonly WatchlistItem[], runId: string): boolean {
  const trimmed = runId.trim();
  if (!trimmed) return false;
  return items.some((item) => item.id === runWatchlistId(trimmed));
}

export function isNativeInWatchlist(
  items: readonly WatchlistItem[],
  executionNodeId: string,
  sessionId: string,
): boolean {
  const trimmedSession = sessionId.trim();
  if (!trimmedSession) return false;
  return items.some((item) => item.id === nativeWatchlistId(executionNodeId, trimmedSession));
}

function runHasNativeSession(
  run: RunListRow | undefined,
  slot: SlotStatus | undefined,
): { hasNative: boolean; session?: { sessionId: string; executionNodeId: string } } {
  const runContextSession = run?.agentContexts?.find((ctx) =>
    Boolean(ctx.nativeSession?.sessionId),
  )?.nativeSession;
  if (runContextSession?.sessionId) {
    return {
      hasNative: true,
      session: {
        sessionId: runContextSession.sessionId,
        executionNodeId: runContextSession.executionNodeId || 'local',
      },
    };
  }
  const slotContextSession = slot?.agentContexts?.find((ctx) =>
    Boolean(ctx.nativeSession?.sessionId),
  )?.nativeSession;
  if (slotContextSession?.sessionId) {
    return {
      hasNative: true,
      session: {
        sessionId: slotContextSession.sessionId,
        executionNodeId: slotContextSession.executionNodeId || 'local',
      },
    };
  }
  if (run?.transport === 'native') {
    return { hasNative: true };
  }
  return { hasNative: false };
}

export function resolveWatchlistItems(
  items: readonly WatchlistItem[],
  context: {
    runs?: readonly RunListRow[];
    slots?: readonly SlotStatus[];
    nativeSessions?: readonly NativeSessionInfo[];
  },
): ResolvedWatchlistItem[] {
  const runsById = new Map((context.runs ?? []).map((run) => [run.id, run] as const));
  const slotsById = new Map((context.slots ?? []).map((slot) => [slot.slot, slot] as const));
  const sessionsByKey = new Map(
    (context.nativeSessions ?? []).map(
      (session) => [nativeWatchlistId(session.executionNodeId, session.id), session] as const,
    ),
  );

  return items.map((item) => {
    if (item.kind === 'run') {
      const run = runsById.get(item.runId);
      const slotId = run?.slotId?.trim() || item.slotId?.trim() || undefined;
      const slot = slotId ? slotsById.get(slotId) : undefined;
      const slotFreedByPark = run ? liveGateParkView(run)?.slotState === 'freed' : false;
      const activeRun = Boolean(run && !isTerminalRunStatus(run.status));
      const activeSlotBound = Boolean(activeRun && slotId && !slotFreedByPark);
      const nativeInfo = runHasNativeSession(run, slot);

      const title = run ? runDisplayTitle(run).title || item.title : item.title;
      const statusLabel = run ? companionRunStatusLabel(run) : 'Saved';
      const lifecycleTone = run ? deriveRunLifecycleView(run).tone : 'muted';
      const statusTone: WatchlistStatusTone =
        lifecycleTone === 'running'
          ? 'running'
          : lifecycleTone === 'ok'
            ? 'ok'
            : lifecycleTone === 'warn'
              ? 'warn'
              : lifecycleTone === 'fail'
                ? 'fail'
                : 'muted';

      let talkHref: WatchlistDestinationHref;
      if (activeSlotBound && slotId) {
        talkHref = {
          pathname: '/workspace/slot/[slotId]/slot',
          params: {
            slotId,
            runId: item.runId,
            recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            mode: nativeInfo.hasNative ? 'chat' : 'terminal',
          },
        };
      } else if (activeRun && nativeInfo.session) {
        talkHref = {
          pathname: '/native',
          params: {
            sessionId: nativeInfo.session.sessionId,
            executionNodeId: nativeInfo.session.executionNodeId,
            runId: item.runId,
          },
        };
      } else {
        talkHref = {
          pathname: '/workspace/run/[runId]/timeline',
          params: {
            runId: item.runId,
            recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
          },
        };
      }

      const timelineHref: WatchlistDestinationHref =
        activeSlotBound && slotId
          ? {
              pathname: '/workspace/slot/[slotId]/slot',
              params: {
                slotId,
                runId: item.runId,
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                mode: 'timeline',
              },
            }
          : {
              pathname: '/workspace/run/[runId]/timeline',
              params: {
                runId: item.runId,
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              },
            };

      const subtitle = [slotId, run?.project ?? item.project, statusLabel]
        .filter(Boolean)
        .join(' · ');

      return {
        item,
        title,
        subtitle,
        live: activeRun,
        pulsing: lifecycleTone === 'running',
        statusLabel,
        statusTone,
        talkHref,
        timelineHref,
      };
    }

    const session = sessionsByKey.get(item.id);
    const live = session ? isLiveNativeSession(session) : false;
    const title = session ? session.name?.trim() || nativeSessionTitle(session) : item.title;
    const statusLabel = session ? session.state : 'offline';
    const sessionTone = session ? nativeSessionStateTone(session.state) : 'muted';
    const statusTone: WatchlistStatusTone =
      session?.state === 'running'
        ? 'running'
        : sessionTone === 'ok'
          ? 'ok'
          : sessionTone === 'warn'
            ? 'warn'
            : 'muted';
    const routeParams = nativeSessionRouteParams({
      id: item.sessionId,
      executionNodeId: item.executionNodeId,
    });

    return {
      item,
      title,
      subtitle: [item.executionNodeId, session?.cwd ?? item.slotId, statusLabel]
        .filter(Boolean)
        .join(' · '),
      live,
      pulsing: session?.state === 'running',
      statusLabel,
      statusTone,
      talkHref: {
        pathname: '/native',
        params: {
          ...routeParams,
          ...(item.runId ? { runId: item.runId } : {}),
        },
      },
    };
  });
}
