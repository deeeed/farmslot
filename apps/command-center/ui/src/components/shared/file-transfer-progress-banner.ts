import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import { type FileTransferProgress, Methods } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { closesAnotherLayer } from '../../utils/closing-layer.js';

import {
  type FileTransferUiEntry,
  filterGlobalFileTransfers,
  filterVisibleTransferEntries,
  formatTransferBytes,
  nextGlobalTransferVisibilityChangeMs,
  summarizeGlobalFileTransfers,
  transferPercent,
} from './file-transfer-progress-model.js';
import {
  clearCompletedFileTransfers,
  getFileTransfersForRun,
  retainFileTransferStore,
  subscribeFileTransferStore,
} from './file-transfer-progress-store.js';

@customElement('file-transfer-progress-banner')
export class FileTransferProgressBanner extends LitElement {
  /** When set, only show transfers for this run (run-detail embed). */
  @property({ type: String, attribute: 'run-id' }) runId = '';
  /** Inline layout for run-detail instead of the compact top-bar pill + popover. */
  @property({ type: Boolean, reflect: true }) inline = false;
  /** Render mode: compact header pill (default) or inline run-detail cards. */
  @property({ type: String, reflect: true }) mode: 'header' | 'inline' = 'header';

  @state() private _entries: FileTransferUiEntry[] = [];
  @state() private _cancelBusy: string | null = null;
  @state() private _popoverOpen = false;

  private _unsubStore: (() => void) | null = null;
  private _releaseStore: (() => void) | null = null;
  private _visibilityTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly _onWindowKeyDown = (event: KeyboardEvent): void => {
    if (this._popoverOpen && event.key === 'Escape' && !closesAnotherLayer(event, this)) {
      event.stopPropagation();
      this._closePopover(true);
    }
  };

  private readonly _onDocumentPointerDown = (event: Event): void => {
    if (this._popoverOpen && !event.composedPath().includes(this)) {
      this._closePopover(false);
    }
  };

  private readonly _onDocumentFocusIn = (event: FocusEvent): void => {
    if (this._popoverOpen && !event.composedPath().includes(this)) {
      this._closePopover(false);
    }
  };

  private get _isInline(): boolean {
    return this.inline || this.mode === 'inline';
  }

  static override styles = css`
    :host {
      display: inline-flex;
      align-items: center;
      position: relative;
      min-width: 0;
      flex-shrink: 1;
      font-family: ${unsafeCSS(fonts.mono)};
    }
    :host([inline]),
    :host([mode='inline']) {
      display: block;
      pointer-events: auto;
      margin: ${unsafeCSS(spacing.sm)} 0;
      max-width: 100%;
    }
    .ftp-header-anchor {
      position: relative;
      display: inline-flex;
      align-items: center;
      min-width: 0;
      max-width: 100%;
    }
    .ftp-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 22px;
      min-width: 0;
      max-width: 180px;
      overflow: hidden;
      padding: 0 8px;
      margin-right: 6px;
      border-radius: 999px;
      border: 1px solid transparent;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition:
        background 120ms ease,
        border-color 120ms ease;
    }
    .ftp-pill[data-tone='running'] {
      background: ${unsafeCSS(colors.accent)}24;
      border-color: ${unsafeCSS(colors.accent)}66;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .ftp-pill[data-tone='running']:hover,
    .ftp-pill[data-tone='running'].open {
      background: ${unsafeCSS(colors.accent)}38;
      border-color: ${unsafeCSS(colors.accent)}99;
    }
    .ftp-pill[data-tone='failed'] {
      background: ${unsafeCSS(colors.statusFail)}24;
      border-color: ${unsafeCSS(colors.statusFail)}66;
      color: ${unsafeCSS(colors.statusFail)};
      font-weight: 600;
    }
    .ftp-pill[data-tone='failed']:hover,
    .ftp-pill[data-tone='failed'].open {
      background: ${unsafeCSS(colors.statusFail)}38;
      border-color: ${unsafeCSS(colors.statusFail)}99;
    }
    .ftp-pill[data-tone='cancelled'] {
      background: ${unsafeCSS(colors.bgCard)};
      border-color: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .ftp-pill[data-tone='cancelled']:hover,
    .ftp-pill[data-tone='cancelled'].open {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .ftp-pill[data-tone='done'] {
      background: ${unsafeCSS(colors.statusOk)}1a;
      border-color: ${unsafeCSS(colors.statusOk)}4d;
      color: ${unsafeCSS(colors.statusOk)};
    }
    .ftp-pill[data-tone='done']:hover,
    .ftp-pill[data-tone='done'].open {
      background: ${unsafeCSS(colors.statusOk)}2b;
      border-color: ${unsafeCSS(colors.statusOk)}80;
    }
    .ftp-pill-icon {
      flex-shrink: 0;
      font-size: 11px;
      line-height: 1;
    }
    .ftp-pill-label {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 1;
    }
    /* Anchored directly below the top-bar pill using absolute positioning (never fixed),
       below shell dialogs (z-index 50+) so modals always stack cleanly above the popover. */
    .ftp-popover {
      position: absolute;
      top: calc(100% + 6px);
      right: 6px;
      z-index: 40;
      box-sizing: border-box;
      width: min(380px, calc(100vw - 24px));
      max-height: min(60vh, 420px);
      overflow-y: auto;
      padding: 10px;
      border: 1px solid #2a2a44;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgSurface)};
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
    }
    .ftp-popover-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
    }
    .ftp-popover-title {
      font-size: 11px;
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
      letter-spacing: 0.03em;
    }
    .ftp-popover-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .ftp-close {
      border: 0;
      background: transparent;
      color: ${unsafeCSS(colors.textMuted)};
      cursor: pointer;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 14px;
      line-height: 1;
      padding: 2px 5px;
      border-radius: ${unsafeCSS(radii.sm)};
    }
    .ftp-close:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .ftp-stack {
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: auto;
    }
    .ftp-toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 10px;
    }
    .ftp-card {
      border: 1px solid #2a2a44;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    }
    .ftp-header {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      align-items: baseline;
      margin-bottom: 6px;
    }
    .ftp-title {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ftp-meta {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
      white-space: nowrap;
    }
    .ftp-status {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      padding: 2px 7px;
      border-radius: ${unsafeCSS(radii.sm)};
    }
    .ftp-status.running {
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.accent)};
    }
    .ftp-status.done {
      background: ${unsafeCSS(colors.statusOk)}22;
      color: ${unsafeCSS(colors.statusOk)};
    }
    .ftp-status.failed,
    .ftp-status.cancelled {
      background: ${unsafeCSS(colors.statusFail)}22;
      color: ${unsafeCSS(colors.statusFail)};
    }
    .ftp-bar {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      background: #1a1a2e;
      overflow: hidden;
    }
    .ftp-bar > span {
      display: block;
      height: 100%;
      background: ${unsafeCSS(colors.accent)};
      transition: width 120ms linear;
    }
    .ftp-bar.failed > span,
    .ftp-bar.cancelled > span {
      background: ${unsafeCSS(colors.statusFail)};
    }
    .ftp-bar.done > span {
      background: ${unsafeCSS(colors.statusOk)};
    }
    .ftp-error {
      margin-top: 6px;
      font-size: 11px;
      color: ${unsafeCSS(colors.statusFail)};
      line-height: 1.35;
      word-break: break-word;
    }
    .ftp-phase {
      font-size: 10px;
      color: ${unsafeCSS(colors.textSecondary)};
      margin-top: 4px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .ftp-cancel {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      border: 1px solid #4a4a66;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      border-radius: ${unsafeCSS(radii.sm)};
      padding: 2px 8px;
      cursor: pointer;
    }
    .ftp-cancel:hover {
      color: ${unsafeCSS(colors.statusFail)};
      border-color: ${unsafeCSS(colors.statusFail)};
    }
    .ftp-cancel:disabled {
      opacity: 0.5;
      cursor: default;
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    this._releaseStore = retainFileTransferStore();
    this._unsubStore = subscribeFileTransferStore(() => this._syncFromStore());
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onWindowKeyDown);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', this._onDocumentPointerDown);
      document.addEventListener('focusin', this._onDocumentFocusIn);
    }
    this._syncFromStore();
  }

  override disconnectedCallback(): void {
    this._clearVisibilityTimer();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onWindowKeyDown);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', this._onDocumentPointerDown);
      document.removeEventListener('focusin', this._onDocumentFocusIn);
    }
    this._unsubStore?.();
    this._unsubStore = null;
    this._releaseStore?.();
    this._releaseStore = null;
    super.disconnectedCallback();
  }

  override willUpdate(changed: Map<string | number | symbol, unknown>): void {
    // Reused inline run-detail hosts change run-id without reconnecting.
    if (changed.has('runId') || changed.has('inline') || changed.has('mode')) {
      this._syncFromStore();
    }
  }

  private _clearVisibilityTimer(): void {
    if (this._visibilityTimer !== null) {
      clearTimeout(this._visibilityTimer);
      this._visibilityTimer = null;
    }
  }

  private _scheduleVisibilityTimer(): void {
    this._clearVisibilityTimer();
    if (this._isInline) return;
    const delayMs = nextGlobalTransferVisibilityChangeMs(this._entries);
    if (delayMs === null) return;
    this._visibilityTimer = setTimeout(() => {
      this._visibilityTimer = null;
      if (this._popoverOpen && filterGlobalFileTransfers(this._entries).length === 0) {
        this._popoverOpen = false;
      }
      this.requestUpdate();
      this._scheduleVisibilityTimer();
    }, delayMs + 10);
  }

  private _syncFromStore(): void {
    this._entries = getFileTransfersForRun(this.runId || null);
    if (!this._isInline) {
      if (this._popoverOpen && filterGlobalFileTransfers(this._entries).length === 0) {
        this._popoverOpen = false;
      }
      this._scheduleVisibilityTimer();
    } else {
      this._clearVisibilityTimer();
    }
  }

  private _togglePopover(): void {
    this._popoverOpen = !this._popoverOpen;
  }

  private _closePopover(restoreFocus: boolean): void {
    if (!this._popoverOpen) return;
    this._popoverOpen = false;
    if (restoreFocus) {
      this.renderRoot.querySelector<HTMLButtonElement>('.ftp-pill')?.focus();
    }
  }

  private _pillTitle(entries: readonly FileTransferUiEntry[]): string {
    const names = entries
      .slice(0, 3)
      .map((entry) => entry.label || entry.path.split('/').pop() || entry.path)
      .join(', ');
    const more = entries.length > 3 ? ` +${entries.length - 3} more` : '';
    return `File transfers: ${names}${more} · click to inspect`;
  }

  private async _cancel(transferId: string): Promise<void> {
    this._cancelBusy = transferId;
    try {
      await gateway.request(Methods.FILE_TRANSFER_CANCEL, { transferId });
    } finally {
      this._cancelBusy = null;
    }
  }

  override render() {
    if (this._entries.length === 0) return nothing;
    if (this._isInline) return this._renderInline();
    return this._renderHeaderPill();
  }

  private _renderInline() {
    const visibleEntries = filterVisibleTransferEntries(this._entries);
    if (visibleEntries.length === 0) return nothing;
    const completedCount = visibleEntries.filter((entry) => entry.state === 'done').length;
    const detailedEntries = visibleEntries.filter((entry) => entry.state !== 'done');
    return html`
      <div class="ftp-stack" data-testid="file-transfer-progress-inline">
        ${completedCount > 0
          ? html`<div class="ftp-toolbar">
              <span>${completedCount} completed transfer${completedCount === 1 ? '' : 's'}</span>
              <button
                class="ftp-cancel"
                data-testid="file-transfer-clear-completed"
                @click=${() => clearCompletedFileTransfers(this.runId || null)}
              >
                clear completed
              </button>
            </div>`
          : nothing}
        ${repeat(
          detailedEntries,
          (entry) => entry.transferId,
          (entry) => this._renderCard(entry),
        )}
      </div>
    `;
  }

  private _renderHeaderPill() {
    const visibleEntries = filterGlobalFileTransfers(this._entries);
    const summary = summarizeGlobalFileTransfers(visibleEntries);
    if (!summary) return nothing;
    const completedCount = visibleEntries.filter((entry) => entry.state === 'done').length;
    const orderedEntries = [
      ...visibleEntries.filter((entry) => entry.state === 'failed'),
      ...visibleEntries.filter((entry) => entry.state === 'running'),
      ...visibleEntries.filter((entry) => entry.state === 'cancelled'),
      ...visibleEntries.filter((entry) => entry.state === 'done'),
    ];
    return html`
      <div class="ftp-header-anchor" data-testid="file-transfer-progress-banner">
        <button
          type="button"
          class="ftp-pill ${summary.tone} ${this._popoverOpen ? 'open' : ''}"
          data-testid="file-transfer-progress-pill"
          data-tone=${summary.tone}
          data-state=${summary.tone}
          aria-expanded=${this._popoverOpen ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-controls="ftp-popover"
          title=${this._pillTitle(visibleEntries)}
          @click=${() => this._togglePopover()}
        >
          <span class="ftp-pill-icon" aria-hidden="true">⇅</span>
          <span class="ftp-pill-label">${summary.label}</span>
        </button>
        ${this._popoverOpen
          ? html`
              <div
                id="ftp-popover"
                class="ftp-popover"
                role="dialog"
                aria-label="File transfers"
                data-testid="file-transfer-progress-popover"
              >
                <div class="ftp-popover-header">
                  <span class="ftp-popover-title">File transfers</span>
                  <div class="ftp-popover-actions">
                    ${completedCount > 0
                      ? html`<button
                          type="button"
                          class="ftp-cancel"
                          data-testid="file-transfer-clear-completed"
                          @click=${() => clearCompletedFileTransfers(this.runId || null)}
                        >
                          clear completed
                        </button>`
                      : nothing}
                    <button
                      type="button"
                      class="ftp-close"
                      aria-label="Close file transfers"
                      @click=${() => this._closePopover(true)}
                    >
                      ×
                    </button>
                  </div>
                </div>
                <div class="ftp-stack">
                  ${repeat(
                    orderedEntries,
                    (entry) => entry.transferId,
                    (entry) => this._renderCard(entry),
                  )}
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }

  private _renderCard(entry: FileTransferUiEntry) {
    const pct = transferPercent(entry);
    const name = entry.label || entry.path.split('/').pop() || entry.path;
    const files =
      entry.filesTotal != null && entry.filesTotal > 0
        ? ` · file ${entry.filesCompleted ?? 0}/${entry.filesTotal}`
        : '';
    return html`
      <div
        class="ftp-card"
        data-testid="file-transfer-progress-card"
        data-transfer-id=${entry.transferId}
        data-state=${entry.state}
        data-phase=${entry.phase}
      >
        <div class="ftp-header">
          <div class="ftp-title" title=${entry.path}>${name}</div>
          <span class="ftp-status ${entry.state}">${entry.state}</span>
        </div>
        <div class="ftp-meta">
          ${formatTransferBytes(entry.bytesTransferred)} / ${formatTransferBytes(entry.totalBytes)}
          (${pct}%)${files}
        </div>
        <div
          class="ftp-bar ${entry.state}"
          role="progressbar"
          aria-valuenow=${pct}
          aria-valuemin="0"
          aria-valuemax="100"
        >
          <span style="width: ${pct}%"></span>
        </div>
        <div class="ftp-phase">
          <span
            >phase: ${entry.phase}${entry.runId ? ` · run ${entry.runId.slice(0, 8)}` : ''}</span
          >
          ${entry.state === 'running' && entry.cancellable !== false
            ? html`<button
                class="ftp-cancel"
                data-testid="file-transfer-cancel"
                ?disabled=${this._cancelBusy === entry.transferId}
                @click=${() => void this._cancel(entry.transferId)}
              >
                cancel
              </button>`
            : nothing}
        </div>
        ${entry.error
          ? html`<div class="ftp-error" data-testid="file-transfer-progress-error">
              ${entry.error}
            </div>`
          : nothing}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'file-transfer-progress-banner': FileTransferProgressBanner;
  }
}

// Keep type import used for documentation / future typed casts
export type { FileTransferProgress };
