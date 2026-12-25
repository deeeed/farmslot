import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  canActivateRunOnSlot,
  Methods,
  shortFamilyId,
  type SlotRunHistoryEntry,
  type SlotRunHistoryResult,
  sourceObservationAge,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/slot-prepare-popover.js';

import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { tintedPill } from '../../styles/control-styles.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { shortId } from '../../utils/short-id.js';
import { formatCreatedAt, formatDuration, routeForRun, runStatusColor } from '../runs/run-utils.js';
import { CopyFeedbackTimer } from '../shared/copy-feedback-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { renderRunTitle } from '../shared/run-title.js';

import { RunListToolbar } from './run-list-toolbar.js';
import { slotModalStyles } from './slot-modal-styles.js';

const DEFAULT_LIMIT = 25;

@customElement('slot-history-modal')
export class SlotHistoryModal extends LitElement {
  @property({ attribute: 'slot-id' }) slotId = '';
  @property() project = '';
  @property({ attribute: 'slot-branch' }) slotBranch = '';
  @property({ attribute: false }) slotHealth: import('@farmslot/protocol').SlotHealth | null = null;
  @property({ type: Boolean }) open = false;
  @property({ type: Boolean }) disabled = false;
  /** When set, the modal expands this run row + scrolls it into view on open. */
  @property({ attribute: 'selected-run-id' }) selectedRunId = '';
  /** Dev harness escape hatch: when provided, no gateway call is made. */
  @property({ attribute: false }) historyEntries?: SlotRunHistoryEntry[];

  private readonly historyQuery = new ResourceQueryController<SlotRunHistoryResult>(this, () =>
    this._onReadChange(),
  );
  private readonly _toolbar = new RunListToolbar(this);
  @state() private _expanded = new Set<string>();
  @state() private _copiedKey = '';
  @state() private _copyError = '';
  private _ownerKey?: string;
  private _savedAgeClock?: number;
  private readonly _copyFeedback = new CopyFeedbackTimer({
    copiedKey: () => this._copiedKey,
    setCopiedKey: (key) => {
      this._copiedKey = key;
    },
  });

  private get _runs(): SlotRunHistoryEntry[] {
    return this.historyEntries ?? this.historyQuery.state.data?.runs ?? [];
  }
  private get _totalCount(): number {
    return this.historyEntries?.length ?? this.historyQuery.state.data?.totalCount ?? 0;
  }
  private get _slotExists(): boolean {
    return this.historyEntries ? true : (this.historyQuery.state.data?.slotExists ?? true);
  }
  private get _loading(): boolean {
    return (
      !this.historyEntries &&
      !this.historyQuery.state.data &&
      this.historyQuery.state.status === 'loading'
    );
  }
  private get _error(): string {
    return this.historyEntries ? '' : (this.historyQuery.state.error?.message ?? '');
  }
  private get _commandsReady(): boolean {
    return (
      !this.disabled && this._slotExists && Boolean(this.historyEntries || this.historyQuery.ready)
    );
  }
  private _onReadChange(): void {
    const owner = getResourceWorkspaceKey();
    if (owner !== this._ownerKey) {
      this._ownerKey = owner;
      this._expanded = new Set();
      this._copyFeedback.clear();
      this._copiedKey = '';
      this._copyError = '';
    }
    const saved =
      this.open && this.historyQuery.state.status !== 'ready' && this.historyQuery.state.data;
    if (saved && !this._savedAgeClock)
      this._savedAgeClock = window.setInterval(() => this.requestUpdate(), 1000);
    else if (!saved && this._savedAgeClock) {
      window.clearInterval(this._savedAgeClock);
      this._savedAgeClock = undefined;
    }
  }

  private _requireCurrentRun(expected: SlotRunHistoryEntry): void {
    if (!this.isConnected || !this.open || this.disabled)
      throw new Error('The history dialog changed. Open it again before acting.');
    const current = this.historyQuery.requireReady();
    const run = current.runs.find(({ runId }) => runId === expected.runId);
    if (
      current.slotId !== this.slotId ||
      !current.slotExists ||
      !run ||
      run.branch !== expected.branch ||
      run.project !== expected.project ||
      !canActivateRunOnSlot(run.status)
    )
      throw new Error('The selected run changed. Review the current history before loading it.');
  }

  static override styles = [
    slotModalStyles,
    css`
      .shm-family {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-bottom: ${unsafeCSS(spacing.md)};
      }
      .shm-family + .shm-family {
        border-top: 1px dashed ${unsafeCSS(colors.borderControl)};
        padding-top: ${unsafeCSS(spacing.sm)};
      }
      .shm-family-header {
        display: flex;
        align-items: center;
        gap: ${unsafeCSS(spacing.md)};
        flex-wrap: wrap;
        padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.xs)};
      }
      .shm-family-title {
        font-size: ${unsafeCSS(fonts.sizeSm)};
        font-weight: 700;
      }
      .shm-family-meta {
        font-size: 11px;
        color: ${unsafeCSS(colors.textMuted)};
      }
      .shm-row.current {
        border-color: ${unsafeCSS(colors.accentHover)};
        box-shadow: inset 3px 0 0 ${unsafeCSS(colors.accentHover)};
      }
      .shm-row.selected {
        border-color: ${unsafeCSS(colors.statusOk)};
        box-shadow: 0 0 0 2px ${unsafeCSS(colors.statusOk)}55;
      }
      .shm-row-main {
        width: 100%;
        border: 0;
        border-radius: inherit;
        background: transparent;
        color: inherit;
        text-align: left;
        cursor: pointer;
        font-family: inherit;
      }
      .shm-row-main:hover {
        background: ${unsafeCSS(colors.bgCardHover)};
      }
      .shm-row-main:focus-visible {
        outline-offset: -2px;
      }
      .shm-current {
        margin-left: 6px;
        color: ${unsafeCSS(colors.textOnAccentTint)};
        font-size: 10px;
      }
      .shm-detail {
        border-top: 1px solid ${unsafeCSS(colors.borderControl)};
        padding: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.lg)} ${unsafeCSS(spacing.lg)};
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.xl)};
        background: ${unsafeCSS(colors.bgSurface)};
        border-radius: 0 0 ${unsafeCSS(radii.md)} ${unsafeCSS(radii.md)};
      }
      .shm-field {
        min-width: 0;
      }
      .shm-label {
        color: ${unsafeCSS(colors.textMuted)};
        font-size: 10px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        margin-bottom: 3px;
      }
      .shm-value-row {
        display: flex;
        gap: 6px;
        align-items: center;
        min-width: 0;
      }
      .shm-value {
        color: ${unsafeCSS(colors.textSecondary)};
        font-size: ${unsafeCSS(fonts.sizeSm)};
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .shm-copy {
        padding: 2px 7px;
        flex: 0 0 auto;
      }
      @media (max-width: 860px) {
        .shm-detail {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    `,
  ];

  override connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onKeydown);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onKeydown);
    this._copyFeedback.clear();
    window.clearInterval(this._savedAgeClock);
    this._savedAgeClock = undefined;
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has('open') || changed.has('slotId') || changed.has('historyEntries')) {
      this._toolbar.reset();
      this.historyQuery.setQuery(
        this.open && this.slotId && !this.historyEntries
          ? resourceQuery<SlotRunHistoryResult>(Methods.RUN_SLOT_HISTORY, {
              slotId: this.slotId,
              limit: DEFAULT_LIMIT,
            })
          : undefined,
      );
    }
    // Auto-expand + scroll the URL-pinned run into view once the row is in
    // the DOM. Triggered when the selection arrives (deep-link), when the
    // modal opens, or when _runs first populates after a fresh load.
    if (
      this.open &&
      this.selectedRunId &&
      (changed.has('selectedRunId') ||
        changed.has('open') ||
        !this._expanded.has(this.selectedRunId))
    ) {
      const target = this._runs.find((run) => run.runId === this.selectedRunId);
      if (target && !this._expanded.has(target.runId)) {
        const next = new Set(this._expanded);
        next.add(target.runId);
        this._expanded = next;
      }
      if (target) {
        // Wait for the DOM to reflect the expand, then scroll the row in.
        void this.updateComplete.then(() => {
          this.renderRoot
            .querySelector<HTMLElement>(`[data-run-id="${target.runId}"]`)
            ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
    }
  }

  private _onKeydown = (event: KeyboardEvent) => {
    if (this.open && event.key === 'Escape') this._close();
  };

  private _close() {
    this.historyQuery.setQuery(undefined);
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private _toggle(runId: string) {
    const next = new Set(this._expanded);
    if (next.has(runId)) next.delete(runId);
    else next.add(runId);
    this._expanded = next;
  }

  private async _copy(key: string, value: string | null | undefined) {
    if (!value) return;
    const owner = getResourceWorkspaceKey();
    const slotId = this.slotId;
    const current = () =>
      this.isConnected &&
      this.open &&
      owner === getResourceWorkspaceKey() &&
      slotId === this.slotId;
    this._copyError = '';
    try {
      await this._writeClipboard(value);
    } catch (error) {
      if (current())
        this._copyError = `Copy failed: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
    if (current()) this._copyFeedback.show(key, 1600);
  }

  private async _writeClipboard(value: string) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
    this._copyWithTextarea(value);
  }

  private _copyWithTextarea(value: string) {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    textarea.remove();
    if (!ok) throw new Error("document.execCommand('copy') returned false");
  }

  private _renderCopyField(label: string, key: string, value: string | null | undefined) {
    return html`
      <div class="shm-field">
        <div class="shm-label">${label}</div>
        <div class="shm-value-row">
          <span class="shm-value" title=${value ?? '-'}>${value ?? '-'}</span>
          ${value
            ? html`<button class="sm-btn shm-copy" @click=${() => this._copy(key, value)}>
                ${this._copiedKey === key ? 'Copied' : 'Copy'}
              </button>`
            : nothing}
        </div>
      </div>
    `;
  }

  /**
   * Group runs by familyId so the modal mirrors the runs-list family layout.
   * Within each group, runs stay newest-first (the gateway already orders the
   * input list this way). Group order: by the freshest run inside each
   * family, descending — so the most-recently-active family floats to the top
   * even if older runs from a different family preceded the gateway query.
   */
  private _familyGroups(runs: SlotRunHistoryEntry[]): Array<{
    familyId: string;
    familyRootTicketOrPr: string;
    runs: SlotRunHistoryEntry[];
  }> {
    const groups = new Map<
      string,
      {
        familyId: string;
        familyRootTicketOrPr: string;
        runs: SlotRunHistoryEntry[];
        freshest: string;
        rootSeen: boolean;
      }
    >();
    for (const run of runs) {
      const familyId = run.familyId || run.runId;
      const isRoot = run.runId === familyId;
      const existing = groups.get(familyId);
      if (existing) {
        existing.runs.push(run);
        if (run.createdAt > existing.freshest) existing.freshest = run.createdAt;
        // Prefer the family-root run's ticket as the group label so a fix-bug
        // that later spawned pr-complete runs still shows the original ticket
        // rather than the latest activity's title.
        if (isRoot && run.ticketOrPr) {
          existing.familyRootTicketOrPr = run.ticketOrPr;
          existing.rootSeen = true;
        }
      } else {
        groups.set(familyId, {
          familyId,
          familyRootTicketOrPr: run.ticketOrPr || shortFamilyId(familyId),
          runs: [run],
          freshest: run.createdAt,
          rootSeen: isRoot,
        });
      }
    }
    return [...groups.values()]
      .sort((a, b) => (a.freshest < b.freshest ? 1 : a.freshest > b.freshest ? -1 : 0))
      .map(({ familyId, familyRootTicketOrPr, runs }) => ({
        familyId,
        familyRootTicketOrPr,
        runs,
      }));
  }

  private _renderRow(run: SlotRunHistoryEntry) {
    const expanded = this._expanded.has(run.runId);
    const isSelected = this.selectedRunId === run.runId;
    const modelText =
      run.actualModel && run.actualModel !== run.model
        ? `${run.model ?? '-'} → ${run.actualModel}`
        : (run.model ?? '-');
    return html`
      <div
        class="sm-row shm-row ${run.currentForSlot ? 'current' : ''} ${isSelected
          ? 'selected'
          : ''}"
        data-run-id=${run.runId}
      >
        <button
          class="sm-row-main shm-row-main"
          @click=${() => this._toggle(run.runId)}
          aria-expanded=${expanded ? 'true' : 'false'}
          aria-controls=${`slot-history-detail-${run.runId}`}
        >
          <span class="sm-id"
            >${shortId(run.runId)}${run.currentForSlot
              ? html`<span class="shm-current">CURRENT</span>`
              : nothing}</span
          >
          <span class="sm-status" style=${tintedPill(runStatusColor(run.status))}
            >${run.status}</span
          >
          <span class="sm-run-info">
            ${renderRunTitle(run, 'sm-run-title')}
            <span class="sm-run-meta">
              <span>${run.flowType}</span>
              <span class="sm-meta-strong">${run.ticketOrPr}</span>
              <span>${run.branch ?? 'no branch'}</span>
              <span>${run.runner ?? '-'} / ${modelText}</span>
              <span>${formatDuration(run.durationMs) || 'duration unknown'}</span>
              <span>updated ${formatCreatedAt(run.updatedAt)}</span>
            </span>
          </span>
        </button>
        ${expanded
          ? html`
              <div id=${`slot-history-detail-${run.runId}`} class="shm-detail">
                ${this._renderCopyField('Run id', `${run.runId}:run`, run.runId)}
                ${this._renderCopyField('Family id', `${run.runId}:family`, run.familyId)}
                ${this._renderCopyField(
                  'Runner session id',
                  `${run.runId}:session-id`,
                  run.runnerSessionId,
                )}
                ${this._renderCopyField(
                  'Runner session path',
                  `${run.runId}:session-path`,
                  run.runnerSessionPath,
                )}
                ${this._renderCopyField('Task file', `${run.runId}:task-file`, run.taskFile)}
                ${this._renderCopyField('Task dir', `${run.runId}:task-dir`, run.taskDir)}
                ${this._renderCopyField(
                  'Artifact dir (recorded)',
                  `${run.runId}:artifact-dir`,
                  run.artifactDir,
                )}
                ${this._renderCopyField('Run record', `${run.runId}:record`, run.runRecordPath)}
                <div class="shm-field">
                  <div class="shm-label">Timestamps</div>
                  <div class="shm-value">
                    created ${formatCreatedAt(run.createdAt)} · updated
                    ${formatCreatedAt(run.updatedAt)}${run.completedAt
                      ? ` · completed ${formatCreatedAt(run.completedAt)}`
                      : ''}
                  </div>
                </div>
                <div class="sm-actions">
                  <a class="sm-btn shm-link" href=${`#${routeForRun({ id: run.runId })}`}
                    >Open run</a
                  >
                  ${this.slotId && run.branch && canActivateRunOnSlot(run.status)
                    ? html`
                        <slot-prepare-popover
                          slot-id=${this.slotId}
                          slot-branch=${this.slotBranch}
                          project=${run.project || this.project}
                          run-id=${run.runId}
                          run-branch=${run.branch}
                          run-flow-type=${run.flowType}
                          run-domain=${run.domain ?? ''}
                          button-label="Load this slot with run →"
                          button-class="shm-retry"
                          .slotHealth=${this.slotHealth}
                          .disabled=${!this._commandsReady}
                          .beforePrepare=${() => this._requireCurrentRun(run)}
                          rebind
                        ></slot-prepare-popover>
                      `
                    : nothing}
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }

  private _renderToolbar(shown: number, families: number) {
    return this._toolbar.render({
      prefix: 'shm',
      statuses: [...new Set(this._runs.map((run) => run.status))],
      count: `Showing ${shown} of ${Math.max(this._totalCount, this._runs.length)} run(s) · ${families} family group(s)`,
    });
  }

  override render() {
    if (!this.open) return nothing;
    const filtered = this._runs.filter((run) => this._toolbar.matches(run, run.runId));
    const groups = this._familyGroups(filtered);
    return html`
      <div
        class="sm-backdrop"
        @click=${(event: Event) => {
          if (event.target === event.currentTarget) this._close();
        }}
      >
        <div class="sm-panel" role="dialog" aria-modal="true" aria-label="Slot history">
          <div class="sm-header">
            <div>
              <div class="sm-title">Slot history · ${this.slotId || 'unknown slot'}</div>
              <div class="sm-subtitle">
                Retained runs, newest first. Expand one to copy its recovery fields.
              </div>
            </div>
            <button class="sm-btn shm-close" @click=${this._close}>Close (Esc)</button>
          </div>
          <div class="sm-body shm-body" @scroll=${this._toolbar.onScroll}>
            <div class="sm-note">
              Loading a run re-binds it and prepares the slot without creating a new run or changing
              retention. Recorded task and artifact paths may be stale if files were cleaned.
            </div>
            ${!this._slotExists
              ? html`<div class="sm-state error">
                  Slot ${this.slotId} is not present in the current fleet snapshot. History rows are
                  retained records only, so no row can be marked current.
                </div>`
              : nothing}
            ${this._copyError
              ? html`<div class="sm-state error">${this._copyError}</div>`
              : nothing}
            ${!this.historyEntries &&
            this.historyQuery.state.status !== 'ready' &&
            this.historyQuery.state.data &&
            this.historyQuery.state.observedAt !== undefined
              ? html`<div class="sm-state" data-history-freshness="stale">
                  Saved history, ${sourceObservationAge(this.historyQuery.state.observedAt)}.
                  Actions wait for a current read.
                </div>`
              : nothing}
            ${!this.historyEntries && this.historyQuery.state.status === 'unsupported'
              ? html`<div class="sm-state">History updates are unavailable on this gateway.</div>`
              : nothing}
            ${this._error && this._runs.length
              ? html`<div class="sm-state error" role="alert">
                  Failed to read current history: ${this._error}
                  <button class="sm-btn shm-retry" @click=${() => this.historyQuery.retry()}>
                    Retry
                  </button>
                </div>`
              : nothing}
            ${this._loading
              ? html`<div class="sm-state">Loading slot history…</div>`
              : this._error && !this._runs.length
                ? html`
                    <div class="sm-state error">
                      Failed to load slot history: ${this._error}
                      <div style="margin-top:${spacing.sm};">
                        <button class="sm-btn shm-retry" @click=${() => this.historyQuery.retry()}>
                          Retry
                        </button>
                      </div>
                    </div>
                  `
                : this._runs.length === 0
                  ? html` <div class="sm-state">No retained runs found for this slot.</div> `
                  : html`
                      ${this._renderToolbar(filtered.length, groups.length)}
                      <div class="sm-list">
                        ${groups.length === 0
                          ? html`<div class="sm-state">No runs match the current filters.</div>`
                          : nothing}
                        ${groups.map(
                          (group) => html`
                            <section class="shm-family">
                              <header class="shm-family-header">
                                <span class="shm-family-title">${group.familyRootTicketOrPr}</span>
                                <span class="shm-family-meta"
                                  >family ${shortFamilyId(group.familyId)} · ${group.runs.length}
                                  run${group.runs.length === 1 ? '' : 's'}</span
                                >
                              </header>
                              ${group.runs.map((run) => this._renderRow(run))}
                            </section>
                          `,
                        )}
                      </div>
                    `}
          </div>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-history-modal': SlotHistoryModal;
  }
}
