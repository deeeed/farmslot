import {
  type RunListRow,
  searchSessions,
  sessionControlPlaneKey,
  type TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  isCopilotSessionActive,
  partitionStandaloneNativeSessions,
  reconcileTerminalWatchlist,
  workerDescription,
  type WorkerPaneFilter,
  workerTitle,
} from '../split-view-model.js';

import {
  classifyCopilotAttention,
  classifyNativeSessionAttention,
  classifyRunAttention,
  matchesAttentionFilter,
  type SessionAttentionStatus,
  type SessionsAttentionSummary,
} from './attention-model.js';
import { summarizeSessionsAttention } from './attention-summary.js';
import {
  filteredActiveRuns,
  filteredWorkers,
  machineFilteredWorkers,
  matchesWorkerSearch,
  readCachedNativeActivity,
  watchEntries,
  workerFilterCounts,
} from './selectors.js';
import {
  groupTmuxSessions,
  type TmuxDirectorySession,
  tmuxSessionKey,
} from './session-directory-model.js';
import type { NativeSessionMatch } from './session-tree-renderers.js';
import type { TerminalSplitViewHost } from './types.js';

export interface CatalogViewData {
  isFiltered: boolean;
  totalCount: number;
  matchingCount: number;
  showNative: boolean;
  showTmux: boolean;
  nativeCount: number;
  tmuxCount: number;
  closedNativeCount: number;
  counts: Record<WorkerPaneFilter, number>;
  summary: SessionsAttentionSummary;
  readErrorSummary?: string;
  copilotActive: boolean;
  copilotMatches: boolean;
  copilotAttention?: SessionAttentionStatus;
  matchingNative: NativeSessionMatch[];
  /** `matchingNative` is a search result, best match first. */
  nativeRanked: boolean;
  matchingAttentionRuns: Array<{ run: RunListRow; attention: SessionAttentionStatus }>;
  tmuxSessions: TmuxDirectorySession[];
}

function resolveReadErrorSummary(host: TerminalSplitViewHost): string | undefined {
  if (host._workerListError) return host._workerListError;
  if (host._endSessionError) return host._endSessionError;
  const obs = host._workerObservation;
  if (obs.error?.message) return obs.error.message;
  const failedNodes = obs.data?.nodes.filter((node) => !node.ok) ?? [];
  if (failedNodes.length === 0) return undefined;
  return failedNodes
    .map((node) => `${node.nodeId}: ${node.error ?? 'worker inventory unavailable'}`)
    .join('; ');
}

function copilotMatchesWorkerSearch(host: TerminalSplitViewHost, copilotActive: boolean): boolean {
  if (!copilotActive || !host._copilotSession) return false;
  return matchesWorkerSearch(
    host._workerSearch,
    [
      'co-pilot',
      'copilot',
      'native',
      host._copilotSession.runner,
      host._copilotSession.model,
      host._copilotSession.status,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

function resolveCopilotAttention(
  host: TerminalSplitViewHost,
  copilotActive: boolean,
): SessionAttentionStatus | undefined {
  if (!copilotActive || !host._copilotSession) return undefined;
  const target = host._copilotSession.nativeSession;
  const linked = target?.sessionId
    ? host._nativeSessions.find(
        (item) =>
          item.id === target.sessionId &&
          item.executionNodeId === (target.executionNodeId ?? 'local'),
      )
    : undefined;
  const hint = target?.sessionId
    ? readCachedNativeActivity({
        sessionId: target.sessionId,
        executionNodeId: target.executionNodeId ?? 'local',
      })
    : undefined;
  return classifyCopilotAttention(host._copilotSession, linked, {
    ...hint,
    nowMs: host._attentionNow,
  });
}

function collectMatchingAttentionRuns(
  host: TerminalSplitViewHost,
  activeRuns: readonly RunListRow[],
): Array<{ run: RunListRow; attention: SessionAttentionStatus }> {
  if (host._attentionFilter === 'all') return [];
  return activeRuns
    .map((run) => ({
      run,
      attention: classifyRunAttention(run, {
        nativeSessions: host._nativeSessions,
        nativeActivity: readCachedNativeActivity,
        nowMs: host._attentionNow,
      }),
    }))
    .filter(({ run, attention }) => {
      if (!matchesAttentionFilter(attention.kind, host._attentionFilter)) return false;
      const haystack = `${run.slotId ?? ''} ${run.ticketOrPr} ${run.project} ${run.status} ${attention.label}`;
      return matchesWorkerSearch(host._workerSearch, haystack);
    });
}

function isLinkedToActiveRun(
  linkedRunId: string | undefined,
  linkedSlotId: string | undefined,
  activeRunIds: ReadonlySet<string>,
  activeSlotIds: ReadonlySet<string>,
): boolean {
  return Boolean(
    (linkedRunId && activeRunIds.has(linkedRunId)) ||
    (linkedSlotId && activeSlotIds.has(linkedSlotId)),
  );
}

function visibleTmuxSessions(
  host: TerminalSplitViewHost,
  sessions: TmuxDirectorySession[],
  watches: TmuxWorkerWatchEntry[],
  activeRuns: readonly RunListRow[],
): TmuxDirectorySession[] {
  if (host._attentionFilter === 'all') {
    const matches = new Set(
      [...watchEntries(host, watches), ...filteredWorkers(host)].map(({ ref }) =>
        tmuxSessionKey(ref),
      ),
    );
    return sessions.filter(({ ref }) => matches.has(tmuxSessionKey(ref)));
  }
  const runIds = new Set(activeRuns.map((run) => run.id));
  const slotIds = new Set(activeRuns.flatMap((run) => (run.slotId ? [run.slotId] : [])));
  return sessions.filter(({ worker, workers, attention, watchEntry }) => {
    if (!worker || !matchesAttentionFilter(attention.kind, host._attentionFilter)) return false;
    if (
      isLinkedToActiveRun(
        worker.linkedRunId ?? watchEntry?.item.linkedRunId,
        worker.linkedSlotId ?? watchEntry?.item.linkedSlotId,
        runIds,
        slotIds,
      )
    )
      return false;
    return workers.some((pane) =>
      matchesWorkerSearch(host._workerSearch, `${workerTitle(pane)} ${workerDescription(pane)}`),
    );
  });
}

export function collectCatalogViewData(host: TerminalSplitViewHost): CatalogViewData {
  const hasSearch = host._workerSearch.trim().length > 0;
  const attentionActive = host._attentionFilter !== 'all';
  const isFiltered = hasSearch || attentionActive || host._transportFilter !== 'all';

  const allMachineWorkers = machineFilteredWorkers(host);
  const reconciledWatch = reconcileTerminalWatchlist(host._workerWatchItems, allMachineWorkers);
  const sessions = groupTmuxSessions(allMachineWorkers, reconciledWatch);
  const counts = workerFilterCounts(sessions);
  const activeRuns = filteredActiveRuns(host);
  const copilotActive = isCopilotSessionActive(host._copilotSession);
  const { active: activeNative, closed: closedNative } = partitionStandaloneNativeSessions(
    host._nativeSessions,
    host._globalFilters,
    host._copilotSession,
    host._localGatewayMachine,
  );
  const standaloneNative = host._showClosedNative
    ? [...activeNative, ...closedNative]
    : activeNative;

  // Summarize only live active sessions so closed/failed history never inflates Needs input or alert chips.
  const summary = summarizeSessionsAttention({
    standaloneNative: activeNative,
    copilotSession: host._copilotSession,
    copilotActive,
    allNativeSessions: host._nativeSessions,
    tmuxWorkers: sessions.flatMap(({ worker }) => (worker ? [worker] : [])),
    activeRuns,
    selectedNativeSessions: host._selectedNativeSessions,
    selectedRuns: host._selectedRuns,
    selectedWorkers: host._selectedWorkers,
    selectedSlots: host._selectedSlots,
    nativeActivity: readCachedNativeActivity,
    nowMs: host._attentionNow,
  });

  const copilotAttention = resolveCopilotAttention(host, copilotActive);
  // With an attention filter on, closed sessions never qualify.
  const searched = searchSessions({
    active: activeNative,
    closed: attentionActive ? [] : closedNative,
    showClosed: host._showClosedNative,
    query: host._workerSearch,
    answer: host._sessionSearch.answer,
  });
  const copilotTarget = host._copilotSession?.nativeSession;
  // One Co-Pilot row: a server hit on its native session matches it like local text does.
  const copilotHit = Boolean(
    copilotActive &&
    copilotTarget?.sessionId &&
    hasSearch &&
    host._sessionSearch.answer?.hits.has(
      sessionControlPlaneKey(copilotTarget.executionNodeId ?? 'local', copilotTarget.sessionId),
    ),
  );
  const copilotMatches =
    (copilotHit || copilotMatchesWorkerSearch(host, copilotActive)) &&
    (!copilotAttention || matchesAttentionFilter(copilotAttention.kind, host._attentionFilter));

  const matchingNative = searched.sessions
    .map((session) => ({
      session,
      cue: searched.cues.get(sessionControlPlaneKey(session.executionNodeId, session.id)),
      attention: classifyNativeSessionAttention(session, {
        ...readCachedNativeActivity({
          sessionId: session.id,
          executionNodeId: session.executionNodeId,
        }),
        nowMs: host._attentionNow,
      }),
    }))
    .filter(({ attention }) => matchesAttentionFilter(attention.kind, host._attentionFilter));

  const tmuxSessions = visibleTmuxSessions(host, sessions, reconciledWatch, activeRuns);
  const matchingAttentionRuns = collectMatchingAttentionRuns(host, activeRuns);
  // While filtering by attention, show matching items across both transports without mutating saved filter choice.
  const showNative = attentionActive || host._transportFilter !== 'tmux';
  const showTmux = attentionActive || host._transportFilter !== 'native';
  const nativeCount = standaloneNative.length + (copilotActive ? 1 : 0);
  const tmuxCount = sessions.length;
  const totalCount = nativeCount + tmuxCount + (attentionActive ? matchingAttentionRuns.length : 0);
  const visibleNativeCount = showNative ? matchingNative.length + (copilotMatches ? 1 : 0) : 0;
  const visibleTmuxCount = showTmux ? tmuxSessions.length : 0;
  const matchingCount = visibleNativeCount + visibleTmuxCount + matchingAttentionRuns.length;

  return {
    isFiltered,
    totalCount,
    matchingCount,
    showNative,
    showTmux,
    nativeCount,
    tmuxCount,
    closedNativeCount: closedNative.length,
    counts,
    summary,
    readErrorSummary: showTmux ? resolveReadErrorSummary(host) : undefined,
    copilotActive,
    copilotMatches,
    copilotAttention,
    matchingNative,
    nativeRanked: searched.ranked,
    matchingAttentionRuns,
    tmuxSessions,
  };
}
