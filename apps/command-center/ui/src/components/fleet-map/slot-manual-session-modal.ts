import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  Methods,
  type NativeApprovalMode,
  type SlotClaimManualResult,
  type SlotReleaseManualResult,
  type SlotStatus,
} from '@farmslot/protocol';
import {
  DEFAULT_REVIEW_DISPATCH_CATALOG,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';

import { nativeSessionHrefForReservation } from './slot-manual-session-ui.js';

export interface DirtyManualReleasePrompt {
  slotId: string;
  sessionId: string;
  detail: string;
}

@customElement('slot-manual-session-modal')
export class SlotManualSessionModal extends LitElement {
  @property({ attribute: false }) launchSlot?: SlotStatus;
  @property({ attribute: false }) dirtyRelease?: DirtyManualReleasePrompt;

  private executionPicker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
  });
  @state() private sessionName = '';
  @state() private note = '';
  @state() private approvalMode: NativeApprovalMode = 'ask';
  @state() private busy = false;
  @state() private error = '';
  private lastLaunchSlotId = '';

  static styles = css`
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.58);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1200;
      padding: ${unsafeCSS(spacing.lg)};
    }
    .dialog {
      width: min(500px, 100%);
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.lg)};
      box-shadow: ${unsafeCSS(shadows.card)};
      padding: ${unsafeCSS(spacing.xl)};
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .kicker {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      color: #38bdf8;
      margin-bottom: 4px;
    }
    .title {
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      margin: 0 0 ${unsafeCSS(spacing.sm)} 0;
    }
    .subtitle {
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textSecondary)};
      margin: 0 0 ${unsafeCSS(spacing.lg)} 0;
      line-height: 1.5;
    }
    .picker-section {
      margin-bottom: ${unsafeCSS(spacing.md)};
    }
    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: ${unsafeCSS(spacing.md)};
      margin-bottom: ${unsafeCSS(spacing.md)};
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-bottom: ${unsafeCSS(spacing.md)};
    }
    .field label {
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }
    .field input,
    .field select {
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      padding: 6px 8px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      outline: none;
    }
    .field input:focus,
    .field select:focus {
      border-color: ${unsafeCSS(colors.accent)};
    }
    .dirty-detail {
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid ${unsafeCSS(colors.statusWarn)}55;
      border-radius: 4px;
      padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.statusWarn)};
      margin-bottom: ${unsafeCSS(spacing.lg)};
      overflow-wrap: anywhere;
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      margin-bottom: ${unsafeCSS(spacing.md)};
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: ${unsafeCSS(spacing.sm)};
      margin-top: ${unsafeCSS(spacing.md)};
    }
    .btn {
      padding: 6px 12px;
      border-radius: 4px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      font-weight: 600;
      cursor: pointer;
    }
    .btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .btn--primary {
      background: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)};
      color: #fff;
    }
    .btn--danger {
      border-color: ${unsafeCSS(colors.statusFail)}88;
      color: ${unsafeCSS(colors.statusFail)};
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
  `;

  protected override willUpdate(): void {
    if (this.launchSlot && this.launchSlot.slot !== this.lastLaunchSlotId) {
      this.lastLaunchSlotId = this.launchSlot.slot;
      const knownRunner = DEFAULT_REVIEW_DISPATCH_CATALOG.runners.some(
        (runner) => runner.id === this.launchSlot?.runner,
      );
      this.executionPicker = new ReviewDispatchViewModel({
        context: {
          allowedActions: ['chat'],
          ...(knownRunner && this.launchSlot.runner
            ? {
                defaults: {
                  runner: this.launchSlot.runner,
                  ...(this.launchSlot.model ? { model: this.launchSlot.model } : {}),
                },
              }
            : {}),
        },
      });
      this.sessionName = this.launchSlot.slot;
      this.note = '';
      this.approvalMode = 'ask';
      this.error = '';
    } else if (!this.launchSlot) {
      this.lastLaunchSlotId = '';
    }
  }

  private emitClose() {
    if (this.busy) return;
    this.error = '';
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private async confirmLaunch(e: Event) {
    e.preventDefault();
    if (!this.launchSlot || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const selected = this.executionPicker.toSelection();
      const result = await gateway.request<SlotClaimManualResult>(Methods.SLOT_CLAIM_MANUAL, {
        slotId: this.launchSlot.slot,
        runner: selected.runner || undefined,
        model: selected.model || undefined,
        effort: selected.effort || undefined,
        name: this.sessionName.trim() || undefined,
        note: this.note.trim() || undefined,
        approvalMode: this.approvalMode,
      });
      this.busy = false;
      this.emitClose();
      navigateHash(nativeSessionHrefForReservation(result.reservation));
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
    }
  }

  private async runDelegatedRelease(mode: 'park' | 'reset') {
    if (!this.dirtyRelease || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      const result = await gateway.request<SlotReleaseManualResult>(Methods.SLOT_RELEASE_MANUAL, {
        slotId: this.dirtyRelease.slotId,
        expectedSessionId: this.dirtyRelease.sessionId,
        delegateRelease: true,
        ...(mode === 'park' ? { keepWork: true } : { forceReset: true }),
      });
      if (!result.released) {
        this.error = result.reason || 'Could not release manual reservation';
        this.busy = false;
        return;
      }
      this.busy = false;
      this.emitClose();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
    }
  }

  render() {
    if (this.dirtyRelease) return this.renderDirtyReleaseDialog(this.dirtyRelease);
    if (this.launchSlot) return this.renderLaunchDialog(this.launchSlot);
    return nothing;
  }

  private renderLaunchDialog(slot: SlotStatus) {
    return html`
      <div
        class="backdrop"
        data-testid="slot-manual-launch-modal"
        @click=${() => this.emitClose()}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === 'Escape') this.emitClose();
        }}
      >
        <form
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-label="New manual session on ${slot.slot}"
          @click=${(e: Event) => e.stopPropagation()}
          @submit=${(e: Event) => void this.confirmLaunch(e)}
        >
          <div class="kicker">Manual Slot Reservation</div>
          <h2 class="title">New session on ${slot.slot}</h2>
          <p class="subtitle">
            Reserves <strong>${slot.slot}</strong> (${slot.project} · ${slot.machine}) so automated
            dispatch and queues skip it until you release the hold.
          </p>
          <div class="picker-section">
            <review-dispatch-picker
              .viewModel=${this.executionPicker}
              .discover=${false}
              .disabled=${this.busy}
              @review-dispatch-change=${() => {
                this.error = '';
                this.requestUpdate();
              }}
            ></review-dispatch-picker>
          </div>
          <div class="field-grid">
            <div class="field">
              <label for="manual-session-name">Session name</label>
              <input
                id="manual-session-name"
                type="text"
                .value=${this.sessionName}
                ?disabled=${this.busy}
                @input=${(e: Event) => (this.sessionName = (e.target as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label for="manual-approval">Approval mode</label>
              <select
                id="manual-approval"
                .value=${this.approvalMode}
                ?disabled=${this.busy}
                @change=${(e: Event) =>
                  (this.approvalMode = (e.target as HTMLSelectElement).value as NativeApprovalMode)}
              >
                <option value="ask">ask</option>
                <option value="bypass">bypass</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label for="manual-note">Note (optional)</label>
            <input
              id="manual-note"
              type="text"
              placeholder="Why this slot is reserved..."
              .value=${this.note}
              ?disabled=${this.busy}
              @input=${(e: Event) => (this.note = (e.target as HTMLInputElement).value)}
            />
          </div>
          ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
          <div class="actions">
            <button
              type="button"
              class="btn"
              ?disabled=${this.busy}
              @click=${() => this.emitClose()}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="btn btn--primary"
              data-testid="slot-manual-launch-confirm"
              ?disabled=${this.busy}
            >
              ${this.busy ? 'Launching…' : 'Launch session'}
            </button>
          </div>
        </form>
      </div>
    `;
  }

  private renderDirtyReleaseDialog(prompt: DirtyManualReleasePrompt) {
    return html`
      <div
        class="backdrop"
        data-testid="slot-manual-dirty-release-modal"
        @click=${() => this.emitClose()}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === 'Escape') this.emitClose();
        }}
      >
        <div
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-label="Uncommitted changes on ${prompt.slotId}"
          @click=${(e: Event) => e.stopPropagation()}
        >
          <div class="kicker">Workspace Has Local Changes</div>
          <h2 class="title">Release ${prompt.slotId}?</h2>
          <p class="subtitle">
            Keeping <strong>${prompt.slotId}</strong> held preserves your workspace changes, but
            blocks automated dispatch and queues from using this slot until you release it.
          </p>
          <div class="dirty-detail">${prompt.detail}</div>
          ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
          <div class="actions">
            <button
              type="button"
              class="btn btn--primary"
              data-testid="slot-dirty-keep-held"
              ?disabled=${this.busy}
              @click=${() => this.emitClose()}
            >
              Keep held (default)
            </button>
            <button
              type="button"
              class="btn"
              data-testid="slot-dirty-park-release"
              ?disabled=${this.busy}
              @click=${() => void this.runDelegatedRelease('park')}
            >
              Park &amp; release
            </button>
            <button
              type="button"
              class="btn btn--danger"
              data-testid="slot-dirty-reset-release"
              ?disabled=${this.busy}
              @click=${() => void this.runDelegatedRelease('reset')}
            >
              Reset &amp; release
            </button>
          </div>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'slot-manual-session-modal': SlotManualSessionModal;
  }
}
