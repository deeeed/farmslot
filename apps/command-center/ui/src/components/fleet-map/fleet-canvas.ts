import { html, LitElement } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  Events,
  type FleetStatusResult,
  type FleetThumbnailsUpdatedPayload,
  type GatewayBuildFacts,
  type MachineHealth,
  type MachinePauseExecuteParams,
  type MachinePauseExecuteResult,
  type MachinePauseMode,
  type MachinePausePreviewResult,
  type MachinePauseRestoreParams,
  type MachinePauseRestoreResult,
  type MachinePauseSelector,
  type MachinePauseStatusResult,
  type MachinePauseUpdatedPayload,
  Methods,
  type NodeInfo,
  nodesListGateway,
  type NodesListResult,
  type PressureAdmissionControlState,
  type PressureAdmissionGetResult,
  type PressureAdmissionSetEnabledResult,
  type ProviderAccountsSnapshotResult,
  type ResourceCleanupResult,
  type ResourceListResult,
  type ResourcePressureCleanupCandidate,
  type ResourcePressureHistoryResult,
  type ResourcePressureSnapshotParams,
  type ResourcePressureSnapshotResult,
  type ResourceStatus,
  type ResourceStatusUpdatedPayload,
  type ResourceWatchSetEnabledResult,
  type RunListRow,
  type SlotManualReservation,
  type SlotReleaseManualResult,
  type SlotResource,
  type SlotStatus,
  sourceObservationAge,
  type TaskProgressResult,
  type TaskProgressSummary,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import '../shared/progress-read-status.js';
import './fleet-health-pill.js';
import './machine-group.js';
import './slot-capacity-strip.js';
import '../member/node-enrollments.js';
import '../project-packs/farm-entry.js';
import '../shared/hydrating-placeholder.js';

import { gateway } from '../../gateway-client.js';
import { getResourceCache, getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  type AppState,
  fleetQuery,
  getRunForSlot,
  getState,
  isHydrating,
  subscribe,
} from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { progressReadNotice } from '../../utils/progress-read-status.js';
import { navigateHash } from '../../utils/url-state.js';
import { renderLazyView } from '../shared/lazy-view-renderer.js';
import { readStored } from '../shared/read-current.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';
import type { SlotPendingWork } from '../work-graph/work-graph-execution-overlay.js';

import { fleetCanvasStyles } from './fleet-canvas-styles.js';
import { EMPTY_FLEET_SLOTS, FleetCanvasSyncCache } from './fleet-canvas-sync-cache.js';
import {
  type FleetCanvasGroupBy,
  fleetCanvasUrlStateFromHash,
  fleetCanvasUrlStateHash,
  type FleetCanvasViewMode,
} from './fleet-canvas-url-state.js';
import {
  fleetLazyPanels,
  preloadFleetResourceViews,
  renderLazyFleetRefreshModal,
  renderLazyMachinePauseDialog,
  renderLazyMachinePressureOverview,
  renderLazyResourceCleanupPreview,
  renderLazyResourceGroups,
  renderLazySlotActionsModal,
  renderLazySlotManualSessionModal,
} from './fleet-lazy-panels.js';
import {
  fleetReleaseScope,
  pruneFleetSelection,
  setFleetSelection,
} from './fleet-release-scope.js';
import { withRepairWorktreeHosts } from './fleet-repair-worktree-groups.js';
import { FleetRepairWorktreeSource } from './fleet-repair-worktree-source.js';
import { fleetSeatsQuery } from './fleet-seats-query.js';
import { renderFleetSkeleton } from './fleet-skeleton.js';
import {
  computeFleetStatusCounts,
  type FleetQuickStatusFilter,
  fleetStatusFilterStyles,
  matchesFleetSearch,
  matchesFleetStatusFilter,
  renderFleetStatusFilterBar,
} from './fleet-status-filter.js';
import type { MachinePauseBusyAction } from './machine-pause-dialog.js';
import {
  machinePauseShouldRefetch,
  sortMachinePauseRecords,
} from './machine-pause-dialog-model.js';
import { cleanupExecutionTargets, cleanupTargetsRemainEligible } from './machine-pressure-model.js';
import type { DirtyManualReleasePrompt } from './slot-manual-session-modal.js';

export interface ResourceEntry {
  slotId: string;
  machine: string;
  status: ResourceStatus;
  controllable: boolean;
  label: string;
  hasBoot: boolean;
  hasShutdown: boolean;
  hasRelaunch: boolean;
}

/** A busy node can miss a read or two; a slot's own alert waits for this many in a row. */

export interface ResourceGroup {
  key: string;
  label: string;
  entries: ResourceEntry[];
}

@customElement('fleet-canvas')
export class FleetCanvas extends LitElement {
  @state() private slots: SlotStatus[] = [];
  @state() private hydrating = false;
  @state() private bootstrapFailed = false;
  @state() private fleetObservation: ResourceQueryState<FleetStatusResult> = { status: 'loading' };
  @state() private now = Date.now();
  private fleetAgeTimer?: ReturnType<typeof setInterval>;
  @state() private groupBy: FleetCanvasGroupBy = 'machine';
  @state() private statusFilter: FleetQuickStatusFilter = 'all';
  @state() private filterProjects: string[] = [];
  @state() private filterMachines: string[] = [];
  @state() private search = '';
  @state() private manualLaunchSlot?: SlotStatus;
  @state() private dirtyManualRelease?: DirtyManualReleasePrompt;
  @state() private manualActionError = '';
  /** Table rows chosen for the bulk release. */
  @state() private selectedSlotIds: ReadonlySet<string> = new Set();
  @state() private onlineMachines: Set<string> = new Set();
  @state() private nodeInfo: Map<string, NodeInfo> = new Map();
  @state() private gatewayProtocolVersion = '';
  @state() private gatewayBuild: GatewayBuildFacts = {};
  @state() private slotProgress: Map<string, TaskProgressSummary> = new Map();
  @state() private progressObservations = new Map<string, ResourceQueryState<TaskProgressResult>>();
  private readonly progressQueries = new Map<string, ResourceQueryController<TaskProgressResult>>();
  @state() private slotRuns: Map<string, RunListRow> = new Map();
  @state() private machineHealthMap: Map<string, MachineHealth> = new Map();
  @state() private slotResourceStatus: Map<string, Map<string, ResourceStatus>> = new Map();
  @state() private slotResourceDefs: Map<string, SlotResource[]> = new Map();
  @state() private slotThumbnails: Map<string, { data: string; ts: number }> = new Map();
  @state() private slotDecisions: Map<string, number> = new Map();
  @state() private slotPendingWork: Map<string, SlotPendingWork> = new Map();
  @state() private viewMode: FleetCanvasViewMode = 'list';
  @state() private actionsModalSlotId = '';
  @state() private fleetRefreshOpen = false;
  @state() private resourceActionBusy = false;
  @state() private resourceActionFlash = '';
  @state() private resourceWatchesEnabled = true;
  @state() private resourcePressure?: ResourcePressureSnapshotResult;
  @state() private resourcePressureHistory?: ResourcePressureHistoryResult;
  @state() private pressureAdmissionControl?: PressureAdmissionControlState;
  @state() private resourceCleanupPreview?: ResourcePressureSnapshotResult;
  @state() private machinePauseMachine = '';
  @state() private machinePauseMode: MachinePauseMode = 'orchestration';
  @state() private machinePausePreview?: MachinePausePreviewResult;
  @state() private machinePauseStatus?: MachinePauseStatusResult;
  @state() private machinePauseRestorePreview?: MachinePauseRestoreResult;
  @state() private machinePauseBusy: MachinePauseBusyAction = null;
  @state() private machinePauseActionError = '';
  @state() private machinePauseConnectionStale = false;
  /** Machines with an explicit live seat probe in flight. */
  @state() private providerAccountsRefreshing = new Set<string>();
  @state() private providerAccountsRefreshError = '';
  private _slotsByIdSource?: SlotStatus[];
  private _slotsByIdCache: Map<string, SlotStatus> = new Map();
  private readonly _syncCache = new FleetCanvasSyncCache();
  private _resourceFetched = false;
  private _resourcePressureFetchEpoch = 0;
  private _machinePauseFetchEpoch = 0;
  private _machinePauseSelector: MachinePauseSelector = { kind: 'all' };
  private _machinePauseRestoreSelector: MachinePauseSelector = { kind: 'all' };
  private _machinePauseEventTimer?: ReturnType<typeof setTimeout>;
  private _pressureHistoryRefreshTimer?: ReturnType<typeof setTimeout>;
  private _resourcePressureRecoveryTimer?: ReturnType<typeof setTimeout>;
  private _searchUrlTimer?: ReturnType<typeof setTimeout>;
  private unsub?: () => void;
  private _unsubConnState?: () => void;
  private _unsubNodeHealth?: () => void;
  private _unsubResourceStatus?: () => void;
  private _unsubThumbnails?: () => void;
  private _unsubMachinePauseUpdated?: () => void;
  private _onHashChange = () => this._readUrlParams();
  /** Runner seats of the fleet's machines, named so that slot changes do not reread them. */
  private readonly providerAccountsQuery =
    new ResourceQueryController<ProviderAccountsSnapshotResult>(this);
  private readonly repairWorktrees = new FleetRepairWorktreeSource(this);
  private readonly nodeQuery = new ResourceQueryController<NodesListResult>(this, (result) => {
    const nodes = result.data?.nodes ?? [];
    const changed = nodes.some((node) => this.nodeInfo.get(node.machine)?.pid !== node.pid);
    this.onlineMachines = new Set(nodes.map((node) => node.machine));
    this.nodeInfo = new Map(nodes.map((node) => [node.machine, node]));
    this.gatewayProtocolVersion = result.data?.gatewayProtocolVersion ?? '';
    this.gatewayBuild = result.data ? nodesListGateway(result.data) : {};
    if (changed && result.status === 'ready') this.scheduleResourcePressureRecoveryRefresh();
  });

  static styles = [fleetCanvasStyles, fleetStatusFilterStyles];

  connectedCallback() {
    super.connectedCallback();
    this.syncState(getState());
    this.unsub = subscribe((s) => this.syncState(s));

    this.nodeQuery.setQuery(resourceQuery<NodesListResult>(Methods.NODES_LIST));
    this._unsubConnState = gateway.onConnectionChange((s) => {
      if (s === 'connected') {
        this.scheduleResourcePressureRecoveryRefresh();
        if (this.machinePauseMachine) {
          this.machinePauseConnectionStale = true;
          void this.fetchMachinePauseState(false);
        }
      } else if (this.machinePauseMachine) {
        this.machinePauseConnectionStale = true;
      }
    });
    // Track node health updates
    this._unsubNodeHealth = gateway.subscribe(Events.NODE_HEALTH_UPDATED, () => {
      // Keep pressure charts current on health beats with the LIGHTWEIGHT
      // history read only (debounced). The full snapshot (resources +
      // attribution) refreshes solely through explicit operator actions.
      this.schedulePressureHistoryRefresh();
    });

    // Track resource status updates
    this._unsubResourceStatus = gateway.subscribe<ResourceStatusUpdatedPayload>(
      Events.RESOURCE_STATUS_UPDATED,
      (p) => {
        const next = new Map(this.slotResourceStatus);
        const resMap = new Map<string, ResourceStatus>();
        for (const r of p.resources) resMap.set(r.id, r.status);
        next.set(p.slotId, resMap);
        this.slotResourceStatus = next;
      },
    );

    this._unsubMachinePauseUpdated = gateway.subscribe<MachinePauseUpdatedPayload>(
      Events.MACHINE_PAUSE_UPDATED,
      (payload) => this.onMachinePauseUpdated(payload),
    );

    // Subscribe to fleet thumbnail updates
    this._unsubThumbnails = gateway.subscribe<FleetThumbnailsUpdatedPayload>(
      Events.FLEET_THUMBNAILS_UPDATED,
      (p) => {
        const next = new Map<string, { data: string; ts: number }>();
        for (const [slotId, entry] of Object.entries(p.thumbnails)) {
          next.set(slotId, { data: entry.data, ts: entry.ts });
        }
        this.slotThumbnails = next;
      },
    );

    // Fetch initial thumbnails
    gateway
      .request<{
        thumbnails: Record<string, { data: string; width: number; height: number; ts: number }>;
      }>(Methods.SCREEN_THUMBNAIL)
      .then((res) => {
        const next = new Map<string, { data: string; ts: number }>();
        for (const [slotId, entry] of Object.entries(res.thumbnails)) {
          next.set(slotId, { data: entry.data, ts: entry.ts });
        }
        this.slotThumbnails = next;
      })
      .catch((err) => {
        console.warn(`[fleet-canvas] thumbnail fetch failed:`, (err as Error).message);
      });

    // The URL owns display choices, including their omitted defaults.
    this._readUrlParams();
    window.addEventListener('hashchange', this._onHashChange);
  }

  private _readUrlParams() {
    this.clearSearchUrlTimer();
    const next = fleetCanvasUrlStateFromHash(location.hash);
    if (this.groupBy !== next.groupBy) {
      this.groupBy = next.groupBy;
      if (next.groupBy === 'resource') {
        void preloadFleetResourceViews();
        this.fetchResourceData();
      }
    }
    if (this.viewMode !== next.viewMode) {
      this.viewMode = next.viewMode;
      // A link to the cards fetches them while the fleet itself loads.
      if (next.viewMode === 'card' && next.groupBy !== 'resource')
        void fleetLazyPanels.load('slot-card');
    }
    if (this.statusFilter !== next.statusFilter) this.statusFilter = next.statusFilter;
    if (this.search !== next.search) this.search = next.search;
    if (next.fleetRefreshOpen !== this.fleetRefreshOpen) {
      this.fleetRefreshOpen = next.fleetRefreshOpen;
      if (next.fleetRefreshOpen) void fleetLazyPanels.load('fleet-refresh-modal');
    }
  }

  private _writeUrlParams(mode: 'push' | 'replace' = 'push') {
    // Mutate the existing query in place so we don't clobber sibling params (the global
    // filter bar writes `projects=` and `machines=` into this same hash).
    const next = fleetCanvasUrlStateHash({
      groupBy: this.groupBy,
      viewMode: this.viewMode,
      fleetRefreshOpen: this.fleetRefreshOpen,
      statusFilter: this.statusFilter,
      search: this.search,
    });
    if (next && location.hash !== next) {
      navigateHash(next, mode);
    }
  }

  private clearSearchUrlTimer() {
    if (this._searchUrlTimer) {
      clearTimeout(this._searchUrlTimer);
      this._searchUrlTimer = undefined;
    }
  }

  private setSearch(value: string) {
    this.search = value;
    this.clearSearchUrlTimer();
    if (!value.trim()) {
      this._writeUrlParams('replace');
      return;
    }
    this._searchUrlTimer = setTimeout(() => {
      this._searchUrlTimer = undefined;
      this._writeUrlParams('replace');
    }, 150);
  }

  private setStatusFilter(filter: FleetQuickStatusFilter) {
    this.statusFilter = filter;
    this._writeUrlParams();
  }

  private openManualLaunch(slot: SlotStatus) {
    this.manualActionError = '';
    this.dirtyManualRelease = undefined;
    void fleetLazyPanels.load('slot-manual-session-modal');
    this.manualLaunchSlot = slot;
  }

  private async handleReleaseManual(slot: SlotStatus, reservation: SlotManualReservation) {
    this.manualActionError = '';
    try {
      const result = await gateway.request<SlotReleaseManualResult>(Methods.SLOT_RELEASE_MANUAL, {
        slotId: slot.slot,
        expectedSessionId: reservation.sessionId,
      });
      if (!result.released) {
        if (result.dirty) {
          void fleetLazyPanels.load('slot-manual-session-modal');
          this.manualLaunchSlot = undefined;
          this.dirtyManualRelease = {
            slotId: slot.slot,
            sessionId: reservation.sessionId,
            detail: result.dirtyDetail || result.reason || 'Uncommitted local changes detected',
          };
        } else {
          this.manualActionError = result.reason || `Could not release ${slot.slot}`;
        }
      }
    } catch (err) {
      this.manualActionError = err instanceof Error ? err.message : String(err);
    }
  }

  private clearPressureHistoryRefresh() {
    if (this._pressureHistoryRefreshTimer) {
      clearTimeout(this._pressureHistoryRefreshTimer);
      this._pressureHistoryRefreshTimer = undefined;
    }
  }

  private clearResourcePressureRecoveryRefresh() {
    if (this._resourcePressureRecoveryTimer) {
      clearTimeout(this._resourcePressureRecoveryTimer);
      this._resourcePressureRecoveryTimer = undefined;
    }
  }

  disconnectedCallback() {
    clearInterval(this.fleetAgeTimer);
    this.fleetAgeTimer = undefined;
    this.clearPressureHistoryRefresh();
    this.clearResourcePressureRecoveryRefresh();
    this.clearSearchUrlTimer();
    super.disconnectedCallback();
    this.unsub?.();
    this._unsubConnState?.();
    for (const query of this.progressQueries.values()) {
      query.hostDisconnected();
      this.removeController(query);
    }
    this.progressQueries.clear();
    this.slots = EMPTY_FLEET_SLOTS;
    this.slotProgress = new Map();
    this.progressObservations = new Map();
    this._unsubNodeHealth?.();
    this._unsubResourceStatus?.();
    this._unsubThumbnails?.();
    this._unsubMachinePauseUpdated?.();
    if (this._machinePauseEventTimer) clearTimeout(this._machinePauseEventTimer);
    window.removeEventListener('hashchange', this._onHashChange);
  }

  /** The observation stays live; only the operator's Refresh waits for a new probe. */
  private async _refreshProviderAccounts(machine?: string, force = false) {
    if (!force || !machine) {
      await this.providerAccountsQuery.retry();
      return;
    }
    const owner = getResourceWorkspaceKey();
    this.providerAccountsRefreshing = new Set(this.providerAccountsRefreshing).add(machine);
    this.providerAccountsRefreshError = '';
    try {
      // Explicit live probe (~20s). Its source notification refreshes the shared observation.
      await gateway.request<ProviderAccountsSnapshotResult>(
        Methods.PROVIDER_ACCOUNTS_SNAPSHOT,
        {
          machines: [machine],
          forceRefresh: true,
        },
        45_000,
      );
    } catch (err) {
      if (owner === getResourceWorkspaceKey())
        this.providerAccountsRefreshError = err instanceof Error ? err.message : String(err);
    } finally {
      const refreshing = new Set(this.providerAccountsRefreshing);
      refreshing.delete(machine);
      this.providerAccountsRefreshing = refreshing;
    }
  }

  private syncState(s: AppState) {
    const prev = this.slots;
    const previousPressureFilter = JSON.stringify([this.filterProjects, this.filterMachines]);
    this.slots = s.fleet?.slots ?? EMPTY_FLEET_SLOTS;
    // Only a current read says a slot left: a reconnect's interim reads keep the selection.
    if (s.fleet && s.fleetObservation.status === 'ready')
      this.selectedSlotIds = pruneFleetSelection(this.selectedSlotIds, this.slots);
    this.providerAccountsQuery.setQuery(fleetSeatsQuery(this.slots));
    this.hydrating = isHydrating(s, 'fleet');
    this.bootstrapFailed = s.bootstrapFailed.fleet;
    this.fleetObservation = s.fleetObservation;
    if (s.fleetObservation.status === 'stale' && s.fleet && !this.fleetAgeTimer) {
      this.now = Date.now();
      this.fleetAgeTimer = setInterval(() => {
        this.now = Date.now();
      }, 1000);
    } else if (s.fleetObservation.status !== 'stale' || !s.fleet) {
      clearInterval(this.fleetAgeTimer);
      this.fleetAgeTimer = undefined;
    }
    this.filterProjects = s.globalFilters.projects;
    this.filterMachines = s.globalFilters.machines;
    const pressureFilterChanged =
      previousPressureFilter !== JSON.stringify([this.filterProjects, this.filterMachines]);
    if (pressureFilterChanged && this.groupBy === 'resource' && this._resourceFetched) {
      this.resourceCleanupPreview = undefined;
      void this.fetchResourceData();
    }
    if (this.slots !== prev) this.syncProgressQueries();
    // Fetch resource data when slots arrive and we're in resource view
    if (this.groupBy === 'resource' && this.slots.length > 0 && prev.length === 0) {
      this.fetchResourceData();
    }
    const derived = this._syncCache.derive({
      slots: this.slots,
      machines: s.fleet?.machines,
      runs: s.runs,
      decisions: s.decisions,
      queueItems: s.queueItems,
      backlogItems: s.backlogItems,
      workGraphs: s.workGraphs,
      resolveSlotRun: getRunForSlot,
    });
    this.machineHealthMap = derived.machineHealthMap;
    this.slotRuns = derived.slotRuns;
    this.slotDecisions = derived.slotDecisions;
    this.slotPendingWork = derived.slotPendingWork;
  }

  private syncProgressQueries(): void {
    const targets = new Map(
      this.slots
        .filter((slot) => slot.lifecycle === 'busy' && slot.taskFile)
        .map((slot) => [slot.slot, slot]),
    );
    for (const [slotId, query] of this.progressQueries) {
      if (targets.has(slotId)) continue;
      query.hostDisconnected();
      this.removeController(query);
      this.progressQueries.delete(slotId);
      this.slotProgress.delete(slotId);
      this.progressObservations.delete(slotId);
    }
    for (const [slotId, slot] of targets) {
      let query = this.progressQueries.get(slotId);
      if (!query) {
        query = new ResourceQueryController<TaskProgressResult>(this, (state) => {
          if (!query || this.progressQueries.get(slotId) !== query) return;
          const progress = new Map(this.slotProgress);
          if (state.data?.summary) progress.set(slotId, state.data.summary);
          else progress.delete(slotId);
          this.slotProgress = progress;
          this.progressObservations = new Map(this.progressObservations).set(slotId, state);
        });
        this.progressQueries.set(slotId, query);
      }
      query.setQuery(
        resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
          slotId,
          ...(slot.currentRunId ? { runId: slot.currentRunId } : {}),
          summary: true,
        }),
      );
    }
  }

  private renderProgressReadStatus() {
    const notices = [...this.progressObservations].flatMap(([slotId, state]) => {
      if (!this.progressQueries.get(slotId)?.belongsToWorkspace) return [];
      const notice = progressReadNotice(state, gateway.connectionState === 'connected');
      return notice ? [{ slotId, notice }] : [];
    });
    const failures = notices.filter(({ notice }) => notice.kind === 'error');
    const shown = failures[0] ?? notices[0];
    const notice =
      shown && failures.length
        ? {
            ...shown.notice,
            detail: `${failures.map(({ slotId }) => slotId).join(', ')}: ${shown.notice.detail ?? ''}`,
          }
        : shown?.notice;
    return html`<progress-read-status
      style="width:270px;flex:0 1 270px"
      .notice=${notice}
      .retry=${() => {
        for (const { slotId } of failures) void this.progressQueries.get(slotId)?.retry();
      }}
      .connected=${gateway.connectionState === 'connected'}
    ></progress-read-status>`;
  }

  private async fetchResourceData() {
    void preloadFleetResourceViews();
    // Pressure paints first: start the pressure fetch (fast history read,
    // then the full snapshot) immediately, in parallel with the slower
    // per-slot resource-list batches below.
    const pressureFetch = this.fetchResourcePressure();
    const resourceSlots = this.resourceScopedSlots;
    if (resourceSlots.length === 0) {
      this.slotResourceDefs = new Map();
      this.slotResourceStatus = new Map();
      this._resourceFetched = true;
      await pressureFetch;
      return;
    }

    const cache = getResourceCache();
    const workspace = getResourceWorkspaceKey();
    const current = () => cache === getResourceCache() && workspace === getResourceWorkspaceKey();
    const nextDefs = new Map<string, SlotResource[]>();
    const nextStatus = new Map<string, Map<string, ResourceStatus>>(this.slotResourceStatus);
    const applyResources = (slotId: string, list: ResourceListResult) => {
      if (!current()) return;
      if (list.resources.length) {
        nextDefs.set(slotId, list.resources);
        nextStatus.set(
          slotId,
          new Map(list.resources.map((resource) => [resource.id, resource.status])),
        );
        this._resourceFetched = true;
      } else {
        nextDefs.delete(slotId);
        nextStatus.delete(slotId);
      }
      this.slotResourceDefs = new Map(nextDefs);
      this.slotResourceStatus = new Map(nextStatus);
    };
    // Hydrate every local slot before network batching, so a slow first batch cannot hide
    // held groups in later batches. Explicit rereads below retain their four-request limit.
    let heldLists = 0;
    await Promise.all(
      resourceSlots.map(async (slot) => {
        const query = resourceQuery<ResourceListResult>(Methods.RESOURCE_LIST, {
          slotId: slot.slot,
        });
        const held = await cache?.readStored?.(query, false);
        if (held?.data && current()) {
          heldLists++;
          applyResources(slot.slot, held.data);
        }
      }),
    );
    if (!current()) return;
    if (heldLists === resourceSlots.length) this._resourceFetched = true;
    for (let index = 0; index < resourceSlots.length; index += 4) {
      const batch = resourceSlots.slice(index, index + 4);
      await Promise.all(
        batch.map(async (slot) => {
          try {
            const applyStored = (list: ResourceListResult) => applyResources(slot.slot, list);
            applyStored(
              await readStored<ResourceListResult>(
                resourceQuery<ResourceListResult>(Methods.RESOURCE_LIST, { slotId: slot.slot }),
                applyStored,
              ),
            );
          } catch (err) {
            console.warn(
              `[fleet-canvas] resource list failed for ${slot.slot}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }),
      );
      if (!current()) return;
    }
    this.slotResourceDefs = nextDefs;
    this.slotResourceStatus = nextStatus;
    this._resourceFetched = true;
    await pressureFetch;
  }

  private async fetchResourcePressure() {
    const epoch = ++this._resourcePressureFetchEpoch;
    // Ride every pressure refresh (initial load, the Refresh-pressure button,
    // post-toggle refetch): a boot-time fetch can race the gateway connect,
    // so the kill-switch control must recover on the same retry paths the
    // pressure cards use.
    void this.fetchPressureAdmissionControl();
    // Charts-first: the history-only read returns immediately (rehydrated
    // rings + freshness), so pressure charts paint right after a gateway
    // restart while the full snapshot resolves attribution in the background.
    if (!this.resourcePressure) {
      const applyStored = (history: ResourcePressureHistoryResult) => {
        if (epoch !== this._resourcePressureFetchEpoch || this.resourcePressure) return;
        this.resourcePressureHistory = history;
      };
      void readStored<ResourcePressureHistoryResult>(
        resourceQuery<ResourcePressureHistoryResult>(
          Methods.RESOURCE_PRESSURE_HISTORY,
          this.pressureRequestParams(),
        ),
        applyStored,
      )
        .then(applyStored)
        .catch((err: unknown) => {
          // First-paint acceleration only. The full snapshot below is the
          // authoritative fetch and reports its own failure.
          console.warn(
            '[fleet-canvas] resource pressure history fetch failed:',
            err instanceof Error ? err.message : String(err),
          );
        });
    }
    try {
      const applyStored = (snapshot: ResourcePressureSnapshotResult) => {
        if (epoch !== this._resourcePressureFetchEpoch) return;
        this.resourcePressure = snapshot;
        this.resourceWatchesEnabled = snapshot.watchState.enabled;
      };
      applyStored(
        await readStored<ResourcePressureSnapshotResult>(
          resourceQuery<ResourcePressureSnapshotResult>(
            Methods.RESOURCE_PRESSURE_SNAPSHOT,
            this.pressureRequestParams(),
          ),
          applyStored,
        ),
      );
    } catch (err) {
      console.warn(
        '[fleet-canvas] resource pressure fetch failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private openMachinePause(machine: string) {
    void fleetLazyPanels.load('machine-pause-dialog');
    this.machinePauseMachine = machine;
    this.machinePauseMode = 'orchestration';
    this.machinePausePreview = undefined;
    this.machinePauseStatus = undefined;
    this.machinePauseRestorePreview = undefined;
    this.machinePauseActionError = '';
    this._machinePauseSelector = { kind: 'all' };
    this._machinePauseRestoreSelector = { kind: 'all' };
    this.machinePauseConnectionStale = gateway.connectionState !== 'connected';
    if (!this.machinePauseConnectionStale) void this.fetchMachinePauseState(true);
  }

  private closeMachinePause() {
    this._machinePauseFetchEpoch += 1;
    this.clearMachinePauseEventRefresh();
    this.machinePauseMachine = '';
    this.machinePausePreview = undefined;
    this.machinePauseStatus = undefined;
    this.machinePauseRestorePreview = undefined;
    this.machinePauseBusy = null;
    this.machinePauseActionError = '';
    this.machinePauseConnectionStale = false;
    this._machinePauseSelector = { kind: 'all' };
    this._machinePauseRestoreSelector = { kind: 'all' };
  }

  private clearMachinePauseEventRefresh() {
    if (this._machinePauseEventTimer) clearTimeout(this._machinePauseEventTimer);
    this._machinePauseEventTimer = undefined;
  }

  private async setMachinePauseMode(mode: MachinePauseMode) {
    if (mode === this.machinePauseMode) return;
    this.machinePauseMode = mode;
    this._machinePauseSelector = { kind: 'all' };
    this.machinePausePreview = undefined;
    if (gateway.connectionState === 'connected') await this.fetchMachinePauseState(true);
  }

  private async fetchMachinePauseState(showBusy: boolean) {
    const machine = this.machinePauseMachine;
    if (!machine || gateway.connectionState !== 'connected') {
      if (machine) this.machinePauseConnectionStale = true;
      return;
    }
    const epoch = ++this._machinePauseFetchEpoch;
    if (showBusy) {
      this.machinePauseBusy = 'loading';
      this.machinePauseActionError = '';
    }
    try {
      const [preview, status, restorePreview] = await Promise.all([
        gateway.request<MachinePausePreviewResult>(Methods.MACHINE_PAUSE_PREVIEW, {
          machine,
          mode: this.machinePauseMode,
          selector: this._machinePauseSelector,
        }),
        readStored<MachinePauseStatusResult>(
          resourceQuery<MachinePauseStatusResult>(Methods.MACHINE_PAUSE_STATUS, { machine }),
        ),
        gateway.request<MachinePauseRestoreResult>(Methods.MACHINE_PAUSE_RESTORE, {
          machine,
          selector: this._machinePauseRestoreSelector,
        }),
      ]);
      if (epoch !== this._machinePauseFetchEpoch || machine !== this.machinePauseMachine) return;
      this.machinePausePreview = preview;
      this.machinePauseStatus = status;
      this.machinePauseRestorePreview = restorePreview;
      this.machinePauseConnectionStale = false;
    } catch (err) {
      if (epoch !== this._machinePauseFetchEpoch || machine !== this.machinePauseMachine) return;
      this.machinePauseActionError = `Machine state refresh failed: ${err instanceof Error ? err.message : String(err)}`;
      this.machinePauseConnectionStale = true;
    } finally {
      if (showBusy && machine === this.machinePauseMachine && this.machinePauseBusy === 'loading') {
        this.machinePauseBusy = null;
      }
    }
  }

  private async setMachinePauseSelection(detail: {
    scope: 'pause' | 'restore';
    selector: MachinePauseSelector;
  }) {
    if (!this.machinePauseMachine || this.machinePauseBusy) return;
    if (detail.scope === 'pause') this._machinePauseSelector = detail.selector;
    else this._machinePauseRestoreSelector = detail.selector;
    const epoch = ++this._machinePauseFetchEpoch;
    this.machinePauseBusy = 'preview';
    this.machinePauseActionError = '';
    const machine = this.machinePauseMachine;
    try {
      if (detail.scope === 'pause') {
        const preview = await gateway.request<MachinePausePreviewResult>(
          Methods.MACHINE_PAUSE_PREVIEW,
          {
            machine,
            mode: this.machinePauseMode,
            selector: detail.selector,
          },
        );
        if (epoch === this._machinePauseFetchEpoch && machine === this.machinePauseMachine) {
          this.machinePausePreview = preview;
        }
      } else {
        const preview = await gateway.request<MachinePauseRestoreResult>(
          Methods.MACHINE_PAUSE_RESTORE,
          { machine, selector: detail.selector },
        );
        if (epoch === this._machinePauseFetchEpoch && machine === this.machinePauseMachine) {
          this.machinePauseRestorePreview = preview;
        }
      }
    } catch (err) {
      if (epoch === this._machinePauseFetchEpoch && machine === this.machinePauseMachine) {
        this.machinePauseActionError = `Selection preview failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (machine === this.machinePauseMachine && this.machinePauseBusy === 'preview') {
        this.machinePauseBusy = null;
      }
    }
  }

  private onMachinePauseUpdated(payload: MachinePauseUpdatedPayload) {
    if (payload.machine !== this.machinePauseMachine) return;
    const records = this.machinePauseStatus?.records ?? [];
    const next = records.filter((record) => record.runId !== payload.record.runId);
    next.push(payload.record);
    this.machinePauseStatus = {
      machine: payload.machine,
      records: sortMachinePauseRecords(next),
      ...(this.machinePauseStatus?.pressure ? { pressure: this.machinePauseStatus.pressure } : {}),
    };
    if (!machinePauseShouldRefetch('progress', this.machinePauseBusy)) return;
    if (this._machinePauseEventTimer) clearTimeout(this._machinePauseEventTimer);
    this._machinePauseEventTimer = setTimeout(() => {
      this._machinePauseEventTimer = undefined;
      void this.fetchMachinePauseState(false);
    }, 150);
  }

  private async executeMachinePause(params: MachinePauseExecuteParams) {
    if (params.machine !== this.machinePauseMachine || this.machinePauseBusy) return;
    this.clearMachinePauseEventRefresh();
    this.machinePauseBusy = 'execute';
    this.machinePauseActionError = '';
    try {
      const result = await gateway.request<MachinePauseExecuteResult>(
        Methods.MACHINE_PAUSE_EXECUTE,
        params,
      );
      if (params.machine !== this.machinePauseMachine) return;
      this.machinePauseStatus = {
        machine: result.machine,
        records: result.records,
        ...(result.pressure ? { pressure: result.pressure } : {}),
      };
      if (!result.ok) {
        this.machinePauseActionError = `Pause ${result.outcome}; inspect the durable per-run errors and residuals below.`;
      }
      if (machinePauseShouldRefetch('completion', this.machinePauseBusy)) {
        await this.fetchMachinePauseState(false);
      }
    } catch (err) {
      if (params.machine === this.machinePauseMachine) {
        this.machinePauseActionError = `Pause failed: ${err instanceof Error ? err.message : String(err)}`;
        if (machinePauseShouldRefetch('completion', this.machinePauseBusy)) {
          await this.fetchMachinePauseState(false);
        }
      }
    } finally {
      if (params.machine === this.machinePauseMachine && this.machinePauseBusy === 'execute') {
        this.machinePauseBusy = null;
      }
    }
  }

  private async restoreMachinePause(params: Extract<MachinePauseRestoreParams, { execute: true }>) {
    if (params.machine !== this.machinePauseMachine || this.machinePauseBusy) return;
    this.clearMachinePauseEventRefresh();
    this.machinePauseBusy = 'restore';
    this.machinePauseActionError = '';
    try {
      const result = await gateway.request<MachinePauseRestoreResult>(
        Methods.MACHINE_PAUSE_RESTORE,
        params,
      );
      if (params.machine !== this.machinePauseMachine) return;
      this.machinePauseStatus = {
        machine: result.machine,
        records: result.records,
        ...(result.pressure ? { pressure: result.pressure } : {}),
      };
      if (!result.ok) {
        this.machinePauseActionError = `Restore ${result.outcome}; inspect the durable per-run errors and residuals below.`;
      }
      if (machinePauseShouldRefetch('completion', this.machinePauseBusy)) {
        await this.fetchMachinePauseState(false);
      }
    } catch (err) {
      if (params.machine === this.machinePauseMachine) {
        this.machinePauseActionError = `Restore failed: ${err instanceof Error ? err.message : String(err)}`;
        if (machinePauseShouldRefetch('completion', this.machinePauseBusy)) {
          await this.fetchMachinePauseState(false);
        }
      }
    } finally {
      if (params.machine === this.machinePauseMachine && this.machinePauseBusy === 'restore') {
        this.machinePauseBusy = null;
      }
    }
  }

  private pressureRequestParams(): ResourcePressureSnapshotParams {
    const machines = this.pressureScopedMachines;
    return {
      ...(machines ? { machines } : {}),
      ...(this.filterProjects.length > 0 ? { projects: this.filterProjects } : {}),
    };
  }

  private get filteredSlots(): SlotStatus[] {
    let result = this.resourceScopedSlots;
    if (this.statusFilter !== 'all') {
      result = result.filter((s) =>
        matchesFleetStatusFilter(s, this.statusFilter, this.slotDecisions.get(s.slot) ?? 0),
      );
    }
    if (this.search) {
      result = result.filter((s) => matchesFleetSearch(s, this.search));
    }
    return result;
  }

  private get statusFilterCounts() {
    const searchScoped = this.search
      ? this.resourceScopedSlots.filter((s) => matchesFleetSearch(s, this.search))
      : this.resourceScopedSlots;
    return computeFleetStatusCounts(searchScoped, this.slotDecisions);
  }

  private get resourceScopedSlots(): SlotStatus[] {
    return this.slots.filter(
      (slot) =>
        (this.filterProjects.length === 0 || this.filterProjects.includes(slot.project)) &&
        (this.filterMachines.length === 0 || this.filterMachines.includes(slot.machine)),
    );
  }

  protected willUpdate(): void {
    // Host-card strips exist only in machine grouping; other groupings release the list read.
    this.repairWorktrees.observe(this.groupBy === 'machine');
  }

  private get groups(): Array<{ key: string; slots: SlotStatus[] }> {
    const filtered = this.filteredSlots;
    const map = new Map<string, SlotStatus[]>();
    for (const s of filtered) {
      const key = this.groupBy === 'machine' ? s.machine : s.project;
      const arr = map.get(key);
      if (arr) arr.push(s);
      else map.set(key, [s]);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, slots]) => ({ key, slots }));
  }

  private get resourceGroups(): ResourceGroup[] {
    const filtered = this.filteredSlots;
    const groupMap = new Map<string, { label: string; entries: ResourceEntry[] }>();

    for (const s of filtered) {
      const defs = this.slotResourceDefs.get(s.slot);
      const statuses = this.slotResourceStatus.get(s.slot);
      if (!defs) continue;

      for (const res of defs) {
        const status = statuses?.get(res.id) ?? 'unknown';
        if (!groupMap.has(res.id)) {
          groupMap.set(res.id, { label: res.definition.label, entries: [] });
        }
        groupMap.get(res.id)!.entries.push({
          slotId: s.slot,
          machine: s.machine,
          status,
          controllable: res.definition.controllable,
          label: res.definition.label,
          hasBoot: !!res.definition.hooks?.boot,
          hasShutdown: !!res.definition.hooks?.shutdown,
          hasRelaunch: !!res.definition.hooks?.relaunch,
        });
      }
    }

    return Array.from(groupMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => ({ key, label: val.label, entries: val.entries }));
  }

  private get pressureVisibleMachines(): string[] | undefined {
    if (
      this.filterMachines.length === 0 &&
      this.filterProjects.length === 0 &&
      this.search.length === 0
    )
      return undefined;
    if (this.search.length > 0) {
      return [...new Set(this.filteredSlots.map((slot) => slot.machine))];
    }
    return this.pressureScopedMachines;
  }

  private get pressureScopedMachines(): string[] | undefined {
    if (this.filterMachines.length === 0 && this.filterProjects.length === 0) return undefined;
    return [...new Set(this.resourceScopedSlots.map((slot) => slot.machine))];
  }

  private setGroupBy(mode: FleetCanvasGroupBy) {
    this.groupBy = mode;
    this._writeUrlParams();
    if (mode === 'resource') {
      void preloadFleetResourceViews();
      if (!this._resourceFetched) this.fetchResourceData();
    }
  }

  private setViewMode(mode: FleetCanvasViewMode) {
    this.viewMode = mode;
    this._writeUrlParams();
  }

  private showResourceFlash(message: string, ok: boolean) {
    this.resourceActionFlash = `${ok ? 'ok' : 'err'}:${message}`;
    setTimeout(() => {
      this.resourceActionFlash = '';
      this.requestUpdate();
    }, 5000);
  }

  private async previewResourceCleanup() {
    void fleetLazyPanels.load('resource-cleanup-preview');
    this.resourceActionBusy = true;
    try {
      const applyStored = (snapshot: ResourcePressureSnapshotResult) => {
        this.resourcePressure = snapshot;
        this.resourceCleanupPreview = this.cleanupPreviewForFilters(snapshot);
      };
      applyStored(
        await readStored<ResourcePressureSnapshotResult>(
          resourceQuery<ResourcePressureSnapshotResult>(
            Methods.RESOURCE_PRESSURE_SNAPSHOT,
            this.pressureRequestParams(),
          ),
          applyStored,
        ),
      );
    } catch (err) {
      this.showResourceFlash(err instanceof Error ? err.message : String(err), false);
    } finally {
      this.resourceActionBusy = false;
    }
  }

  private async confirmResourceCleanup(selected: ResourcePressureCleanupCandidate[]) {
    const reviewed = this.resourceCleanupPreview;
    if (!reviewed || selected.length === 0) return;
    const reviewedKeys = new Set(
      cleanupExecutionTargets(reviewed.cleanupCandidates).map(
        (target) => `${target.machine}:${target.slotId}:${target.resourceId}`,
      ),
    );
    const selectedTargets = cleanupExecutionTargets(selected);
    if (
      selectedTargets.some(
        (target) => !reviewedKeys.has(`${target.machine}:${target.slotId}:${target.resourceId}`),
      )
    ) {
      this.showResourceFlash('selected cleanup target is not in the reviewed preview', false);
      return;
    }
    this.resourceActionBusy = true;
    try {
      const fresh = await gateway.request<ResourceCleanupResult>(Methods.RESOURCE_CLEANUP, {
        dryRun: true,
        targets: selectedTargets,
      });
      const freshTargets = this.cleanupTargetsForFilters(fresh.targets);
      if (!cleanupTargetsRemainEligible(selectedTargets, freshTargets)) {
        const snapshot = await readStored<ResourcePressureSnapshotResult>(
          resourceQuery<ResourcePressureSnapshotResult>(
            Methods.RESOURCE_PRESSURE_SNAPSHOT,
            this.pressureRequestParams(),
          ),
        );
        this.resourcePressure = snapshot;
        this.resourceCleanupPreview = this.cleanupPreviewForFilters(snapshot);
        this.showResourceFlash('eligible targets changed — review the updated preview', false);
        return;
      }
      const result = await gateway.request<ResourceCleanupResult>(Methods.RESOURCE_CLEANUP, {
        dryRun: false,
        targets: selectedTargets,
      });
      this.showResourceFlash(
        `stopped ${result.stopped}/${selectedTargets.length}${result.failed ? `, failed ${result.failed}` : ''}`,
        result.ok,
      );
      this.resourceCleanupPreview = undefined;
      await this.fetchResourceData();
    } catch (err) {
      this.showResourceFlash(err instanceof Error ? err.message : String(err), false);
    } finally {
      this.resourceActionBusy = false;
    }
  }

  private cleanupTargetsForFilters<T extends { machine: string; project?: string; slotId: string }>(
    targets: T[],
  ): T[] {
    const searchedSlots = new Set(this.filteredSlots.map((slot) => `${slot.machine}:${slot.slot}`));
    return targets.filter(
      (target) =>
        (this.filterMachines.length === 0 || this.filterMachines.includes(target.machine)) &&
        (this.filterProjects.length === 0 ||
          (target.project != null && this.filterProjects.includes(target.project))) &&
        (this.search.length === 0 || searchedSlots.has(`${target.machine}:${target.slotId}`)),
    );
  }

  private cleanupPreviewForFilters(
    snapshot: ResourcePressureSnapshotResult,
  ): ResourcePressureSnapshotResult {
    const cleanupCandidates = this.cleanupTargetsForFilters(snapshot.cleanupCandidates);
    return {
      ...snapshot,
      summary: { ...snapshot.summary, cleanupCandidates: cleanupCandidates.length },
      cleanupCandidates,
    };
  }

  /** Durable gateway-owned kill switch for pressure-based dispatch prevention.
   * Backend-driven: this control only renders and forwards the state. The
   * gateway persists it (with updatedAt/updatedBy) and the policy returns
   * admitted state='disabled' when off. */
  private async setPressureAdmission(enabled: boolean) {
    if (
      !enabled &&
      !window.confirm(
        'Disable pressure-based dispatch prevention? New dispatches will no longer be rejected on sustained pressure until re-enabled. Sampling, history, and charts continue; no other safety check changes.',
      )
    ) {
      return;
    }
    this.resourceActionBusy = true;
    try {
      const state = await gateway.request<PressureAdmissionSetEnabledResult>(
        Methods.DISPATCH_PRESSURE_ADMISSION_SET_ENABLED,
        { enabled },
      );
      this.pressureAdmissionControl = state;
      this.showResourceFlash(`pressure admission ${state.enabled ? 'enabled' : 'disabled'}`, true);
      // Fresh decisions immediately: refetch the pressure cards. The dispatch
      // wizard mounts per-route and fetches candidates on entry, and its
      // rejection panel has an explicit "Refresh decision" action, so a
      // previously rendered blocker never outlives a re-fetch after the toggle.
      void this.fetchResourcePressure();
    } catch (err) {
      this.showResourceFlash(err instanceof Error ? err.message : String(err), false);
    } finally {
      this.resourceActionBusy = false;
    }
  }

  /** Debounced LIGHTWEIGHT history refetch for node health/reconnect events.
   * Never triggers the full snapshot; only relevant while the resource view
   * is showing pressure data. */
  private schedulePressureHistoryRefresh(): void {
    if (this.groupBy !== 'resource' || this._pressureHistoryRefreshTimer) return;
    this._pressureHistoryRefreshTimer = setTimeout(() => {
      this._pressureHistoryRefreshTimer = undefined;
      const applyStored = (history: ResourcePressureHistoryResult) => {
        this.resourcePressureHistory = history;
      };
      readStored<ResourcePressureHistoryResult>(
        resourceQuery<ResourcePressureHistoryResult>(
          Methods.RESOURCE_PRESSURE_HISTORY,
          this.pressureRequestParams(),
        ),
        applyStored,
      )
        .then(applyStored)
        .catch((err: unknown) => {
          console.warn(
            '[fleet-canvas] pressure history event refresh failed:',
            err instanceof Error ? err.message : String(err),
          );
        });
    }, 2_000);
  }

  private scheduleResourcePressureRecoveryRefresh(): void {
    if (this.groupBy !== 'resource' || this._resourcePressureRecoveryTimer) return;
    this._resourcePressureRecoveryTimer = setTimeout(() => {
      this._resourcePressureRecoveryTimer = undefined;
      void this.fetchResourcePressure();
    }, 2_000);
  }

  private async fetchPressureAdmissionControl() {
    try {
      const applyStored = (data: PressureAdmissionGetResult) => {
        this.pressureAdmissionControl = data;
      };
      this.pressureAdmissionControl = await readStored<PressureAdmissionGetResult>(
        resourceQuery<PressureAdmissionGetResult>(Methods.DISPATCH_PRESSURE_ADMISSION_GET, {}),
        applyStored,
      );
    } catch (err) {
      console.warn(
        '[fleet-canvas] pressure admission control fetch failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async setResourceWatches(enabled: boolean) {
    if (
      !enabled &&
      !window.confirm(
        'Pause resource liveness watches? This stops background resource probes and marks cached resource status unknown. It does not stop apps, agents, builds, or host pressure metrics.',
      )
    ) {
      return;
    }
    this.resourceActionBusy = true;
    try {
      const result = await gateway.request<ResourceWatchSetEnabledResult>(
        Methods.RESOURCE_WATCH_SET_ENABLED,
        { enabled },
      );
      this.resourceWatchesEnabled = result.enabled;
      this.showResourceFlash(
        `${enabled ? 'resumed' : 'paused'} watches on ${result.affectedMachines.length} machine${result.affectedMachines.length === 1 ? '' : 's'}`,
        result.ok,
      );
      if (!enabled) await this.fetchResourceData();
    } catch (err) {
      this.showResourceFlash(err instanceof Error ? err.message : String(err), false);
    } finally {
      this.resourceActionBusy = false;
    }
  }

  private changeSelection(event: CustomEvent<{ slotIds: string[]; selected: boolean }>) {
    const { slotIds, selected } = event.detail;
    this.selectedSlotIds = setFleetSelection(this.selectedSlotIds, slotIds, selected);
  }

  render() {
    return html`
      <div style="display: contents" @fleet-selection-change=${this.changeSelection}>
        <farm-import-card></farm-import-card>
        <div class="toolbar">
          <farm-update-badge></farm-update-badge>
          <fleet-health-pill></fleet-health-pill>
          <slot-capacity-strip></slot-capacity-strip>
          <div class="toggle-group">
            <button
              class="toggle-btn ${this.groupBy === 'machine' ? 'active' : ''}"
              @click=${() => this.setGroupBy('machine')}
            >
              machine
            </button>
            <button
              class="toggle-btn ${this.groupBy === 'project' ? 'active' : ''}"
              @click=${() => this.setGroupBy('project')}
            >
              project
            </button>
            <button
              class="toggle-btn ${this.groupBy === 'resource' ? 'active' : ''}"
              @click=${() => this.setGroupBy('resource')}
            >
              resource
            </button>
          </div>
          <div class="toggle-group">
            <button
              class="toggle-btn ${this.viewMode === 'card' ? 'active' : ''}"
              @click=${() => this.setViewMode('card')}
            >
              cards
            </button>
            <button
              class="toggle-btn ${this.viewMode === 'list' ? 'active' : ''}"
              data-testid="fleet-view-list"
              @click=${() => this.setViewMode('list')}
            >
              list
            </button>
          </div>
          ${renderFleetStatusFilterBar({
            active: this.statusFilter,
            counts: this.statusFilterCounts,
            onChange: (filter) => this.setStatusFilter(filter),
          })}
          <input
            type="text"
            data-testid="fleet-search-input"
            .value=${this.search}
            placeholder="Filter slots, projects, branches…"
            @input=${(e: Event) => this.setSearch((e.target as HTMLInputElement).value)}
          />
          ${this.manualActionError
            ? html`<span role="alert" class="resource-flash-err">${this.manualActionError}</span>`
            : ''}
          ${this.renderFleetRefreshTrigger()} ${this.renderProgressReadStatus()}
          ${heldDataIsSaved(this.fleetObservation)
            ? html`<span
                class="rehydrating-banner"
                data-fleet-freshness="stale"
                title=${`Saved fleet, ${sourceObservationAge(this.fleetObservation.observedAt, this.now)}. Actions wait for a current read.`}
              >
                Saved fleet, ${sourceObservationAge(this.fleetObservation.observedAt, this.now)}.
                Actions wait for a current read.
              </span>`
            : ''}
          ${heldDataIsSaved(this.nodeQuery.state)
            ? html`<span
                class="rehydrating-banner"
                data-node-freshness="stale"
                title=${`Saved nodes, ${sourceObservationAge(this.nodeQuery.state.observedAt, this.now)}.`}
              >
                Saved nodes, ${sourceObservationAge(this.nodeQuery.state.observedAt, this.now)}.
              </span>`
            : ''}
          ${this.nodeQuery.state.error
            ? html`<span role="alert"
                >Could not read nodes: ${this.nodeQuery.state.error.message}
                <button @click=${() => this.nodeQuery.retry()}>Retry reading nodes</button>
              </span>`
            : ''}
          ${this.fleetObservation.data?.fleet.stale
            ? html`<span class="rehydrating-banner"
                >Fleet source is stale. Actions wait for a fresh observation.</span
              >`
            : ''}
          ${this.fleetObservation.status === 'unsupported'
            ? html`<span class="rehydrating-banner"
                >Live fleet updates are unavailable on this gateway.</span
              >`
            : ''}
          ${this.fleetObservation.error
            ? html`<span role="alert"
                >Could not read fleet: ${this.fleetObservation.error.message}
                <button @click=${() => getResourceCache()?.retry(fleetQuery)}>
                  Retry reading fleet
                </button>
              </span>`
            : ''}
        </div>
        <node-enrollments></node-enrollments>
        <div class="canvas">
          ${this.groupBy === 'resource' ? this.renderResourceView() : this.renderGroupView()}
        </div>
        ${this.renderFleetModals()}
      </div>
    `;
  }

  private renderFleetModals() {
    return html`
      ${renderLazySlotManualSessionModal({
        launchSlot: this.manualLaunchSlot,
        dirtyRelease: this.dirtyManualRelease,
        onClose: () => {
          this.manualLaunchSlot = undefined;
          this.dirtyManualRelease = undefined;
        },
        host: this,
      })}
      ${renderLazySlotActionsModal({
        slotId: this.actionsModalSlotId,
        onClose: () => {
          this.actionsModalSlotId = '';
        },
        host: this,
      })}
      ${renderLazyFleetRefreshModal({
        open: this.fleetRefreshOpen,
        slotIds: this.releaseScope.slotIds,
        onClose: (released) => {
          this.fleetRefreshOpen = false;
          if (released) this.selectedSlotIds = new Set();
          this._writeUrlParams();
        },
        host: this,
      })}
    `;
  }

  /** Selection only counts while the table that shows it is on screen. */
  private get releaseScope() {
    const tableShown = this.viewMode === 'list' && this.groupBy !== 'resource';
    return fleetReleaseScope(this.filteredSlots, this.selectedSlotIds, tableShown);
  }

  private renderFleetRefreshTrigger() {
    const scope = this.releaseScope;
    return html`
      <span class="fleet-release-hint" id="fleet-release-hint" title=${scope.title}
        >${scope.reason}</span
      >
      <button
        class="toggle-btn fleet-refresh-trigger ${scope.eligible ? 'has-eligible' : ''}"
        aria-describedby="fleet-release-hint"
        ?disabled=${scope.disabled || this.fleetRefreshOpen}
        title=${scope.title}
        @click=${() => {
          void fleetLazyPanels.load('fleet-refresh-modal');
          this.fleetRefreshOpen = true;
          this._writeUrlParams();
        }}
      >
        ${scope.label}
      </button>
    `;
  }
  private renderGroupView() {
    if (this.bootstrapFailed && this.slots.length === 0) {
      return renderFleetSkeleton('Fleet unavailable', () => gateway.reconnect(), this.viewMode);
    }
    if (this.hydrating && this.slots.length === 0) {
      return renderFleetSkeleton('', undefined, this.viewMode);
    }
    const repairWorktrees = this.groupBy === 'machine' ? this.repairWorktrees.hosts : undefined;
    const groups = repairWorktrees
      ? withRepairWorktreeHosts(this.groups, repairWorktrees, {
          slotFiltered:
            this.statusFilter !== 'all' || Boolean(this.search) || this.filterProjects.length > 0,
          machines: this.filterMachines,
        })
      : this.groups;
    if (groups.length === 0) {
      return html`<div class="empty" data-testid="fleet-empty">
        ${this.slots.length === 0
          ? html`No slots configured. <a href="#import">Import a project’s pack</a> to create them.`
          : 'No slots match filters'}
      </div>`;
    }
    // One wait (or one load error) for the fleet, not one per machine.
    if (this.viewMode === 'card' && fleetLazyPanels.getState('slot-card').status !== 'loaded') {
      return renderLazyView(fleetLazyPanels, 'slot-card', () => html``, this);
    }
    // Keyed, so a row's open Setup never passes to another machine when the fleet is filtered.
    return html`${repeat(
      groups,
      (g) => g.key,
      (g) => html`
        <machine-group
          .machine=${g.key}
          .repairWorktrees=${repairWorktrees?.get(g.key)}
          .slots=${g.slots}
          .onlineMachines=${this.onlineMachines}
          .slotProgress=${this.slotProgress}
          .slotRuns=${this.slotRuns}
          .machineHealth=${this.machineHealthMap.get(g.key)}
          .machineHealthMap=${this.machineHealthMap}
          .slotThumbnails=${this.slotThumbnails}
          .slotDecisions=${this.slotDecisions}
          .slotPendingWork=${this.slotPendingWork}
          .nodeInfo=${this.nodeInfo.get(g.key)}
          .nodeInfoMap=${this.nodeInfo}
          .gatewayProtocolVersion=${this.gatewayProtocolVersion}
          .gatewayBuild=${this.gatewayBuild}
          .viewMode=${this.viewMode}
          .selectedSlotIds=${this.selectedSlotIds}
          .providerAccounts=${this.providerAccountsQuery.state.data?.machines.find(
            (snapshot) => snapshot.machine === g.key,
          )}
          .providerAccountsError=${this.providerAccountsRefreshError ||
          this.providerAccountsQuery.state.error?.message ||
          undefined}
          .providerAccountsFetching=${this.providerAccountsQuery.state.status === 'loading' ||
          this.providerAccountsRefreshing.has(g.key)}
          .providerAccountsActionable=${gateway.connectionState === 'connected'}
          @provider-accounts-refresh=${(e: CustomEvent<{ machine?: string; force?: boolean }>) =>
            void this._refreshProviderAccounts(e.detail?.machine, e.detail?.force === true)}
          @slot-selected=${(e: CustomEvent) => {
            navigateHash(`slot/${e.detail.slotId}`);
          }}
          @slot-terminal=${(e: CustomEvent) => {
            navigateHash(`terminal/${e.detail.slotId}`);
          }}
          @slot-actions-open=${(e: CustomEvent) => {
            void fleetLazyPanels.load('slot-actions-modal');
            this.actionsModalSlotId = e.detail.slotId;
          }}
          @slot-new-session=${(e: CustomEvent<{ slot: SlotStatus }>) => {
            this.openManualLaunch(e.detail.slot);
          }}
          @slot-release-manual=${(
            e: CustomEvent<{ slot: SlotStatus; reservation: SlotManualReservation }>,
          ) => {
            void this.handleReleaseManual(e.detail.slot, e.detail.reservation);
          }}
        ></machine-group>
      `,
    )}`;
  }

  private get slotsById(): Map<string, SlotStatus> {
    if (this._slotsByIdSource !== this.slots) {
      this._slotsByIdSource = this.slots;
      this._slotsByIdCache = new Map(this.slots.map((slot) => [slot.slot, slot]));
    }
    return this._slotsByIdCache;
  }

  private renderResourceView() {
    if (this.bootstrapFailed && this.slots.length === 0) {
      return renderFleetSkeleton('Fleet unavailable', () => gateway.reconnect());
    }
    if (this.hydrating && this.slots.length === 0) {
      return renderFleetSkeleton();
    }
    // Never block the pressure section on the slower per-slot resource
    // batches. machine-pressure-overview paints from the fast history read
    // first; the resource groups get their own loading placeholder below.
    const groups = this.resourceGroups;
    return html`
      <div class="resource-controls">
        <span>Resource pressure</span>
        <button ?disabled=${this.resourceActionBusy} @click=${() => this.fetchResourcePressure()}>
          Refresh pressure
        </button>
        <button
          title="Inspect the exact eligible resources and estimated process impact; does not stop anything"
          ?disabled=${this.resourceActionBusy}
          @click=${() => this.previewResourceCleanup()}
        >
          Preview cleanup
        </button>
        <button
          class="danger"
          title="Opens the same impact preview; shutdown requires a second explicit action"
          ?disabled=${this.resourceActionBusy}
          @click=${() => this.previewResourceCleanup()}
        >
          Review & stop idle
        </button>
        <button
          title="Stops background resource liveness probes only; does not stop apps, agents, builds, or pressure metrics"
          ?disabled=${this.resourceActionBusy || !this.resourceWatchesEnabled}
          @click=${() => this.setResourceWatches(false)}
        >
          Pause watches
        </button>
        <button
          title="Restarts node-owned resource liveness probes and repopulates cached resource status"
          ?disabled=${this.resourceActionBusy || this.resourceWatchesEnabled}
          @click=${() => this.setResourceWatches(true)}
        >
          Resume watches
        </button>
        ${this.pressureAdmissionControl
          ? html`<button
                class=${this.pressureAdmissionControl.enabled ? '' : 'danger'}
                data-testid="pressure-admission-toggle"
                title=${this.pressureAdmissionControl.updatedAt
                  ? `Last change ${this.pressureAdmissionControl.updatedAt} by ${this.pressureAdmissionControl.updatedBy ?? 'unknown'}. Only pressure rejection/override prompts pause; sampling and charts continue.`
                  : 'Gateway default (enabled). Only pressure rejection/override prompts pause; sampling and charts continue.'}
                ?disabled=${this.resourceActionBusy}
                @click=${() => this.setPressureAdmission(!this.pressureAdmissionControl!.enabled)}
              >
                ${this.pressureAdmissionControl.enabled
                  ? 'Disable pressure dispatch gate'
                  : 'Enable pressure dispatch gate'}
              </button>
              ${this.pressureAdmissionControl.enabled
                ? ''
                : html`<span
                    class="resource-watch-note"
                    style="color:${colors.statusWarn}"
                    data-testid="pressure-admission-disabled-note"
                  >
                    Pressure dispatch prevention is OFF; new dispatches are not pressure-gated.
                  </span>`}`
          : ''}
        ${this.resourceActionFlash
          ? html`<span
              class="${this.resourceActionFlash.startsWith('ok:')
                ? 'resource-flash-ok'
                : 'resource-flash-err'}"
              >${this.resourceActionFlash.slice(this.resourceActionFlash.indexOf(':') + 1)}</span
            >`
          : ''}
        <span class="resource-watch-note">
          Watches track resource liveness from cached node probes. Pausing stops those probes and
          marks resource status unknown; it does not stop apps, agents, builds, or host pressure
          metrics. Global selectors and slot search limit visible machine cards and cleanup rows;
          pressure values remain whole-machine.
        </span>
      </div>
      ${renderLazyMachinePressureOverview({
        snapshot: this.resourcePressure,
        historyPreview: this.resourcePressureHistory,
        visibleMachines: this.pressureVisibleMachines,
        machineHealthMap: this.machineHealthMap,
        onOpenMachinePause: (machine) => this.openMachinePause(machine),
        host: this,
      })}
      ${renderLazyMachinePauseDialog({
        machine: this.machinePauseMachine,
        mode: this.machinePauseMode,
        preview: this.machinePausePreview,
        status: this.machinePauseStatus,
        restorePreview: this.machinePauseRestorePreview,
        busy: this.machinePauseBusy,
        actionError: this.machinePauseActionError,
        connectionStale: this.machinePauseConnectionStale,
        onClose: () => this.closeMachinePause(),
        onRefresh: () => void this.fetchMachinePauseState(true),
        onModeChange: (mode) => void this.setMachinePauseMode(mode),
        onExecute: (detail) => void this.executeMachinePause(detail),
        onSelectionChange: (detail) => void this.setMachinePauseSelection(detail),
        onRestore: (detail) => void this.restoreMachinePause(detail),
        host: this,
      })}
      ${renderLazyResourceCleanupPreview({
        snapshot: this.resourceCleanupPreview,
        busy: this.resourceActionBusy,
        onClose: () => {
          if (!this.resourceActionBusy) this.resourceCleanupPreview = undefined;
        },
        onConfirm: (targets) => void this.confirmResourceCleanup(targets),
        host: this,
      })}
      ${renderLazyResourceGroups({
        fetched: this._resourceFetched,
        groups,
        onlineMachines: this.onlineMachines,
        slotsById: this.slotsById,
        onRefresh: () => void this.fetchResourceData(),
        host: this,
      })}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fleet-canvas': FleetCanvas;
  }
}
