import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type SlotReleaseManualResult, type SlotStatus } from '@farmslot/protocol';
import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import '../shared/unified-session-launcher.js';

import { gateway } from '../../gateway-client.js';
import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';
import { navigateHash } from '../../utils/url-state.js';
import {
  createLauncherExecutionPicker,
  type UnifiedLauncherLaunchResult,
} from '../shared/unified-session-launcher-model.js';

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

  private executionPicker: ReviewDispatchViewModel = createLauncherExecutionPicker(undefined);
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
      width: min(560px, 100%);
      max-height: calc(100vh - 32px);
      overflow-y: auto;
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
      this.executionPicker = createLauncherExecutionPicker({
        kind: 'slot',
        slot: this.launchSlot,
      });
      this.busy = false;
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

  private handleLaunched(result: UnifiedLauncherLaunchResult) {
    this.busy = false;
    this.emitClose();
    if (result.kind === 'slot-chat') {
      navigateHash(nativeSessionHrefForReservation(result.reservation));
      return;
    }
    if (result.kind === 'run') {
      navigateHash(`run/${result.runId}`);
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
        <div
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-label="New manual session on ${slot.slot}"
          @click=${(e: Event) => e.stopPropagation()}
        >
          <div class="kicker">Slot Launcher</div>
          <h2 class="title">New session on ${slot.slot}</h2>
          <p class="subtitle">
            Start a freeform chat reservation or launch a configured flow pinned to
            <strong>${slot.slot}</strong> (${slot.project} · ${slot.machine}).
          </p>
          <unified-session-launcher
            .target=${{ kind: 'slot', slot }}
            .executionPicker=${this.executionPicker}
            .showCancel=${true}
            .submitTestId=${'slot-manual-launch-confirm'}
            @unified-launcher-busy-change=${(e: CustomEvent<{ busy: boolean }>) => {
              this.busy = e.detail.busy;
            }}
            @unified-launcher-cancel=${() => this.emitClose()}
            @unified-launcher-launched=${(e: CustomEvent<UnifiedLauncherLaunchResult>) =>
              this.handleLaunched(e.detail)}
          ></unified-session-launcher>
        </div>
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
