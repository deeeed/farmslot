import {
  type RunListRow,
  searchSessions,
  sessionControlPlaneKey,
  type TmuxWorkerSummary,
  type TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  encodeWorkerTerminalRef,
  isCopilotSessionActive,
  partitionStandaloneNativeSessions,
  reconcileTerminalWatchlist,
  watchEntryDescription,
  watchEntryTitle,
  workerDescription,
  type WorkerPaneFilter,
  workerTitle,
} from '../split-view-model.js';

import {
  classifyCopilotAttention,
  classifyNativeSessionAttention,
  classifyRunAttention,
  classifyTmuxWorkerAttention,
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
  visibleWatchEntries: ReturnType<typeof watchEntries>;
  visibleLiveUnwatched: TmuxWorkerSummary[];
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

function collectVisibleTmuxWorkers(
  host: TerminalSplitViewHost,
  allMachineWorkers: readonly TmuxWorkerSummary[],
  reconciledWatch: readonly TmuxWorkerWatchEntry[],
  activeRuns: readonly RunListRow[],
  attentionActive: boolean,
): {
  visibleWatchEntries: ReturnType<typeof watchEntries>;
  visibleLiveUnwatched: TmuxWorkerSummary[];
} {
  const activeRunIds = new Set(activeRuns.map((run) => run.id));
  const activeSlotIds = new Set(
    activeRuns.map((run) => run.slotId).filter((slotId): slotId is string => Boolean(slotId)),
  );

  const baseWatchEntries = attentionActive
    ? reconciledWatch.filter((entry) =>
        matchesWorkerSearch(
          host._workerSearch,
          `${watchEntryTitle(entry)} ${watchEntryDescription(entry)}`,
        ),
      )
    : watchEntries(host, reconciledWatch);
  const visibleWatchEntries = attentionActive
    ? baseWatchEntries.filter((entry) => {
        // A watched pane that is gone has no state to filter by, so it is not an idle session.
        if (!entry.worker) return false;
        const linkedRunId = entry.worker.linkedRunId ?? entry.item.linkedRunId;
        const linkedSlotId = entry.worker.linkedSlotId ?? entry.item.linkedSlotId;
        if (isLinkedToActiveRun(linkedRunId, linkedSlotId, activeRunIds, activeSlotIds)) {
          return false;
        }
        return matchesAttentionFilter(
          classifyTmuxWorkerAttention(entry.worker).kind,
          host._attentionFilter,
        );
      })
    : baseWatchEntries;

  const baseLiveWorkers = attentionActive
    ? allMachineWorkers.filter((worker) =>
        matchesWorkerSearch(
          host._workerSearch,
          `${workerTitle(worker)} ${workerDescription(worker)}`,
        ),
      )
    : filteredWorkers(host);
  const watched = new Set(host._workerWatchItems.map((item) => encodeWorkerTerminalRef(item.ref)));
  const visibleLiveUnwatched = baseLiveWorkers.filter((worker) => {
    if (watched.has(encodeWorkerTerminalRef(worker.ref))) return false;
    if (!attentionActive) return true;
    if (isLinkedToActiveRun(worker.linkedRunId, worker.linkedSlotId, activeRunIds, activeSlotIds)) {
      return false;
    }
    return matchesAttentionFilter(classifyTmuxWorkerAttention(worker).kind, host._attentionFilter);
  });

  return { visibleWatchEntries, visibleLiveUnwatched };
}

export function collectCatalogViewData(host: TerminalSplitViewHost): CatalogViewData {
  const hasSearch = host._workerSearch.trim().length > 0;
  const attentionActive = host._attentionFilter !== 'all';
  const isFiltered = hasSearch || attentionActive || host._transportFilter !== 'all';

  const counts = workerFilterCounts(host);
  const allMachineWorkers = machineFilteredWorkers(host);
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
    tmuxWorkers: allMachineWorkers,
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

  // One join of starred sessions to live panes serves the rows and the total.
  const reconciledWatch = reconcileTerminalWatchlist(host._workerWatchItems, allMachineWorkers);
  const { visibleWatchEntries, visibleLiveUnwatched } = collectVisibleTmuxWorkers(
    host,
    allMachineWorkers,
    reconciledWatch,
    activeRuns,
    attentionActive,
  );

  const matchingAttentionRuns = collectMatchingAttentionRuns(host, activeRuns);
  // While filtering by attention, show matching items across both transports without mutating saved filter choice.
  const showNative = attentionActive || host._transportFilter !== 'tmux';
  const showTmux = attentionActive || host._transportFilter !== 'native';
  const nativeCount = standaloneNative.length + (copilotActive ? 1 : 0);
  // A starred session whose pane is gone still lists a row, so it counts toward the total too.
  const unavailableStarred = reconciledWatch.filter((entry) => !entry.live).length;
  const tmuxCount = counts.all + unavailableStarred;
  const totalCount = nativeCount + tmuxCount + (attentionActive ? matchingAttentionRuns.length : 0);
  const visibleNativeCount = showNative ? matchingNative.length + (copilotMatches ? 1 : 0) : 0;
  const visibleTmuxCount = showTmux ? visibleWatchEntries.length + visibleLiveUnwatched.length : 0;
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
    visibleWatchEntries,
    visibleLiveUnwatched,
  };
}
