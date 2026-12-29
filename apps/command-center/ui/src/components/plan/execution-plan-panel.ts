import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  AfkDigest,
  DispatchQueueListResult,
  EvalSuiteCapSummary,
  EvalSuiteCapUpdateResult,
  FleetStatusResult,
  MachinePauseRestoreResult,
  ParkedRunSummary,
  QueueItem,
  RunListResult,
  RunListRow,
  SlotMultiplexerSummary,
  SlotStatus,
  WorkGraphListResult,
  WorkGraphProjection,
} from '@farmslot/protocol';
import {
  AFK_MODE_DEFAULTS,
  buildAfkDigest,
  buildSlotMultiplexerSummary,
  isPlanGuideOpen,
  Methods,
  PLAN_GUIDE_FIELD,
  resolveActiveAfkGoalGraph,
} from '@farmslot/protocol';

import './plan-lead-cards.js';
import './plan-prompt-bar.js';

import { gateway } from '../../gateway-client.js';
import {
  type AppState,
  fleetQuery,
  getState,
  type GlobalFilters,
  queueQuery,
  runHistoryQuery,
  subscribe,
  workGraphsQuery,
} from '../../state.js';
import { deepActiveElement } from '../../utils/keyboard-focus.js';
import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';
import { useViewState } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { workInventoryTableStyles } from '../shared/work-inventory-table.js';
import {
  WORK_GRAPH_GRAPH_PARAM,
  WORK_GRAPH_PROJECT_PARAM,
} from '../work-graph/work-graph-url-state.js';

import {
  executionPlanGuideStyles,
  planGuideToggleLabel,
  renderExecutionPlanGuide,
} from './execution-plan-guide.js';
import {
  executionPlanLazyTabs,
  renderExecutionPlanTabContent,
} from './execution-plan-lazy-tabs.js';
import {
  afkGoalBarHash,
  DEFAULT_EXECUTION_PLAN_TAB,
  EXECUTION_PLAN_TABS,
  type ExecutionPlanTab,
  filterMultiplexerInputs,
  filterWorkGraphsByProjectScope,
  formatSpendUsd,
  isExecutionPlanTab,
  isLiveWorkGraphStatus,
  parkedCategoryLabel,
  resolveEffectiveWorkGraphProject,
  resolvePlanTabFromParams,
  restoreTriggerLabel,
} from './execution-plan-model.js';
import { executionPlanStyles } from './execution-plan-styles.js';
import { renderPlanCapGroups, visibleCapGroups } from './plan-cap-groups.js';
import type { PlanCreatedDetail } from './plan-prompt-bar.js';
import { planRunLazyView, planRunPanelStyles, renderPlanRunSplit } from './plan-run-panel.js';
import {
  openPlanRun,
  planRunFromHash,
  PlanSplitController,
  planWithoutRunHash,
} from './plan-split-view.js';

@customElement('execution-plan-panel')
export class ExecutionPlanPanel extends LitElement {
  @property({ type: String }) initialTab: ExecutionPlanTab = DEFAULT_EXECUTION_PLAN_TAB;

  @state() private _activeTab: ExecutionPlanTab = DEFAULT_EXECUTION_PLAN_TAB;
  /** Prompt bar opened from the header while plans are already active. */
  @state() private _promptOpen = false;
  private readonly _viewState = useViewState(this);
  @state() private _digestCollapsed = false;
  @state() private _digestDismissed = false;
  @state() private _slots: SlotStatus[] = [];
  @state() private _runs: RunListRow[] = [];
  @state() private _queueItems: QueueItem[] = [];
  @state() private _capGroups: EvalSuiteCapSummary[] = [];
  @state() private _graphs: WorkGraphProjection[] = [];
  @state() private _globalFilters: GlobalFilters = { projects: [], machines: [] };
  @state() private _localGraphProject = '';
  /** Graph focused in the `#plan` URL; its gateway goal decides AFK. */
  @state() private _focusedGraphId = '';
  @state() private _busyKey = '';
  @state() private _actionMessage = '';
  @state() private _actionError = '';

  private readonly _fleetQuery = new ResourceQueryController<FleetStatusResult>(this, () =>
    this._syncState(getState()),
  );
  private readonly _queueQuery = new ResourceQueryController<DispatchQueueListResult>(this, () =>
    this._syncState(getState()),
  );
  private readonly _runsQuery = new ResourceQueryController<RunListResult>(this, () =>
    this._syncState(getState()),
  );
  private readonly _graphsQuery = new ResourceQueryController<WorkGraphListResult>(this, () =>
    this._syncState(getState()),
  );
  private _unsub?: () => void;
  private _unsubLazyTabs?: () => void;
  @state() private _runId = '';
  private _runOpener?: { target: HTMLElement | null; scrollTop: number };
  /** Pinned panels fit between the summary strip, whose height follows its wrapping, and the end. */
  private readonly _viewSize = new ResizeObserver(() => {
    const strip = this.renderRoot.querySelector<HTMLElement>('.strip');
    if (!strip) return;
    const pinned = getComputedStyle(strip).position === 'sticky' ? strip.offsetHeight : 0;
    this.style.setProperty('--plan-sticky-top', `${pinned + 8}px`);
    this.style.setProperty('--plan-view-height', `${this.clientHeight}px`);
  });
  private readonly _split = new PlanSplitController(this, () => this._closeRun());
  private readonly _onHashChange = () => this._syncTabFromHash();

  static styles = [
    executionPlanStyles,
    executionPlanGuideStyles,
    workInventoryTableStyles,
    planRunPanelStyles,
  ];

  connectedCallback(): void {
    super.connectedCallback();
    this._observeView();
    this._activeTab = this.initialTab;
    this._syncTabFromHash();
    this._fleetQuery.setQuery(fleetQuery);
    this._queueQuery.setQuery(queueQuery);
    this._runsQuery.setQuery(runHistoryQuery);
    this._graphsQuery.setQuery(workGraphsQuery);
    this._syncState(getState());
    this._unsub = subscribe((state) => this._syncState(state));
    const lazyViews = [executionPlanLazyTabs, planRunLazyView];
    const unsubscribes = lazyViews.map((views) => views.subscribe(() => this.requestUpdate()));
    this._unsubLazyTabs = () => unsubscribes.forEach((unsubscribe) => unsubscribe());
    void executionPlanLazyTabs.load(this._activeTab);
    window.addEventListener('hashchange', this._onHashChange);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._viewSize.disconnect();
    this._unsub?.();
    this._unsub = undefined;
    this._unsubLazyTabs?.();
    this._unsubLazyTabs = undefined;
    window.removeEventListener('hashchange', this._onHashChange);
  }

  firstUpdated(): void {
    this._observeView();
  }

  private _observeView(): void {
    const strip = this.renderRoot.querySelector('.strip');
    if (!strip) return;
    this._viewSize.observe(strip);
    this._viewSize.observe(this);
  }

  updated(changed: Map<string, unknown>): void {
    if (changed.has('initialTab') && isExecutionPlanTab(this.initialTab)) {
      this._syncTabFromHash();
    }
  }

  /** Returns whether a run was open to close. */
  private _closeRun(): boolean {
    if (!this._runId) return false;
    navigateHash(planWithoutRunHash(), 'replace-route');
    return true;
  }

  /** Follows the address, and puts the reader back where the run was opened from. */
  private _syncRunFromHash(): void {
    const runId = planRunFromHash();
    if (runId === this._runId) return;
    const opener = runId ? undefined : this._runOpener;
    if (runId) this._runOpener = { target: deepActiveElement(), scrollTop: this.scrollTop };
    this._runId = runId;
    const { narrow } = this._split;
    void this.updateComplete.then(() => {
      if (opener) {
        opener.target?.focus({ preventScroll: true });
        if (narrow) this.scrollTop = opener.scrollTop;
      } else if (runId && narrow) {
        this.renderRoot.querySelector('.plan-run-actions')?.scrollIntoView({ block: 'start' });
      }
    });
  }

  private _syncTabFromHash(): void {
    this._syncRunFromHash();
    const { route, params } = parseHashRoute();
    if (route === 'plan') {
      this._activeTab = resolvePlanTabFromParams(params, this.initialTab);
      this._localGraphProject = params.get(WORK_GRAPH_PROJECT_PARAM)?.trim() ?? '';
      this._focusedGraphId = params.get(WORK_GRAPH_GRAPH_PARAM)?.trim() ?? '';
    }
  }

  private _syncState(state: AppState): void {
    this._slots = this._fleetQuery.state.data?.fleet.slots ?? state.fleet?.slots ?? [];
    this._queueItems = this._queueQuery.state.data?.items ?? state.queueItems ?? [];
    this._capGroups = this._queueQuery.state.data?.evalCapGroups ?? [];
    const queryRuns = this._runsQuery.state.data?.runs;
    this._runs = queryRuns && queryRuns.length > 0 ? queryRuns : state.runs;
    this._graphs = this._graphsQuery.state.data?.graphs ?? [];
    this._globalFilters = state.globalFilters;
  }

  private _selectTab(tab: ExecutionPlanTab): void {
    this._activeTab = tab;
    void executionPlanLazyTabs.load(tab);
    const { route, params } = parseHashRoute();
    const next = new URLSearchParams();
    for (const key of ['projects', 'machines', PLAN_GUIDE_FIELD.key]) {
      const val = params.get(key);
      if (val) next.set(key, val);
    }
    if (tab !== DEFAULT_EXECUTION_PLAN_TAB) {
      next.set('tab', tab);
    }
    navigateHash(buildHash('plan', next), route === 'plan' ? 'replace-route' : 'push');
  }

  private _togglePrompt(): void {
    this._promptOpen = !this._promptOpen;
    if (!this._promptOpen) return;
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector('plan-prompt-bar')?.focusInput(),
    );
  }

  private async _openCreatedPlan(graphId: string): Promise<void> {
    // The board opens only plans it has read, so wait for the list that has the new draft.
    await this._graphsQuery.retry();
    this._promptOpen = false;
    const { params: current } = parseHashRoute();
    const next = new URLSearchParams({ graph: graphId });
    for (const key of ['projects', 'machines', PLAN_GUIDE_FIELD.key]) {
      const value = current.get(key);
      if (value) next.set(key, value);
    }
    navigateHash(buildHash('plan', next));
  }

  private _promptProjects(): string[] {
    const scope = this._globalFilters.projects;
    const known = [
      ...this._slots.map((slot) => slot.project),
      ...this._graphs.map((entry) => entry.graph.project),
    ].filter((project) => project && (!scope.length || scope.includes(project)));
    return [...new Set(known)].sort();
  }

  private async _cancelQueueItem(item: QueueItem): Promise<void> {
    this._busyKey = `queue:${item.id}`;
    this._actionError = '';
    this._actionMessage = '';
    try {
      this._queueQuery.requireReady();
      await gateway.request(Methods.DISPATCH_QUEUE_REMOVE, { itemId: item.id });
      this._actionMessage = `Removed ${item.label || item.ticketOrPr} from queue.`;
    } catch (err) {
      this._actionError = err instanceof Error ? err.message : String(err);
    } finally {
      this._busyKey = '';
    }
  }

  private async _setGroupPaused(group: EvalSuiteCapSummary, paused: boolean): Promise<void> {
    this._busyKey = `cap:${group.capGroupId}`;
    this._actionError = '';
    this._actionMessage = '';
    try {
      this._queueQuery.requireReady();
      await gateway.request<EvalSuiteCapUpdateResult>(Methods.EVAL_SUITE_CAP_UPDATE, {
        capGroupId: group.capGroupId,
        paused,
      });
    } catch (err) {
      this._actionError = err instanceof Error ? err.message : String(err);
    } finally {
      this._busyKey = '';
    }
  }

  private async _restoreParkedRun(run: {
    runId: string;
    machine: string | null;
    title: string;
    generation: number | null;
  }): Promise<void> {
    if (!run.machine) {
      openPlanRun(run.runId);
      return;
    }
    this._busyKey = `restore:${run.runId}`;
    this._actionError = '';
    this._actionMessage = '';
    try {
      const preview = await gateway.request<MachinePauseRestoreResult>(
        Methods.MACHINE_PAUSE_RESTORE,
        {
          machine: run.machine,
          selector: { kind: 'include', runIds: [run.runId] },
        },
      );
      const generation =
        preview.runs.find((entry) => entry.runId === run.runId)?.generation ?? run.generation ?? 1;
      const result = await gateway.request<MachinePauseRestoreResult>(
        Methods.MACHINE_PAUSE_RESTORE,
        {
          machine: run.machine,
          selector: { kind: 'include', runIds: [run.runId] },
          execute: true,
          previewId: preview.previewId,
          reviewedTargets: [{ runId: run.runId, generation }],
        },
      );
      if (result.restoreQueued) {
        this._actionMessage = `Queued deferred restore for ${run.title}.`;
      } else if (result.ok) {
        this._actionMessage = `Restore started for ${run.title}.`;
      } else {
        this._actionError = `Restore ${result.outcome} for ${run.title}.`;
      }
    } catch (err) {
      this._actionError = err instanceof Error ? err.message : String(err);
    } finally {
      this._busyKey = '';
    }
  }

  private _renderMultiplexerStrip(
    summary: SlotMultiplexerSummary,
    activePlansCount: number,
    totalPlansCount: number,
    afkGraph: WorkGraphProjection | undefined,
    guideOpen: boolean,
    overviewEmpty: boolean,
  ) {
    return html`
      <section class="strip" data-testid="plan-slot-multiplexer-strip">
        <div class="strip-top">
          <div class="strip-metrics">
            <div class="metric-block" data-testid="plan-active-plans-metric">
              <span class="metric-label">Active Plans</span>
              <span class="metric-val ok">${activePlansCount}</span>
              ${totalPlansCount > activePlansCount
                ? html`<span class="slot-pill-meta">/ ${totalPlansCount} total</span>`
                : nothing}
              ${summary.offSlotReviewsCount > 0
                ? html`<span class="slot-pill-meta"
                    >+${summary.offSlotReviewsCount} off-slot review</span
                  >`
                : nothing}
            </div>
            <div class="metric-block" data-testid="plan-next-up-metric">
              <span class="metric-label">Next Up</span>
              <span class="metric-val ${summary.restorePending.length > 0 ? 'warn' : 'accent'}"
                >${summary.restorePending.length} restore</span
              >
              <span class="slot-pill-meta">·</span>
              <span class="metric-val">${summary.queuedDispatches.length} queued</span>
            </div>
            <div class="metric-block" data-testid="plan-parked-metric">
              <span class="metric-label">Parked (0 slots)</span>
              <span class="metric-val">${summary.parkedRuns.total}</span>
              <span class="slot-pill-meta">
                (${summary.parkedRuns.detachedCiWatch.length} monitored ·
                ${summary.parkedRuns.needsDecision.length} decision ·
                ${summary.parkedRuns.paused.length} paused)
              </span>
            </div>
            ${summary.constrainedMachine
              ? html`<span
                  class="constrained-badge"
                  title="Projects with <= 2 active slots automatically default to free-slot multiplexing"
                  >Auto free-slot</span
                >`
              : nothing}
          </div>

          <div class="strip-actions">
            <button
              type="button"
              class="guide-toggle"
              data-testid="plan-guide-toggle"
              aria-expanded=${guideOpen ? 'true' : 'false'}
              @click=${() => this._viewState.set(PLAN_GUIDE_FIELD, guideOpen ? 'closed' : 'open')}
            >
              ${planGuideToggleLabel(guideOpen)}
            </button>
            ${overviewEmpty
              ? nothing
              : html`<button
                  type="button"
                  class="guide-toggle"
                  data-testid="plan-prompt-toggle"
                  aria-expanded=${this._promptOpen ? 'true' : 'false'}
                  @click=${this._togglePrompt}
                >
                  New plan
                </button>`}
            <a
              class="afk-toggle"
              data-testid="plan-afk-mode-status"
              data-active=${afkGraph ? 'true' : 'false'}
              href=${afkGoalBarHash(afkGraph?.graph.id ?? this._focusedGraphId)}
              title="AFK follows the goal of a plan. Configure, start or pause it from the plan's goal bar."
            >
              <span>AFK goal: ${afkGraph ? 'ON' : 'OFF'}</span>
            </a>
          </div>
        </div>

        ${afkGraph
          ? html`<div class="afk-hint" data-testid="plan-afk-mode-hint">
              ${afkGraph.graph.title}: auto-park ${AFK_MODE_DEFAULTS.waitPolicy} · onFailure:
              ${afkGraph.graph.executionPolicy?.onFailure ?? AFK_MODE_DEFAULTS.onFailure} · off-slot
              reviews
            </div>`
          : html`<div class="afk-hint" data-testid="plan-afk-mode-hint-off">
              No active AFK goal. Set limits and start one from a plan's goal bar.
            </div>`}
      </section>
    `;
  }

  private _renderAfkDigest(digest: AfkDigest) {
    if (!digest.hasActivity || this._digestDismissed) return nothing;
    return html`
      <section class="digest-card" data-testid="plan-afk-digest">
        <div class="digest-head">
          <span class="digest-title"
            >AFK Digest (last ${digest.windowHours}h · ${digest.totalRunsCount} runs)</span
          >
          <div class="lane-actions">
            <button
              type="button"
              class="action-btn"
              data-testid="plan-afk-digest-toggle"
              @click=${() => {
                this._digestCollapsed = !this._digestCollapsed;
              }}
            >
              ${this._digestCollapsed ? 'Expand' : 'Collapse'}
            </button>
            <button
              type="button"
              class="action-btn"
              data-testid="plan-afk-digest-dismiss"
              @click=${() => {
                this._digestDismissed = true;
              }}
            >
              Dismiss
            </button>
          </div>
        </div>

        ${this._digestCollapsed
          ? nothing
          : html`
              <div class="digest-stats">
                <span class="digest-stat"
                  >PRs opened: <strong>${digest.prsOpenedCount}</strong></span
                >
                <span class="digest-stat"
                  >Reviews done: <strong>${digest.reviewsCompletedCount}</strong></span
                >
                <span class="digest-stat ok"
                  >Completed: <strong>${digest.completedCount}</strong></span
                >
                <span class="digest-stat ${digest.failedCount > 0 ? 'fail' : ''}"
                  >Failed: <strong>${digest.failedCount}</strong></span
                >
                <span class="digest-stat"
                  >Spend: <strong>${formatSpendUsd(digest.totalRecordedSpendUsd)}</strong></span
                >
                <span class="digest-stat ${digest.pressureEventsCount === 0 ? 'ok' : 'fail'}"
                  >Health: <strong>${digest.cleanRunHealth}</strong></span
                >
              </div>
              ${digest.parkedAwaitingDecision.length > 0
                ? html`
                    <div class="digest-decisions">
                      ${digest.parkedAwaitingDecision.map(
                        (item) => html`
                          <div
                            class="digest-decision-row"
                            data-testid=${`plan-digest-decision-${item.runId}`}
                          >
                            <span>
                              <strong>${item.title}</strong>
                              <span class="lane-meta"> · ${item.project}</span>
                              ${item.restorePending
                                ? html`<span class="pill restore">Restore queued</span>`
                                : nothing}
                            </span>
                            <div class="lane-actions">
                              <button
                                type="button"
                                class="action-btn primary"
                                @click=${() => openPlanRun(item.runId)}
                              >
                                Open Decision
                              </button>
                              ${!item.restorePending && item.machine
                                ? html`
                                    <button
                                      type="button"
                                      class="action-btn"
                                      ?disabled=${this._busyKey === `restore:${item.runId}`}
                                      @click=${() => void this._restoreParkedRun(item)}
                                    >
                                      Queue Restore
                                    </button>
                                  `
                                : nothing}
                            </div>
                          </div>
                        `,
                      )}
                    </div>
                  `
                : nothing}
            `}
      </section>
    `;
  }

  private _renderQueueMultiplexer(
    summary: SlotMultiplexerSummary,
    capGroups: EvalSuiteCapSummary[],
  ) {
    const hasAny =
      capGroups.length > 0 ||
      summary.restorePending.length > 0 ||
      summary.queuedDispatches.length > 0 ||
      summary.parkedRuns.total > 0;
    if (!hasAny && !this._actionMessage && !this._actionError) {
      return html``;
    }
    return html`
      <section class="multiplexer-panel" data-testid="plan-queue-multiplexer">
        ${this._actionMessage ? html`<div class="notice-ok">${this._actionMessage}</div>` : nothing}
        ${this._actionError ? html`<div class="notice-err">${this._actionError}</div>` : nothing}
        ${summary.restorePending.length > 0
          ? html`
              <div class="lane-title restore">
                Restore Pending (${summary.restorePending.length} · schedules ahead of fresh
                dispatches)
              </div>
              <div class="lane-rows">
                ${summary.restorePending.map(
                  (item) => html`
                    <div class="lane-row restore" data-testid=${`plan-restore-item-${item.id}`}>
                      <div class="lane-main">
                        <span class="lane-name">${item.label || item.ticketOrPr}</span>
                        <span class="lane-meta"
                          >${item.project} · ${item.restoreRunId ?? item.ticketOrPr} · priority
                          ${item.priority}${item.waitingReason
                            ? ` · ${item.waitingReason}`
                            : ''}</span
                        >
                      </div>
                      <div class="lane-actions">
                        <span class="pill restore"
                          >${restoreTriggerLabel(item.restoreTrigger)}</span
                        >
                        ${item.restoreRunId
                          ? html`<button
                              type="button"
                              class="action-btn"
                              @click=${() => openPlanRun(item.restoreRunId!)}
                            >
                              Open
                            </button>`
                          : nothing}
                        <button
                          type="button"
                          class="action-btn"
                          ?disabled=${this._busyKey === `queue:${item.id}`}
                          @click=${() => void this._cancelQueueItem(item)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  `,
                )}
              </div>
            `
          : nothing}
        ${renderPlanCapGroups({
          groups: capGroups,
          busyKey: this._busyKey,
          ready: this._queueQuery.ready,
          setPaused: (group, paused) => void this._setGroupPaused(group, paused),
        })}
        ${summary.queuedDispatches.length > 0
          ? html`
              <div class="lane-title">Queued Dispatches (${summary.queuedDispatches.length})</div>
              <div class="lane-rows">
                ${summary.queuedDispatches.map(
                  (item) => html`
                    <div class="lane-row" data-testid=${`plan-queued-item-${item.id}`}>
                      <div class="lane-main">
                        <span class="lane-name">${item.label || item.ticketOrPr}</span>
                        <span class="lane-meta"
                          >${item.project} · ${item.flowType} · ${item.ticketOrPr} · priority
                          ${item.priority}${item.waitingReason
                            ? ` · ${item.waitingReason}`
                            : ''}</span
                        >
                      </div>
                      <div class="lane-actions">
                        <span class="pill">${item.status}</span>
                        ${item.workGraphId
                          ? html`<button
                              type="button"
                              class="action-btn"
                              @click=${() => this._selectTab('graph')}
                            >
                              Open board
                            </button>`
                          : nothing}
                        <button
                          type="button"
                          class="action-btn"
                          ?disabled=${this._busyKey === `queue:${item.id}`}
                          @click=${() => void this._cancelQueueItem(item)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  `,
                )}
              </div>
            `
          : nothing}
        ${summary.parkedRuns.total > 0
          ? html`
              <div class="lane-title">Parked Runs (0 Slots Held · ${summary.parkedRuns.total})</div>
              <div class="lane-rows">
                ${summary.parkedRuns.all.map((run) => this._renderParkedRunRow(run))}
              </div>
            `
          : nothing}
      </section>
    `;
  }

  private _renderParkedRunRow(run: ParkedRunSummary) {
    const pillClass =
      run.category === 'detachedCiWatch'
        ? 'ci'
        : run.category === 'needsDecision'
          ? 'decision'
          : '';
    return html`
      <div class="lane-row" data-testid=${`plan-parked-run-${run.runId}`}>
        <div class="lane-main">
          <span class="lane-name">${run.title}</span>
          <span class="lane-meta"
            >${run.project}${run.prNumber ? ` · PR #${run.prNumber}` : ''}${run.machine
              ? ` · ${run.machine}`
              : ''}</span
          >
        </div>
        <div class="lane-actions">
          <span class=${`pill ${pillClass}`}>${parkedCategoryLabel(run.category)}</span>
          ${run.restorePending ? html`<span class="pill restore">Restore queued</span>` : nothing}
          ${!run.restorePending && run.machine
            ? html`
                <button
                  type="button"
                  class="action-btn primary"
                  ?disabled=${this._busyKey === `restore:${run.runId}`}
                  @click=${() => void this._restoreParkedRun(run)}
                >
                  Restore
                </button>
              `
            : nothing}
          <button type="button" class="action-btn" @click=${() => openPlanRun(run.runId)}>
            Open
          </button>
        </div>
      </div>
    `;
  }

  render() {
    const filtered = filterMultiplexerInputs({
      slots: this._slots,
      runs: this._runs,
      queueItems: this._queueItems,
      globalFilters: this._globalFilters,
    });
    const summary = buildSlotMultiplexerSummary(filtered);
    const digest = buildAfkDigest({ runs: filtered.runs });
    const afkGraph = resolveActiveAfkGoalGraph(this._graphs, this._focusedGraphId);
    const effectiveLocalProject = resolveEffectiveWorkGraphProject(
      this._globalFilters.projects,
      this._localGraphProject,
    );
    const scopedGraphs = filterWorkGraphsByProjectScope(
      this._graphs,
      this._globalFilters.projects,
      effectiveLocalProject,
    );
    const plansLoaded = this._graphsQuery.state.data !== undefined;
    const activePlansCount = scopedGraphs.filter((entry) =>
      isLiveWorkGraphStatus(entry.graph.status),
    ).length;

    // Onboarding belongs to the Overview; an open board keeps the space for its steps.
    const onOverview = this._activeTab === 'graph' && !this._focusedGraphId;
    const overviewEmpty = onOverview && plansLoaded && activePlansCount === 0;
    const guideOpen = isPlanGuideOpen({
      choice: this._viewState.get(PLAN_GUIDE_FIELD),
      activePlans: activePlansCount,
      plansLoaded: plansLoaded && onOverview,
    });

    return html`
      <div class="plan-shell" data-testid="execution-plan-panel">
        ${this._renderMultiplexerStrip(
          summary,
          activePlansCount,
          scopedGraphs.length,
          afkGraph,
          guideOpen,
          overviewEmpty,
        )}
        ${renderExecutionPlanGuide({
          open: guideOpen,
          onClose: () => this._viewState.set(PLAN_GUIDE_FIELD, 'closed'),
        })}
        ${overviewEmpty || this._promptOpen
          ? html`<plan-prompt-bar
              .projects=${this._promptProjects()}
              .preferredProject=${effectiveLocalProject ?? ''}
              .ready=${this._graphsQuery.ready}
              @plan-created=${(event: CustomEvent<PlanCreatedDetail>) =>
                void this._openCreatedPlan(event.detail.graphId)}
            ></plan-prompt-bar>`
          : nothing}
        ${this._renderAfkDigest(digest)}
        <plan-lead-cards
          .graphs=${scopedGraphs}
          .focusedGraphId=${this._focusedGraphId}
        ></plan-lead-cards>

        <div class="tabs-bar">
          <div class="tabs" role="tablist" aria-label="Execution Plan Views">
            ${EXECUTION_PLAN_TABS.map(
              (tab) => html`
                <button
                  type="button"
                  role="tab"
                  class=${`tab-btn ${this._activeTab === tab.id ? 'active' : ''}`}
                  aria-selected=${this._activeTab === tab.id ? 'true' : 'false'}
                  data-testid=${`plan-tab-${tab.id}`}
                  @click=${() => this._selectTab(tab.id)}
                >
                  ${tab.label}
                </button>
              `,
            )}
          </div>
          ${this._digestDismissed && digest.hasActivity
            ? html`<button
                type="button"
                class="action-btn"
                @click=${() => {
                  this._digestDismissed = false;
                  this._digestCollapsed = false;
                }}
              >
                Show AFK Digest
              </button>`
            : nothing}
        </div>

        ${renderPlanRunSplit({
          content: renderExecutionPlanTabContent(
            this._activeTab,
            Boolean(afkGraph),
            this._renderQueueMultiplexer(
              summary,
              visibleCapGroups(
                this._capGroups,
                filtered.queueItems,
                this._globalFilters.projects.length > 0,
              ),
            ),
          ),
          runId: this._runId,
          narrow: this._split.narrow,
          onClose: () => this._closeRun(),
        })}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'execution-plan-panel': ExecutionPlanPanel;
  }
}
