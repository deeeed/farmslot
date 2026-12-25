import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type { SlotHealth } from '@farmslot/protocol';
import {
  canActivateRunOnSlot,
  Methods,
  type RunListResult,
  type RunListRow,
  sourceObservationAge,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/prepare-progress-panel.js';
import '../shared/slot-prepare-options.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { tintedPill } from '../../styles/control-styles.js';
import { spacing } from '../../styles/theme-tokens.js';
import { formatCreatedAt, routeForRun, runStatusColor } from '../runs/run-utils.js';
import type { PrepareProgressState } from '../shared/prepare-progress-model.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';
import { renderRunTitle } from '../shared/run-title.js';
import {
  navigateToPreparedSlot,
  runSlotPrepareForRun,
  shouldBindOnlyForLoadRun,
} from '../shared/slot-prepare-client.js';
import type { SlotPrepareOptionsChangeDetail } from '../shared/slot-prepare-options.js';
import {
  DEFAULT_SLOT_PREPARE_OPTIONS,
  type SlotPrepareOptionsState,
} from '../shared/slot-prepare-options-model.js';
import { activeSlotPrepare, subscribeSlotPrepareTracker } from '../shared/slot-prepare-tracker.js';

import { RunListToolbar } from './run-list-toolbar.js';
import { slotModalStyles } from './slot-modal-styles.js';

const DEFAULT_LIMIT = 200;

@customElement('slot-load-run-modal')
export class SlotLoadRunModal extends LitElement {
  @property({ attribute: 'slot-id' }) slotId = '';
  /** Slot's project — the loader only lists runs from this project, because a
   * slot can only check out branches for its own repo (a mobile slot can't run
   * an extension branch). */
  @property() project = '';
  /** Slot's current checked-out branch — enables bind-only when it matches the run. */
  @property({ attribute: 'slot-branch' }) slotBranch = '';
  @property({ attribute: false }) slotHealth: SlotHealth | null = null;
  @property({ type: Boolean }) open = false;
  @property({ type: Boolean }) disabled = false;
  /** Dev harness escape hatch: when provided, no gateway call is made. */
  @property({ attribute: false }) runsOverride?: RunListRow[];

  private readonly runsQuery = new ResourceQueryController<RunListResult>(this, () =>
    this._onReadChange(),
  );
  private readonly _toolbar = new RunListToolbar(this);
  @state() private _pendingConfirm = '';
  /** In-flight + error state for a "Load onto slot" action, shown inline (no
   * browser alert) so a failed load is explained right in the modal. */
  @state() private _actionBusy = false;
  @state() private _actionError = '';
  @state() private _profileLabel = '';
  @state() private _prepareProfile = DEFAULT_SLOT_PREPARE_OPTIONS.prepareProfile;
  @state() private _strictProfile = DEFAULT_SLOT_PREPARE_OPTIONS.strictProfile;
  @state() private _forcePrepare = DEFAULT_SLOT_PREPARE_OPTIONS.forcePrepare;
  @state() private _confirmRunBranch = '';
  @state() private _prepareState: PrepareProgressState | null = null;
  private _ownerKey?: string;
  private _actionRequest?: symbol;
  private _confirmScope?: string;
  private _savedAgeClock?: number;
  private _confirmTimer: ReturnType<typeof setTimeout> | undefined;
  private _unsubPrepare?: () => void;

  private get _runs(): RunListRow[] {
    return this.runsOverride ?? this.runsQuery.state.data?.runs ?? [];
  }
  private get _totalCount(): number {
    return this.runsOverride?.length ?? this.runsQuery.state.data?.totalCount ?? 0;
  }
  private get _loading(): boolean {
    return (
      !this.runsOverride && !this.runsQuery.state.data && this.runsQuery.state.status === 'loading'
    );
  }
  private get _error(): string {
    return this.runsOverride ? '' : (this.runsQuery.state.error?.message ?? '');
  }
  private get _scope(): string {
    return JSON.stringify([getResourceWorkspaceKey(), this.slotId, this.project, this.open]);
  }
  private get _commandsReady(): boolean {
    // Fixtures describe the controls. Mutation handlers still require a canonical read.
    return !this.disabled && Boolean(this.runsOverride || this.runsQuery.actable);
  }

  private _clearConfirmation(): void {
    this._pendingConfirm = '';
    this._confirmRunBranch = '';
    this._confirmScope = undefined;
    if (this._confirmTimer) clearTimeout(this._confirmTimer);
    this._confirmTimer = undefined;
  }

  private _onReadChange(): void {
    const key = getResourceWorkspaceKey();
    if (key !== this._ownerKey) {
      this._ownerKey = key;
      this._actionRequest = undefined;
      this._actionBusy = false;
      this._actionError = '';
      this._prepareState = null;
    }
    if (!this.runsQuery.actable) this._clearConfirmation();
    const saved = this.open && this.runsQuery.state.status !== 'ready' && this.runsQuery.state.data;
    if (saved && !this._savedAgeClock)
      this._savedAgeClock = window.setInterval(() => this.requestUpdate(), 1000);
    else if (!saved && this._savedAgeClock) {
      window.clearInterval(this._savedAgeClock);
      this._savedAgeClock = undefined;
    }
  }

  /** The run as the current list has it, while the dialog still shows the `scope` it was opened in. */
  private async _currentRun(expected: RunListRow, scope: string): Promise<RunListRow> {
    const changed = () => !this.isConnected || !this.open || this.disabled || this._scope !== scope;
    if (changed()) throw new Error('The load dialog changed. Open it again before acting.');
    // Run writes reread the list at most every 30 s; a load reads it first.
    const { runs } = await this.runsQuery.requireCurrent();
    if (changed()) throw new Error('The load dialog changed. Open it again before acting.');
    const run = runs.find(({ id }) => id === expected.id);
    if (
      !run ||
      (this.project && run.project !== this.project) ||
      run.branch !== expected.branch ||
      run.project !== expected.project ||
      this._loadReason(run)
    )
      throw new Error('The selected run changed. Review the current list before loading it.');
    return run;
  }

  static override styles = [
    slotModalStyles,
    css`
      .slrm-row {
        grid-template-columns: 84px 108px minmax(0, 1fr) auto;
      }
      .slrm-options,
      .slrm-progress {
        margin-bottom: ${unsafeCSS(spacing.md)};
      }
      @media (max-width: 860px) {
        .slrm-row {
          grid-template-columns: auto minmax(0, 1fr);
        }
      }
    `,
  ];

  override connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKeydown);
    this._unsubPrepare = subscribeSlotPrepareTracker(() => {
      this._prepareState = this.slotId ? activeSlotPrepare(this.slotId) : null;
    });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKeydown);
    if (this._confirmTimer) clearTimeout(this._confirmTimer);
    this._unsubPrepare?.();
    this._unsubPrepare = undefined;
    this._actionRequest = undefined;
    window.clearInterval(this._savedAgeClock);
    this._savedAgeClock = undefined;
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has('disabled') && this.disabled) this._clearConfirmation();
    if (['open', 'slotId', 'project', 'runsOverride'].some((key) => changed.has(key))) {
      this._actionRequest = undefined;
      this._actionBusy = false;
      this._load();
    }
  }

  private _onKeydown = (event: KeyboardEvent) => {
    if (this.open && event.key === 'Escape') this._close();
  };

  private _close() {
    this._clearConfirmation();
    this._actionRequest = undefined;
    this._actionBusy = false;
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private _bindOnlyHint(run: RunListRow): string {
    if (!shouldBindOnlyForLoadRun(run.branch, this.slotBranch, this._forcePrepare)) return '';
    return `Slot is already on ${run.branch} — load will bind only (no checkout). Health/deps checks are skipped; run ensure-js-runtime prepare if recipe replay fails.`;
  }

  private _onPrepareOptionsChange(event: CustomEvent<SlotPrepareOptionsChangeDetail>) {
    this._profileLabel = event.detail.profileLabel;
    this._prepareProfile = event.detail.prepareProfile;
    this._strictProfile = event.detail.strictProfile;
    this._forcePrepare = event.detail.forcePrepare;
  }

  private _prepareOptions(): SlotPrepareOptionsState {
    return {
      prepareProfile: this._prepareProfile,
      strictProfile: this._strictProfile,
      forcePrepare: this._forcePrepare,
    };
  }

  /** `options` are the ones on screen at the click; they stay editable while the runs are reread. */
  private async _executeLoad(expected: RunListRow, options: SlotPrepareOptionsState) {
    if (this._actionRequest) return;
    const request = Symbol('load-run');
    const scope = this._scope;
    const connection = gateway.resourceConnectionId;
    const slotId = this.slotId;
    const owns = () => this.isConnected && this._scope === scope && this._actionRequest === request;
    const current = () =>
      owns() &&
      !this.disabled &&
      connection === gateway.resourceConnectionId &&
      gateway.connectionState === 'connected';
    this._actionRequest = request;
    this._actionError = '';
    this._actionBusy = true;
    try {
      const run = await this._currentRun(expected, scope);
      if (!current()) return;
      await runSlotPrepareForRun({
        slotId,
        runId: run.id,
        branch: run.branch!,
        flowType: run.flowType,
        domain: run.domain,
        slotBranch: this.slotBranch,
        prepareProfile: options.prepareProfile,
        strictProfile: options.strictProfile,
        forcePrepare: options.forcePrepare,
        rebind: true,
      });
      if (!current()) return;
      navigateToPreparedSlot(slotId, run.id);
      this._close();
    } catch (err) {
      if (current()) this._actionError = err instanceof Error ? err.message : String(err);
    } finally {
      if (owns()) {
        this._actionRequest = undefined;
        this._actionBusy = false;
        this._clearConfirmation();
      }
    }
  }

  private _load() {
    // A new slot/project or reopening starts a fresh user selection. The cache
    // retains each query and owns all reads, including reconnect and invalidation.
    this._toolbar.reset();
    this._clearConfirmation();
    this._actionError = '';
    this.runsQuery.setQuery(
      this.open && !this.runsOverride
        ? resourceQuery<RunListResult>(Methods.RUN_LIST, {
            limit: DEFAULT_LIMIT,
            ...(this.project ? { project: this.project } : {}),
          })
        : undefined,
    );
  }

  private _statuses(): string[] {
    return [...new Set(this._runs.map((run) => run.status))].sort((a, b) => a.localeCompare(b));
  }

  private _filtered(): RunListRow[] {
    // The fetch is already project-scoped; this guards the override path and any stale data too.
    return this._runs.filter(
      (run) =>
        (!this.project || run.project === this.project) && this._toolbar.matches(run, run.id),
    );
  }

  private _short(id: string): string {
    return id.slice(0, 8);
  }

  private _loadReason(run: RunListRow): string {
    if (!run.branch) return 'no-branch';
    if (!canActivateRunOnSlot(run.status)) return 'mid-pipeline';
    return '';
  }

  private async _onLoadClick(run: RunListRow) {
    if (this._loadReason(run) || this._actionBusy || this._actionRequest) return;
    const scope = this._scope;
    const options = this._prepareOptions();
    try {
      await this._currentRun(run, scope);
      if (this._pendingConfirm === run.id && this._confirmScope === scope) {
        if (this._confirmTimer) clearTimeout(this._confirmTimer);
        await this._executeLoad(run, options);
        return;
      }
      this._clearConfirmation();
      this._pendingConfirm = run.id;
      this._confirmRunBranch = run.branch ?? '';
      this._confirmScope = scope;
      this._confirmTimer = setTimeout(() => this._clearConfirmation(), 3000);
    } catch (error) {
      this._actionError = error instanceof Error ? error.message : String(error);
    }
  }

  private _renderRow(run: RunListRow) {
    const reason = this._loadReason(run);
    const loadable = !reason;
    const confirming = this._pendingConfirm === run.id;
    const disabledTitle =
      reason === 'no-branch'
        ? 'Run has no branch to check out'
        : reason === 'mid-pipeline'
          ? 'Run is mid-pipeline; only terminal or blocked runs can be loaded'
          : '';
    return html`
      <div class="sm-row sm-row-main slrm-row" data-run-id=${run.id}>
        <span class="sm-id">${this._short(run.id)}</span>
        <span class="sm-status" style=${tintedPill(runStatusColor(run.status))}>${run.status}</span>
        <span class="sm-run-info">
          ${renderRunTitle(run, 'sm-run-title')}
          <span class="sm-run-meta">
            <span>${run.flowType}</span>
            <span class="sm-meta-strong">${run.ticketOrPr}</span>
            <span>${run.project}</span>
            <span>${run.branch ?? 'no branch'}</span>
            <span>${run.metrics.runner ?? '-'} / ${run.metrics.model ?? '-'}</span>
            <span>updated ${formatCreatedAt(run.updatedAt)}</span>
          </span>
        </span>
        <span class="sm-actions">
          <a class="sm-btn slrm-link" href=${`#${routeForRun({ id: run.id })}`}>Open</a>
          ${loadable
            ? html`<button
                class="sm-btn primary slrm-load ${confirming ? 'confirm' : ''}"
                ?disabled=${this._actionBusy || !this._commandsReady}
                title=${this._bindOnlyHint(run) ||
                `Warm-switch ${this.slotId} onto this run's branch and bind the run. No new run is created.`}
                @click=${() => this._onLoadClick(run)}
              >
                ${this._actionBusy && confirming
                  ? 'Loading…'
                  : confirming
                    ? 'Confirm?'
                    : `Load onto ${this.slotId} →`}
              </button>`
            : html`<button class="sm-btn slrm-load" disabled title=${disabledTitle}>
                Load onto ${this.slotId} →
              </button>`}
        </span>
      </div>
    `;
  }

  private _renderToolbar(shown: number) {
    return this._toolbar.render({
      prefix: 'slrm',
      statuses: this._statuses(),
      count: `Showing ${shown} of ${Math.max(this._totalCount, this._runs.length)} run(s)`,
      context: html`<button
        type="button"
        class="sm-btn sm-profile"
        title="Back to the prepare profile"
        @click=${() => this._toolbar.scrollToTop()}
      >
        Profile: ${this._profileLabel || this._prepareProfile || 'project default'} ·
        ${this._strictProfile ? 'strict' : 'fallback'}
      </button>`,
    });
  }

  override render() {
    if (!this.open) return nothing;
    const filtered = this._filtered();
    return html`
      <div
        class="sm-backdrop"
        @click=${(event: Event) => {
          if (event.target === event.currentTarget) this._close();
        }}
      >
        <div class="sm-panel" role="dialog" aria-modal="true" aria-label="Load run onto slot">
          <div class="sm-header">
            <div>
              <div class="sm-title">Load run onto ${this.slotId || 'unknown slot'}</div>
              <div class="sm-subtitle">
                Warm-switch this slot onto the branch of
                ${this.project ? `a run in ${this.project}` : 'a run'}. No new run is created.
              </div>
            </div>
            <button class="sm-btn slrm-close" @click=${this._close}>Close (Esc)</button>
          </div>
          <div class="sm-body slrm-body" @scroll=${this._toolbar.onScroll}>
            <div class="slrm-options">
              <slot-prepare-options
                .project=${this.project}
                .prepareProfile=${this._prepareProfile}
                .strictProfile=${this._strictProfile}
                .forcePrepare=${this._forcePrepare}
                .runBranch=${this._confirmRunBranch}
                .slotBranch=${this.slotBranch}
                .slotHealth=${this.slotHealth}
                .lastError=${this._actionError}
                .disabled=${this._actionBusy || !this._commandsReady}
                @prepare-options-change=${this._onPrepareOptionsChange}
                @recovery-retry=${(
                  event: CustomEvent<{ prepareProfile: string; strictProfile: boolean }>,
                ) => {
                  const run = this._runs.find((entry) => entry.id === this._pendingConfirm);
                  if (!run) {
                    this._prepareProfile = event.detail.prepareProfile;
                    this._strictProfile = event.detail.strictProfile;
                    return;
                  }
                  void this._executeLoad(run, {
                    ...this._prepareOptions(),
                    prepareProfile: event.detail.prepareProfile,
                    strictProfile: event.detail.strictProfile,
                  });
                }}
              ></slot-prepare-options>
            </div>
            ${this._prepareState
              ? html`<div class="slrm-progress">
                  <prepare-progress-panel
                    .state=${this._prepareState}
                    compact
                  ></prepare-progress-panel>
                </div>`
              : nothing}
            ${this._actionError
              ? html`<div class="sm-state error">${this._actionError}</div>`
              : nothing}
            ${!this.runsOverride &&
            heldDataIsSaved(this.runsQuery.state) &&
            this.runsQuery.state.observedAt !== undefined
              ? html`<div class="sm-state" data-load-run-freshness="stale">
                  Saved runs, ${sourceObservationAge(this.runsQuery.state.observedAt)}. Actions wait
                  for a current read.
                </div>`
              : nothing}
            ${!this.runsOverride && this.runsQuery.state.status === 'unsupported'
              ? html`<div class="sm-state">Run updates are unavailable on this gateway.</div>`
              : nothing}
            ${this._error && this._runs.length
              ? html`<div class="sm-state error" role="alert">
                  Failed to read current runs: ${this._error}
                  <button class="sm-btn slrm-retry" @click=${() => this.runsQuery.retry()}>
                    Retry
                  </button>
                </div>`
              : nothing}
            ${this._loading
              ? html`<div class="sm-state">Loading runs…</div>`
              : this._error && !this._runs.length
                ? html`
                    <div class="sm-state error">
                      Failed to load runs: ${this._error}
                      <div style="margin-top:${spacing.sm};">
                        <button class="sm-btn slrm-retry" @click=${() => this.runsQuery.retry()}>
                          Retry
                        </button>
                      </div>
                    </div>
                  `
                : this._runs.length === 0
                  ? html`<div class="sm-state">No runs found.</div>`
                  : html`
                      ${this._renderToolbar(filtered.length)}
                      ${filtered.length === 0
                        ? html`<div class="sm-state">No runs match the current filters.</div>`
                        : html`<div class="sm-list">
                            ${filtered.map((run) => this._renderRow(run))}
                          </div>`}
                    `}
          </div>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-load-run-modal': SlotLoadRunModal;
  }
}
