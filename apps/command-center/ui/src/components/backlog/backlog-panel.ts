import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  BacklogItem,
  BacklogListResult,
  BacklogRefinementSessionGetResult,
  BacklogSourceKind,
  BacklogSpecGetResult,
  BacklogStatus,
  ConfigProjectsResult,
  ConfigTemplateOptionsResult,
  FlowType,
  ProjectConfig,
  ResourcePostureWaitPolicy,
  Run,
  RunListRow,
  SessionTransport,
  SessionTransportSettings,
  SlotStatus,
  WorkerTemplateOption,
  WorkGraphListResult,
  WorkGraphProjection,
} from '@farmslot/protocol';
import {
  DEFAULT_BACKLOG_REFINEMENT_MODEL,
  DEFAULT_BACKLOG_REFINEMENT_RUNNER,
  sourceObservationAge,
} from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/dispatch-config-editor.js';
import '../shared/review-dispatch-picker.js';
import '../shared/linked-run-summary.js';
import '../shared/slot-choice-list.js';
import '../shared/slot-selector-modal.js';

import { gateway } from '../../gateway-client.js';
import {
  backlogQuery,
  getState,
  type GlobalFilters,
  subscribe,
  workGraphsQuery,
} from '../../state.js';
import { watchVisibleModels } from '../../utils/runner-visible-models-loader.js';
import { SESSION_TRANSPORT_QUERY } from '../../utils/ui-preferences-storage.js';
import { ConfirmActionTimer } from '../shared/confirm-action-model.js';
import { flowBadgeStyles } from '../shared/flow-badge.js';
import { planningBadgeStyles } from '../shared/planning-badges.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import {
  inventoryShowsDetail,
  inventoryShowsList,
  renderWorkInventoryDetailClose,
  renderWorkInventoryLayout,
  renderWorkInventoryTable,
  workInventoryTableStyles,
} from '../shared/work-inventory-table.js';

import { renderCreatePanel } from './backlog-panel/create-panel-renderer.js';
import { renderSelectedItemPanel } from './backlog-panel/detail-panel-renderers.js';
import { renderDispatchConfigModal } from './backlog-panel/dispatch-config-renderers.js';
import { renderLaunchSlotSelectorModal } from './backlog-panel/launch-plan-renderers.js';
import {
  renderCompactRow,
  renderFilterToolbar,
  renderTableHead,
} from './backlog-panel/list-and-toolbar-renderers.js';
import {
  getFilteredCandidates,
  getLinkedActivityRuns,
  getSelectedItem,
  getSortedFilteredItems,
} from './backlog-panel/query-selectors.js';
import { renderRunnerPicker } from './backlog-panel/spec-and-refinement-renderers.js';
import { backlogBaseStyles } from './backlog-panel/styles-base.js';
import { backlogDetailStyles } from './backlog-panel/styles-detail.js';
import { backlogModalStyles } from './backlog-panel/styles-modals.js';
import {
  applyHashRoute,
  deselectItem,
  handleBacklogKeydown,
  syncBacklogState,
} from './backlog-panel/sync-controller.js';
import {
  BACKLOG_INVENTORY_COLUMNS,
  type BacklogDetailMode,
  type BacklogMetadataDraft,
  type BacklogPanelHost,
  type BacklogSpecViewerMode,
  defaultDispatchDraft,
  defaultLaunchPlanDraft,
  type DraftLaunchPlan,
  type LaunchSlotSelectorState,
  NEW_PLAN_KEY,
} from './backlog-panel/types.js';
import {
  type BacklogSortDirection,
  type BacklogSortKey,
  DEFAULT_BACKLOG_STATUS_FILTER,
} from './backlog-panel-model.js';

@customElement('backlog-panel')
export class BacklogPanel extends LitElement implements BacklogPanelHost {
  @property({ attribute: false }) items: BacklogItem[] | null = null;
  @property({ attribute: false }) slots: SlotStatus[] | null = null;
  @property({ attribute: false }) demoRuns: Run[] | null = null;
  @property({ type: String }) defaultWaitPolicy: ResourcePostureWaitPolicy | '' = '';
  @state() _items: BacklogItem[] = [];
  @state() _slots: SlotStatus[] = [];
  @state() _runs: RunListRow[] = [];
  @state() _workGraphs: WorkGraphProjection[] = [];
  @state() _globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() _project = 'all';
  @state() _statuses: ReadonlySet<BacklogStatus> = DEFAULT_BACKLOG_STATUS_FILTER;
  @state() _sortKey: BacklogSortKey = 'activity';
  @state() _sortDirection: BacklogSortDirection = 'desc';
  @state() _busy = '';
  @state() _error = '';
  @state() _message = '';
  @state() _draftProject = '';
  @state() _draftTitle = '';
  @state() _draftSourceKind: BacklogSourceKind = 'jira';
  @state() _draftSourceRef = '';
  @state() _draftFlow: FlowType = 'fix-bug';
  @state() _draftNotes = '';
  @state() _draftTags = '';
  @state() _draftPriority = '10';
  @state() _draftAllowedSlots: string[] = [];
  @state() _draftAutoDispatch = false;
  @state() _draftDispatch = defaultDispatchDraft();
  @state() _createPanelOpen = false;
  @state() _selectedItemId = '';
  @state() _selectedItemMode: BacklogDetailMode = 'view';
  @state() _narrowViewport = false;
  @state() _forceInventoryList = false;
  @state() _slotSelectorOpen = false;
  @state() _dispatchConfigOpen = false;
  @state() _specViewerOpen = false;
  @state() _specViewerMode: BacklogSpecViewerMode = 'markdown';
  @state() _specLoadingItemId = '';
  @state() _specContents: Record<string, BacklogSpecGetResult> = {};
  @state() _specErrors: Record<string, string> = {};
  readonly _specForceReloadPending = new Set<string>();
  @state() _dispatchConfigBusy = '';
  @state() _dispatchConfigError = '';
  @state() _configProjectConfigs: ProjectConfig[] = [];
  readonly configurationProjects = new ResourceQueryController<ConfigProjectsResult>(
    this,
    (queryState) => {
      this._configProjectConfigs = queryState.data?.projects ?? [];
    },
  );
  readonly configurationTemplates = new Map<
    string,
    ResourceQueryController<ConfigTemplateOptionsResult>
  >();
  @state() _configTemplateOptions: Record<string, WorkerTemplateOption[]> = {};
  @state() _configTemplateOptionsError: Record<string, string> = {};
  @state() _configTemplateOptionsLoading: Record<string, boolean> = {};
  @state() _launchSlotSelector: LaunchSlotSelectorState | null = null;
  @state() _metadataDrafts: Record<string, BacklogMetadataDraft> = {};
  @state() _launchDrafts: Record<string, DraftLaunchPlan> = {
    [NEW_PLAN_KEY]: defaultLaunchPlanDraft(),
  };
  @state() _pendingConfirm: string | null = null;
  readonly _refinementPicker = new ReviewDispatchViewModel({
    context: {
      allowedActions: ['dispatch'],
      defaults: {
        runner: DEFAULT_BACKLOG_REFINEMENT_RUNNER,
        model: DEFAULT_BACKLOG_REFINEMENT_MODEL,
      },
    },
  });
  @state() _refineCommand = '';
  @state() _refineSafetyTier = '';
  @state() _refineTransport: SessionTransport | '' = '';
  readonly _sessionTransportQuery = new ResourceQueryController<SessionTransportSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );
  @state() _refineSafetyCustom = false;
  @state() _runnerPickerOpen = false;
  @state() _refinementSessionLoading = '';
  @state() _existingRefinementSession: BacklogRefinementSessionGetResult | null = null;
  readonly _backlogQuery = new ResourceQueryController<BacklogListResult>(this, () =>
    syncBacklogState(this, getState()),
  );
  readonly _graphsQuery = new ResourceQueryController<WorkGraphListResult>(this, () =>
    syncBacklogState(this, getState()),
  );
  @state() _visibleModelsError = '';
  _activityCacheItems: BacklogItem[] | null = null;
  _activityCacheRuns: RunListRow[] | null = null;
  _activityCache = new Map<string, RunListRow | undefined>();
  readonly _confirmTimer = new ConfirmActionTimer({
    pendingConfirm: () => this._pendingConfirm,
    setPendingConfirm: (pending) => {
      this._pendingConfirm = pending;
    },
  });

  private _narrowMedia?: MediaQueryList;
  private _unsub?: () => void;
  private _unsubVisibleModels?: () => void;
  private readonly _onNarrowChange = () => {
    this._narrowViewport = this._narrowMedia?.matches ?? false;
    if (!this._narrowViewport) this._forceInventoryList = false;
  };
  private readonly _onHashChange = () => applyHashRoute(this);
  private readonly _onKeydown = (event: KeyboardEvent) => handleBacklogKeydown(this, event);

  static styles = [
    planningBadgeStyles,
    flowBadgeStyles,
    planningChoiceStyles,
    workInventoryTableStyles,
    backlogBaseStyles,
    backlogModalStyles,
    backlogDetailStyles,
  ];

  connectedCallback() {
    super.connectedCallback();
    this._backlogQuery.setQuery(backlogQuery);
    this._graphsQuery.setQuery(workGraphsQuery);
    this._sessionTransportQuery.setQuery(SESSION_TRANSPORT_QUERY);
    syncBacklogState(this, getState());
    applyHashRoute(this);
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this._narrowMedia = window.matchMedia('(max-width: 860px)');
      this._narrowViewport = this._narrowMedia.matches;
      this._narrowMedia.addEventListener('change', this._onNarrowChange);
    }
    window.addEventListener('hashchange', this._onHashChange);
    window.addEventListener('keydown', this._onKeydown);
    this._unsub = subscribe((s) => syncBacklogState(this, s));
    this._unsubVisibleModels = watchVisibleModels((error) => {
      this._visibleModelsError = error;
      this.requestUpdate();
    });
  }

  disconnectedCallback() {
    this._unsub?.();
    this._unsubVisibleModels?.();
    this._confirmTimer.clear();
    this._narrowMedia?.removeEventListener('change', this._onNarrowChange);
    window.removeEventListener('hashchange', this._onHashChange);
    window.removeEventListener('keydown', this._onKeydown);
    super.disconnectedCallback();
  }

  protected updated(changed: Map<string, unknown>) {
    if (changed.has('items') || changed.has('slots') || changed.has('demoRuns')) {
      syncBacklogState(this, getState());
    }
  }

  render() {
    const selectedItem = getSelectedItem(this);
    const candidates = getFilteredCandidates(this);
    const activityRuns = getLinkedActivityRuns(this);
    const filtered = getSortedFilteredItems(this, candidates, activityRuns);
    const layout = {
      hasSelection: Boolean(selectedItem),
      narrowViewport: this._narrowViewport,
      forceList: this._forceInventoryList,
    };
    const showList = inventoryShowsList(layout);
    const showDetail = inventoryShowsDetail(layout);
    const list = html`<section class="list-panel">
      <div class="scroll-column rows">
        ${renderWorkInventoryTable({
          columns: BACKLOG_INVENTORY_COLUMNS,
          head: renderTableHead(this),
          rows: filtered.map((item) => renderCompactRow(this, item, activityRuns.get(item.id))),
          isEmpty: filtered.length === 0,
          empty: html`<div class="empty">No backlog items match this view.</div>`,
          testId: 'work-inventory-table',
          minWidth: '1040px',
        })}
      </div>
    </section>`;
    const detail = html`${renderWorkInventoryDetailClose({
      layout,
      testId: 'work-inventory-back',
      onBack: () => {
        this._forceInventoryList = true;
      },
      onClose: () => deselectItem(this),
    })}${renderSelectedItemPanel(this)}`;
    return html`<section class="shell">
      <div class="header header-compact">
        <h1>Backlog</h1>
        <span class="muted">Jira/GitHub/manual intake before dispatch</span>
      </div>
      ${!this.items && this._backlogQuery.state.status === 'stale'
        ? html`<p data-testid="backlog-stale">
            Saved backlog, ${sourceObservationAge(this._backlogQuery.state.observedAt)}. Actions
            wait for a current read.
          </p>`
        : nothing}
      ${!this.items && this._backlogQuery.state.error
        ? html`<div class="error" data-testid="backlog-read-error">
            ${this._backlogQuery.state.error.message}<button
              @click=${() => this._backlogQuery.retry()}
            >
              Retry
            </button>
          </div>`
        : nothing}
      ${this._error ? html`<div class="error">${this._error}</div>` : nothing}
      ${this._message ? html`<div class="message">${this._message}</div>` : nothing}
      ${renderFilterToolbar(this, filtered.length)} ${renderCreatePanel(this)}
      ${renderWorkInventoryLayout({
        list,
        detail,
        showList,
        showDetail,
        testId: 'work-inventory-layout',
      })}
      ${renderLaunchSlotSelectorModal(this)}
      ${selectedItem ? renderDispatchConfigModal(this, selectedItem) : nothing}
      ${renderRunnerPicker(this)}
    </section>`;
  }
}
