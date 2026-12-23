import type { TmuxWorkerRef, TmuxWorkerSummary, TmuxWorkerWatchEntry } from '@farmslot/protocol';
import { createTmuxWorkerWatchItem, Methods, tmuxWorkerRefsMatch } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import {
  listPinnedNativeSessions,
  listPinnedSlots,
  listPinnedWorkspaces,
} from '../../../utils/pinned-slots.js';
import {
  saveTerminalTransportFilter,
  saveTerminalWorkerFilter,
} from '../../../utils/terminal-split-storage.js';
import {
  encodeNativePaneKey,
  encodeWorkerTerminalRef,
  type LayoutMode,
  type NativeSessionPaneRef,
  removeNativeSessionPane,
  sameNativeSessionPane,
  selectActiveRunSlotIds,
  selectPinnedNativeSessionPanes,
  selectPinnedSlotIds,
  selectWatchlistTerminalRefs,
  selectWorkspaceRuns,
  type SessionTransportFilter,
  type TerminalPane,
  toggleNativeSessionPane,
  type WorkerPaneFilter,
} from '../split-view-model.js';

import type { SessionAlertItem, SessionAttentionFilter } from './attention-model.js';
import {
  refreshActiveRuns,
  saveSplitViewPreferences,
  saveSplitViewWatchItems,
  syncNativeAndCopilotQueries,
} from './persistence-controller.js';
import {
  isOnSessionsRoute,
  machineFilteredWorkers,
  maxSplitSlots,
  watchEntries,
} from './selectors.js';
import { watchlistTargets } from './session-directory-model.js';
import { splitPaneKey } from './session-identity.js';
import type { TerminalSplitViewHost } from './types.js';

export function openRunPane(host: TerminalSplitViewHost, runId: string): void {
  const max = maxSplitSlots(host);
  host._selectedRuns = [runId, ...host._selectedRuns.filter((id) => id !== runId)].slice(0, max);
  let remaining = Math.max(0, max - host._selectedRuns.length);
  host._selectedNativeSessions = host._selectedNativeSessions.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedNativeSessions.length);
  host._selectedWorkers = host._selectedWorkers.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedWorkers.length);
  host._selectedSlots = host._selectedSlots.slice(0, remaining);
  host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export async function showActiveRuns(host: TerminalSplitViewHost): Promise<void> {
  try {
    const active = await refreshActiveRuns(host);
    const activeRuns = selectActiveRunSlotIds(
      getState().fleet?.slots ?? [],
      active,
      host._globalFilters,
    );
    host._selectedRuns = selectWorkspaceRuns(active, host._globalFilters)
      .slice(0, 8)
      .map((run) => run.id);
    host._selectedSlots = activeRuns.slice(0, 8 - host._selectedRuns.length);
    host._selectedWorkers = [];
    host._selectedNativeSessions = [];
    host._layout = 'auto';
    host._expandedPane = null;
    saveSplitViewPreferences(host);
  } catch (err) {
    console.warn('[terminal-split-view] failed to open active run slots', err);
  }
}

export async function showPinnedSlots(host: TerminalSplitViewHost): Promise<void> {
  try {
    await refreshActiveRuns(host);
    const availableRuns = new Set(
      selectWorkspaceRuns(host._runs, host._globalFilters).map((run) => run.id),
    );
    host._selectedRuns = listPinnedWorkspaces()
      .flatMap((pin) => ('runId' in pin && availableRuns.has(pin.runId) ? [pin.runId] : []))
      .slice(0, 8);
    const pinned = selectPinnedSlotIds(
      getState().fleet?.slots ?? [],
      listPinnedSlots().map((pin) => pin.slotId),
      host._globalFilters,
    );
    host._selectedSlots = pinned.slice(0, 8 - host._selectedRuns.length);
    host._selectedNativeSessions = selectPinnedNativeSessionPanes(
      listPinnedNativeSessions(getResourceWorkspaceKey()),
      host._globalFilters,
      host._copilotSession,
      host._localGatewayMachine,
      Math.max(0, 8 - host._selectedRuns.length - host._selectedSlots.length),
    );
    host._selectedWorkers = [];
    host._layout = 'auto';
    host._expandedPane = null;
    saveSplitViewPreferences(host);
    syncNativeAndCopilotQueries(host);
  } catch (err) {
    console.warn('[terminal-split-view] failed to open pinned slots', err);
  }
}

export function closeAllDisplayedPanes(host: TerminalSplitViewHost): void {
  host._selectedRuns = [];
  host._selectedSlots = [];
  host._selectedWorkers = [];
  host._selectedNativeSessions = [];
  host._expandedPane = null;
  saveSplitViewPreferences(host);
  syncNativeAndCopilotQueries(host);
}

function isEditableNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as { tagName?: string; isContentEditable?: boolean };
  const tag = el.tagName?.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(el.isContentEditable);
}

function deepActiveElement(): unknown {
  if (typeof document === 'undefined') return null;
  let active: { shadowRoot?: { activeElement?: unknown } | null } | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement as typeof active;
  }
  return active;
}

/** The parts of a `keydown` the close-all shortcut reads. */
export type SplitViewKeyEvent = Pick<
  KeyboardEvent,
  'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'key' | 'code' | 'preventDefault'
> & { target: unknown; composedPath?: () => readonly unknown[] };

function isEditableEventTarget(event: SplitViewKeyEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.some(isEditableNode)) return true;
  return isEditableNode(event.target) || isEditableNode(deepActiveElement());
}

export function isCloseAllPanesShortcut(
  event: Pick<KeyboardEvent, 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'key' | 'code'>,
): boolean {
  return (
    event.altKey &&
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.code === 'KeyW' || event.key.toLowerCase() === 'w')
  );
}

export function handleSplitViewKeyDown(
  host: TerminalSplitViewHost,
  event: SplitViewKeyEvent,
): boolean {
  if (!host.isConnected || !isOnSessionsRoute()) return false;
  if (!isCloseAllPanesShortcut(event)) return false;
  if (isEditableEventTarget(event)) return false;
  const max = maxSplitSlots(host);
  const displayedCount = Math.min(
    host._selectedNativeSessions.length +
      host._selectedRuns.length +
      host._selectedWorkers.length +
      host._selectedSlots.slice(0, max).length,
    max,
  );
  if (displayedCount === 0) return false;
  event.preventDefault();
  closeAllDisplayedPanes(host);
  return true;
}

export function openWatchlist(host: TerminalSplitViewHost): void {
  const watchRefs = selectWatchlistTerminalRefs(
    watchlistTargets(watchEntries(host), machineFilteredWorkers(host)),
    host._hasCurrentWorkerSession,
  );
  const sameWatchlist =
    host._selectedSlots.filter(Boolean).length === 0 &&
    host._selectedNativeSessions.length === 0 &&
    host._selectedWorkers.length === watchRefs.length &&
    watchRefs.every((ref) =>
      host._selectedWorkers.some((selected) => tmuxWorkerRefsMatch(selected, ref)),
    );
  host._selectedRuns = [];
  host._selectedWorkers = sameWatchlist ? [] : watchRefs;
  host._selectedNativeSessions = [];
  host._selectedSlots = [];
  host._expandedPane = null;
  host._layout = 'auto';
  saveSplitViewPreferences(host);
}

export function handleSlotChange(host: TerminalSplitViewHost, index: number, e: Event): void {
  const value = (e.target as HTMLSelectElement).value;
  const updated = [...host._selectedSlots];
  if (value) {
    updated[index] = value;
  } else {
    updated.splice(index, 1);
  }
  host._selectedSlots = updated;
  host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export function handleLayoutChange(host: TerminalSplitViewHost, layout: LayoutMode): void {
  host._layout = layout;
  host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export function handlePaneExpand(
  host: TerminalSplitViewHost,
  e: CustomEvent<{ slotId?: string; runId?: string }>,
): void {
  const { slotId, runId } = e.detail;
  const key = slotId ? `slot:${slotId}` : runId ? `run:${runId}` : null;
  host._expandedPane = host._expandedPane === key ? null : key;
}

export function handleTerminalClose(
  host: TerminalSplitViewHost,
  e: CustomEvent<{ slotId?: string; runId?: string; worker?: TmuxWorkerRef }>,
): void {
  const { slotId, runId, worker } = e.detail;
  if (worker) {
    closeWorkerPane(host, worker);
    return;
  }
  if (!slotId && runId) {
    host._selectedRuns = host._selectedRuns.filter((id) => id !== runId);
    if (host._expandedPane === `run:${runId}`) host._expandedPane = null;
    saveSplitViewPreferences(host);
    return;
  }
  if (!slotId) return;
  host._selectedSlots = host._selectedSlots.filter((selected) => selected !== slotId);
  if (host._expandedPane === `slot:${slotId}`) host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export function removeSlot(host: TerminalSplitViewHost, index: number): void {
  const updated = [...host._selectedSlots];
  updated.splice(index, 1);
  host._selectedSlots = updated;
  saveSplitViewPreferences(host);
}

export function addSlotSelector(host: TerminalSplitViewHost): void {
  if (
    host._selectedSlots.length +
      host._selectedRuns.length +
      host._selectedWorkers.length +
      host._selectedNativeSessions.length <
    maxSplitSlots(host)
  ) {
    host._selectedSlots = [...host._selectedSlots, ''];
  }
}

export function setWorkerPaneFilter(host: TerminalSplitViewHost, filter: WorkerPaneFilter): void {
  host._workerPaneFilter = filter;
  saveTerminalWorkerFilter(filter);
}

export function setTransportFilter(
  host: TerminalSplitViewHost,
  filter: SessionTransportFilter,
): void {
  host._transportFilter = filter;
  saveTerminalTransportFilter(filter);
  syncNativeAndCopilotQueries(host);
}

export function toggleFoldedDirKey(host: TerminalSplitViewHost, key: string): void {
  const next = new Set(host._foldedDirKeys);
  if (!next.delete(key)) next.add(key);
  host._foldedDirKeys = next;
}

export function toggleAttentionFilter(
  host: TerminalSplitViewHost,
  filter: SessionAttentionFilter,
): void {
  host._attentionFilter = host._attentionFilter === filter ? 'all' : filter;
}

export function openSlotPane(host: TerminalSplitViewHost, slotId: string): void {
  const realSelectedSlots = host._selectedSlots.filter(Boolean);
  const existingCount =
    host._selectedNativeSessions.length +
    host._selectedRuns.length +
    host._selectedWorkers.length +
    realSelectedSlots.length;
  if (host._layout === '1x1' && existingCount >= 1 && !realSelectedSlots.includes(slotId)) {
    host._layout = 'auto';
  }
  const max = maxSplitSlots(host);
  host._selectedSlots = [slotId, ...realSelectedSlots.filter((id) => id !== slotId)].slice(0, max);
  let remaining = Math.max(0, max - host._selectedSlots.length);
  host._selectedNativeSessions = host._selectedNativeSessions.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedNativeSessions.length);
  host._selectedRuns = host._selectedRuns.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedRuns.length);
  host._selectedWorkers = host._selectedWorkers.slice(0, remaining);
  host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export function openAlertItem(host: TerminalSplitViewHost, item: SessionAlertItem): void {
  const { target } = item;
  if (target.kind === 'native') {
    toggleNativePane(host, target.ref);
    return;
  }
  if (target.kind === 'worker') {
    openWorkerPane(host, target.ref);
    return;
  }
  if (target.hasReviewWorkspace) {
    openRunPane(host, target.runId);
  } else if (target.slotId) {
    openSlotPane(host, target.slotId);
  }
}

export function openWorkerPane(host: TerminalSplitViewHost, ref: TmuxWorkerRef): void {
  host._focusedPane = splitPaneKey({ type: 'worker', ref });
  if (host._layout === '1x1' && host._selectedNativeSessions.length > 0) {
    host._layout = 'auto';
  }
  const max = maxSplitSlots(host);
  host._selectedWorkers = [
    ref,
    ...host._selectedWorkers.filter((candidate) => !tmuxWorkerRefsMatch(candidate, ref)),
  ].slice(0, Math.min(4, max));
  let remaining = Math.max(0, max - host._selectedWorkers.length);
  host._selectedNativeSessions = host._selectedNativeSessions.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedNativeSessions.length);
  host._selectedRuns = host._selectedRuns.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedRuns.length);
  host._selectedSlots = host._selectedSlots.slice(0, remaining);
  host._expandedPane = null;
  saveSplitViewPreferences(host);
}

export function closeWorkerPane(host: TerminalSplitViewHost, ref: TmuxWorkerRef): void {
  host._selectedWorkers = host._selectedWorkers.filter(
    (candidate) => !tmuxWorkerRefsMatch(candidate, ref),
  );
  if (host._expandedPane === splitPaneKey({ type: 'worker', ref })) host._expandedPane = null;
  saveSplitViewPreferences(host);
}

/** Close a tile that has no live `<terminal-view>` of its own to close it. */
export function closeUnmountedPane(
  host: TerminalSplitViewHost,
  pane: Exclude<TerminalPane, { type: 'native' }>,
): void {
  if (pane.type === 'worker') return closeWorkerPane(host, pane.ref);
  if (host._expandedPane === splitPaneKey(pane)) host._expandedPane = null;
  if (pane.type === 'slot') return removeSlot(host, pane.index);
  host._selectedRuns = host._selectedRuns.filter((id) => id !== pane.runId);
  saveSplitViewPreferences(host);
}

export function toggleWorkerWatch(host: TerminalSplitViewHost, worker: TmuxWorkerSummary): void {
  const id = encodeWorkerTerminalRef(worker.ref);
  const others = host._workerWatchItems.filter((item) => encodeWorkerTerminalRef(item.ref) !== id);
  saveSplitViewWatchItems(
    host,
    others.length < host._workerWatchItems.length
      ? others
      : [{ ...createTmuxWorkerWatchItem(worker), id }, ...others],
  );
}

export function removeWatchEntry(host: TerminalSplitViewHost, entry: TmuxWorkerWatchEntry): void {
  saveSplitViewWatchItems(
    host,
    host._workerWatchItems.filter(
      (item) => item.ref.nodeId !== entry.ref.nodeId || item.ref.session !== entry.ref.session,
    ),
  );
}

export function toggleNativePane(host: TerminalSplitViewHost, ref: NativeSessionPaneRef): void {
  if (host._selectedNativeSessions.some((item) => sameNativeSessionPane(item, ref))) {
    closeNativePane(host, ref);
    return;
  }
  const existingCount =
    host._selectedNativeSessions.length +
    host._selectedRuns.length +
    host._selectedWorkers.length +
    host._selectedSlots.filter(Boolean).length;
  if (host._layout === '1x1' && existingCount >= 1) {
    host._layout = 'auto';
  }
  const max = maxSplitSlots(host);
  host._selectedNativeSessions = toggleNativeSessionPane(host._selectedNativeSessions, ref, max);
  let remaining = Math.max(0, max - host._selectedNativeSessions.length);
  host._selectedRuns = host._selectedRuns.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedRuns.length);
  host._selectedWorkers = host._selectedWorkers.slice(0, remaining);
  remaining = Math.max(0, remaining - host._selectedWorkers.length);
  host._selectedSlots = host._selectedSlots.slice(0, remaining);
  host._expandedPane = null;
  saveSplitViewPreferences(host);
  syncNativeAndCopilotQueries(host);
}

export function closeNativePane(
  host: TerminalSplitViewHost,
  ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>,
): void {
  const key = encodeNativePaneKey(ref);
  host._selectedNativeSessions = removeNativeSessionPane(host._selectedNativeSessions, ref);
  if (host._expandedPane === key) host._expandedPane = null;
  saveSplitViewPreferences(host);
  syncNativeAndCopilotQueries(host);
}

export async function endWorkerSession(
  host: TerminalSplitViewHost,
  worker: TmuxWorkerSummary,
): Promise<void> {
  if (
    !gateway.isGlobalAdmin ||
    !worker.canEndSession ||
    !worker.pid ||
    host._endingSession ||
    !host._hasCurrentWorkerSession(worker.ref)
  ) {
    return;
  }
  const owner = getResourceWorkspaceKey();
  const connection = gateway.resourceConnectionId;
  const current = () =>
    host.isConnected &&
    getResourceWorkspaceKey() === owner &&
    gateway.resourceConnectionId === connection;
  if (
    !window.confirm(
      `End tmux session "${worker.ref.session}" on ${worker.ref.nodeId}?\n\nEvery pane and any programs running in this session will stop.`,
    )
  ) {
    return;
  }
  host._endingSession = `${worker.ref.nodeId}:${worker.ref.session}`;
  host._endSessionError = '';
  try {
    const inventory = host.workerQuery.requireReady();
    const target = encodeWorkerTerminalRef(worker.ref);
    const selected = inventory.workers.find(
      (candidate) => encodeWorkerTerminalRef(candidate.ref) === target,
    );
    if (!selected?.canEndSession || selected.pid !== worker.pid || !gateway.isGlobalAdmin) {
      throw new Error('The session changed. Review current worker inventory before acting.');
    }
    await gateway.request(Methods.TMUX_WORKER_END_SESSION, {
      worker: selected.ref,
      expectedPid: selected.pid,
    });
    if (!current()) return;
    const belongs = (ref: TmuxWorkerRef) =>
      ref.nodeId === worker.ref.nodeId && ref.session === worker.ref.session;
    host._selectedWorkers = host._selectedWorkers.filter((ref) => !belongs(ref));
    saveSplitViewWatchItems(
      host,
      host._workerWatchItems.filter((item) => !belongs(item.ref)),
    );
    saveSplitViewPreferences(host);
  } catch (error) {
    if (current()) host._endSessionError = error instanceof Error ? error.message : String(error);
  } finally {
    if (current()) host._endingSession = null;
  }
}
