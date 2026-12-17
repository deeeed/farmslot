import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  BacklogItem,
  RoadmapDeliveryFilter,
  RoadmapDeliveryProjection,
  RoadmapDeliverySummary,
  RoadmapGetResult,
  RoadmapItem,
  RoadmapItemStage,
  RoadmapListResult,
  RoadmapRefinementSessionGetResult,
  SessionTransport,
  SessionTransportSettings,
  SlotStatus,
  WorkGraphProjection,
} from '@farmslot/protocol';
import { ROADMAP_UNASSIGNED_PROJECT } from '@farmslot/protocol';

import './roadmap-graph-composer.js';
import '../shared/review-dispatch-picker.js';

import { gateway } from '../../gateway-client.js';
import { getState, type GlobalFilters, subscribe } from '../../state.js';
import { watchVisibleModels } from '../../utils/runner-visible-models-loader.js';
import { SESSION_TRANSPORT_QUERY } from '../../utils/ui-preferences-storage.js';
import { planningBadgeStyles } from '../shared/planning-badges.js';
import { planningChoiceStyles } from '../shared/planning-controls.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import {
  inventoryShowsDetail,
  inventoryShowsList,
  renderWorkInventoryDetailClose,
  renderWorkInventoryLayout,
  workInventoryTableStyles,
} from '../shared/work-inventory-table.js';

import {
  clearDeliveredQueries,
  loadDeliveredDetails,
} from './roadmap-panel/delivery-controller.js';
import { renderRoadmapEditor } from './roadmap-panel/editor-renderers.js';
import { renderCreateForm, renderFilters } from './roadmap-panel/filters-and-create-renderers.js';
import {
  renderInventoryList,
  renderPanelHeader,
  renderPanelNotices,
} from './roadmap-panel/inventory-renderers.js';
import {
  renderPromotionAttachmentViewer,
  renderPromotionDraftModal,
  renderPromptViewer,
  renderRunnerPicker,
} from './roadmap-panel/modal-renderers.js';
import {
  adoptListObservation,
  backToInventoryList,
  deselectRoadmapItem,
  refreshRoadmapList,
  syncRoadmapState,
} from './roadmap-panel/selection-controller.js';
import { getRoadmapDeliveryView, getSelectedRoadmapItem } from './roadmap-panel/selection-model.js';
import { roadmapPanelBaseStyles } from './roadmap-panel/styles-base.js';
import { roadmapPanelDetailStyles } from './roadmap-panel/styles-detail.js';
import {
  createRefinementPicker,
  type PendingSelection,
  type PromotionDraftAttachmentState,
  type PromotionDraftModalMode,
  type PromptPreview,
  type PromptViewerMode,
  type RoadmapEditorMode,
  type RoadmapPanelHost,
} from './roadmap-panel/types.js';
import { applyRoadmapUrlState, handleRoadmapKeydown } from './roadmap-panel/url-state.js';
import type {
  PromotionDraft,
  PromotionDraftAttachment,
  RoadmapSortDirection,
  RoadmapSortKey,
} from './roadmap-panel-model.js';

@customElement('roadmap-panel')
export class RoadmapPanel extends LitElement implements RoadmapPanelHost {
  @property({ attribute: false }) items: RoadmapItem[] | null = null;
  @property({ attribute: false }) slots: SlotStatus[] | null = null;
  /** Harness/injection hook: full gateway projections keyed by roadmap item id. */
  @property({ attribute: false }) delivery: RoadmapDeliveryProjection[] | null = null;
  @state() _deliverySummaries: RoadmapDeliverySummary[] = [];
  _listGeneration = 0;
  _selectionGeneration = 0;
  _pendingSelection?: PendingSelection;
  readonly _listQuery = new ResourceQueryController<RoadmapListResult>(this, (queryState) =>
    adoptListObservation(this, queryState),
  );
  readonly _detailQuery = new ResourceQueryController<RoadmapGetResult>(this, (queryState) => {
    if (this.items || this.delivery) return;
    this._deliveryDetail = queryState.data?.delivery ?? null;
    this._deliveryDetailLoading = queryState.status === 'loading';
  });
  readonly _deliveredQueries = new Map<string, ResourceQueryController<RoadmapGetResult>>();
  /** Distinguishes "lineage still loading" from "no lineage" so the panel never blanks silently. */
  @state() _deliveryDetailLoading = false;
  @state() _deliveryDetail: RoadmapDeliveryProjection | null = null;
  @state() _allItems: RoadmapItem[] = [];
  @state() _slots: SlotStatus[] = [];
  @state() _backlogItems: BacklogItem[] = [];
  @state() _workGraphs: WorkGraphProjection[] = [];
  @state() _globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() _selectedId = '';
  _selectionDismissed = false;
  @state() _narrowViewport = false;
  @state() _forceInventoryList = false;
  private _narrowMedia?: MediaQueryList;
  private readonly _onNarrowChange = () => {
    this._narrowViewport = this._narrowMedia?.matches ?? false;
    if (!this._narrowViewport) this._forceInventoryList = false;
  };
  /** The capture form used to sit permanently above the list, pushing the items
      most visits are here to read below the fold. Opened on demand instead. */
  @state() _createPanelOpen = false;
  @state() _filterProject = 'all';
  @state() _filterStage: RoadmapItemStage | 'all' = 'all';
  @state() _filterDelivery: RoadmapDeliveryFilter = 'all';
  @state() _deliveredExpanded = false;
  @state() _deliveredDetails: RoadmapDeliveryProjection[] = [];
  @state() _deliveredLoading = false;
  @state() _filterTags = '';
  @state() _filterSearch = '';
  @state() _includeArchived = false;
  @state() _sortKey: RoadmapSortKey = 'updated';
  @state() _sortDirection: RoadmapSortDirection = 'desc';
  @state() _busy = '';
  @state() _error = '';
  @state() _message = '';
  @state() _editorMode: RoadmapEditorMode = 'view';

  @state() _newTitle = '';
  @state() _newProject = ROADMAP_UNASSIGNED_PROJECT;
  @state() _newTargetProjects: string[] = [];
  _newTargetProjectsTouched = false;
  @state() _newTags = '';
  @state() _newBody = '';

  @state() _editTitle = '';
  @state() _editProject = '';
  @state() _editTargetProjects: string[] = [];
  @state() _editStage: RoadmapItemStage = 'rough';
  @state() _editTags = '';
  @state() _editBody = '';
  @state() _editHash = '';
  _refinementPicker = createRefinementPicker();
  @state() _refineCommand = '';
  @state() _refineSafetyTier = '';
  @state() _refineTransport: SessionTransport | '' = '';
  readonly _sessionTransportQuery = new ResourceQueryController<SessionTransportSettings>(
    this,
    undefined,
    () => gateway.isGlobalAdmin,
  );
  @state() _runnerPickerOpen = false;
  @state() _refinementSessionLoading = '';
  @state() _existingRefinementSession: RoadmapRefinementSessionGetResult | null = null;
  @state() _promotionOpen = false;
  @state() _promptPreviews: Record<string, PromptPreview> = {};
  @state() _promptPreviewLoading = '';
  @state() _promptViewerPath = '';
  @state() _promptViewerMode: PromptViewerMode = 'raw';
  @state() _promotionAttachmentViewer: PromotionDraftAttachment | null = null;
  @state() _promotionDraftModalIndex = -1;
  @state() _promotionDraftModalMode: PromotionDraftModalMode = 'view';
  @state() _promotionDraftAttachments: PromotionDraftAttachmentState[] = [];
  @state() _promotionDraftAttachmentLoading = '';
  @state() _promotionDrafts: PromotionDraft[] = [];

  private _unsubscribeVisibleModels?: () => void;
  @state() _visibleModelsError = '';
  private _unsubscribeState?: () => void;
  private readonly _onHashChange = () => applyRoadmapUrlState(this);
  private readonly _onKeydown = (event: KeyboardEvent) => handleRoadmapKeydown(this, event);

  static styles = [
    planningBadgeStyles,
    planningChoiceStyles,
    workInventoryTableStyles,
    roadmapPanelBaseStyles,
    roadmapPanelDetailStyles,
  ];

  connectedCallback() {
    super.connectedCallback();
    applyRoadmapUrlState(this);
    this._sessionTransportQuery.setQuery(SESSION_TRANSPORT_QUERY);
    syncRoadmapState(this, getState());
    this._unsubscribeState = subscribe((s) => syncRoadmapState(this, s));
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this._narrowMedia = window.matchMedia('(max-width: 860px)');
      this._narrowViewport = this._narrowMedia.matches;
      this._narrowMedia.addEventListener('change', this._onNarrowChange);
    }
    window.addEventListener('keydown', this._onKeydown);
    window.addEventListener('hashchange', this._onHashChange);
    if (!this.items) void refreshRoadmapList(this);
    this._unsubscribeVisibleModels = watchVisibleModels((error) => {
      this._visibleModelsError = error;
      this.requestUpdate();
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    ++this._listGeneration;
    clearDeliveredQueries(this);
    this._unsubscribeVisibleModels?.();
    this._unsubscribeState?.();
    this._narrowMedia?.removeEventListener('change', this._onNarrowChange);
    window.removeEventListener('keydown', this._onKeydown);
    window.removeEventListener('hashchange', this._onHashChange);
    this._unsubscribeState = undefined;
  }

  protected updated(changed: Map<string, unknown>) {
    if (changed.has('items') || changed.has('slots') || changed.has('delivery')) {
      syncRoadmapState(this, getState());
      if (this._deliveredExpanded) loadDeliveredDetails(this);
    }
  }

  render() {
    const selected = getSelectedRoadmapItem(this);
    const layout = {
      hasSelection: Boolean(selected),
      narrowViewport: this._narrowViewport,
      forceList: this._forceInventoryList,
    };
    const groups = getRoadmapDeliveryView(this);
    const list = renderInventoryList(this, groups);
    const detail = html`${renderWorkInventoryDetailClose({
        layout,
        testId: 'work-inventory-back',
        onBack: () => backToInventoryList(this),
        onClose: () => deselectRoadmapItem(this),
      })}
      <div class="shell">${renderRoadmapEditor(this)}</div>`;

    return html`<section class="shell">
      ${renderPanelHeader(this)} ${renderPanelNotices(this)}
      <div class="list-toolbar">
        <button
          type="button"
          @click=${() => {
            this._createPanelOpen = !this._createPanelOpen;
          }}
        >
          ${this._createPanelOpen ? 'Hide form' : 'New item'}
        </button>
      </div>
      ${this._createPanelOpen ? renderCreateForm(this) : nothing} ${renderFilters(this)}
      ${renderWorkInventoryLayout({
        list,
        detail,
        showList: inventoryShowsList(layout),
        showDetail: inventoryShowsDetail(layout),
        testId: 'work-inventory-layout',
      })}
      ${renderRunnerPicker(this)} ${renderPromptViewer(this)}
      ${renderPromotionAttachmentViewer(this)}
      ${selected ? renderPromotionDraftModal(this, selected) : nothing}
    </section>`;
  }
}
