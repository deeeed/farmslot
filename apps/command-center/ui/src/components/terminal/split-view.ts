import { html, LitElement, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  CopilotRuntimeSession,
  CopilotStatusResult,
  NativeSessionInfo,
  NativeSessionListResult,
  RunListResult,
  RunListRow,
  SessionGroupMode,
  TmuxWorkerListResult,
  TmuxWorkerRef,
  TmuxWorkerSummary,
  TmuxWorkerWatchItem,
} from '@farmslot/protocol';
import { DEFAULT_SESSION_GROUP, Methods, WORKBENCH_FACET_FIELD } from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import './terminal-view.js';
import '../chat/native-session-view.js';
import '../shared/workspace-pin.js';
import '../shared/hydrating-placeholder.js';

import { gateway } from '../../gateway-client.js';
import { getResourceIsGlobalAdmin, subscribeResourceCache } from '../../resource-cache.js';
import { type AppState, getState, isHydrating, subscribe } from '../../state.js';
import {
  readSessionsWorkbenchEnabled,
  SESSIONS_WORKBENCH_PREF_CHANGED,
} from '../../utils/ui-preferences-storage.js';
import { hashParams } from '../../utils/url-state.js';
import { ViewStateBindings } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import type { SessionAttentionFilter } from './split-view/attention-model.js';
import { closeActivePane } from './split-view/close-active-pane.js';
import { buildSplitViewPanes, renderSplitViewGrid } from './split-view/grid-renderers.js';
import { handleSplitViewKeyDown } from './split-view/pane-actions-controller.js';
import { splitViewArrangeStyles } from './split-view/pane-arrange-styles.js';
import {
  applyRouteWorker,
  createSplitViewDisplayBindings,
  fetchSplitViewSlots,
  handleWorkerQueryUpdate,
  loadSavedSplitView,
  saveSplitViewPreferences,
  syncNativeAndCopilotQueries,
  syncSplitViewRuns,
} from './split-view/persistence-controller.js';
import { cancelRailDrag, renderedRailWidth } from './split-view/rail-controller.js';
import { DEFAULT_RAIL_PREFS, railStacked } from './split-view/rail-layout.js';
import { applySlotFilters, isOnSessionsRoute, maxSplitSlots } from './split-view/selectors.js';
import type { SessionTintId } from './split-view/session-tint.js';
import {
  gatewaySessionSearch,
  persistSessionQuery,
  sessionListViewBindings,
  SessionSearchController,
} from './split-view/session-tree-renderers.js';
import { renderSessionsRail } from './split-view/sessions-rail-renderers.js';
import {
  renderSplitViewToolbar,
  renderWorktreeReviewsPanel,
} from './split-view/stage-toolbar-renderers.js';
import { splitViewLayoutStyles } from './split-view/styles-layout.js';
import { splitViewRailStyles } from './split-view/styles-rail.js';
import { splitViewWorkerStyles } from './split-view/styles-workers.js';
import type { TerminalSplitViewHost } from './split-view/types.js';
import {
  encodeWorkerTerminalRef,
  ensureLayoutFitsPanes,
  type LayoutMode,
  NATIVE_PANES_FIELD,
  type NativeSessionPaneRef,
  resolveLocalGatewayMachine,
  type SessionTransportFilter,
  type WorkerPaneFilter,
} from './split-view-model.js';

@customElement('terminal-split-view')
export class TerminalSplitView extends LitElement implements TerminalSplitViewHost {
  @property({ type: String }) initialSlot = '';
  @property() initialRun = '';
  @state() _selectedRuns: string[] = [];
  @state() _runs: RunListRow[] = [];
  @state() _selectedContexts: Record<string, string> = {};

  @state() _availableSlots: string[] = [];
  @state() _selectedSlots: string[] = [];
  @state() _selectedWorkers: TmuxWorkerRef[] = [];
  @state() _selectedNativeSessions: NativeSessionPaneRef[] = [];
  @state() _layout: LayoutMode = 'auto';
  @state() _draggingPane: string | null = null;
  @state() _sessionTints: Record<string, SessionTintId> = {};
  @state() _tintPickerOpen: string | null = null;
  _paneMountOrder: string[] = [];
  @state() _expandedPane: string | null = null;
  @state() _hydrating = false;
  @state() _tmuxWorkers: TmuxWorkerSummary[] = [];
  @state() _workerWatchItems: TmuxWorkerWatchItem[] = [];
  @state() _workerListError = '';
  @state() _workerSearch = '';
  @state() _sessionGroup: SessionGroupMode = DEFAULT_SESSION_GROUP;
  readonly _sessionSearch = new SessionSearchController(this, gatewaySessionSearch(gateway));
  @state() _endingSession: string | null = null;
  @state() _endSessionError = '';
  @state() _workerPaneFilter: WorkerPaneFilter = 'adhoc';
  @state() _transportFilter: SessionTransportFilter = 'all';
  @state() _showClosedNative = false;
  @state() _railWidth = DEFAULT_RAIL_PREFS.width;
  @state() _railCollapsed = DEFAULT_RAIL_PREFS.collapsed;
  @state() _railBoundsWidth = Number.POSITIVE_INFINITY;
  private _railBoundsObserver?: ResizeObserver;
  @state() _showIdleShells = false;
  @state() _foldedDirKeys: ReadonlySet<string> = new Set();
  @state() _focusedPane: string | null = null;
  @state() _attentionFilter: SessionAttentionFilter = 'all';
  @state() _attentionNow = Date.now();
  @state() _nativeSessions: NativeSessionInfo[] = [];
  @state() _copilotSession: CopilotRuntimeSession | null = null;
  @state() _localGatewayMachine?: string;
  @state() private _workbenchEnabled = false;
  @state() private _workbenchLoaded = false;

  _nativePanesRestoredFromUrl = false;

  readonly displayChoices = new ViewStateBindings(this, [
    ...sessionListViewBindings(this),
    ...createSplitViewDisplayBindings(this),
  ]);

  private _unsubState?: () => void;
  private _unsubResourceCache?: () => void;
  private _routeWorker = '';
  private readonly _onHashChange = () => {
    this._syncWorkbenchSetting();
    this._followRouteWorker();
    this.requestUpdate();
  };
  private readonly _onWindowKeyDown = (event: KeyboardEvent) => {
    if (!this._showWorkbench()) handleSplitViewKeyDown(this, event);
  };
  /** Closes the grid's active pane, for the shell's close shortcut. The workbench has none. */
  closeActivePane(): boolean {
    return !this._showWorkbench() && closeActivePane(this);
  }
  private readonly _onWorkbenchPrefChanged = () => this._syncWorkbenchSetting();

  private _hasTargetedTerminalLink(): boolean {
    if (this.initialRun || this.initialSlot) return true;
    const params = hashParams();
    return Boolean(
      params.get('run') ||
      params.get('slot') ||
      params.get('contextId') ||
      params.get('worker') ||
      NATIVE_PANES_FIELD.read(params).length > 0,
    );
  }

  /** A `worker` link opens its pane on arrival, also when Sessions is already on screen. */
  private _followRouteWorker(): void {
    const worker = isOnSessionsRoute() ? (hashParams().get('worker') ?? '') : '';
    if (worker === this._routeWorker) return;
    this._routeWorker = worker;
    applyRouteWorker(this);
  }

  private _showWorkbench(): boolean {
    return this._workbenchEnabled && !this._hasTargetedTerminalLink();
  }

  private _syncWorkbenchSetting(): void {
    // A workbench address opens it without touching the setting. Its reads are admin-only, so
    // anyone else keeps the terminals and their link to the run list, whatever the setting says.
    const linked = hashParams().has(WORKBENCH_FACET_FIELD.key);
    const enabled = getResourceIsGlobalAdmin() && (linked || readSessionsWorkbenchEnabled());
    this._workbenchEnabled = enabled;
    if (enabled && !this._workbenchLoaded) {
      void import('../sessions/sessions-workbench.js').then(() => {
        this._workbenchLoaded = true;
      });
    }
  }
  readonly activeRunsQuery = new ResourceQueryController<RunListResult>(this, () => {
    syncSplitViewRuns(this, getState());
  });
  readonly copilotQuery = new ResourceQueryController<CopilotStatusResult>(this, (state) => {
    this._copilotSession = this.copilotQuery.belongsToWorkspace
      ? (state.data?.session ?? null)
      : null;
  });
  readonly nativeSessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (state) => {
      this._nativeSessions = this.nativeSessionsQuery.belongsToWorkspace
        ? (state.data?.sessions ?? [])
        : [];
    },
  );
  @state() _workerObservation: ResourceQueryState<TmuxWorkerListResult> = {
    status: 'loading',
  };
  _workerOwner?: string;
  _workerConnection?: string | number;
  _workerInventoryVerified = false;
  _workerSessions = new Set<string>();
  private _focusedEndSession?: HTMLButtonElement;
  _workerNodesWithoutObservation = new Set<string>();
  _renderedWorkerScope?: string;
  _workerAgeTimer?: ReturnType<typeof setInterval>;
  private _attentionTimer?: ReturnType<typeof setInterval>;
  readonly _hasCurrentWorkerSession = (ref: TmuxWorkerRef) =>
    this.workerQuery.ready && this._workerSessions.has(encodeWorkerTerminalRef(ref));

  readonly workerQuery = new ResourceQueryController<TmuxWorkerListResult>(this, (state) =>
    handleWorkerQueryUpdate(this, state),
  );
  _globalFilters: AppState['globalFilters'] = { projects: [], machines: [] };

  static styles = [
    splitViewLayoutStyles,
    splitViewWorkerStyles,
    splitViewArrangeStyles,
    splitViewRailStyles,
  ];

  protected override willUpdate(changed: PropertyValues<this>): void {
    this._sessionSearch.sync(this._workerSearch, this._showClosedNative);
    if (changed.has('_workerSearch')) persistSessionQuery(this);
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
      saveSplitViewPreferences(this);
    }
    if (
      changed.has('initialSlot') &&
      this.initialSlot &&
      !this._selectedSlots.includes(this.initialSlot)
    ) {
      this._selectedSlots = [
        this.initialSlot,
        ...this._selectedSlots.slice(0, maxSplitSlots(this) - 1),
      ];
      saveSplitViewPreferences(this);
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
    this._syncWorkbenchSetting();
    window.addEventListener(SESSIONS_WORKBENCH_PREF_CHANGED, this._onWorkbenchPrefChanged);
    window.addEventListener('hashchange', this._onHashChange);
    loadSavedSplitView(this);
    this._routeWorker = '';
    this._followRouteWorker();
    fetchSplitViewSlots(this);
    this.activeRunsQuery.setQuery(resourceQuery<RunListResult>(Methods.RUN_LIST, { active: true }));
    this.workerQuery.setQuery(
      resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, { includeDisconnected: true }),
    );
    syncNativeAndCopilotQueries(this);
    this._unsubResourceCache = subscribeResourceCache(() => {
      this._syncWorkbenchSetting();
      syncNativeAndCopilotQueries(this);
      this.requestUpdate();
    });
    const initial = getState();
    this._globalFilters = initial.globalFilters;
    this._localGatewayMachine = resolveLocalGatewayMachine(initial.fleet?.slots);
    syncSplitViewRuns(this, initial);
    this._hydrating = isHydrating(initial, 'fleet');
    this._unsubState = subscribe((s: AppState) => {
      this._globalFilters = s.globalFilters;
      this._localGatewayMachine = resolveLocalGatewayMachine(s.fleet?.slots);
      syncSplitViewRuns(this, s);
      this._hydrating = isHydrating(s, 'fleet');
      this._availableSlots = applySlotFilters(this, s.fleet?.slots ?? []).map((slot) => slot.slot);
    });
    this._attentionNow = Date.now();
    this._attentionTimer = setInterval(() => {
      if (isOnSessionsRoute()) {
        this._attentionNow = Date.now();
      }
    }, 30_000);
    window.addEventListener('keydown', this._onWindowKeyDown);
    this._railBoundsObserver = new ResizeObserver(([entry]) => {
      const width = Math.round(entry?.contentRect.width ?? 0);
      // 0 while another route hides Sessions: keep the last real bound.
      if (width > 0 && width !== this._railBoundsWidth) this._railBoundsWidth = width;
    });
    this._railBoundsObserver.observe(this);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener(SESSIONS_WORKBENCH_PREF_CHANGED, this._onWorkbenchPrefChanged);
    window.removeEventListener('hashchange', this._onHashChange);
    window.removeEventListener('keydown', this._onWindowKeyDown);
    this._railBoundsObserver?.disconnect();
    this._railBoundsObserver = undefined;
    cancelRailDrag(this);
    clearInterval(this._workerAgeTimer);
    this._workerAgeTimer = undefined;
    clearInterval(this._attentionTimer);
    this._attentionTimer = undefined;
    this._renderedWorkerScope = undefined;
    this._workerInventoryVerified = false;
    this._unsubState?.();
    this._unsubResourceCache?.();
    this._sessionSearch.dispose();
  }

  render() {
    if (this._showWorkbench()) {
      return this._workbenchLoaded
        ? html`<sessions-workbench></sessions-workbench>`
        : html`<div style="padding:16px;color:#a8a8c4">Loading Sessions Workbench…</div>`;
    }
    const built = buildSplitViewPanes(this);
    const { max, slotsToShow, allPanes } = built;
    return html`<div
      class="sessions-shell"
      data-rail-collapsed=${this._railCollapsed ? 'true' : 'false'}
      data-rail-stacked=${railStacked(this._railBoundsWidth) ? 'true' : 'false'}
      style=${`--rail-w:${renderedRailWidth(this)}px`}
    >
      ${renderSessionsRail(this)}
      <section class="sessions-stage">
        ${renderSplitViewToolbar(this, slotsToShow, allPanes.length, max)}
        ${renderWorktreeReviewsPanel(this)} ${renderSplitViewGrid(this, built)}
      </section>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'terminal-split-view': TerminalSplitView;
  }
}
