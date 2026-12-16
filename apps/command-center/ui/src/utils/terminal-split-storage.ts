import type { TmuxWorkerRef, TmuxWorkerWatchItem } from '@farmslot/protocol';

import { parsePaneOrder } from '../components/terminal/split-view/pane-order.js';
import {
  parseSessionTints,
  type SessionTintId,
  type SessionTints,
} from '../components/terminal/split-view/session-tint.js';
import {
  isSessionTransportFilter,
  isWorkerPaneFilter,
  LAYOUT_KEY,
  type LayoutMode,
  NATIVE_PANES_KEY,
  type NativeSessionPaneRef,
  parseNativeSessionPanes,
  parseWatchItems,
  parseWorkerRefs,
  RUN_PANES_KEY,
  SESSION_TRANSPORT_FILTER_KEY,
  type SessionTransportFilter,
  STORAGE_KEY,
  WORKER_FILTER_KEY,
  WORKER_PANES_KEY,
  WORKER_WATCHLIST_KEY,
  type WorkerPaneFilter,
} from '../components/terminal/split-view-model.js';

import { safeLsGet, safeLsRemove, safeLsSet } from './storage.js';

const VALID_LAYOUTS: readonly LayoutMode[] = ['auto', '1x1', '2x1', '2x2', '3x2', '4x2'];

export const SESSIONS_CATALOG_EXPANDED_KEY = 'farmslot:split-view:sessions-catalog-expanded';
export const PANE_ORDER_KEY = 'farmslot:split-view:pane-order';
export const SESSION_TINTS_KEY = 'farmslot:split-view:session-tints:v1';

export interface LoadedTerminalSplitPreferences {
  reset: boolean;
  selectedSlots?: string[];
  selectedRuns: string[];
  selectedWorkers: TmuxWorkerRef[];
  selectedNativeSessions?: NativeSessionPaneRef[];
  workerWatchItems: TmuxWorkerWatchItem[];
  workerPaneFilter?: WorkerPaneFilter;
  transportFilter?: SessionTransportFilter;
  layout?: LayoutMode;
  sessionsCatalogExpanded?: boolean;
  paneOrder: string[];
  sessionTints: Record<string, SessionTintId>;
}

export interface TerminalSplitPreferencesSnapshot {
  selectedRuns: readonly string[];
  selectedSlots: readonly string[];
  selectedWorkers: readonly TmuxWorkerRef[];
  selectedNativeSessions: readonly NativeSessionPaneRef[];
  layout: LayoutMode;
  workerPaneFilter: WorkerPaneFilter;
  transportFilter: SessionTransportFilter;
}

export function resetTerminalSplitStorage(): void {
  safeLsRemove(STORAGE_KEY);
  safeLsRemove(RUN_PANES_KEY);
  safeLsRemove(WORKER_PANES_KEY);
  safeLsRemove(NATIVE_PANES_KEY);
  safeLsRemove(WORKER_WATCHLIST_KEY);
  safeLsRemove(WORKER_FILTER_KEY);
  safeLsRemove(SESSION_TRANSPORT_FILTER_KEY);
  safeLsRemove(SESSIONS_CATALOG_EXPANDED_KEY);
  safeLsRemove(PANE_ORDER_KEY);
  safeLsRemove(SESSION_TINTS_KEY);
}

export function loadTerminalSplitPreferences(options: {
  includeNativePanes: boolean;
}): LoadedTerminalSplitPreferences {
  try {
    let selectedSlots: string[] | undefined;
    const saved = safeLsGet(STORAGE_KEY);
    if (saved) {
      const parsed: unknown = JSON.parse(saved);
      if (Array.isArray(parsed)) selectedSlots = parsed as string[];
    }
    const savedRuns: unknown = JSON.parse(safeLsGet(RUN_PANES_KEY) ?? '[]');
    const selectedRuns = Array.isArray(savedRuns)
      ? savedRuns.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const selectedWorkers = parseWorkerRefs(safeLsGet(WORKER_PANES_KEY));
    const selectedNativeSessions = options.includeNativePanes
      ? parseNativeSessionPanes(safeLsGet(NATIVE_PANES_KEY))
      : undefined;
    const workerWatchItems = parseWatchItems(safeLsGet(WORKER_WATCHLIST_KEY));
    const workerFilter = safeLsGet(WORKER_FILTER_KEY);
    const transportFilter = safeLsGet(SESSION_TRANSPORT_FILTER_KEY);
    const layout = safeLsGet(LAYOUT_KEY);
    const catalogExpandedRaw = safeLsGet(SESSIONS_CATALOG_EXPANDED_KEY);
    const sessionsCatalogExpanded =
      catalogExpandedRaw === 'true' ? true : catalogExpandedRaw === 'false' ? false : undefined;

    return {
      reset: false,
      ...(selectedSlots !== undefined ? { selectedSlots } : {}),
      selectedRuns,
      selectedWorkers,
      ...(selectedNativeSessions !== undefined ? { selectedNativeSessions } : {}),
      workerWatchItems,
      ...(isWorkerPaneFilter(workerFilter) ? { workerPaneFilter: workerFilter } : {}),
      ...(isSessionTransportFilter(transportFilter) ? { transportFilter } : {}),
      ...(layout && VALID_LAYOUTS.includes(layout as LayoutMode)
        ? { layout: layout as LayoutMode }
        : {}),
      ...(sessionsCatalogExpanded !== undefined ? { sessionsCatalogExpanded } : {}),
      paneOrder: parsePaneOrder(safeLsGet(PANE_ORDER_KEY)),
      sessionTints: parseSessionTints(safeLsGet(SESSION_TINTS_KEY)),
    };
  } catch (err) {
    // Local terminal layout preferences are recoverable. Clear only the
    // terminal preferences so a corrupt browser cache cannot break the page.
    console.warn('[terminal-split-view] resetting corrupt local terminal preferences', err);
    resetTerminalSplitStorage();
    return {
      reset: true,
      selectedSlots: [],
      selectedRuns: [],
      selectedWorkers: [],
      ...(options.includeNativePanes ? { selectedNativeSessions: [] } : {}),
      workerWatchItems: [],
      transportFilter: 'all',
      paneOrder: [],
      sessionTints: {},
    };
  }
}

export function saveTerminalSplitPreferences(snapshot: TerminalSplitPreferencesSnapshot): void {
  safeLsSet(RUN_PANES_KEY, JSON.stringify(snapshot.selectedRuns));
  safeLsSet(STORAGE_KEY, JSON.stringify(snapshot.selectedSlots));
  safeLsSet(WORKER_PANES_KEY, JSON.stringify(snapshot.selectedWorkers));
  safeLsSet(NATIVE_PANES_KEY, JSON.stringify(snapshot.selectedNativeSessions));
  safeLsSet(LAYOUT_KEY, snapshot.layout);
  safeLsSet(WORKER_FILTER_KEY, snapshot.workerPaneFilter);
  safeLsSet(SESSION_TRANSPORT_FILTER_KEY, snapshot.transportFilter);
}

export function saveTerminalNativePanes(panes: readonly NativeSessionPaneRef[]): boolean {
  return safeLsSet(NATIVE_PANES_KEY, JSON.stringify(panes));
}

export function saveTerminalWatchlist(items: readonly TmuxWorkerWatchItem[]): boolean {
  return safeLsSet(WORKER_WATCHLIST_KEY, JSON.stringify(items));
}

export function saveTerminalWorkerFilter(filter: WorkerPaneFilter): boolean {
  return safeLsSet(WORKER_FILTER_KEY, filter);
}

export function saveTerminalTransportFilter(filter: SessionTransportFilter): boolean {
  return safeLsSet(SESSION_TRANSPORT_FILTER_KEY, filter);
}

export function saveTerminalSessionsCatalogExpanded(expanded: boolean): boolean {
  return safeLsSet(SESSIONS_CATALOG_EXPANDED_KEY, String(expanded));
}

export function saveTerminalPaneOrder(order: readonly string[]): boolean {
  return safeLsSet(PANE_ORDER_KEY, JSON.stringify(order));
}

export function saveTerminalSessionTints(tints: SessionTints): boolean {
  return safeLsSet(SESSION_TINTS_KEY, JSON.stringify(tints));
}
