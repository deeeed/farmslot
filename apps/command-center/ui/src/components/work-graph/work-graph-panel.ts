import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  BacklogItem,
  BacklogListResult,
  BacklogUpdateInput,
  ConfigProjectsResult,
  ConfigTemplateOptionsResult,
  DispatchQueueListResult,
  FlowType,
  PRMonitor,
  ProjectConfig,
  PRWatchListResult,
  QueueItem,
  RunListRow,
  SlotStatus,
  WorkEdge,
  WorkerTemplateOption,
  WorkGraphActivateResult,
  WorkGraphListResult,
  WorkGraphProjection,
  WorkGraphSchedulerTickResult,
  WorkNode,
} from '@farmslot/protocol';
import {
  filterWorkGraphsByProjectScope,
  Methods,
  resolveEffectiveWorkGraphProject,
  runnerModelEffortParts,
  sourceObservationAge,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/dispatch-config-editor.js';
import '../shared/linked-run-summary.js';
import '../shared/slot-choice-row.js';
import '../shared/slot-choice-list.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  type AppState,
  backlogQuery,
  getState,
  type GlobalFilters,
  queueQuery,
  subscribe,
  workGraphsQuery,
} from '../../state.js';
import { navigateHash } from '../../utils/url-state.js';
import { templateOptionsRequestKey } from '../dispatch/dispatch-wizard-template-options.js';
import type { DispatchConfigChangeDetail } from '../shared/dispatch-config-editor.js';
import { summarizeBacklogDispatchConfig } from '../shared/dispatch-config-summary.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import {
  focusWorkInventoryRow,
  nextSortState,
  renderWorkInventoryRow,
  renderWorkInventoryTable,
  renderWorkInventoryTableHead,
  workInventoryTableStyles,
} from '../shared/work-inventory-table.js';
import { filterSlotsByGlobalFilters } from '../terminal/split-view-model.js';

import type { QuickDropParsedItem } from './quick-drop-parser.js';
import {
  buildSwimlanesBoardModel,
  computeCardMoveStep,
  computeLaneReorderPlan,
  type EdgeRelationPreset,
  formatGraphMutationError,
  type SwimlaneLane,
  type SwimlanesBoardModel,
} from './swimlanes-model.js';
import {
  renderWorkGraphInventoryHeader,
  renderWorkGraphSwitcherBar,
  workGraphCanvasBarStyles,
} from './work-graph-canvas-bar.js';
import {
  renderWorkGraphDiagram,
  renderWorkGraphNodeCard,
  renderWorkGraphSlotRows,
  workGraphNodeKindLabel,
  workGraphProjectForNode,
  workGraphSpecStatusLabel,
  workGraphTitleForNode,
} from './work-graph-diagram.js';
import {
  renderWorkGraphDismissButtons,
  WorkGraphDismissController,
} from './work-graph-dismiss-actions.js';
import { renderWorkGraphDispatchConfigModal } from './work-graph-dispatch-modal.js';
import { renderNodeEdgeControls, workGraphEdgeControlsStyles } from './work-graph-edge-controls.js';
import {
  buildWorkGraphExecutionOverlay,
  type WorkGraphExecutionOverlay,
  type WorkGraphNodeExecutionView,
} from './work-graph-execution-overlay.js';
import {
  addQuickDropBatchRpc,
  ensureProjectGraphRpc,
  formatSchedulerTickMessage,
  removeWorkGraphEdgeRpc,
  reorderWorkGraphLaneRpc,
  upsertWorkGraphEdgeRpc,
} from './work-graph-mutations.js';
import { buildNonBacklogNodeView } from './work-graph-node-views.js';
import {
  buildWorkGraphOverlayWithMonitors,
  renderPlanMonitoredPRNodeLinks,
  renderWorkGraphOverviewCanvas,
  WORK_GRAPH_INVENTORY_COLUMNS,
  workGraphOverviewStyles,
} from './work-graph-overview.js';
import {
  defaultWorkGraphSortDirection,
  resolveWorkGraphHashSelection,
  resolveWorkGraphSelection,
  sortWorkGraphInventory,
  workGraphInventoryStats,
  type WorkGraphSortDirection,
  type WorkGraphSortKey,
} from './work-graph-panel-model.js';
import { workGraphPanelStyles } from './work-graph-panel-styles.js';
import { renderQuickDropDrawer, workGraphQuickDropStyles } from './work-graph-quick-drop.js';
import { renderWorkGraphGoalBar, renderWorkGraphSessionLinks } from './work-graph-session-goal.js';
import { renderWorkGraphSwimlanes } from './work-graph-swimlanes.js';
import { workGraphSwimlanesStyles } from './work-graph-swimlanes-styles.js';
import {
  buildWorkGraphUrlHash,
  readWorkGraphUrlState,
  reconcileScopedWorkGraphProject,
  workGraphBacklogHash,
  type WorkGraphCanvasViewMode,
  workGraphDispatchHash,
} from './work-graph-url-state.js';

@customElement('work-graph-panel')
export class WorkGraphPanel extends LitElement {
  @property({ attribute: false }) demoGraphs: WorkGraphProjection[] | null = null;
  @property({ attribute: false }) demoBacklogItems: BacklogItem[] | null = null;
  @property({ attribute: false }) demoRuns: RunListRow[] | null = null;
  @property({ attribute: false }) demoMonitors: PRMonitor[] | null = null;

  @state() private graphs: WorkGraphProjection[] = [];
  @state() private backlogItems: BacklogItem[] = [];
  @state() private queueItems: QueueItem[] = [];
  @state() private runs: RunListRow[] = [];
  @state() private monitors: PRMonitor[] = [];
  @state() private slots: SlotStatus[] = [];
  @state() private globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() private configBusyItemId = '';
  @state() private configError = '';
  @state() private configModalItemId = '';
  @state() private configProjectConfigs: ProjectConfig[] = [];
  private readonly configurationProjects = new ResourceQueryController<ConfigProjectsResult>(
    this,
    (state) => {
      this.configProjectConfigs = state.data?.projects ?? [];
    },
  );
  private readonly configurationTemplates = new Map<
    string,
    ResourceQueryController<ConfigTemplateOptionsResult>
  >();
  @state() private configTemplateOptions: Record<string, WorkerTemplateOption[]> = {};
  @state() private configTemplateOptionsError: Record<string, string> = {};
  @state() private configTemplateOptionsLoading: Record<string, boolean> = {};
  @state() private selectedProject = '';
  @state() private selectedGraphId = '';
  @state() private selectedNodeKey = '';
  @state() private viewMode: WorkGraphCanvasViewMode = 'overview';
  @state() private sortKey: WorkGraphSortKey = 'updated';
  @state() private sortDirection: WorkGraphSortDirection = 'desc';
  @state() private showInventoryList = false;
  @state() private quickDropOpen = false;
  @state() private quickDropInput = '';
  @state() private quickDropProject = '';
  @state() private quickDropFlow: FlowType = 'dev';
  @state() private quickDropSlotId = '';
  @state() private quickDropBusy = false;
  @state() private quickDropError = '';
  @state() private quickDropNotice = '';
  @state() private draggingNodeId = '';
  @state() private dragOverLaneId = '';
  @state() private stackTargetNodeId = '';
  @state() private quickEdgeNodeId = '';
  @state() private quickEdgeUpstreamId = '';
  @state() private quickEdgePreset: EdgeRelationPreset = 'stack';
  @state() private edgeDraftUpstreamId = '';
  @state() private edgeDraftPreset: EdgeRelationPreset = 'stack';
  @state() private mutationBusy = false;
  @state() private mutationError = '';
  @state() private schedulerBusyKey = '';
  @state() private schedulerMessage = '';
  @state() private schedulerError = '';
  /** Dismiss/Delete owner; a dismissed focused plan returns the canvas to Overview. */
  private readonly dismiss = new WorkGraphDismissController(this, gateway, () =>
    this.setViewMode('overview'),
  );
  private readonly graphQuery = new ResourceQueryController<WorkGraphListResult>(this, () =>
    this.sync(getState()),
  );
  private readonly backlogQuery = new ResourceQueryController<BacklogListResult>(this, () =>
    this.sync(getState()),
  );
  private readonly queueQuery = new ResourceQueryController<DispatchQueueListResult>(this, () =>
    this.sync(getState()),
  );
  private readonly prWatchQuery = new ResourceQueryController<PRWatchListResult>(this, (state) => {
    this.monitors = state.data?.monitors ?? [];
  });
  private get commandsReady(): boolean {
    return this.graphQuery.ready && this.backlogQuery.ready && this.queueQuery.ready;
  }
  private get authoritativeGraphs(): boolean {
    return this.demoGraphs !== null || this.graphQuery.ready;
  }
  private unsub?: () => void;
  private readonly onHashChange = () => this.applyUrlStateFromHash();
  private readonly onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && this.configModalItemId) {
      event.preventDefault();
      this.configModalItemId = '';
    }
  };

  static styles = [
    workGraphPanelStyles,
    workInventoryTableStyles,
    workGraphCanvasBarStyles,
    workGraphOverviewStyles,
    workGraphSwimlanesStyles,
    workGraphQuickDropStyles,
    workGraphEdgeControlsStyles,
  ];

  connectedCallback() {
    super.connectedCallback();
    this.graphQuery.setQuery(workGraphsQuery);
    this.backlogQuery.setQuery(backlogQuery);
    this.queueQuery.setQuery(queueQuery);
    this.prWatchQuery.setQuery(resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST));
    this.applyUrlStateFromHash();
    this.sync(getState());
    this.unsub = subscribe((state) => this.sync(state));
    window.addEventListener('hashchange', this.onHashChange);
    window.addEventListener('keydown', this.onKeydown);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsub?.();
    window.removeEventListener('hashchange', this.onHashChange);
    window.removeEventListener('keydown', this.onKeydown);
  }

  private sync(state: AppState) {
    const hadNoActiveGraphs = this.activeGraphs().length === 0;
    this.graphs = this.graphQuery.state.data?.graphs ?? [];
    this.backlogItems = this.backlogQuery.state.data?.items ?? [];
    this.queueItems = this.queueQuery.state.data?.items ?? [];
    this.runs = state.runs;
    this.slots = state.fleet?.slots ?? [];
    this.globalFilters = state.globalFilters;
    const graphs = this.activeGraphs();
    // First hydrate after empty: re-apply hash so deep links survive the
    // connectedCallback → applyUrlStateFromHash path that ran with no graphs.
    if (hadNoActiveGraphs && graphs.length > 0) {
      this.applyUrlStateFromHash();
    }
    if (!this.authoritativeGraphs) return;
    const nextProject = reconcileScopedWorkGraphProject(
      this.globalFilters.projects,
      this.selectedProject,
      this.scopedGraphs(''),
    );
    if (nextProject !== this.selectedProject) {
      this.selectedProject = nextProject;
      queueMicrotask(() => this.writeUrlState('replace-route'));
    }
    const { selectedId } = resolveWorkGraphSelection(this.scopedGraphs(), this.selectedGraphId);
    if (selectedId !== this.selectedGraphId) this.selectedGraphId = selectedId;
    const nodeKeys = new Set(
      graphs.flatMap((graph) => graph.nodes.map((node) => this.nodeKey(graph, node.id))),
    );
    if (!this.selectedNodeKey) this.hydrateSelectedNodeFromUrl(nodeKeys);
    if (this.selectedNodeKey && !nodeKeys.has(this.selectedNodeKey)) this.selectedNodeKey = '';
  }

  private hydrateSelectedNodeFromUrl(nodeKeys: Set<string>): void {
    const u = typeof location !== 'undefined' ? readWorkGraphUrlState() : null;
    const key = u?.rawGraphId && u.rawNodeId ? `${u.rawGraphId}:${u.rawNodeId}` : '';
    if (key && nodeKeys.has(key)) this.selectedNodeKey = key;
  }

  private scopedGraphs(local = this.selectedProject): WorkGraphProjection[] {
    return filterWorkGraphsByProjectScope(this.activeGraphs(), this.globalFilters.projects, local);
  }

  private applyUrlStateFromHash() {
    const urlState = typeof location !== 'undefined' ? readWorkGraphUrlState() : null;
    if (!urlState) return;
    this.selectedProject =
      resolveEffectiveWorkGraphProject(this.globalFilters.projects, urlState.selectedProject) ?? '';
    if (urlState.selectedProject && !this.selectedProject) {
      queueMicrotask(() => this.writeUrlState('replace-route'));
    }
    const { rawGraphId, rawNodeId } = urlState;
    this.viewMode = urlState.viewMode;
    if (this.viewMode === 'overview') this.quickDropOpen = false;
    this.sortKey = urlState.sortKey;
    this.sortDirection = urlState.sortDirection;
    // Before graphs hydrate, keep raw URL selection and never rewrite the hash.
    if (!this.authoritativeGraphs || this.activeGraphs().length === 0) {
      this.selectedGraphId = rawGraphId;
      this.selectedNodeKey = rawGraphId && rawNodeId ? `${rawGraphId}:${rawNodeId}` : '';
      return;
    }
    const filtered = this.scopedGraphs();
    const resolved = resolveWorkGraphHashSelection({
      filteredGraphs: filtered,
      rawGraphId,
      rawNodeId,
      nodeExists: (graphId, nodeId) =>
        Boolean(
          filtered
            .find((graph) => graph.graph.id === graphId)
            ?.nodes.some((node) => node.id === nodeId),
        ),
    });
    this.selectedGraphId = resolved.selectedGraphId;
    this.selectedNodeKey = resolved.selectedNodeKey;
    // Rewrite hash only when the URL carried a focused graph outside the filtered set.
    if (this.viewMode !== 'overview' && resolved.changed) {
      queueMicrotask(() => this.writeUrlState());
    }
  }

  private writeUrlState(mode: 'replace' | 'replace-route' = 'replace') {
    if (typeof location === 'undefined') return;
    if (!readWorkGraphUrlState()) return;
    // Saved or pending observations cannot confirm that a selected graph or node is gone.
    const filtered = this.scopedGraphs();
    const resolved = this.authoritativeGraphs
      ? resolveWorkGraphHashSelection({
          filteredGraphs: filtered,
          rawGraphId: this.selectedGraphId,
          rawNodeId: this.selectedNodeKey.split(':')[1] ?? '',
          nodeExists: (graphId, nodeId) =>
            Boolean(
              filtered
                .find((graph) => graph.graph.id === graphId)
                ?.nodes.some((node) => node.id === nodeId),
            ),
        })
      : { selectedGraphId: this.selectedGraphId, selectedNodeKey: this.selectedNodeKey };
    if (resolved.selectedGraphId !== this.selectedGraphId) {
      this.selectedGraphId = resolved.selectedGraphId;
    }
    if (resolved.selectedNodeKey !== this.selectedNodeKey) {
      this.selectedNodeKey = resolved.selectedNodeKey;
    }
    const next = buildWorkGraphUrlHash({
      selectedProject: this.selectedProject,
      globalProjects: this.globalFilters.projects,
      selectedGraphId: this.selectedGraphId,
      selectedNodeKey: this.selectedNodeKey,
      viewMode: this.viewMode,
      sortKey: this.sortKey,
      sortDirection: this.sortDirection,
    });
    if (next && location.hash !== next) navigateHash(next, mode);
  }

  private setViewMode(mode: WorkGraphCanvasViewMode) {
    if (this.viewMode === mode) return;
    this.viewMode = mode;
    this.mutationError = '';
    if (mode === 'overview') {
      this.selectedNodeKey = '';
      this.quickDropOpen = false;
    } else if (!this.selectedGraphId) {
      const { selectedId } = resolveWorkGraphSelection(this.scopedGraphs(), '');
      this.selectedGraphId = selectedId;
    }
    this.writeUrlState();
  }

  private focusGraph(graphId: string, mode: 'dag' | 'swimlanes' = 'dag', nodeId = '') {
    this.selectedGraphId = graphId;
    this.showInventoryList = false;
    this.viewMode = mode;
    this.selectedNodeKey = nodeId ? `${graphId}:${nodeId}` : '';
    this.writeUrlState();
  }

  private setInventorySort(key: WorkGraphSortKey) {
    const next = nextSortState(
      { key: this.sortKey, direction: this.sortDirection },
      key,
      defaultWorkGraphSortDirection,
    );
    this.sortKey = next.key;
    this.sortDirection = next.direction;
    this.writeUrlState();
  }

  private selectGraph(graphId: string) {
    this.selectedGraphId = graphId;
    this.showInventoryList = false;
    if (this.viewMode === 'overview') this.viewMode = 'dag';
    if (!this.selectedNodeKey.startsWith(`${graphId}:`)) this.selectedNodeKey = '';
    this.writeUrlState();
  }

  private setProjectFilter(project: string) {
    this.selectedProject = project;
    if (!this.authoritativeGraphs) {
      this.showInventoryList = true;
      this.writeUrlState('replace-route');
      return;
    }
    const graphs = this.scopedGraphs();
    const { selectedId } = resolveWorkGraphSelection(graphs, this.selectedGraphId);
    this.selectedGraphId = selectedId;
    if (this.selectedNodeKey) {
      const nodeGraphId = this.selectedNodeKey.split(':')[0] ?? '';
      if (!selectedId || nodeGraphId !== selectedId) this.selectedNodeKey = '';
    }
    // Filtering must not leave the operator on a canvas they can no longer see.
    if (!selectedId) this.showInventoryList = true;
    this.writeUrlState('replace-route');
  }

  private backToInventory() {
    this.showInventoryList = true;
    void this.updateComplete.then(() =>
      focusWorkInventoryRow(this.renderRoot, this.selectedGraphId),
    );
  }

  private activeGraphs(): WorkGraphProjection[] {
    return this.demoGraphs ?? this.graphs;
  }

  private activeBacklogItems(): BacklogItem[] {
    return this.demoBacklogItems ?? this.backlogItems;
  }

  private activeRuns(): RunListRow[] {
    return this.demoRuns ?? this.runs;
  }

  private backlogById(): Map<string, BacklogItem> {
    return new Map(this.activeBacklogItems().map((item) => [item.id, item]));
  }

  private graphStats(overlay: WorkGraphExecutionOverlay): {
    good: number;
    warn: number;
    bad: number;
  } {
    return overlay.nodes.reduce(
      (acc, node) => {
        if (['succeeded', 'ready'].includes(node.executionStatus)) acc.good += 1;
        else if (['failed', 'needs-attention', 'config-blocked'].includes(node.executionStatus))
          acc.bad += 1;
        else acc.warn += 1;
        return acc;
      },
      { good: 0, warn: 0, bad: 0 },
    );
  }

  private nodeKey(graph: WorkGraphProjection, nodeId: string): string {
    return `${graph.graph.id}:${nodeId}`;
  }

  private selectNode(graph: WorkGraphProjection, nodeId: string) {
    const key = this.nodeKey(graph, nodeId);
    this.selectedNodeKey = this.selectedNodeKey === key ? '' : key;
    this.writeUrlState();
  }

  private isSelectedNode(graph: WorkGraphProjection, nodeId: string): boolean {
    return this.selectedNodeKey === this.nodeKey(graph, nodeId);
  }

  private selectedNodeIdForGraph(graph: WorkGraphProjection): string {
    return this.selectedNodeKey.startsWith(`${graph.graph.id}:`)
      ? this.selectedNodeKey.slice(graph.graph.id.length + 1)
      : '';
  }

  private selectedNode(graph: WorkGraphProjection): WorkNode | null {
    return graph.nodes.find((node) => this.isSelectedNode(graph, node.id)) ?? null;
  }

  private renderDiagram(
    graph: WorkGraphProjection,
    backlogById: Map<string, BacklogItem>,
    overlay: WorkGraphExecutionOverlay,
  ) {
    return renderWorkGraphDiagram({
      graph,
      backlogById,
      overlay,
      selectedNodeId: this.selectedNodeIdForGraph(graph),
      mutationError: this.mutationError,
      onDismissError: () => {
        this.mutationError = '';
      },
      onSelectNode: (nodeId) => this.selectNode(graph, nodeId),
    });
  }

  private renderNodeCard(
    graph: WorkGraphProjection,
    backlogById: Map<string, BacklogItem>,
    node: WorkNode,
    overlay: WorkGraphExecutionOverlay,
  ) {
    return renderWorkGraphNodeCard({
      node,
      backlogById,
      overlay,
      selected: this.isSelectedNode(graph, node.id),
      onSelect: () => this.selectNode(graph, node.id),
    });
  }

  private renderDetailCell(label: string, value: unknown) {
    return html`
      <div class="detail-cell">
        <div class="detail-label">${label}</div>
        <div class="detail-value">${value || '—'}</div>
      </div>
    `;
  }

  private slotOptionsForItem(item: BacklogItem): SlotStatus[] {
    return filterSlotsByGlobalFilters(this.slots, this.globalFilters)
      .filter((slot) => slot.project === item.project)
      .sort((a, b) => a.machine.localeCompare(b.machine) || a.slot.localeCompare(b.slot));
  }

  private async updateBacklogConfig(item: BacklogItem, patch: BacklogUpdateInput): Promise<void> {
    this.configBusyItemId = item.id;
    this.configError = '';
    try {
      this.backlogQuery.requireReady();
      await gateway.request(Methods.BACKLOG_UPDATE, { itemId: item.id, ...patch });
    } catch (error) {
      this.configError = error instanceof Error ? error.message : String(error);
    } finally {
      this.configBusyItemId = '';
    }
  }

  private updateBacklogFromDispatchConfig(
    item: BacklogItem,
    detail: DispatchConfigChangeDetail,
  ): Promise<void> {
    const {
      taskTemplateFileName: _taskTemplateFileName,
      skipPrepare: _skipPrepare,
      ...backlogPatch
    } = detail;
    return this.updateBacklogConfig(item, backlogPatch);
  }

  private async scheduleGraphNode(graph: WorkGraphProjection, node: WorkNode): Promise<void> {
    const busyKey = this.nodeKey(graph, node.id);
    this.schedulerBusyKey = busyKey;
    this.schedulerMessage = '';
    this.schedulerError = '';
    const workspace = getResourceWorkspaceKey();
    const epoch = gateway.connectionEpoch;
    try {
      this.graphQuery.requireReady();
      this.backlogQuery.requireReady();
      this.queueQuery.requireReady();
      if (graph.graph.status === 'paused') {
        this.schedulerMessage = 'Graph is paused. Resume it before dispatching this node.';
        return;
      }
      if (graph.graph.status === 'planning') {
        await gateway.request<WorkGraphActivateResult>(Methods.WORK_GRAPH_ACTIVATE, {
          graphId: graph.graph.id,
        });
        if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch)
          throw new Error('The planning workspace changed.');
        const result = await gateway.request<WorkGraphSchedulerTickResult>(
          Methods.WORK_GRAPH_SCHEDULER_TICK,
          { graphId: graph.graph.id, forceEnqueue: true },
        );
        this.schedulerMessage = formatSchedulerTickMessage({
          graph,
          node,
          result,
          backlogById: this.backlogById(),
          prefix: 'Graph activated. ',
        });
        return;
      }
      const result = await gateway.request<WorkGraphSchedulerTickResult>(
        Methods.WORK_GRAPH_SCHEDULER_TICK,
        { graphId: graph.graph.id, forceEnqueue: true },
      );
      this.schedulerMessage = formatSchedulerTickMessage({
        graph,
        node,
        result,
        backlogById: this.backlogById(),
      });
    } catch (error) {
      this.schedulerError = error instanceof Error ? error.message : String(error);
    } finally {
      this.schedulerBusyKey = '';
    }
  }

  private applyUpdatedGraph(updated: WorkGraphProjection): void {
    const patchList = (list: WorkGraphProjection[]) => {
      const idx = list.findIndex((candidate) => candidate.graph.id === updated.graph.id);
      return idx >= 0
        ? list.map((candidate, index) => (index === idx ? updated : candidate))
        : [...list, updated];
    };
    if (this.demoGraphs !== null) {
      this.demoGraphs = patchList(this.demoGraphs);
    } else {
      this.graphs = patchList(this.graphs);
    }
  }

  private async reorderLane(
    graph: WorkGraphProjection,
    slotId: string | null,
    orderedNodeIds: string[],
  ): Promise<void> {
    if (orderedNodeIds.length === 0) return;
    this.mutationBusy = true;
    this.mutationError = '';
    try {
      if (this.demoGraphs === null) this.graphQuery.requireReady();
      const result = await reorderWorkGraphLaneRpc({
        graphId: graph.graph.id,
        slotId,
        orderedNodeIds,
      });
      this.applyUpdatedGraph(result.graph);
    } catch (error) {
      this.mutationError = formatGraphMutationError(error).message;
    } finally {
      this.mutationBusy = false;
    }
  }

  private async upsertEdge(
    graph: WorkGraphProjection,
    fromNodeId: string,
    toNodeId: string,
    preset: EdgeRelationPreset,
    edgeId?: string,
  ): Promise<void> {
    this.mutationBusy = true;
    this.mutationError = '';
    try {
      if (this.demoGraphs === null) this.graphQuery.requireReady();
      const result = await upsertWorkGraphEdgeRpc({
        graphId: graph.graph.id,
        fromNodeId,
        toNodeId,
        preset,
        edgeId,
      });
      this.applyUpdatedGraph(result.graph);
      this.quickEdgeNodeId = '';
    } catch (error) {
      this.mutationError = formatGraphMutationError(error).message;
    } finally {
      this.mutationBusy = false;
    }
  }

  private async removeEdge(graph: WorkGraphProjection, edge: WorkEdge): Promise<void> {
    this.mutationBusy = true;
    this.mutationError = '';
    try {
      if (this.demoGraphs === null) this.graphQuery.requireReady();
      const result = await removeWorkGraphEdgeRpc({
        graphId: graph.graph.id,
        edgeId: edge.id,
      });
      this.applyUpdatedGraph(result.graph);
    } catch (error) {
      this.mutationError = formatGraphMutationError(error).message;
    } finally {
      this.mutationBusy = false;
    }
  }

  private async submitQuickDrop(
    activeGraph: WorkGraphProjection,
    items: QuickDropParsedItem[],
  ): Promise<void> {
    if (this.viewMode === 'overview' || items.length === 0) return;
    const targetProject = this.quickDropProject || activeGraph.graph.project;
    this.quickDropBusy = true;
    this.quickDropError = '';
    this.quickDropNotice = '';
    try {
      if (this.demoGraphs === null) {
        this.graphQuery.requireReady();
        this.backlogQuery.requireReady();
      }
      const targetGraph =
        targetProject === activeGraph.graph.project
          ? activeGraph
          : await ensureProjectGraphRpc({
              project: targetProject,
              existingGraphs: this.activeGraphs(),
            });
      const maxOrder = targetGraph.nodes.reduce(
        (acc, node) => Math.max(acc, node.laneOrder ?? 0),
        0,
      );
      const result = await addQuickDropBatchRpc({
        graphId: targetGraph.graph.id,
        project: targetProject,
        flowType: this.quickDropFlow,
        items,
        pinnedSlotId: this.quickDropSlotId || null,
        startingOrder: maxOrder,
      });
      this.applyUpdatedGraph(result.graph);
      if (targetGraph.graph.id !== this.selectedGraphId) {
        this.selectGraph(targetGraph.graph.id);
      }
      this.quickDropInput = '';
      this.quickDropNotice = `Added ${result.createdNodeIds.length} item(s) to ${result.graph.graph.title}.`;
    } catch (error) {
      this.quickDropError = formatGraphMutationError(error).message;
    } finally {
      this.quickDropBusy = false;
    }
  }

  private clearDragState(): void {
    this.draggingNodeId = '';
    this.dragOverLaneId = '';
    this.stackTargetNodeId = '';
  }

  private handleSwimlaneDrop(
    graph: WorkGraphProjection,
    board: SwimlanesBoardModel,
    targetSlotId: string | null,
    targetIndex: number | undefined,
    event: DragEvent,
  ): void {
    event.preventDefault();
    const draggedNodeId = this.draggingNodeId || event.dataTransfer?.getData('text/plain') || '';
    this.clearDragState();
    if (!draggedNodeId) return;
    const plan = computeLaneReorderPlan({
      lanes: board.lanes,
      draggedNodeId,
      targetSlotId,
      targetIndex,
    });
    if (!plan.changed) return;
    void this.reorderLane(graph, plan.slotId, plan.orderedNodeIds);
  }

  private handleSwimlaneStackDrop(
    graph: WorkGraphProjection,
    targetNodeId: string,
    event: DragEvent,
  ): void {
    event.preventDefault();
    const draggedNodeId = this.draggingNodeId || event.dataTransfer?.getData('text/plain') || '';
    this.clearDragState();
    if (!draggedNodeId || draggedNodeId === targetNodeId) return;
    void this.upsertEdge(graph, targetNodeId, draggedNodeId, 'stack');
  }

  private handleSwimlaneMoveStep(
    graph: WorkGraphProjection,
    lane: SwimlaneLane,
    nodeId: string,
    direction: 'left' | 'right',
  ): void {
    const plan = computeCardMoveStep({ lane, nodeId, direction });
    if (!plan.changed) return;
    void this.reorderLane(graph, plan.slotId, plan.orderedNodeIds);
  }

  private handleSwimlaneAssignSlot(
    graph: WorkGraphProjection,
    board: SwimlanesBoardModel,
    nodeId: string,
    targetSlotId: string | null,
  ): void {
    const plan = computeLaneReorderPlan({
      lanes: board.lanes,
      draggedNodeId: nodeId,
      targetSlotId,
    });
    if (!plan.changed) return;
    void this.reorderLane(graph, plan.slotId, plan.orderedNodeIds);
  }

  private async ensureDispatchConfigData(item: BacklogItem): Promise<void> {
    this.configurationProjects.setQuery(
      resourceQuery<ConfigProjectsResult>(Methods.CONFIG_PROJECTS),
    );
    const key = templateOptionsRequestKey(item.project, item.flowType);
    let query = this.configurationTemplates.get(key);
    if (!query) {
      query = new ResourceQueryController<ConfigTemplateOptionsResult>(this, (state) => {
        this.configTemplateOptions = {
          ...this.configTemplateOptions,
          [key]: state.data?.options ?? [],
        };
        this.configTemplateOptionsLoading = {
          ...this.configTemplateOptionsLoading,
          [key]: state.status === 'loading',
        };
        this.configTemplateOptionsError = {
          ...this.configTemplateOptionsError,
          [key]: state.error?.message ?? '',
        };
      });
      this.configurationTemplates.set(key, query);
      query.setQuery(
        resourceQuery<ConfigTemplateOptionsResult>(Methods.CONFIG_TEMPLATE_OPTIONS, {
          project: item.project,
          flowType: item.flowType,
        }),
      );
    }
    await Promise.all([
      this.configurationProjects.ready
        ? Promise.resolve(this.configurationProjects.state)
        : this.configurationProjects.retry(),
      query.ready ? Promise.resolve(query.state) : query.retry(),
    ]);
  }

  private openDispatchConfigModal(item: BacklogItem) {
    this.configModalItemId = item.id;
    void this.ensureDispatchConfigData(item).catch((error) => {
      this.configError = error instanceof Error ? error.message : String(error);
    });
  }

  private templateOptionsForItem(item: BacklogItem): WorkerTemplateOption[] {
    return this.configTemplateOptions[templateOptionsRequestKey(item.project, item.flowType)] ?? [];
  }

  private templateOptionsStateForItem(item: BacklogItem): { loading: boolean; error: string } {
    const key = templateOptionsRequestKey(item.project, item.flowType);
    return {
      loading: this.configTemplateOptionsLoading[key] ?? false,
      error: this.configTemplateOptionsError[key] ?? '',
    };
  }

  private dispatchConfigSummary(item: BacklogItem): string {
    const summary = summarizeBacklogDispatchConfig(item);
    return `${summary.execution} · ${summary.slots}`;
  }

  private renderDispatchConfig(view: WorkGraphNodeExecutionView) {
    const item = view.backlogItem;
    if (!item) return nothing;
    const disabled =
      !this.commandsReady || !view.editableConfig || this.configBusyItemId === item.id;
    return html`
      <div class="config-editor">
        <div class="config-head">
          <div>
            <div class="detail-title">Dispatch config</div>
            <div class="detail-muted">${this.dispatchConfigSummary(item)}</div>
          </div>
          ${!view.editableConfig ? html`<span class="badge queued">locked</span>` : nothing}
        </div>
        ${this.configError ? html`<div class="config-error">${this.configError}</div>` : nothing}
        <button
          class="config-edit-button"
          type="button"
          ?disabled=${!this.commandsReady || disabled}
          @click=${() => this.openDispatchConfigModal(item)}
        >
          Edit dispatch config
        </button>
      </div>
    `;
  }

  private renderOpenDispatchConfigModal() {
    if (!this.configModalItemId) return nothing;
    const item = this.backlogById().get(this.configModalItemId);
    if (!item) return nothing;
    const graph = item.workGraphId
      ? this.activeGraphs().find((candidate) => candidate.graph.id === item.workGraphId)
      : undefined;
    const overlay = graph
      ? buildWorkGraphExecutionOverlay({
          graph,
          nonBacklogView: buildNonBacklogNodeView,
          backlogItems: this.activeBacklogItems(),
          queueItems: this.queueItems,
          runs: this.activeRuns(),
          slots: this.slots,
        })
      : null;
    const nodeView = item.workNodeId ? overlay?.byNodeId.get(item.workNodeId) : undefined;
    const editableConfig = nodeView?.editableConfig ?? true;
    const disabled = !this.commandsReady || !editableConfig || this.configBusyItemId === item.id;
    return this.renderDispatchConfigModal(item, disabled);
  }

  private renderDispatchConfigModal(item: BacklogItem, disabled: boolean) {
    return renderWorkGraphDispatchConfigModal({
      item,
      disabled,
      commandsReady: this.commandsReady,
      configError: this.configError,
      slotOptions: this.slotOptionsForItem(item),
      templateOptions: this.templateOptionsForItem(item),
      templateState: this.templateOptionsStateForItem(item),
      projectConfigs: this.configProjectConfigs,
      onClose: () => {
        this.configModalItemId = '';
      },
      onDispatchConfigChange: (detail) => {
        void this.updateBacklogFromDispatchConfig(item, detail);
      },
      onUpdateBacklog: (patch) => {
        void this.updateBacklogConfig(item, patch);
      },
    });
  }

  private renderNodeDetailEdges(
    graph: WorkGraphProjection,
    node: WorkNode,
    backlogById: Map<string, BacklogItem>,
    overlay: WorkGraphExecutionOverlay,
  ) {
    const titleByNodeId = new Map(
      graph.nodes.map((candidate) => [
        candidate.id,
        overlay.byNodeId.get(candidate.id)?.title ?? workGraphTitleForNode(backlogById, candidate),
      ]),
    );
    return renderNodeEdgeControls({
      graph,
      node,
      titleByNodeId,
      draftUpstreamId: this.edgeDraftUpstreamId,
      draftPreset: this.edgeDraftPreset,
      busy: this.mutationBusy,
      disabled: this.demoGraphs === null && !this.commandsReady,
      error: this.mutationError,
      onDraftUpstreamChange: (nodeId) => {
        this.edgeDraftUpstreamId = nodeId;
      },
      onDraftPresetChange: (preset) => {
        this.edgeDraftPreset = preset;
      },
      onAddEdge: (fromNodeId, toNodeId, preset) => {
        void this.upsertEdge(graph, fromNodeId, toNodeId, preset);
      },
      onChangeEdgePreset: (edge, preset) => {
        void this.upsertEdge(graph, edge.fromNodeId, edge.toNodeId, preset, edge.id);
      },
      onRemoveEdge: (edge) => {
        void this.removeEdge(graph, edge);
      },
    });
  }

  private renderNodeDetail(
    graph: WorkGraphProjection,
    backlogById: Map<string, BacklogItem>,
    node: WorkNode | null,
    overlay: WorkGraphExecutionOverlay,
  ) {
    if (!node) {
      return html`<div class="detail-card empty-detail">
        <div class="detail-title">No node selected</div>
        <div class="detail-muted">
          Select a graph node to inspect dependencies, slots, and dispatch config.
        </div>
      </div>`;
    }
    const view = overlay.byNodeId.get(node.id);
    const item =
      view?.backlogItem ?? (node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined);
    return html`
      <div class="detail-card">
        <div>
          <div class="detail-title">${view?.title ?? workGraphTitleForNode(backlogById, node)}</div>
          <div class="detail-muted">
            ${node.id} · ${workGraphProjectForNode(backlogById, node)} · ${node.status}
          </div>
        </div>
        ${item
          ? html`<div class="dispatch-actions">
              <button
                class="primary-action"
                type="button"
                ?disabled=${!this.commandsReady ||
                this.schedulerBusyKey === this.nodeKey(graph, node.id)}
                title="Dispatches this graph node when dependencies are satisfied. Internally this runs the WorkGraph scheduler so graph metadata stays intact."
                @click=${() => this.scheduleGraphNode(graph, node)}
              >
                ${this.schedulerBusyKey === this.nodeKey(graph, node.id)
                  ? 'Dispatching...'
                  : 'Dispatch'}
              </button>
              <a class="secondary-link" href=${workGraphBacklogHash(item)}>Open backlog item</a>
              <a class="secondary-link" href=${workGraphDispatchHash(item)}>Open dispatch queue</a>
              <div class="detail-muted">
                Graph-linked backlog items dispatch through the graph so dependencies and run
                metadata stay intact.
              </div>
            </div>`
          : nothing}
        ${this.schedulerMessage
          ? html`<div class="config-message">${this.schedulerMessage}</div>`
          : nothing}
        ${this.schedulerError
          ? html`<div class="config-error">${this.schedulerError}</div>`
          : nothing}
        <linked-run-summary .run=${view?.run} label="Node run" compact></linked-run-summary>
        ${renderPlanMonitoredPRNodeLinks(view)} ${renderWorkGraphSessionLinks(node)}
        <div class="detail-grid">
          ${this.renderDetailCell('Execution', view?.executionStatus)}
          ${this.renderDetailCell('Type', workGraphNodeKindLabel(node))}
          ${this.renderDetailCell('Spec status', workGraphSpecStatusLabel(item, node))}
          ${this.renderDetailCell('Backlog', node.backlogItemId)}
          ${this.renderDetailCell('Reference', node.reference?.ref)}
          ${this.renderDetailCell('Project', workGraphProjectForNode(backlogById, node))}
          ${this.renderDetailCell('Flow', item?.flowType)}
          ${this.renderDetailCell('Mode', item?.mode)}
          ${this.renderDetailCell('Prepare', item?.prepareProfile)}
          ${this.renderDetailCell('Priority', item?.priority)}
          ${this.renderDetailCell('Slots', item?.allowedSlots?.join(', ') || 'Any eligible')}
          ${this.renderDetailCell(
            'Runner/model',
            runnerModelEffortParts(item?.runner, item?.model, item?.effort).join(' / '),
          )}
          ${this.renderDetailCell('Queue', view?.queueItem?.id)}
          ${this.renderDetailCell('Run', view?.run?.id)}
          ${this.renderDetailCell('External status', node.reference?.status)}
          ${this.renderDetailCell('Family', node.currentFamilyId)}
          ${this.renderDetailCell('Latest run', node.latestRunId)}
          ${this.renderDetailCell('Base ref', node.baseRef)}
          ${this.renderDetailCell(
            'Failure policy',
            node.onFailure ?? graph.graph.defaultFailurePolicy,
          )}
        </div>
        ${view?.summary ? html`<div class="detail-summary">${view.summary}</div>` : nothing}
        ${view?.blockers.length
          ? html`<ul class="waiting-list">
              ${view.blockers.map((blocker) => html`<li>${blocker.message}</li>`)}
            </ul>`
          : nothing}
        ${view?.visibleCandidateSlots.length
          ? renderWorkGraphSlotRows(view.visibleCandidateSlots, this.slots)
          : nothing}
        ${view ? this.renderDispatchConfig(view) : nothing}
        ${item?.notes ? html`<div class="detail-muted">${item.notes}</div>` : nothing}
        ${node.reference?.evidence
          ? html`<div class="detail-muted">${node.reference.evidence}</div>`
          : nothing}
        ${this.renderNodeDetailEdges(graph, node, backlogById, overlay)}
      </div>
    `;
  }

  private renderSidePanel(
    graph: WorkGraphProjection,
    backlogById: Map<string, BacklogItem>,
    overlay: WorkGraphExecutionOverlay,
  ) {
    return html`
      <aside class="side-panel">
        <div class="side-head">
          <div>
            <div class="side-title">Graph nodes</div>
            <div class="small">Select backlog work or external blockers to inspect refs.</div>
          </div>
        </div>
        <div class="side-content">
          ${this.renderNodeDetail(graph, backlogById, this.selectedNode(graph), overlay)}
          ${graph.nodes.map((node) => this.renderNodeCard(graph, backlogById, node, overlay))}
        </div>
      </aside>
    `;
  }

  private availableQuickDropProjects(graph: WorkGraphProjection): string[] {
    const projects = new Set<string>([
      graph.graph.project,
      ...this.activeGraphs().map((candidate) => candidate.graph.project),
      ...this.slots.map((slot) => slot.project),
      ...this.configProjectConfigs.map((cfg) => cfg.name),
    ]);
    return [...projects].filter(Boolean).sort();
  }

  private renderSwimlanesCanvas(
    graph: WorkGraphProjection,
    board: SwimlanesBoardModel,
    mutationsDisabled: boolean,
  ) {
    return renderWorkGraphSwimlanes({
      board,
      selectedNodeId: this.selectedNodeIdForGraph(graph),
      draggingNodeId: this.draggingNodeId,
      dragOverLaneId: this.dragOverLaneId,
      stackTargetNodeId: this.stackTargetNodeId,
      quickEdgeNodeId: this.quickEdgeNodeId,
      quickEdgePreset: this.quickEdgePreset,
      quickEdgeUpstreamId: this.quickEdgeUpstreamId,
      busy: this.mutationBusy,
      disabled: mutationsDisabled,
      mutationError: this.mutationError,
      onDismissError: () => {
        this.mutationError = '';
      },
      onSelectNode: (nodeId) => this.selectNode(graph, nodeId),
      onDragStart: (nodeId, event) => {
        this.draggingNodeId = nodeId;
        event.dataTransfer?.setData('text/plain', nodeId);
      },
      onDragEnd: () => this.clearDragState(),
      onLaneDragOver: (laneId, event) => {
        event.preventDefault();
        this.dragOverLaneId = laneId;
        this.stackTargetNodeId = '';
      },
      onLaneDrop: (targetSlotId, targetIndex, event) =>
        this.handleSwimlaneDrop(graph, board, targetSlotId, targetIndex, event),
      onStackDragOver: (targetNodeId, event) => {
        event.preventDefault();
        this.stackTargetNodeId = targetNodeId;
        this.dragOverLaneId = '';
      },
      onStackDrop: (targetNodeId, event) =>
        this.handleSwimlaneStackDrop(graph, targetNodeId, event),
      onMoveCardStep: (lane, nodeId, direction) =>
        this.handleSwimlaneMoveStep(graph, lane, nodeId, direction),
      onAssignSlot: (nodeId, targetSlotId) =>
        this.handleSwimlaneAssignSlot(graph, board, nodeId, targetSlotId),
      onToggleQuickEdge: (nodeId) => {
        this.quickEdgeNodeId = nodeId;
        this.quickEdgeUpstreamId = '';
        this.quickEdgePreset = 'stack';
      },
      onQuickEdgeUpstreamChange: (nodeId) => {
        this.quickEdgeUpstreamId = nodeId;
      },
      onQuickEdgePresetChange: (preset) => {
        this.quickEdgePreset = preset;
      },
      onQuickEdgeSubmit: (fromNodeId, toNodeId, preset) => {
        void this.upsertEdge(graph, fromNodeId, toNodeId, preset);
      },
      onOpenRun: (runId) => navigateHash(`#run/${encodeURIComponent(runId)}`),
    });
  }

  private renderQuickDropSection(
    graph: WorkGraphProjection,
    backlogById: Map<string, BacklogItem>,
    mutationsDisabled: boolean,
  ) {
    const activeQuickDropProject = this.quickDropProject || graph.graph.project;
    const quickDropSlots = filterSlotsByGlobalFilters(this.slots, this.globalFilters)
      .filter((slot) => slot.project === activeQuickDropProject && slot.enabled !== false)
      .map((slot) => slot.slot)
      .sort();
    const existingRefs = new Set(
      graph.nodes
        .map((node) =>
          node.backlogItemId ? backlogById.get(node.backlogItemId)?.sourceRef : node.reference?.ref,
        )
        .filter((ref): ref is string => Boolean(ref)),
    );
    return renderQuickDropDrawer({
      open: this.quickDropOpen,
      rawInput: this.quickDropInput,
      targetGraphTitle:
        activeQuickDropProject === graph.graph.project ? graph.graph.title : undefined,
      project: activeQuickDropProject,
      projects: this.availableQuickDropProjects(graph),
      flowType: this.quickDropFlow,
      pinnedSlotId: this.quickDropSlotId,
      eligibleSlots: quickDropSlots,
      existingRefs,
      busy: this.quickDropBusy,
      error: this.quickDropError,
      notice: this.quickDropNotice,
      disabled: mutationsDisabled,
      onInputChange: (value) => {
        this.quickDropInput = value;
        this.quickDropError = '';
        this.quickDropNotice = '';
      },
      onProjectChange: (project) => {
        this.quickDropProject = project;
        this.quickDropSlotId = '';
      },
      onFlowChange: (flowType) => {
        this.quickDropFlow = flowType;
      },
      onSlotChange: (slotId) => {
        this.quickDropSlotId = slotId;
      },
      onClear: () => {
        this.quickDropInput = '';
        this.quickDropError = '';
        this.quickDropNotice = '';
      },
      onClose: () => {
        this.quickDropOpen = false;
      },
      onSubmit: (items) => {
        void this.submitQuickDrop(graph, items);
      },
    });
  }

  private toggleQuickDrop(project: string) {
    if (this.viewMode === 'overview') {
      this.quickDropOpen = false;
      return;
    }
    this.quickDropOpen = !this.quickDropOpen;
    this.quickDropError = '';
    if (this.quickDropOpen && !this.quickDropProject) this.quickDropProject = project;
  }

  private renderGraph(graph: WorkGraphProjection, graphs: WorkGraphProjection[]) {
    const backlogById = this.backlogById();
    const mutationsDisabled = this.demoGraphs === null && !this.commandsReady;
    const isOverview = this.viewMode === 'overview';
    const switcherBar = renderWorkGraphSwitcherBar({
      graphs,
      selectedGraph: isOverview ? null : graph,
      viewMode: this.viewMode,
      quickDropOpen: !isOverview && this.quickDropOpen,
      onSelectGraph: (graphId) => this.focusGraph(graphId, 'dag'),
      onSelectViewMode: (mode) => this.setViewMode(mode),
      onToggleQuickDrop: () => this.toggleQuickDrop(graph.graph.project),
      onOpenInventory: () => this.backToInventory(),
    });
    if (isOverview) {
      return html`
        <section class="graph">
          <div>${switcherBar}</div>
          ${renderWorkGraphOverviewCanvas({
            graphs,
            backlogItems: this.activeBacklogItems(),
            monitors: this.demoMonitors ?? this.monitors,
            runs: this.activeRuns(),
            selectedProjects: this.globalFilters.projects,
            onFocusGraph: (graphId, mode) => this.focusGraph(graphId, mode),
            onFocusNode: (graphId, nodeId) => this.focusGraph(graphId, 'dag', nodeId),
            dismiss: this.demoGraphs === null ? this.dismiss : undefined,
          })}
        </section>
      `;
    }
    const overlay = buildWorkGraphOverlayWithMonitors({
      graph,
      backlogItems: this.activeBacklogItems(),
      queueItems: this.queueItems,
      runs: this.activeRuns(),
      slots: this.slots,
      monitors: this.demoMonitors ?? this.monitors,
    });
    const stats = this.graphStats(overlay);
    const board = buildSwimlanesBoardModel({
      graph,
      overlay,
      backlogItems: this.activeBacklogItems(),
      runs: this.activeRuns(),
      slots: this.slots,
      globalFilters: this.globalFilters,
    });
    const primaryCanvas =
      this.viewMode === 'swimlanes'
        ? this.renderSwimlanesCanvas(graph, board, mutationsDisabled)
        : this.renderDiagram(graph, backlogById, overlay);

    return html`
      <section class="graph">
        <div>
          ${switcherBar} ${this.renderQuickDropSection(graph, backlogById, mutationsDisabled)}
          <div class="graph-head">
            <div>
              <div class="title">${graph.graph.title}</div>
              <div class="meta">
                ${graph.graph.id} · ${graph.graph.project} · updated ${graph.graph.updatedAt}
              </div>
              <div class="stat-row" aria-label="Graph node status summary">
                <span class="stat good">${stats.good} unlocked</span>
                <span class="stat warn">${stats.warn} waiting/running</span>
                <span class="stat bad">${stats.bad} attention</span>
              </div>
            </div>
            <div class="badges">
              <span class=${`badge ${graph.graph.status}`}>${graph.graph.status}</span>
              <span class="badge">${graph.nodes.length} nodes</span>
              <span class="badge">${graph.edges.length} edges</span>
              ${(graph.graph.tags ?? []).map((tag) => html`<span class="badge">#${tag}</span>`)}
              ${this.demoGraphs === null
                ? renderWorkGraphDismissButtons(this.dismiss, graph, this.activeRuns(), 'header')
                : nothing}
            </div>
          </div>
          ${renderWorkGraphGoalBar(graph, mutationsDisabled)}
        </div>
        <div class="graph-body">
          ${primaryCanvas} ${this.renderSidePanel(graph, backlogById, overlay)}
        </div>
      </section>
    `;
  }

  private renderInventoryRow(graph: WorkGraphProjection) {
    const stats = workGraphInventoryStats(graph);
    const selected = this.selectedGraphId === graph.graph.id && !this.showInventoryList;
    return renderWorkInventoryRow({
      row: {
        id: graph.graph.id,
        selected,
        testId: `work-graph-row-${graph.graph.id}`,
        onActivate: () => this.selectGraph(graph.graph.id),
      },
      cells: [
        html`<span class=${`badge ${graph.graph.status}`}>${graph.graph.status}</span>`,
        html`<span data-testid="work-graph-project">${graph.graph.project}</span>`,
        html`<span class="item-ref" title=${graph.graph.id}>${graph.graph.id}</span>`,
        html`<div class="title" title=${graph.graph.title}>${graph.graph.title}</div>`,
        html`<span data-testid="work-graph-progress">${stats.progress}%</span>`,
        html`<span data-testid="work-graph-active">${stats.active}</span>`,
        html`<span data-testid="work-graph-blocked">${stats.blocked}</span>`,
        html`<span class="updated-cell" title=${graph.graph.updatedAt}
          >${graph.graph.updatedAt.slice(0, 10)}</span
        >`,
      ],
    });
  }

  private renderInventory(graphs: WorkGraphProjection[], activeGraphId: string) {
    const sorted = sortWorkGraphInventory(graphs, this.sortKey, this.sortDirection);
    return html`
      <section class="inventory-panel" data-testid="work-graph-inventory">
        ${renderWorkGraphInventoryHeader({
          count: sorted.length,
          activeGraphId,
          onReturnToCanvas: (graphId) => this.selectGraph(graphId),
        })}
        ${renderWorkInventoryTable({
          columns: WORK_GRAPH_INVENTORY_COLUMNS,
          head: renderWorkInventoryTableHead({
            columns: WORK_GRAPH_INVENTORY_COLUMNS,
            sort: { key: this.sortKey, direction: this.sortDirection },
            onSort: (key) => this.setInventorySort(key),
            testIdPrefix: 'work-graph',
          }),
          rows: sorted.map((graph) => this.renderInventoryRow(graph)),
          isEmpty: sorted.length === 0,
          empty: html`<div class="empty">
            No work graphs found. Create a graph from backlog work to see the dependency map here.
          </div>`,
          testId: 'work-inventory-table',
          minWidth: '960px',
        })}
      </section>
    `;
  }

  render() {
    const projects = [...new Set(this.scopedGraphs('').map((graph) => graph.graph.project))].sort();
    const graphs = this.scopedGraphs();
    const { selectedId } = this.authoritativeGraphs
      ? resolveWorkGraphSelection(graphs, this.selectedGraphId)
      : { selectedId: this.selectedGraphId };
    const effectiveSelectedId = selectedId || this.selectedGraphId;
    const selectedGraph = graphs.find((graph) => graph.graph.id === effectiveSelectedId) ?? null;
    const showCanvas = Boolean(selectedGraph) && !this.showInventoryList;
    const body =
      showCanvas && selectedGraph
        ? this.renderGraph(selectedGraph, graphs)
        : this.renderInventory(graphs, selectedGraph?.graph.id ?? '');

    return html`
      <div class="header">
        <div>
          <h1>Execution Plan Canvas</h1>
          <div class="subtitle">
            Visual multi-graph overview with 1-click focus into dependency maps and slot swimlanes.
          </div>
        </div>
        <select
          aria-label="Filter work graphs by project"
          data-testid="work-graph-project-filter"
          .value=${this.selectedProject}
          @change=${(event: Event) => {
            this.setProjectFilter((event.target as HTMLSelectElement).value);
          }}
        >
          <option value="">All projects</option>
          ${projects.map((project) => html`<option value=${project}>${project}</option>`)}
        </select>
      </div>
      ${!this.demoGraphs && this.graphQuery.state.status === 'stale'
        ? html`<p data-testid="work-graphs-stale">
            Saved work graphs, ${sourceObservationAge(this.graphQuery.state.observedAt)}. Actions
            wait for a current read.
          </p>`
        : nothing}
      ${!this.demoGraphs && this.graphQuery.state.error
        ? html`<p data-testid="work-graphs-read-error">
            ${this.graphQuery.state.error.message}<button @click=${() => this.graphQuery.retry()}>
              Retry
            </button>
          </p>`
        : nothing}
      ${body} ${this.renderOpenDispatchConfigModal()}
    `;
  }
}
