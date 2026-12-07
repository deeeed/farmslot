import {
  type CopilotStatusResult,
  type GatewayStatusResult,
  Methods,
  type NativeSessionEvent,
  type RunGetResult,
  type TaskProgressResult,
} from '@farmslot/protocol';
import {
  nativeFollowGrew,
  nativeFollowScrolled,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import {
  getResourceCache,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
} from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { heldDataIsSaved, isSupersededRead } from '../../shared/resource-query-controller.js';
import type { ConversationArtifactItem } from '../native-artifacts-drawer.js';
import {
  resolveNativeWorkerRunId,
  runProgressQueryTarget,
  selectMatchingTaskProgress,
} from '../native-run-progress-model.js';

import type { NativeSessionViewState } from './native-session-view-state.js';
import { timelineDistance } from './native-session-view-types.js';

export function stopRunProgressObservation(host: NativeSessionViewState): void {
  host.runStop?.();
  host.runStop = undefined;
  host.runProgressStop?.();
  host.runProgressStop = undefined;
  host.observedRunId = undefined;
  host.observedProgressKey = undefined;
  host.observedRunCache = undefined;
  host.observedRunWorkspaceKey = undefined;
  host.observedProgressQuery = undefined;
  host.linkedRunProgressResult = undefined;
  host.retiredProgressData = undefined;
  host.runStripMemo = undefined;
  host.linkedRun = undefined;
  host.linkedRunProgress = undefined;
  host.linkedRunProgressStale = false;
  host.linkedRunProgressError = '';
  host.runStripExpanded = false;
}

export function syncTaskProgressObservation(host: NativeSessionViewState): void {
  const target = runProgressQueryTarget(host.linkedRun);
  const cache = host.observedRunCache;
  const workspaceKey = host.observedRunWorkspaceKey;
  const progressKey = target ? `${workspaceKey ?? ''}:${target.key}` : undefined;
  if (progressKey === host.observedProgressKey) {
    if (host.linkedRunProgressResult) {
      host.linkedRunProgress =
        host.linkedRunProgressResult === host.retiredProgressData
          ? null
          : selectMatchingTaskProgress(host.linkedRun, host.linkedRunProgressResult);
    }
    return;
  }
  const previousKey = host.observedProgressKey;
  host.runProgressStop?.();
  host.runProgressStop = undefined;
  host.observedProgressKey = progressKey;
  host.retiredProgressData = previousKey ? host.linkedRunProgressResult : undefined;
  host.linkedRunProgressResult = undefined;
  host.linkedRunProgress = undefined;
  host.linkedRunProgressStale = false;
  host.linkedRunProgressError = '';
  if (!target || !cache) {
    host.observedProgressQuery = undefined;
    return;
  }
  const query = resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, target.params);
  host.observedProgressQuery = query;
  host.runProgressStop = cache.observe(query, (state) => {
    if (host.observedProgressKey !== progressKey || host.observedRunCache !== cache) return;
    const raw = state.data;
    if (raw && raw === host.retiredProgressData) {
      host.linkedRunProgress = null;
      host.linkedRunProgressStale = false;
      host.linkedRunProgressError = isSupersededRead(state.error)
        ? ''
        : (state.error?.message ?? '');
      return;
    }
    if (raw) host.retiredProgressData = undefined;
    host.linkedRunProgressResult = raw;
    host.linkedRunProgress = selectMatchingTaskProgress(host.linkedRun, raw);
    host.linkedRunProgressStale = heldDataIsSaved(state, host.connected);
    host.linkedRunProgressError = isSupersededRead(state.error) ? '' : (state.error?.message ?? '');
  });
}

export function syncRunProgressObservation(host: NativeSessionViewState): void {
  const runId = host.compact
    ? undefined
    : resolveNativeWorkerRunId(host.worker, { fixedTarget: host.fixedTarget });
  const appState = getState();
  const workspaceAccess =
    appState.workspaceAccess && appState.workspaceAccess !== 'none'
      ? appState.workspaceAccess
      : getResourceWorkspaceAccess();
  const farmAccess = !host.fixture && workspaceAccess === 'farm';
  if (!runId || !farmAccess) {
    host.stopRunProgressObservation();
    return;
  }
  const cache = getResourceCache();
  const workspaceKey = getResourceWorkspaceKey();
  if (
    runId !== host.observedRunId ||
    cache !== host.observedRunCache ||
    workspaceKey !== host.observedRunWorkspaceKey
  ) {
    const changedRun = runId !== host.observedRunId;
    host.runStop?.();
    host.runStop = undefined;
    host.runProgressStop?.();
    host.runProgressStop = undefined;
    host.observedProgressKey = undefined;
    host.observedProgressQuery = undefined;
    host.linkedRunProgressResult = undefined;
    host.retiredProgressData = undefined;
    host.linkedRunProgress = undefined;
    host.linkedRunProgressStale = false;
    host.linkedRunProgressError = '';
    if (changedRun) host.runStripExpanded = false;
    host.observedRunId = runId;
    host.observedRunCache = cache;
    host.observedRunWorkspaceKey = workspaceKey;
    host.linkedRun = appState.runs?.find((row) => row.id === runId);
    if (cache) {
      const query = resourceQuery<RunGetResult>(Methods.RUN_GET, { runId });
      host.runStop = cache.observe(query, (state) => {
        if (
          host.observedRunId !== runId ||
          host.observedRunCache !== cache ||
          host.observedRunWorkspaceKey !== workspaceKey
        )
          return;
        host.linkedRun = state.data?.run ?? getState().runs?.find((row) => row.id === runId);
        host.syncTaskProgressObservation();
      });
    }
  } else if (!host.linkedRun) {
    const standIn = appState.runs?.find((row) => row.id === runId);
    if (standIn) host.linkedRun = standIn;
  }
  host.syncTaskProgressObservation();
}

export function syncCopilotObservation(host: NativeSessionViewState): void {
  const shouldObserve =
    !host.fixture &&
    !host.worker &&
    !host.fixedTarget &&
    !host.compact &&
    host.hasFarmWorkspaceAccess;
  host.copilotQuery.setQuery(
    shouldObserve ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}) : undefined,
  );
  host.gatewayStatusQuery.setQuery(
    !host.fixture && host.hasFarmWorkspaceAccess
      ? resourceQuery<GatewayStatusResult>(Methods.GATEWAY_STATUS)
      : undefined,
  );
  if (!shouldObserve) host.copilotSession = null;
}

/** A reader at the end keeps new output in view; one who scrolled up counts what arrived. */
export function followTimeline(host: NativeSessionViewState, before: number): void {
  // The DOM still shows the last render: opening an entry may have moved the reader off the end.
  const timeline = host.renderRoot.querySelector('.timeline');
  if (timeline && host.renderedRevision === host.revision) {
    host.follow = nativeFollowScrolled(host.follow, timelineDistance(timeline));
  }
  host.follow = nativeFollowGrew(host.follow, host.timeline().length - before);
  if (host.follow.following) void host.updateComplete.then(() => scrollTimelineToEnd(host));
}

export function scrollStreamingTails(host: NativeSessionViewState): void {
  if (typeof host.renderRoot?.querySelectorAll !== 'function') return;
  for (const box of host.renderRoot.querySelectorAll<HTMLElement>(
    '.tool-live-tail, .thinking-card.streaming .thinking-body',
  )) {
    if (box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight;
  }
}

export function scrollTimelineToEnd(host: NativeSessionViewState): void {
  const timeline = host.renderRoot.querySelector('.timeline');
  if (timeline) timeline.scrollTop = timeline.scrollHeight;
}

/**
 * Collapsing shrinks the content above its toggle; keep the toggle where the reader saw it.
 * At the top of the timeline there may not be enough content above to scroll back by: the
 * toggle then moves up only by the space that doesn't exist, and stays in view. Expanding
 * keeps the default, so the reader reads on from where the preview stopped.
 */
export async function toggleInPlace(
  host: NativeSessionViewState,
  target: EventTarget | null,
  collapsing: boolean,
  toggle: () => void,
): Promise<void> {
  const timeline = host.renderRoot.querySelector('.timeline');
  if (!collapsing || !(target instanceof Element) || !timeline) return toggle();
  const before = target.getBoundingClientRect().top;
  toggle();
  await host.updateComplete;
  if (target.isConnected) timeline.scrollTop += target.getBoundingClientRect().top - before;
}

/**
 * Co-Pilot's panel can scroll the composer out of sight (short window, settings open), so a
 * request the operator has not seen yet scrolls its approval controls into view.
 */
export function revealNewRequests(
  host: NativeSessionViewState,
  previous: readonly NativeSessionEvent[] | undefined,
): void {
  if (host.navigationRoute !== 'copilot') return;
  const seen = new Set((previous ?? []).map((event) => event.request?.id));
  const unseen = host.requests.find((event) => event.request && !seen.has(event.request.id));
  if (!unseen?.request) return;
  // Align the request's end: its answer controls are last, and a long request can exceed the view.
  const id = unseen.request.id;
  [...host.renderRoot.querySelectorAll<HTMLElement>('.request')]
    .find((element) => element.dataset.requestId === id)
    ?.scrollIntoView({ block: 'end' });
}

export function scrollToArtifact(
  host: NativeSessionViewState,
  item: ConversationArtifactItem,
): void {
  host.artifactsDrawerOpen = false;
  host.highlightedArtifactEntryKey = item.entryKey;
  if (host.artifactHighlightTimer) clearTimeout(host.artifactHighlightTimer);
  host.artifactHighlightTimer = setTimeout(() => {
    host.highlightedArtifactEntryKey = undefined;
  }, 1800);
  const escapedKey =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(item.cardKey)
      : item.cardKey.replace(/"/g, '\\"');
  const cardTarget = host.renderRoot?.querySelector<HTMLElement>(
    `native-interactive-card[data-card-key="${escapedKey}"]`,
  );
  const target =
    cardTarget ??
    host.renderRoot?.querySelector<HTMLElement>(`article[data-sequence="${item.entryKey}"]`);
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}
