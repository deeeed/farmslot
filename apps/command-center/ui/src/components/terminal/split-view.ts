import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import type {
  CopilotRuntimeSession,
  CopilotStatusResult,
  NativeSessionInfo,
  NativeSessionListResult,
  RunListResult,
  RunListRow,
  SlotStatus,
  TmuxWorkerListResult,
  TmuxWorkerRef,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
  TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import {
  createTmuxWorkerWatchItem,
  flattenTmuxWorkers,
  mergeRunsById,
  Methods,
  sourceObservationAge,
  tmuxWorkerRefsMatch,
} from '@farmslot/protocol';
import {
  nativeObservationQuery,
  resourceQuery,
  type ResourceQueryState,
} from '@farmslot/protocol/client-cache';
import { nativeWorkerTabs } from '@farmslot/review-dispatch';

import './terminal-view.js';
import '../chat/native-session-view.js';
import '../shared/workspace-pin.js';
import '../shared/hydrating-placeholder.js';

import { gateway } from '../../gateway-client.js';
import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { type AppState, getState, isHydrating, subscribe } from '../../state.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import {
  defaultNativeSessionPinLabel,
  listPinnedNativeSessions,
  listPinnedSlots,
  listPinnedWorkspaces,
} from '../../utils/pinned-slots.js';
import { hashParams, parseHashRoute } from '../../utils/url-state.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  encodeNativePaneKey,
  encodeNativePaneUrlEntry,
  encodeWorkerTerminalRef,
  ensureLayoutFitsPanes,
  filterSlotsByGlobalFilters,
  isCopilotSessionActive,
  isFarmslotWatchEntry,
  isFarmslotWorker,
  isSessionsRoute,
  isSessionTransportFilter,
  isWorkerPaneFilter,
  LAYOUT_KEY,
  layoutCapacity,
  type LayoutMode,
  NATIVE_PANES_FIELD,
  NATIVE_PANES_KEY,
  nativeSessionHref,
  type NativeSessionPaneRef,
  nativeSessionSearchText,
  nativeSessionTitle,
  parseNativeSessionPanes,
  parseWatchItems,
  parseWorkerRefs,
  parseWorkerRouteParam,
  partitionStandaloneNativeSessions,
  reconcileNativePanesFromUrl,
  reconcileTerminalWatchlist,
  removeNativeSessionPane,
  resolveLocalGatewayMachine,
  resolveNativePaneHeaderInfo,
  RUN_PANES_KEY,
  sameNativeSessionPane,
  selectActiveRunSlotIds,
  selectPinnedNativeSessionPanes,
  selectPinnedSlotIds,
  selectWatchlistTerminalRefs,
  selectWorkspaceRuns,
  SESSION_TRANSPORT_FILTER_KEY,
  sessionsEmptyMessage,
  type SessionTransportFilter,
  shouldRenderWorkerTerminal,
  SHOW_CLOSED_NATIVE_FIELD,
  STORAGE_KEY,
  type TerminalPane,
  toggleNativeSessionPane,
  watchEntryDescription,
  watchEntryTitle,
  WORKER_FILTER_KEY,
  WORKER_PANES_KEY,
  WORKER_WATCHLIST_KEY,
  workerDescription,
  type WorkerPaneFilter,
  workerTitle,
} from './split-view-model.js';

const waitForCurrentWorkerInventory = () => false;

@customElement('terminal-split-view')
export class TerminalSplitView extends LitElement {
  @property({ type: String }) initialSlot = '';
  @property() initialRun = '';
  @state() private _selectedRuns: string[] = [];
  @state() private _runs: RunListRow[] = [];
  @state() private _selectedContexts: Record<string, string> = {};

  @state() private _availableSlots: string[] = [];
  @state() private _selectedSlots: string[] = [];
  @state() private _selectedWorkers: TmuxWorkerRef[] = [];
  @state() private _selectedNativeSessions: NativeSessionPaneRef[] = [];
  @state() private _layout: LayoutMode = 'auto';
  @state() private _expandedPane: string | null = null;
  @state() private _hydrating = false;
  @state() private _tmuxWorkers: TmuxWorkerSummary[] = [];
  @state() private _workerWatchItems: TmuxWorkerWatchItem[] = [];
  @state() private _workerListError = '';
  @state() private _workerSearch = '';
  @state() private _endingSession: string | null = null;
  @state() private _endSessionError = '';
  @state() private _workerPaneFilter: WorkerPaneFilter = 'adhoc';
  @state() private _transportFilter: SessionTransportFilter = 'all';
  @state() private _showClosedNative = false;
  @state() private _nativeSessions: NativeSessionInfo[] = [];
  @state() private _copilotSession: CopilotRuntimeSession | null = null;
  @state() private _localGatewayMachine?: string;

  private _nativePanesRestoredFromUrl = false;

  private _isOnSessionsRoute(): boolean {
    if (typeof location === 'undefined') return true;
    const { route, params } = parseHashRoute();
    return isSessionsRoute(route) && params.get('view') !== 'new';
  }

  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      SHOW_CLOSED_NATIVE_FIELD,
      () => this._showClosedNative,
      (value) => {
        this._showClosedNative = value;
      },
    ),
    (() => {
      let previous = '';
      return {
        restore: (values) => {
          if (!this._isOnSessionsRoute()) return false;
          const entries = values.get(NATIVE_PANES_FIELD);
          const next = reconcileNativePanesFromUrl(entries, this._selectedNativeSessions);
          const nextSnapshot = JSON.stringify(next.map(encodeNativePaneUrlEntry));
          const changed =
            JSON.stringify(this._selectedNativeSessions.map(encodeNativePaneUrlEntry)) !==
            nextSnapshot;
          previous = nextSnapshot;
          if (entries.length > 0) {
            this._nativePanesRestoredFromUrl = true;
            this._layout = ensureLayoutFitsPanes(this._layout, next.length);
          }
          if (changed) {
            this._selectedNativeSessions = next;
            localStorage.setItem(NATIVE_PANES_KEY, JSON.stringify(next));
            if (this.isConnected) this._syncNativeAndCopilotQueries();
          }
          return changed;
        },
        persist: (values) => {
          if (!this._isOnSessionsRoute()) return;
          const encoded = this._selectedNativeSessions.map(encodeNativePaneUrlEntry);
          const snapshot = JSON.stringify(encoded);
          if (snapshot !== previous) {
            previous = snapshot;
            values.set(NATIVE_PANES_FIELD, encoded);
          }
        },
      };
    })(),
  ]);

  private _unsubState?: () => void;
  private _unsubResourceCache?: () => void;
  private readonly activeRunsQuery = new ResourceQueryController<RunListResult>(this, () => {
    this._syncRuns(getState());
  });
  private readonly copilotQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (state) => {
      this._copilotSession = this.copilotQuery.belongsToWorkspace
        ? (state.data?.session ?? null)
        : null;
    },
  );
  private readonly nativeSessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (state) => {
      this._nativeSessions = this.nativeSessionsQuery.belongsToWorkspace
        ? (state.data?.sessions ?? [])
        : [];
    },
  );
  @state() private _workerObservation: ResourceQueryState<TmuxWorkerListResult> = {
    status: 'loading',
  };
  private _workerOwner?: string;
  private _workerConnection?: string | number;
  private _workerInventoryVerified = false;
  private _workerSessions = new Set<string>();
  private _focusedEndSession?: HTMLButtonElement;
  private _workerNodesWithoutObservation = new Set<string>();
  private _renderedWorkerScope?: string;
  private _workerAgeTimer?: ReturnType<typeof setInterval>;
  private readonly _hasCurrentWorkerSession = (ref: TmuxWorkerRef) =>
    this.workerQuery.ready && this._workerSessions.has(encodeWorkerTerminalRef(ref));

  private readonly workerQuery = new ResourceQueryController<TmuxWorkerListResult>(
    this,
    (state) => {
      const owner = getResourceWorkspaceKey();
      if (owner !== this._workerOwner || gateway.resourceConnectionId !== this._workerConnection) {
        this._workerOwner = owner;
        this._workerConnection = gateway.resourceConnectionId;
        this._workerInventoryVerified = false;
        this._endingSession = null;
        this._endSessionError = '';
        this._workerListError = '';
      }
      if (
        state.data !== this._workerObservation.data ||
        (state.status === 'ready' && this._workerObservation.status !== 'ready')
      ) {
        const nodes = state.data?.nodes ?? [];
        const observedWorkers = flattenTmuxWorkers(
          nodes.filter((node) => node.connected && node.ok),
        );
        this._workerSessions = new Set(
          observedWorkers.map((worker) => encodeWorkerTerminalRef(worker.ref)),
        );
        this._workerNodesWithoutObservation = new Set(
          nodes.filter((node) => node.connected && !node.ok).map((node) => node.nodeId),
        );
        // A superseded reply cannot retire cards. In a ready partial reply, keep
        // the prior rows for connected nodes that could not be observed.
        if (state.status !== 'stale' || !this._workerInventoryVerified) {
          const held = new Map<string, TmuxWorkerSummary[]>();
          for (const worker of this._tmuxWorkers) {
            const nodeId = worker.ref.nodeId;
            if (!this._workerNodesWithoutObservation.has(nodeId)) continue;
            const rows = held.get(nodeId);
            if (rows) rows.push(worker);
            else held.set(nodeId, [worker]);
          }
          this._tmuxWorkers = nodes.flatMap((node) => held.get(node.nodeId) ?? node.workers);
        }
      }
      this._workerObservation = state;
      if (state.status === 'ready' && state.data) {
        this._workerInventoryVerified = this.workerQuery.ready;
        this._workerWatchItems = reconcileTerminalWatchlist(
          this._workerWatchItems,
          state.data.workers,
        ).map((entry) => entry.item);
        localStorage.setItem(WORKER_WATCHLIST_KEY, JSON.stringify(this._workerWatchItems));
      }
      if (state.data && state.status !== 'ready' && !this._workerAgeTimer)
        this._workerAgeTimer = setInterval(() => this.requestUpdate(), 60_000);
      else if (!state.data || state.status === 'ready') {
        clearInterval(this._workerAgeTimer);
        this._workerAgeTimer = undefined;
      }
    },
  );
  private _globalFilters: AppState['globalFilters'] = { projects: [], machines: [] };

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
      overflow: hidden;
      background: ${unsafeCSS(colors.bgBase)};
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid #1e1e36;
      flex-shrink: 0;
    }

    .toolbar-label {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .slot-select {
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid #2a2a44;
      border-radius: ${unsafeCSS(radii.sm)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      outline: none;
      min-width: 160px;
    }

    .slot-select:focus {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .slot-select option {
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
    }

    .slot-selector-group {
      display: flex;
      align-items: center;
      gap: 2px;
    }

    .close-slot-btn {
      background: transparent;
      border: 1px solid transparent;
      color: ${unsafeCSS(colors.textMuted)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
      cursor: pointer;
      padding: 2px 6px;
      border-radius: ${unsafeCSS(radii.sm)};
      line-height: 1;
    }
    .close-slot-btn:hover {
      color: ${unsafeCSS(colors.statusFail)};
      border-color: ${unsafeCSS(colors.statusFail)}44;
      background: ${unsafeCSS(colors.statusFail)}12;
    }

    .layout-btns {
      display: flex;
      gap: 2px;
      margin-left: auto;
    }

    .layout-btn {
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      border: 1px solid #1e1e36;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      cursor: pointer;
    }

    .layout-btn:first-child {
      border-radius: ${unsafeCSS(radii.sm)} 0 0 ${unsafeCSS(radii.sm)};
    }
    .layout-btn:last-child {
      border-radius: 0 ${unsafeCSS(radii.sm)} ${unsafeCSS(radii.sm)} 0;
    }

    .layout-btn.active {
      background: ${unsafeCSS(colors.accent)};
      color: #fff;
      border-color: ${unsafeCSS(colors.accent)};
    }

    .grid {
      flex: 1;
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.md)};
      min-height: 0;
    }

    .grid.expanded {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr;
    }

    terminal-view {
      min-height: 0;
    }

    .pane-slot {
      display: flex;
      flex-direction: column;
      min-height: 0;
      min-width: 0;
    }

    .pane-slot[hidden] {
      display: none;
    }

    .pane-slot > terminal-view,
    .pane-slot > .native-grid-pane,
    .pane-slot > .empty-slot {
      flex: 1;
      min-height: 0;
    }

    .native-grid-pane {
      display: flex;
      flex-direction: column;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #262642;
      border-radius: ${unsafeCSS(radii.md)};
    }

    .native-pane-header {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding: 6px 8px;
      background: ${unsafeCSS(colors.bgCard)};
      border-bottom: 1px solid #262642;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      flex-shrink: 0;
    }

    .native-pane-title {
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }

    .native-pane-node {
      color: ${unsafeCSS(colors.textMuted)};
      flex-shrink: 0;
    }

    .native-pane-status {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      color: var(--pane-status-color, ${unsafeCSS(colors.textMuted)});
      flex-shrink: 0;
    }

    .native-pane-status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: currentColor;
    }

    .native-pane-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }

    .native-grid-pane native-session-view {
      flex: 1;
      min-height: 0;
    }

    .empty-slot {
      display: flex;
      align-items: center;
      justify-content: center;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px dashed #2a2a44;
      border-radius: ${unsafeCSS(radii.md)};
      color: ${unsafeCSS(colors.textMuted)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }

    .worker-panel {
      display: flex;
      flex-direction: column;
      gap: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)};
      background: ${unsafeCSS(colors.bgBase)};
      border-bottom: 1px solid #1e1e36;
      flex-shrink: 0;
    }

    .worker-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.md)};
    }

    .worker-panel-title {
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .worker-panel-hint {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }

    .worker-filter-row {
      display: flex;
      gap: 2px;
      align-items: center;
      flex-wrap: wrap;
    }

    .worker-filter-btn {
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      border: 1px solid #1e1e36;
      border-radius: ${unsafeCSS(radii.sm)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    }

    .worker-filter-btn.active {
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}66;
    }

    .worker-list {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr));
      gap: ${unsafeCSS(spacing.sm)};
      min-width: 0;
      max-height: 28vh;
      overflow-y: auto;
      overflow-x: hidden;
    }
    details.worker-panel > summary {
      cursor: pointer;
      list-style: none;
    }
    .worker-search {
      flex: 1;
      min-width: 150px;
      padding: 6px 8px;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid #2a2a44;
      border-radius: 4px;
    }
    .worker-chip-actions {
      grid-column: 1 / -1;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .worker-chip-btn.danger {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .worker-chip-btn:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .worker-empty {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 12px;
      padding: 8px;
    }

    .worker-chip {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      min-width: 0;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #2a2a44;
      border-radius: ${unsafeCSS(radii.md)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }

    .worker-chip.live {
      border-color: ${unsafeCSS(colors.statusOk)}55;
    }

    .worker-chip.needs-attention {
      border-color: ${unsafeCSS(colors.statusWarn)}aa;
      box-shadow: 0 0 0 1px ${unsafeCSS(colors.statusWarn)}22;
    }

    .worker-chip.stale {
      opacity: 0.7;
    }

    .worker-chip.copilot-pinned {
      border-color: ${unsafeCSS(colors.accent)}88;
      box-shadow: 0 0 0 1px ${unsafeCSS(colors.accent)}22;
    }

    .session-kind-badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 6px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid #2a2a44;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }

    .session-kind-badge.copilot {
      border-color: ${unsafeCSS(colors.accent)}66;
      color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}14;
    }

    .session-kind-badge.native {
      border-color: ${unsafeCSS(colors.statusOk)}55;
      color: ${unsafeCSS(colors.statusOk)};
      background: ${unsafeCSS(colors.statusOk)}12;
    }

    .worker-chip-title {
      color: ${unsafeCSS(colors.textPrimary)};
      min-width: 0;
      overflow-wrap: anywhere;
      line-height: 1.4;
    }

    .worker-chip-meta {
      color: ${unsafeCSS(colors.textMuted)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      grid-column: 1 / -1;
    }

    .worker-chip-btn {
      background: transparent;
      color: ${unsafeCSS(colors.textMuted)};
      border: 1px solid #2a2a44;
      border-radius: ${unsafeCSS(radii.sm)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      padding: 2px 6px;
    }

    .worker-chip-btn:hover,
    .worker-chip-btn.active {
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}66;
      background: ${unsafeCSS(colors.accent)}12;
    }

    .worker-chip-btn.pinned {
      color: ${unsafeCSS(colors.statusWarn)};
      border-color: ${unsafeCSS(colors.statusWarn)}66;
      background: ${unsafeCSS(colors.statusWarn)}12;
    }

    .worker-error {
      color: ${unsafeCSS(colors.statusWarn)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
  `;

  protected override willUpdate(): void {
    const focused = this.shadowRoot?.activeElement;
    this._focusedEndSession =
      focused instanceof HTMLButtonElement && focused.hasAttribute('data-end-session')
        ? focused
        : undefined;
  }

  updated(changed: Map<string, unknown>) {
    if (changed.has('initialRun') && this.initialRun) {
      const preserveNativePanes =
        this._nativePanesRestoredFromUrl || NATIVE_PANES_FIELD.read(hashParams()).length > 0;
      this._selectedRuns = [this.initialRun];
      this._selectedSlots = [];
      this._selectedWorkers = [];
      if (!preserveNativePanes) {
        this._selectedNativeSessions = [];
      }
      this._expandedPane = null;
      this._layout = preserveNativePanes
        ? ensureLayoutFitsPanes(this._layout, 1 + this._selectedNativeSessions.length)
        : '1x1';
      this._save();
    }
    if (
      changed.has('initialSlot') &&
      this.initialSlot &&
      !this._selectedSlots.includes(this.initialSlot)
    ) {
      this._selectedSlots = [
        this.initialSlot,
        ...this._selectedSlots.slice(0, this._maxSlots() - 1),
      ];
      this._save();
    }
    const button = this._focusedEndSession;
    this._focusedEndSession = undefined;
    // Moving a keyed row can blur its button. Focus only the same surviving
    // element when the move left focus on the document body.
    if (
      button &&
      !button.disabled &&
      this.shadowRoot?.contains(button) &&
      this.ownerDocument.activeElement === this.ownerDocument.body
    ) {
      button.focus({ preventScroll: true });
    }
  }

  connectedCallback() {
    super.connectedCallback();
    this._loadSaved();
    this._applyRouteWorker();
    this._fetchSlots();
    this.activeRunsQuery.setQuery(resourceQuery<RunListResult>(Methods.RUN_LIST, { active: true }));
    this.workerQuery.setQuery(
      resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, { includeDisconnected: true }),
    );
    this._syncNativeAndCopilotQueries();
    this._unsubResourceCache = subscribeResourceCache(() => {
      this._syncNativeAndCopilotQueries();
      this.requestUpdate();
    });
    const initial = getState();
    this._globalFilters = initial.globalFilters;
    this._localGatewayMachine = resolveLocalGatewayMachine(initial.fleet?.slots);
    this._syncRuns(initial);
    this._hydrating = isHydrating(initial, 'fleet');
    this._unsubState = subscribe((s: AppState) => {
      this._globalFilters = s.globalFilters;
      this._localGatewayMachine = resolveLocalGatewayMachine(s.fleet?.slots);
      this._syncRuns(s);
      this._hydrating = isHydrating(s, 'fleet');
      this._availableSlots = this._applyFilters(s.fleet?.slots ?? []).map((slot) => slot.slot);
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._workerAgeTimer);
    this._workerAgeTimer = undefined;
    this._renderedWorkerScope = undefined;
    this._workerInventoryVerified = false;
    this._unsubState?.();
    this._unsubResourceCache?.();
  }

  private _syncNativeAndCopilotQueries() {
    if (this._transportFilter === 'tmux' && this._selectedNativeSessions.length === 0) {
      this.copilotQuery.setQuery(undefined);
      this.nativeSessionsQuery.setQuery(undefined);
      return;
    }
    this.copilotQuery.setQuery(resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}));
    const owner = getResourceNativeOwnerId();
    this.nativeSessionsQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
  }

  private _loadSaved() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) this._selectedSlots = parsed;
      }
      const savedRuns: unknown = JSON.parse(localStorage.getItem(RUN_PANES_KEY) ?? '[]');
      this._selectedRuns = Array.isArray(savedRuns)
        ? savedRuns.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      this._selectedWorkers = parseWorkerRefs(localStorage.getItem(WORKER_PANES_KEY));
      if (!this._nativePanesRestoredFromUrl) {
        this._selectedNativeSessions = parseNativeSessionPanes(
          localStorage.getItem(NATIVE_PANES_KEY),
        );
        if (this._selectedNativeSessions.length > 0 && this._isOnSessionsRoute()) {
          browserViewState.set(
            NATIVE_PANES_FIELD,
            this._selectedNativeSessions.map(encodeNativePaneUrlEntry),
            'replace',
          );
        }
      }
      this._workerWatchItems = parseWatchItems(localStorage.getItem(WORKER_WATCHLIST_KEY));
      const workerFilter = localStorage.getItem(WORKER_FILTER_KEY);
      if (isWorkerPaneFilter(workerFilter)) this._workerPaneFilter = workerFilter;
      const transportFilter = localStorage.getItem(SESSION_TRANSPORT_FILTER_KEY);
      if (isSessionTransportFilter(transportFilter)) this._transportFilter = transportFilter;
      const layout = localStorage.getItem(LAYOUT_KEY);
      const validLayouts: LayoutMode[] = ['auto', '1x1', '2x1', '2x2', '3x2', '4x2'];
      if (validLayouts.includes(layout as LayoutMode)) {
        this._layout = layout as LayoutMode;
      }
      if (this._selectedNativeSessions.length > 0) {
        this._layout = ensureLayoutFitsPanes(this._layout, this._selectedNativeSessions.length);
      }
    } catch (err) {
      // Local terminal layout preferences are recoverable. Clear only the
      // terminal preferences so a corrupt browser cache cannot break the page.
      console.warn('[terminal-split-view] resetting corrupt local terminal preferences', err);
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(RUN_PANES_KEY);
      this._selectedRuns = [];
      localStorage.removeItem(WORKER_PANES_KEY);
      localStorage.removeItem(NATIVE_PANES_KEY);
      localStorage.removeItem(WORKER_WATCHLIST_KEY);
      localStorage.removeItem(WORKER_FILTER_KEY);
      localStorage.removeItem(SESSION_TRANSPORT_FILTER_KEY);
      this._selectedSlots = [];
      this._selectedWorkers = [];
      this._selectedNativeSessions = [];
      this._workerWatchItems = [];
      this._transportFilter = 'all';
    }
  }

  private _applyRouteWorker() {
    const params = hashParams();
    const routeWorker = parseWorkerRouteParam(params.get('worker'));
    if (!routeWorker) return;
    const preserveNativePanes =
      this._nativePanesRestoredFromUrl || NATIVE_PANES_FIELD.read(params).length > 0;
    this._selectedRuns = [];
    this._selectedSlots = [];
    this._selectedWorkers = [routeWorker];
    if (!preserveNativePanes) {
      this._selectedNativeSessions = [];
    }
    this._workerPaneFilter = 'all';
    this._transportFilter = 'all';
    this._layout = preserveNativePanes
      ? ensureLayoutFitsPanes(this._layout, 1 + this._selectedNativeSessions.length)
      : '1x1';
    this._save();
  }

  private _save() {
    localStorage.setItem(RUN_PANES_KEY, JSON.stringify(this._selectedRuns));
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this._selectedSlots));
    localStorage.setItem(WORKER_PANES_KEY, JSON.stringify(this._selectedWorkers));
    localStorage.setItem(NATIVE_PANES_KEY, JSON.stringify(this._selectedNativeSessions));
    localStorage.setItem(LAYOUT_KEY, this._layout);
    localStorage.setItem(WORKER_FILTER_KEY, this._workerPaneFilter);
    localStorage.setItem(SESSION_TRANSPORT_FILTER_KEY, this._transportFilter);
  }

  private _saveWatchItems(items: TmuxWorkerWatchItem[]) {
    this._workerWatchItems = items;
    localStorage.setItem(WORKER_WATCHLIST_KEY, JSON.stringify(items));
  }

  private _syncRuns(state: AppState): void {
    this._runs = mergeRunsById(
      state.runs,
      this.activeRunsQuery.belongsToWorkspace ? (this.activeRunsQuery.state.data?.runs ?? []) : [],
    );
  }

  /** Explicit selection uses the current canonical list, never a prior connection's reply. */
  private async _refreshActiveRuns(): Promise<RunListRow[]> {
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    await this.activeRunsQuery.retry();
    if (
      !this.isConnected ||
      owner !== getResourceWorkspaceKey() ||
      connection !== gateway.resourceConnectionId
    )
      throw new Error('The terminal workspace changed. Select its current runs again.');
    return this.activeRunsQuery.requireReady().runs ?? [];
  }

  private _openRun(runId: string) {
    const max = this._maxSlots();
    this._selectedRuns = [runId, ...this._selectedRuns.filter((id) => id !== runId)].slice(0, max);
    let remaining = Math.max(0, max - this._selectedRuns.length);
    this._selectedNativeSessions = this._selectedNativeSessions.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedNativeSessions.length);
    this._selectedWorkers = this._selectedWorkers.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedWorkers.length);
    this._selectedSlots = this._selectedSlots.slice(0, remaining);
    this._expandedPane = null;
    this._save();
  }

  private _fetchSlots() {
    this._availableSlots = this._applyFilters(getState().fleet?.slots ?? []).map((s) => s.slot);
  }

  private _renderWorkerReadStatus() {
    const state = this._workerObservation;
    const sourceError = state.data?.nodes
      .filter((node) => !node.ok)
      .map((node) => `${node.nodeId}: ${node.error ?? 'worker inventory unavailable'}`)
      .join('; ');
    const error = state.error?.message ?? sourceError;
    return html`
      ${state.data &&
      state.status !== 'ready' &&
      (state.status !== 'stale' || !this._workerInventoryVerified || heldDataIsSaved(state))
        ? html`<div data-worker-inventory-freshness="stale">
            Saved workers, ${sourceObservationAge(state.observedAt)}. Session actions wait for a
            current read.
          </div>`
        : nothing}
      ${state.status === 'unsupported'
        ? html`<div>Worker updates are unavailable on this gateway.</div>`
        : nothing}
      ${error
        ? html`<div class="worker-error" role="alert" data-worker-inventory-error>
            ${error}
            <button
              class="layout-btn"
              ?disabled=${gateway.connectionState !== 'connected'}
              @click=${() => this.workerQuery.retry()}
            >
              Retry reading workers
            </button>
          </div>`
        : nothing}
    `;
  }

  private _applyFilters(slots: SlotStatus[]): SlotStatus[] {
    return filterSlotsByGlobalFilters(slots, this._globalFilters);
  }

  private _currentRunIdForSlot(slotId: string): string {
    return getState().fleet?.slots.find((slot) => slot.slot === slotId)?.currentRunId ?? '';
  }

  private _resolvedLayout(
    paneCount = this._selectedSlots.filter(Boolean).length || 1,
  ): Exclude<LayoutMode, 'auto'> {
    if (this._layout !== 'auto') return this._layout;
    const n = paneCount || 1;
    if (n <= 1) return '1x1';
    if (n <= 2) return '2x1';
    if (n <= 4) return '2x2';
    if (n <= 6) return '3x2';
    return '4x2';
  }

  private _gridStyle(paneCount?: number): string {
    const layout = this._resolvedLayout(paneCount);
    switch (layout) {
      case '1x1':
        return 'grid-template-columns: 1fr; grid-template-rows: 1fr;';
      case '2x1':
        return 'grid-template-columns: 1fr 1fr; grid-template-rows: 1fr;';
      case '2x2':
        return 'grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr;';
      case '3x2':
        return 'grid-template-columns: 1fr 1fr 1fr; grid-template-rows: 1fr 1fr;';
      case '4x2':
        return 'grid-template-columns: repeat(4, 1fr); grid-template-rows: 1fr 1fr;';
    }
  }

  private _maxSlots(): number {
    return layoutCapacity(this._layout);
  }

  private async _showActiveRuns() {
    try {
      const active = await this._refreshActiveRuns();
      const activeRuns = selectActiveRunSlotIds(
        getState().fleet?.slots ?? [],
        active,
        this._globalFilters,
      );
      this._selectedRuns = selectWorkspaceRuns(active, this._globalFilters)
        .slice(0, 8)
        .map((run) => run.id);
      this._selectedSlots = activeRuns.slice(0, 8 - this._selectedRuns.length);
      this._selectedWorkers = [];
      this._selectedNativeSessions = [];
      this._layout = 'auto';
      this._expandedPane = null;
      this._save();
    } catch (err) {
      console.warn('[terminal-split-view] failed to open active run slots', err);
    }
  }

  private async _showPinnedSlots() {
    try {
      await this._refreshActiveRuns();
      const availableRuns = new Set(
        selectWorkspaceRuns(this._runs, this._globalFilters).map((run) => run.id),
      );
      this._selectedRuns = listPinnedWorkspaces()
        .flatMap((pin) => ('runId' in pin && availableRuns.has(pin.runId) ? [pin.runId] : []))
        .slice(0, 8);
      const pinned = selectPinnedSlotIds(
        getState().fleet?.slots ?? [],
        listPinnedSlots().map((pin) => pin.slotId),
        this._globalFilters,
      );
      this._selectedSlots = pinned.slice(0, 8 - this._selectedRuns.length);
      this._selectedNativeSessions = selectPinnedNativeSessionPanes(
        listPinnedNativeSessions(getResourceWorkspaceKey()),
        this._globalFilters,
        this._copilotSession,
        this._localGatewayMachine,
        Math.max(0, 8 - this._selectedRuns.length - this._selectedSlots.length),
      );
      this._selectedWorkers = [];
      this._layout = 'auto';
      this._expandedPane = null;
      this._save();
      this._syncNativeAndCopilotQueries();
    } catch (err) {
      console.warn('[terminal-split-view] failed to open pinned slots', err);
    }
  }

  private _openWatchlist() {
    const watchRefs = selectWatchlistTerminalRefs(
      this._watchEntries(),
      this._hasCurrentWorkerSession,
    );
    const sameWatchlist =
      this._selectedSlots.filter(Boolean).length === 0 &&
      this._selectedNativeSessions.length === 0 &&
      this._selectedWorkers.length === watchRefs.length &&
      watchRefs.every((ref) =>
        this._selectedWorkers.some((selected) => tmuxWorkerRefsMatch(selected, ref)),
      );
    this._selectedRuns = [];
    this._selectedWorkers = sameWatchlist ? [] : watchRefs;
    this._selectedNativeSessions = [];
    this._selectedSlots = [];
    this._expandedPane = null;
    this._layout = 'auto';
    this._save();
  }

  private _handleSlotChange(index: number, e: Event) {
    const value = (e.target as HTMLSelectElement).value;
    const updated = [...this._selectedSlots];
    if (value) {
      updated[index] = value;
    } else {
      updated.splice(index, 1);
    }
    this._selectedSlots = updated;
    this._expandedPane = null;
    this._save();
  }

  private _handleLayoutChange(layout: LayoutMode) {
    this._layout = layout;
    this._expandedPane = null;
    this._save();
  }

  private _handleExpand(e: CustomEvent) {
    const { slotId, runId } = e.detail;
    const key = slotId ? `slot:${slotId}` : runId ? `run:${runId}` : null;
    this._expandedPane = this._expandedPane === key ? null : key;
  }

  private _handleTerminalClose(
    e: CustomEvent<{ slotId?: string; runId?: string; worker?: TmuxWorkerRef }>,
  ) {
    const { slotId, runId, worker } = e.detail;
    if (worker) {
      this._closeWorker(worker);
      return;
    }
    if (!slotId && runId) {
      this._selectedRuns = this._selectedRuns.filter((id) => id !== runId);
      if (this._expandedPane === `run:${runId}`) this._expandedPane = null;
      this._save();
      return;
    }
    if (!slotId) return;
    this._selectedSlots = this._selectedSlots.filter((selected) => selected !== slotId);
    if (this._expandedPane === `slot:${slotId}`) this._expandedPane = null;
    this._save();
  }

  private _removeSlot(index: number) {
    const updated = [...this._selectedSlots];
    updated.splice(index, 1);
    this._selectedSlots = updated;
    this._save();
  }

  private _addSlotSelector() {
    if (
      this._selectedSlots.length +
        this._selectedRuns.length +
        this._selectedWorkers.length +
        this._selectedNativeSessions.length <
      this._maxSlots()
    ) {
      this._selectedSlots = [...this._selectedSlots, ''];
    }
  }

  private _machineFilteredWorkers(): TmuxWorkerSummary[] {
    const { machines } = this._globalFilters;
    return machines.length === 0
      ? this._tmuxWorkers
      : this._tmuxWorkers.filter((worker) => machines.includes(worker.ref.nodeId));
  }

  private _matchesSearch(text: string): boolean {
    return this._workerSearch
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .every((term) => text.toLowerCase().includes(term));
  }

  private _filteredWorkers(): TmuxWorkerSummary[] {
    const workspaceIds = new Set(
      selectWorkspaceRuns(this._runs, this._globalFilters).map((run) => run.id),
    );
    return this._machineFilteredWorkers().filter((worker) => {
      if (worker.linkedRunId && workspaceIds.has(worker.linkedRunId)) return false;
      if (!this._matchesSearch(workerTitle(worker) + ' ' + workerDescription(worker))) return false;
      if (this._workerPaneFilter === 'all') return true;
      const farmslot = isFarmslotWorker(worker);
      return this._workerPaneFilter === 'farmslot' ? farmslot : !farmslot;
    });
  }

  private _watchEntries(): TmuxWorkerWatchEntry[] {
    return reconcileTerminalWatchlist(
      this._workerWatchItems,
      this._machineFilteredWorkers(),
    ).filter((entry) => {
      if (!this._matchesSearch(watchEntryTitle(entry) + ' ' + watchEntryDescription(entry)))
        return false;
      if (this._workerPaneFilter === 'all') return true;
      const farmslot = isFarmslotWatchEntry(entry);
      return this._workerPaneFilter === 'farmslot' ? farmslot : !farmslot;
    });
  }

  private _workerFilterCounts(): Record<WorkerPaneFilter, number> {
    const { machines } = this._globalFilters;
    const workers =
      machines.length === 0
        ? this._tmuxWorkers
        : this._tmuxWorkers.filter((worker) => machines.includes(worker.ref.nodeId));
    const farmslot = workers.filter(isFarmslotWorker).length;
    return {
      adhoc: workers.length - farmslot,
      all: workers.length,
      farmslot,
    };
  }

  private _setWorkerPaneFilter(filter: WorkerPaneFilter) {
    this._workerPaneFilter = filter;
    localStorage.setItem(WORKER_FILTER_KEY, filter);
  }

  private _setTransportFilter(filter: SessionTransportFilter) {
    this._transportFilter = filter;
    localStorage.setItem(SESSION_TRANSPORT_FILTER_KEY, filter);
    this._syncNativeAndCopilotQueries();
  }

  private _openWorker(ref: TmuxWorkerRef) {
    if (this._layout === '1x1' && this._selectedNativeSessions.length > 0) {
      this._layout = 'auto';
    }
    const max = this._maxSlots();
    this._selectedWorkers = [
      ref,
      ...this._selectedWorkers.filter((candidate) => !tmuxWorkerRefsMatch(candidate, ref)),
    ].slice(0, Math.min(4, max));
    let remaining = Math.max(0, max - this._selectedWorkers.length);
    this._selectedNativeSessions = this._selectedNativeSessions.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedNativeSessions.length);
    this._selectedRuns = this._selectedRuns.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedRuns.length);
    this._selectedSlots = this._selectedSlots.slice(0, remaining);
    this._expandedPane = null;
    this._save();
  }

  private _closeWorker(ref: TmuxWorkerRef) {
    this._selectedWorkers = this._selectedWorkers.filter(
      (candidate) => !tmuxWorkerRefsMatch(candidate, ref),
    );
    this._save();
  }

  private _toggleWorkerWatch(worker: TmuxWorkerSummary) {
    const id = encodeWorkerTerminalRef(worker.ref);
    const others = this._workerWatchItems.filter(
      (item) => encodeWorkerTerminalRef(item.ref) !== id,
    );
    this._saveWatchItems(
      others.length < this._workerWatchItems.length
        ? others
        : [{ ...createTmuxWorkerWatchItem(worker), id }, ...others],
    );
  }

  private _removeWatchEntry(entry: TmuxWorkerWatchEntry) {
    this._saveWatchItems(
      this._workerWatchItems.filter((item) => encodeWorkerTerminalRef(item.ref) !== entry.id),
    );
  }

  private _toggleNativePane(ref: NativeSessionPaneRef) {
    if (this._selectedNativeSessions.some((item) => sameNativeSessionPane(item, ref))) {
      this._closeNativePane(ref);
      return;
    }
    const existingCount =
      this._selectedNativeSessions.length +
      this._selectedRuns.length +
      this._selectedWorkers.length +
      this._selectedSlots.filter(Boolean).length;
    if (this._layout === '1x1' && existingCount >= 1) {
      this._layout = 'auto';
    }
    const max = this._maxSlots();
    this._selectedNativeSessions = toggleNativeSessionPane(this._selectedNativeSessions, ref, max);
    let remaining = Math.max(0, max - this._selectedNativeSessions.length);
    this._selectedRuns = this._selectedRuns.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedRuns.length);
    this._selectedWorkers = this._selectedWorkers.slice(0, remaining);
    remaining = Math.max(0, remaining - this._selectedWorkers.length);
    this._selectedSlots = this._selectedSlots.slice(0, remaining);
    this._expandedPane = null;
    this._save();
    this._syncNativeAndCopilotQueries();
  }

  private _closeNativePane(ref: Pick<NativeSessionPaneRef, 'sessionId' | 'executionNodeId'>) {
    const key = encodeNativePaneKey(ref);
    this._selectedNativeSessions = removeNativeSessionPane(this._selectedNativeSessions, ref);
    if (this._expandedPane === key) this._expandedPane = null;
    this._save();
    this._syncNativeAndCopilotQueries();
  }

  private _renderPinnedCopilotCard(copilot: CopilotRuntimeSession) {
    const modelLine = [copilot.runner, copilot.model, copilot.effort].filter(Boolean).join(' · ');
    const target = copilot.nativeSession?.sessionId
      ? {
          sessionId: copilot.nativeSession.sessionId,
          executionNodeId: copilot.nativeSession.executionNodeId ?? 'local',
          label: 'Co-Pilot',
          copilot: true,
        }
      : null;
    const tiled = Boolean(
      target && this._selectedNativeSessions.some((item) => sameNativeSessionPane(item, target)),
    );
    return html`<div class="worker-chip live copilot-pinned" data-testid="sessions-pinned-copilot">
      <span class="session-kind-badge copilot">Co-Pilot</span>
      <div class="worker-chip-title">Co-Pilot · ${copilot.status}</div>
      <div class="worker-chip-meta">${modelLine || 'Pinned operator Co-Pilot'}</div>
      <div class="worker-chip-actions">
        ${target
          ? html`<button
                type="button"
                class="worker-chip-btn ${tiled ? 'active' : ''}"
                data-testid="sessions-watch-copilot"
                @click=${() => this._toggleNativePane(target)}
              >
                ${tiled ? 'Hide pane' : 'Tile inline'}
              </button>
              <workspace-pin
                .nativeSessionId=${target.sessionId}
                .executionNodeId=${target.executionNodeId}
                .workspaceScope=${getResourceWorkspaceKey() ?? ''}
                .label=${'Co-Pilot'}
              ></workspace-pin>`
          : nothing}
        <a class="worker-chip-btn ${target ? '' : 'active'}" href="#copilot">Open full</a>
      </div>
    </div>`;
  }

  private _renderNativeSessionCard(session: NativeSessionInfo) {
    const title = nativeSessionTitle(session);
    const live = ['starting', 'running', 'idle', 'waiting'].includes(session.state);
    const pinLabel = defaultNativeSessionPinLabel(session);
    const paneRef: NativeSessionPaneRef = {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      label: pinLabel,
    };
    const tiled = this._selectedNativeSessions.some((item) => sameNativeSessionPane(item, paneRef));
    return html`<div
      class="worker-chip ${live ? 'live' : 'stale'}"
      data-native-session=${session.id}
    >
      <span class="session-kind-badge native">Native</span>
      <div class="worker-chip-title" title=${title}>${title}</div>
      <div class="worker-chip-meta" title=${session.cwd}>
        ${session.executionNodeId} · ${session.state} · ${session.cwd}
      </div>
      <div class="worker-chip-actions">
        <button
          type="button"
          class="worker-chip-btn ${tiled ? 'active' : ''}"
          data-watch-native=${session.id}
          @click=${() => this._toggleNativePane(paneRef)}
        >
          ${tiled ? 'Hide pane' : 'Tile inline'}
        </button>
        <workspace-pin
          .nativeSessionId=${session.id}
          .executionNodeId=${session.executionNodeId}
          .workspaceScope=${getResourceWorkspaceKey() ?? ''}
          .label=${pinLabel}
        ></workspace-pin>
        <a class="worker-chip-btn" href=${nativeSessionHref(session)}>Open full</a>
      </div>
    </div>`;
  }

  private _renderNativeGridPane(ref: NativeSessionPaneRef) {
    const info = resolveNativePaneHeaderInfo(ref, this._nativeSessions, this._copilotSession);
    const paneKey = encodeNativePaneKey(ref);
    const expanded = this._expandedPane === paneKey;
    return html`<section class="native-grid-pane" data-native-grid-pane=${ref.sessionId}>
      <header class="native-pane-header">
        <span class="session-kind-badge ${info.isCopilot ? 'copilot' : 'native'}"
          >${info.badge}</span
        >
        <span class="native-pane-status" style="--pane-status-color:${info.statusColor}">
          <span class="native-pane-status-dot"></span>${info.statusLabel}
        </span>
        <span class="native-pane-title" title=${info.title}>${info.title}</span>
        <span class="native-pane-node">${ref.executionNodeId}</span>
        <div class="native-pane-actions">
          <workspace-pin
            .nativeSessionId=${ref.sessionId}
            .executionNodeId=${ref.executionNodeId}
            .workspaceScope=${getResourceWorkspaceKey() ?? ''}
            .label=${info.pinLabel}
          ></workspace-pin>
          <button
            type="button"
            class="worker-chip-btn"
            title=${expanded ? 'Restore split layout' : 'Expand pane'}
            @click=${() => {
              this._expandedPane = expanded ? null : paneKey;
            }}
          >
            ${expanded ? '⤡' : '⤢'}
          </button>
          <a class="worker-chip-btn" href=${info.href}>Open full</a>
          <button
            type="button"
            class="worker-chip-btn danger"
            data-remove-native-pane=${ref.sessionId}
            title="Remove pane from grid"
            @click=${() => this._closeNativePane(ref)}
          >
            Remove
          </button>
        </div>
      </header>
      <native-session-view
        compact
        ?fixedTarget=${info.isCopilot}
        navigationRoute=${info.isCopilot ? 'copilot' : 'terminal'}
        .initialSessionId=${ref.sessionId}
        .initialExecutionNodeId=${ref.executionNodeId}
      ></native-session-view>
    </section>`;
  }

  private _renderWorkerPanel() {
    const watchEntries = this._watchEntries();
    const liveWorkers = this._filteredWorkers();
    const counts = this._workerFilterCounts();
    const watched = new Set(
      this._workerWatchItems.map((item) => encodeWorkerTerminalRef(item.ref)),
    );
    const liveUnwatched = liveWorkers.filter(
      (worker) => !watched.has(encodeWorkerTerminalRef(worker.ref)),
    );
    const copilotActive = isCopilotSessionActive(this._copilotSession);
    const { active: activeNative, closed: closedNative } = partitionStandaloneNativeSessions(
      this._nativeSessions,
      this._globalFilters,
      this._copilotSession,
      this._localGatewayMachine,
    );
    const standaloneNative = this._showClosedNative
      ? [...activeNative, ...closedNative]
      : activeNative;
    const matchingNative = standaloneNative.filter((session) =>
      this._matchesSearch(nativeSessionSearchText(session)),
    );
    const copilotMatchesSearch =
      copilotActive && this._copilotSession
        ? this._matchesSearch(
            [
              'co-pilot',
              'copilot',
              'native',
              this._copilotSession.runner,
              this._copilotSession.model,
              this._copilotSession.status,
            ]
              .filter(Boolean)
              .join(' '),
          )
        : false;
    const showNative = this._transportFilter !== 'tmux';
    const showTmux = this._transportFilter !== 'native';
    const nativeCount = standaloneNative.length + (copilotActive ? 1 : 0);
    const tmuxCount = counts.all;
    const visibleNativeCount = showNative
      ? matchingNative.length + (copilotMatchesSearch ? 1 : 0)
      : 0;
    const visibleTmuxCount = showTmux ? watchEntries.length + liveUnwatched.length : 0;
    const matchingCount = visibleNativeCount + (showTmux ? liveWorkers.length : 0);

    return html`
      <details class="worker-panel" open>
        <summary class="worker-panel-header">
          <div>
            <div class="worker-panel-title">
              ${this._showClosedNative ? 'Sessions (Active + Closed)' : 'Active Sessions'} ·
              ${matchingCount} matching
            </div>
            <div class="worker-panel-hint">
              Browse active native conversations and tmux terminals. Tile native sessions inline
              next to terminals, pin to the sidebar, or collapse this list for more room.
            </div>
          </div>
        </summary>
        ${showTmux ? this._renderWorkerReadStatus() : nothing}
        <div class="worker-filter-row">
          <input
            class="worker-search"
            type="search"
            aria-label="Search sessions"
            placeholder="Search native & tmux sessions, machines, folders…"
            .value=${this._workerSearch}
            @input=${(event: Event) => {
              this._workerSearch = (event.target as HTMLInputElement).value;
            }}
          />
          ${(['all', 'native', 'tmux'] as SessionTransportFilter[]).map(
            (transport) => html`
              <button
                class="worker-filter-btn ${this._transportFilter === transport ? 'active' : ''}"
                data-testid=${`sessions-transport-${transport}`}
                @click=${() => this._setTransportFilter(transport)}
              >
                ${transport === 'all'
                  ? showNative
                    ? `All ${nativeCount + tmuxCount}`
                    : 'All'
                  : transport === 'native'
                    ? showNative
                      ? `Native ${nativeCount}`
                      : 'Native'
                    : `Tmux ${tmuxCount}`}
              </button>
            `,
          )}
          ${showNative && closedNative.length > 0
            ? html`
                <button
                  class="worker-filter-btn ${this._showClosedNative ? 'active' : ''}"
                  data-testid="sessions-toggle-closed"
                  @click=${() => {
                    this._showClosedNative = !this._showClosedNative;
                  }}
                >
                  ${this._showClosedNative
                    ? `Hide closed (${closedNative.length})`
                    : `Show closed (${closedNative.length})`}
                </button>
              `
            : nothing}
          ${showTmux
            ? (['adhoc', 'farmslot', 'all'] as WorkerPaneFilter[]).map(
                (filter) => html`
                  <button
                    class="worker-filter-btn ${this._workerPaneFilter === filter ? 'active' : ''}"
                    @click=${() => this._setWorkerPaneFilter(filter)}
                  >
                    ${filter === 'adhoc'
                      ? `Unmanaged ${counts.adhoc}`
                      : filter === 'farmslot'
                        ? `Farmslot ${counts.farmslot}`
                        : `All tmux ${counts.all}`}
                  </button>
                `,
              )
            : nothing}
        </div>
        ${this._workerListError
          ? html`<div class="worker-error">${this._workerListError}</div>`
          : ''}
        ${this._endSessionError
          ? html`<div class="worker-error" role="alert">${this._endSessionError}</div>`
          : ''}
        <div class="worker-list">
          ${visibleNativeCount === 0 && visibleTmuxCount === 0
            ? html`<div class="worker-empty">${sessionsEmptyMessage(this._transportFilter)}</div>`
            : ''}
          ${showNative && copilotMatchesSearch && this._copilotSession
            ? this._renderPinnedCopilotCard(this._copilotSession)
            : nothing}
          ${showNative
            ? repeat(
                matchingNative,
                (session) => `${session.executionNodeId}:${session.id}`,
                (session) => this._renderNativeSessionCard(session),
              )
            : nothing}
          ${showTmux
            ? repeat(
                watchEntries,
                (entry) => encodeWorkerTerminalRef(entry.ref),
                (entry) => this._renderWatchEntry(entry),
              )
            : nothing}
          ${showTmux
            ? repeat(
                liveUnwatched,
                (worker) => encodeWorkerTerminalRef(worker.ref),
                (worker) => this._renderLiveWorker(worker),
              )
            : nothing}
        </div>
      </details>
    `;
  }

  private _renderWatchEntry(entry: TmuxWorkerWatchEntry) {
    return this._renderSessionCard(
      entry.ref,
      watchEntryTitle(entry),
      watchEntryDescription(entry),
      entry.worker,
      true,
      () => this._removeWatchEntry(entry),
    );
  }

  private _renderLiveWorker(worker: TmuxWorkerSummary) {
    return this._renderSessionCard(
      worker.ref,
      workerTitle(worker),
      workerDescription(worker),
      worker,
      false,
      () => this._toggleWorkerWatch(worker),
    );
  }

  private async _endSession(worker: TmuxWorkerSummary) {
    if (
      !gateway.isGlobalAdmin ||
      !worker.canEndSession ||
      !worker.pid ||
      this._endingSession ||
      !this._hasCurrentWorkerSession(worker.ref)
    )
      return;
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    const current = () =>
      this.isConnected &&
      getResourceWorkspaceKey() === owner &&
      gateway.resourceConnectionId === connection;
    if (
      !window.confirm(
        `End tmux session "${worker.ref.session}" on ${worker.ref.nodeId}?\n\nEvery pane and any programs running in this session will stop.`,
      )
    )
      return;
    this._endingSession = `${worker.ref.nodeId}:${worker.ref.session}`;
    this._endSessionError = '';
    try {
      const inventory = this.workerQuery.requireReady();
      const target = encodeWorkerTerminalRef(worker.ref);
      const selected = inventory.workers.find(
        (candidate) => encodeWorkerTerminalRef(candidate.ref) === target,
      );
      if (!selected?.canEndSession || selected.pid !== worker.pid || !gateway.isGlobalAdmin)
        throw new Error('The session changed. Review current worker inventory before acting.');
      await gateway.request(Methods.TMUX_WORKER_END_SESSION, {
        worker: selected.ref,
        expectedPid: selected.pid,
      });
      if (!current()) return;
      const belongs = (ref: TmuxWorkerRef) =>
        ref.nodeId === worker.ref.nodeId && ref.session === worker.ref.session;
      this._selectedWorkers = this._selectedWorkers.filter((ref) => !belongs(ref));
      this._saveWatchItems(this._workerWatchItems.filter((item) => !belongs(item.ref)));
      this._save();
    } catch (error) {
      if (current()) this._endSessionError = error instanceof Error ? error.message : String(error);
    } finally {
      if (current()) this._endingSession = null;
    }
  }

  private _renderSessionCard(
    ref: TmuxWorkerRef,
    title: string,
    description: string,
    worker: TmuxWorkerSummary | undefined,
    watched: boolean,
    toggleWatch: () => void,
  ) {
    const open = this._selectedWorkers.some((selected) => tmuxWorkerRefsMatch(selected, ref));
    const ending = this._endingSession === `${ref.nodeId}:${ref.session}`;
    const cannotEnd =
      !gateway.isGlobalAdmin ||
      !worker?.canEndSession ||
      !worker.pid ||
      Boolean(this._endingSession);
    // A paced reread still blocks the action, but native disabling would drop focus.
    const endDisabled = cannotEnd || !this._workerInventoryVerified || !this.workerQuery.actable;
    return html`<div
      data-session=${ref.session}
      class="worker-chip ${worker ? 'live' : 'stale'} ${worker?.status.requiresAttention
        ? 'needs-attention'
        : ''}"
    >
      <button
        class="worker-chip-btn ${watched ? 'pinned' : ''}"
        title=${watched ? 'Remove from watchlist' : 'Add to watchlist'}
        @click=${toggleWatch}
      >
        ${watched ? '★' : '☆'}
      </button>
      <div class="worker-chip-title" title=${title}>${title}</div>
      <div class="worker-chip-meta" title=${description}>
        ${ref.nodeId} · ${worker?.status.label ?? 'Unavailable'} · ${worker?.cwd ?? ''}
      </div>
      <div class="worker-chip-actions">
        <button
          class="worker-chip-btn ${open ? 'active' : ''}"
          @click=${() => (open ? this._closeWorker(ref) : this._openWorker(ref))}
        >
          ${open ? 'Hide terminal' : 'Open terminal'}
        </button>
        ${worker?.linkedSlotId
          ? html`<workspace-pin .slotId=${worker.linkedSlotId}></workspace-pin
              ><a class="worker-chip-btn" href=${`#slot/${worker.linkedSlotId}`}>Workspace</a>`
          : worker?.linkedRunId
            ? html`<workspace-pin
                  .runId=${worker.linkedRunId}
                  .label=${this._runs.find((run) => run.id === worker.linkedRunId)?.ticketOrPr ??
                  ''}
                ></workspace-pin
                ><a class="worker-chip-btn" href=${`#run/${worker.linkedRunId}`}>Workspace</a>`
            : html`<button
                class="worker-chip-btn danger"
                data-end-session=${ref.session}
                ?disabled=${endDisabled}
                aria-disabled=${endDisabled || !this._hasCurrentWorkerSession(ref)}
                title=${!gateway.isGlobalAdmin
                  ? 'Only a farm administrator can end sessions'
                  : worker?.canEndSession
                    ? 'Stop every pane in this session'
                    : 'Session termination requires current inventory from an updated gateway'}
                @click=${() => worker && this._endSession(worker)}
              >
                ${ending ? 'Ending…' : 'End session'}
              </button>`}
      </div>
    </div>`;
  }

  private _renderContextTerminal(runId: string, slotId = '') {
    const key = `${slotId}/${runId}`;
    const run = this._runs.find((candidate) => candidate.id === runId);
    const contexts = run?.agentContexts ?? [];
    const contextId =
      this._selectedContexts[key] ??
      (hashParams().get('run') === runId ? (hashParams().get('contextId') ?? '') : '');
    const tabs = nativeWorkerTabs(contexts, slotId || undefined);
    const nativeWorker = tabs.find((tab) => tab.target.contextId === contextId)?.target;
    const context = contexts.find((candidate) => candidate.id === contextId);
    return html`<terminal-view
      .slotId=${slotId}
      .runId=${runId}
      .contextId=${nativeWorker ? '' : contextId}
      .role=${nativeWorker ? '' : (context?.role ?? '')}
      .nativeWorkers=${tabs}
      .nativeWorker=${nativeWorker}
      .bareSession=${this._selectedContexts[key] === ''}
      @native-context-selected=${(event: CustomEvent<{ contextId: string | null }>) => {
        this._selectedContexts = { ...this._selectedContexts, [key]: event.detail.contextId ?? '' };
      }}
      @terminal-expand=${this._handleExpand}
      @terminal-close=${this._handleTerminalClose}
    ></terminal-view>`;
  }

  render() {
    const max = this._maxSlots();
    const slotsToShow = this._selectedSlots.slice(0, max);
    const allPanes: TerminalPane[] = [
      ...this._selectedNativeSessions.map((ref) => ({ type: 'native' as const, ref })),
      ...this._selectedRuns.map((runId) => ({ type: 'run' as const, runId })),
      ...this._selectedWorkers.map((ref) => ({ type: 'worker' as const, ref })),
      ...slotsToShow.map((slotId, index) => ({ type: 'slot' as const, slotId, index })),
    ];
    const paneKey = (pane: TerminalPane) =>
      pane.type === 'native'
        ? encodeNativePaneKey(pane.ref)
        : pane.type === 'run'
          ? `run:${pane.runId}`
          : pane.type === 'worker'
            ? `worker:${pane.ref.nodeId}:${pane.ref.target}`
            : `slot:${pane.slotId || pane.index}`;
    const panes = allPanes.slice(0, max);
    const activeExpandedPane =
      this._expandedPane && panes.some((pane) => paneKey(pane) === this._expandedPane)
        ? this._expandedPane
        : null;
    const paneCount = activeExpandedPane ? 1 : panes.length || 1;
    const workerScope = JSON.stringify([getResourceWorkspaceKey(), gateway.resourceConnectionId]);
    // Keep the current view during a routine reread of held inventory. A
    // missing exact session or a failed observation cannot retain the PTY.
    const mountedWorkers =
      this._workerObservation.status === 'stale' &&
      !heldDataIsSaved(this._workerObservation) &&
      gateway.connectionState === 'connected' &&
      this.workerQuery.belongsToWorkspace &&
      this._renderedWorkerScope === workerScope
        ? new Set(
            Array.from(
              this.renderRoot.querySelectorAll('terminal-view'),
              (view) => view.workerRefJson,
            ),
          )
        : undefined;
    this._renderedWorkerScope = workerScope;

    return html`
      <div class="toolbar">
        <span class="toolbar-label">Sessions</span>
        <a class="layout-btn" data-testid="terminal-new" href="#terminal?view=new&transport=native"
          >New session</a
        >
        ${repeat(
          slotsToShow.map((_, i) => i),
          (i) => i,
          (i) => html`
            <div class="slot-selector-group">
              <select
                class="slot-select"
                .value=${this._selectedSlots[i] || ''}
                @change=${(e: Event) => this._handleSlotChange(i, e)}
              >
                <option value="">-- select slot --</option>
                ${this._availableSlots.map(
                  (s) =>
                    html`<option value=${s} ?selected=${this._selectedSlots[i] === s}>
                      ${s}
                    </option>`,
                )}
              </select>
              <button
                class="close-slot-btn"
                title="Remove terminal"
                @click=${() => this._removeSlot(i)}
              >
                x
              </button>
            </div>
          `,
        )}
        ${!this._expandedPane && allPanes.length < max
          ? html` <button class="layout-btn" @click=${this._addSlotSelector}>+</button> `
          : ''}
        <button class="layout-btn" @click=${this._showActiveRuns}>Active Runs</button>
        <button class="layout-btn" @click=${this._showPinnedSlots}>Pinned</button>
        <button class="layout-btn" @click=${this._openWatchlist}>Watchlist</button>
        <div class="layout-btns">
          ${(['auto', '1x1', '2x1', '2x2', '3x2', '4x2'] as LayoutMode[]).map(
            (l) => html`
              <button
                class="layout-btn ${this._layout === l ? 'active' : ''}"
                @click=${() => this._handleLayoutChange(l)}
              >
                ${l}
              </button>
            `,
          )}
        </div>
      </div>
      ${this.activeRunsQuery.state.error
        ? html`<div class="worker-error">
            Could not load worktree reviews: ${this.activeRunsQuery.state.error.message}
          </div>`
        : nothing}
      ${heldDataIsSaved(this.activeRunsQuery.state)
        ? html`<div>
            Saved worktree reviews, ${sourceObservationAge(this.activeRunsQuery.state.observedAt)}.
          </div>`
        : nothing}
      ${selectWorkspaceRuns(this._runs, this._globalFilters).length
        ? html`<div class="worker-panel" data-testid="workspace-terminals">
            <div class="worker-panel-title">Worktree reviews</div>
            <div class="worker-list">
              ${selectWorkspaceRuns(this._runs, this._globalFilters).map(
                (run) =>
                  html`<div class="worker-chip live">
                    <workspace-pin .runId=${run.id} .label=${run.ticketOrPr}></workspace-pin>
                    <div class="worker-chip-title">${run.ticketOrPr}</div>
                    <div class="worker-chip-actions">
                      <button
                        class="worker-chip-btn"
                        data-run-id=${run.id}
                        @click=${() => this._openRun(run.id)}
                      >
                        Open terminal
                      </button>
                      <a class="worker-chip-btn" href=${`#run/${encodeURIComponent(run.id)}`}
                        >Workspace</a
                      >
                    </div>
                    <div class="worker-chip-meta">
                      ${run.reviewWorkspace!.machine} · ${run.status}
                    </div>
                  </div>`,
              )}
            </div>
          </div>`
        : ''}
      ${this._renderWorkerPanel()}
      ${this._availableSlots.length === 0 &&
      this._selectedSlots.filter(Boolean).length === 0 &&
      this._selectedWorkers.length === 0 &&
      this._selectedRuns.length === 0 &&
      this._selectedNativeSessions.length === 0 &&
      this._hydrating
        ? html`<farm-hydrating message="Loading fleet data…"></farm-hydrating>`
        : html` <div
            class="grid ${activeExpandedPane ? 'expanded' : ''}"
            style="${activeExpandedPane ? '' : this._gridStyle(paneCount)}"
          >
            ${repeat(
              panes,
              paneKey,
              (pane) =>
                html`<div
                  class="pane-slot"
                  ?hidden=${Boolean(activeExpandedPane && paneKey(pane) !== activeExpandedPane)}
                >
                  ${pane.type === 'native'
                    ? this._renderNativeGridPane(pane.ref)
                    : pane.type === 'run'
                      ? this._runs.some(
                          (run) =>
                            run.id === pane.runId &&
                            run.reviewWorkspace &&
                            !run.reviewWorkspace.cleanedAt,
                        )
                        ? this._renderContextTerminal(pane.runId)
                        : html`<div class="empty-slot">
                            ${this._runs.find((run) => run.id === pane.runId)?.reviewWorkspace
                              ?.cleanedAt
                              ? 'This worktree has been cleaned up.'
                              : 'Worktree unavailable.'}
                            <a href=${`#run/${encodeURIComponent(pane.runId)}`}
                              >Open run and saved review</a
                            ><button
                              @click=${() => {
                                this._selectedRuns = this._selectedRuns.filter(
                                  (id) => id !== pane.runId,
                                );
                                this._expandedPane = null;
                                this._save();
                              }}
                            >
                              Close
                            </button>
                          </div>`
                      : pane.type === 'worker'
                        ? shouldRenderWorkerTerminal({
                            ready: this.workerQuery.ready,
                            status: this._workerObservation.status,
                            targetPresent: this._workerSessions.has(
                              encodeWorkerTerminalRef(pane.ref),
                            ),
                            mountedOnCurrentConnection:
                              mountedWorkers?.has(encodeWorkerTerminalRef(pane.ref)) ?? false,
                          })
                          ? keyed(
                              workerScope,
                              html`<terminal-view
                                .canAttachWorker=${this._hasCurrentWorkerSession(pane.ref)
                                  ? this._hasCurrentWorkerSession
                                  : waitForCurrentWorkerInventory}
                                .workerRefJson=${encodeWorkerTerminalRef(pane.ref)}
                                @terminal-close=${this._handleTerminalClose}
                              ></terminal-view>`,
                            )
                          : html`<div class="empty-slot">
                              Saved terminal selection. Wait for current worker inventory before
                              connecting.
                            </div>`
                        : pane.slotId
                          ? this._renderContextTerminal(
                              this._currentRunIdForSlot(pane.slotId),
                              pane.slotId,
                            )
                          : html`<div class="empty-slot">Select a slot</div>`}
                </div>`,
            )}
          </div>`}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'terminal-split-view': TerminalSplitView;
  }
}
