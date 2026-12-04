import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  DispatchQueueListResult,
  FleetStatusResult,
  MachinePauseRestoreResult,
  OvernightDigest,
  ParkedRunSummary,
  QueueItem,
  RunListResult,
  RunListRow,
  SlotMultiplexerSummary,
  SlotStatus,
} from '@farmslot/protocol';
import {
  buildOvernightDigest,
  buildSlotMultiplexerSummary,
  Methods,
  OVERNIGHT_MODE_DEFAULTS,
} from '@farmslot/protocol';

import '../backlog/backlog-panel.js';
import '../roadmap/roadmap-panel.js';
import '../work-graph/work-graph-panel.js';

import { gateway } from '../../gateway-client.js';
import {
  type AppState,
  fleetQuery,
  getState,
  type GlobalFilters,
  queueQuery,
  runHistoryQuery,
  subscribe,
} from '../../state.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { navigateHash, parseHashRoute } from '../../utils/url-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  EXECUTION_PLAN_TABS,
  type ExecutionPlanTab,
  filterMultiplexerInputs,
  formatElapsedCompact,
  formatSpendUsd,
  isExecutionPlanTab,
  OVERNIGHT_MODE_STORAGE_KEY,
  parkedCategoryLabel,
  parseOvernightModePreference,
  restoreTriggerLabel,
  serializeOvernightModePreference,
} from './execution-plan-model.js';

function readStoredOvernightMode(): boolean {
  try {
    return parseOvernightModePreference(localStorage.getItem(OVERNIGHT_MODE_STORAGE_KEY));
  } catch {
    return false;
  }
}

function writeStoredOvernightMode(enabled: boolean): void {
  try {
    localStorage.setItem(OVERNIGHT_MODE_STORAGE_KEY, serializeOvernightModePreference(enabled));
  } catch {
    // Ignore storage unavailability in private browsing or test sandboxes.
  }
}

@customElement('execution-plan-panel')
export class ExecutionPlanPanel extends LitElement {
  @property({ type: String }) initialTab: ExecutionPlanTab = 'queue';

  @state() private _activeTab: ExecutionPlanTab = 'queue';
  @state() private _overnightMode = readStoredOvernightMode();
  @state() private _digestCollapsed = false;
  @state() private _digestDismissed = false;
  @state() private _slots: SlotStatus[] = [];
  @state() private _runs: RunListRow[] = [];
  @state() private _queueItems: QueueItem[] = [];
  @state() private _globalFilters: GlobalFilters = { projects: [], machines: [] };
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
  private _unsub?: () => void;
  private readonly _onHashChange = () => this._syncTabFromHash();

  static styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .plan-shell {
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
      padding: ${unsafeCSS(spacing.md)};
      max-width: 1480px;
      margin: 0 auto;
    }
    .strip {
      position: sticky;
      top: 0;
      z-index: 6;
      display: grid;
      gap: ${unsafeCSS(spacing.sm)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}28;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      padding: ${unsafeCSS(spacing.md)};
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    }
    .strip-top {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
    }
    .strip-metrics {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
    }
    .metric-block {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}24;
      background: ${unsafeCSS(colors.bgSurface)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .metric-label {
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.04em;
      font-size: 10px;
    }
    .metric-val {
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .metric-val.accent {
      color: ${unsafeCSS(colors.accent)};
    }
    .metric-val.warn {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .metric-val.ok {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .constrained-badge {
      padding: 2px 7px;
      border-radius: 999px;
      background: ${unsafeCSS(colors.accent)}1f;
      border: 1px solid ${unsafeCSS(colors.accent)}55;
      color: ${unsafeCSS(colors.accent)};
      font-size: 10px;
      font-weight: 700;
    }
    .overnight-toggle {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}38;
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 700;
      cursor: pointer;
    }
    .overnight-toggle[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
    }
    .overnight-hint {
      color: ${unsafeCSS(colors.accent)};
      font-size: 11px;
    }
    .slot-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .slot-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid ${unsafeCSS(colors.statusOk)}44;
      background: ${unsafeCSS(colors.statusOk)}14;
      color: ${unsafeCSS(colors.textPrimary)};
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .slot-pill:hover {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .slot-pill-meta {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .digest-card {
      border: 1px solid ${unsafeCSS(colors.accent)}3a;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      padding: ${unsafeCSS(spacing.md)};
      display: grid;
      gap: ${unsafeCSS(spacing.sm)};
    }
    .digest-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
      flex-wrap: wrap;
    }
    .digest-title {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .digest-stats {
      display: flex;
      flex-wrap: wrap;
      gap: ${unsafeCSS(spacing.sm)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .digest-stat strong {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .digest-stat.ok strong {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .digest-stat.fail strong {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .digest-decisions {
      display: grid;
      gap: 6px;
      margin-top: 4px;
    }
    .digest-decision-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 6px 8px;
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.statusWarn)}3a;
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .tabs-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
      border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}24;
      padding-bottom: 6px;
      flex-wrap: wrap;
    }
    .tabs {
      display: inline-flex;
      gap: 6px;
    }
    .tab-btn {
      padding: 6px 14px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid transparent;
      background: transparent;
      color: ${unsafeCSS(colors.textMuted)};
      font: inherit;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 700;
      cursor: pointer;
    }
    .tab-btn:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgSurface)};
    }
    .tab-btn.active {
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}66;
      background: ${unsafeCSS(colors.accent)}18;
    }
    .queue-section {
      display: grid;
      gap: ${unsafeCSS(spacing.md)};
    }
    .multiplexer-panel {
      display: grid;
      gap: ${unsafeCSS(spacing.sm)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}24;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      padding: ${unsafeCSS(spacing.md)};
    }
    .lane-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: ${unsafeCSS(colors.textMuted)};
      margin: 4px 0 2px;
    }
    .lane-title.restore {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .lane-rows {
      display: grid;
      gap: 6px;
    }
    .lane-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: ${unsafeCSS(spacing.sm)};
      flex-wrap: wrap;
      padding: 8px 10px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid ${unsafeCSS(colors.textMuted)}22;
      background: ${unsafeCSS(colors.bgSurface)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .lane-row.restore {
      border-color: ${unsafeCSS(colors.statusWarn)}55;
    }
    .lane-main {
      display: grid;
      gap: 2px;
      min-width: 0;
      flex: 1 1 220px;
    }
    .lane-name {
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 700;
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .lane-meta {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 11px;
    }
    .lane-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .pill {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      border: 1px solid ${unsafeCSS(colors.textMuted)}44;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .pill.restore {
      color: ${unsafeCSS(colors.statusWarn)};
      border-color: ${unsafeCSS(colors.statusWarn)}66;
      background: ${unsafeCSS(colors.statusWarn)}18;
    }
    .pill.ci {
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}66;
      background: ${unsafeCSS(colors.accent)}18;
    }
    .pill.decision {
      color: ${unsafeCSS(colors.statusWarn)};
      border-color: ${unsafeCSS(colors.statusWarn)}66;
      background: ${unsafeCSS(colors.statusWarn)}14;
    }
    button.action-btn {
      border: 1px solid ${unsafeCSS(colors.textMuted)}44;
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      padding: 4px 9px;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    button.action-btn:hover {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.accent)};
    }
    button.action-btn.primary {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}20;
      color: ${unsafeCSS(colors.accent)};
    }
    button.action-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .notice-ok {
      color: ${unsafeCSS(colors.statusOk)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .notice-err {
      color: ${unsafeCSS(colors.statusFail)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
    .empty-note {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this._activeTab = this.initialTab;
    this._syncTabFromHash();
    this._fleetQuery.setQuery(fleetQuery);
    this._queueQuery.setQuery(queueQuery);
    this._runsQuery.setQuery(runHistoryQuery);
    this._syncState(getState());
    this._unsub = subscribe((state) => this._syncState(state));
    window.addEventListener('hashchange', this._onHashChange);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsub?.();
    this._unsub = undefined;
    window.removeEventListener('hashchange', this._onHashChange);
  }

  updated(changed: Map<string, unknown>): void {
    if (changed.has('initialTab') && isExecutionPlanTab(this.initialTab)) {
      this._syncTabFromHash();
    }
  }

  private _syncTabFromHash(): void {
    const { route, params } = parseHashRoute();
    if (route === 'work-graphs') {
      this._activeTab = 'graph';
      return;
    }
    if (route === 'roadmap') {
      this._activeTab = 'ideas';
      return;
    }
    if (route === 'backlog') {
      this._activeTab = 'queue';
      return;
    }
    if (route === 'plan') {
      const requested = params.get('tab');
      this._activeTab = isExecutionPlanTab(requested) ? requested : this.initialTab;
    }
  }

  private _syncState(state: AppState): void {
    this._slots = this._fleetQuery.state.data?.fleet.slots ?? state.fleet?.slots ?? [];
    this._queueItems = this._queueQuery.state.data?.items ?? state.queueItems ?? [];
    const queryRuns = this._runsQuery.state.data?.runs;
    this._runs = queryRuns && queryRuns.length > 0 ? queryRuns : state.runs;
    this._globalFilters = state.globalFilters;
  }

  private _selectTab(tab: ExecutionPlanTab): void {
    this._activeTab = tab;
    const { route } = parseHashRoute();
    if (route === 'plan') {
      navigateHash(tab === 'queue' ? '#plan' : `#plan?tab=${tab}`, 'replace');
    } else if (tab === 'graph') {
      navigateHash('#plan?tab=graph');
    } else if (tab === 'ideas') {
      navigateHash('#plan?tab=ideas');
    } else {
      navigateHash('#plan');
    }
  }

  private _toggleOvernightMode(): void {
    this._overnightMode = !this._overnightMode;
    writeStoredOvernightMode(this._overnightMode);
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

  private async _restoreParkedRun(run: {
    runId: string;
    machine: string | null;
    title: string;
    generation: number | null;
  }): Promise<void> {
    if (!run.machine) {
      navigateHash(`#run/${run.runId}`);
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

  private _renderMultiplexerStrip(summary: SlotMultiplexerSummary) {
    return html`
      <section class="strip" data-testid="plan-slot-multiplexer-strip">
        <div class="strip-top">
          <div class="strip-metrics">
            <div class="metric-block" data-testid="plan-active-slots-metric">
              <span class="metric-label">Active Slots</span>
              <span class="metric-val ok"
                >${summary.activeSlots.count}/${summary.totalEnabledSlots}</span
              >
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
                (${summary.parkedRuns.detachedCiWatch.length} CI ·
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

          <button
            type="button"
            class="overnight-toggle"
            data-testid="plan-overnight-mode-toggle"
            aria-pressed=${this._overnightMode ? 'true' : 'false'}
            @click=${this._toggleOvernightMode}
          >
            <span>Overnight Mode: ${this._overnightMode ? 'ON' : 'OFF'}</span>
          </button>
        </div>

        ${this._overnightMode
          ? html`<div class="overnight-hint" data-testid="plan-overnight-mode-hint">
              Auto-park ${OVERNIGHT_MODE_DEFAULTS.waitPolicy} · onFailure:
              ${OVERNIGHT_MODE_DEFAULTS.onFailure} · off-slot reviews
            </div>`
          : nothing}
        ${summary.activeSlots.items.length > 0
          ? html`
              <div class="slot-pills">
                ${summary.activeSlots.items.map(
                  (slot) => html`
                    <button
                      type="button"
                      class="slot-pill"
                      data-testid=${`plan-active-slot-${slot.slotId}`}
                      @click=${() => navigateHash(`#slot/${encodeURIComponent(slot.slotId)}`)}
                    >
                      <span>${slot.slotId}</span>
                      <span class="slot-pill-meta"
                        >${slot.project} ·
                        ${slot.title}${slot.elapsedMs !== null
                          ? ` · ${formatElapsedCompact(slot.elapsedMs)}`
                          : ''}</span
                      >
                    </button>
                  `,
                )}
              </div>
            `
          : nothing}
      </section>
    `;
  }

  private _renderMorningDigest(digest: OvernightDigest) {
    if (!digest.hasActivity || this._digestDismissed) return nothing;
    return html`
      <section class="digest-card" data-testid="plan-morning-digest">
        <div class="digest-head">
          <span class="digest-title"
            >Overnight Digest (last ${digest.windowHours}h · ${digest.totalRunsCount} runs)</span
          >
          <div class="lane-actions">
            <button
              type="button"
              class="action-btn"
              data-testid="plan-morning-digest-toggle"
              @click=${() => {
                this._digestCollapsed = !this._digestCollapsed;
              }}
            >
              ${this._digestCollapsed ? 'Expand' : 'Collapse'}
            </button>
            <button
              type="button"
              class="action-btn"
              data-testid="plan-morning-digest-dismiss"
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
                                @click=${() =>
                                  navigateHash(`#run/${encodeURIComponent(item.runId)}`)}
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

  private _renderQueueMultiplexer(summary: SlotMultiplexerSummary) {
    const hasAny =
      summary.restorePending.length > 0 ||
      summary.queuedDispatches.length > 0 ||
      summary.parkedRuns.total > 0;
    return html`
      <section class="multiplexer-panel" data-testid="plan-queue-multiplexer">
        ${this._actionMessage ? html`<div class="notice-ok">${this._actionMessage}</div>` : nothing}
        ${this._actionError ? html`<div class="notice-err">${this._actionError}</div>` : nothing}
        ${!hasAny
          ? html`<div class="empty-note">
              No restores pending, queued dispatches, or 0-slot parked runs right now.
            </div>`
          : nothing}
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
                              @click=${() =>
                                navigateHash(`#run/${encodeURIComponent(item.restoreRunId!)}`)}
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
                              View Graph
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
              <div class="lane-title">Parked Runs — 0 Slots Held (${summary.parkedRuns.total})</div>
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
          <button
            type="button"
            class="action-btn"
            @click=${() => navigateHash(`#run/${encodeURIComponent(run.runId)}`)}
          >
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
    const digest = buildOvernightDigest({ runs: filtered.runs });

    return html`
      <div class="plan-shell" data-testid="execution-plan-panel">
        ${this._renderMultiplexerStrip(summary)} ${this._renderMorningDigest(digest)}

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
                Show Overnight Digest
              </button>`
            : nothing}
        </div>

        ${this._activeTab === 'queue'
          ? html`
              <div class="queue-section">
                ${this._renderQueueMultiplexer(summary)}
                <backlog-panel
                  .defaultWaitPolicy=${this._overnightMode
                    ? OVERNIGHT_MODE_DEFAULTS.waitPolicy
                    : ''}
                ></backlog-panel>
              </div>
            `
          : this._activeTab === 'graph'
            ? html`<work-graph-panel></work-graph-panel>`
            : html`<roadmap-panel></roadmap-panel>`}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'execution-plan-panel': ExecutionPlanPanel;
  }
}
