import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  isNativeSessionBetweenTurns,
  Methods,
  type NativeFileRestoreAction,
  type NativeSessionInfo,
  type NativeSessionRestoreFilesResult,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import type { NativeSessionApi } from './native-workspace/native-session-api.js';

/** Puts a turn's files back, or undoes that, after asking. */
@customElement('native-file-restore')
export class NativeFileRestore extends LitElement {
  @property({ attribute: false }) action?: NativeFileRestoreAction;
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ attribute: false }) api?: NativeSessionApi;
  @property({ attribute: false }) onRestored?: (session: NativeSessionInfo) => void;
  @property({ type: Boolean }) disabled = false;
  @state() private asking = false;
  @state() private restoring = false;
  @state() private error = '';

  static styles = css`
    :host {
      display: block;
      margin-top: 8px;
      font-size: 12px;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    button {
      min-height: 32px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid #323252;
      border-radius: 6px;
      padding: 6px 10px;
      cursor: pointer;
    }
    button:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    button:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .primary {
      background: rgba(99, 102, 241, 0.24);
      border-color: ${unsafeCSS(colors.accent)};
      font-weight: 600;
    }
    p {
      margin: 0 0 8px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }
    .error {
      margin: 8px 0 0;
      color: #f87171;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    @media (pointer: coarse) {
      button {
        min-height: 44px;
      }
    }
  `;

  private async ask() {
    this.asking = true;
    await this.updateComplete;
    // On a phone the transcript shows a few lines, and the question opens below them.
    this.renderRoot.querySelector('.actions')?.scrollIntoView({ block: 'nearest' });
  }

  private async restore() {
    const { action, session, api } = this;
    if (!action || !session || !api || this.restoring) return;
    this.restoring = true;
    this.error = '';
    try {
      const result = await api.request<NativeSessionRestoreFilesResult>(
        Methods.NATIVE_SESSION_RESTORE_FILES,
        {
          sessionId: session.id,
          executionNodeId: session.executionNodeId,
          sequence: action.sequence,
        },
        // Git writes the files until it is done; giving up early would hide the outcome.
        { timeout: null },
      );
      this.asking = false;
      this.onRestored?.(result.session);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.restoring = false;
    }
  }

  override render() {
    const { action, session } = this;
    if (!action || !session) return nothing;
    const waiting = !isNativeSessionBetweenTurns(session);
    const locked = this.disabled || waiting || this.restoring;
    return html`${this.asking
      ? html`<div role="group" aria-label=${action.label} data-testid="native-file-restore-confirm">
          <p>${waiting ? 'Wait for the current turn to finish.' : action.confirm}</p>
          <div class="actions">
            <button
              type="button"
              class="primary"
              data-testid="native-file-restore-apply"
              ?disabled=${locked}
              @click=${() => void this.restore()}
            >
              ${this.restoring ? 'Restoring…' : action.label}
            </button>
            <button
              type="button"
              data-testid="native-file-restore-cancel"
              ?disabled=${this.restoring}
              @click=${() => {
                this.asking = false;
                this.error = '';
              }}
            >
              Cancel
            </button>
          </div>
        </div>`
      : html`<button
          type="button"
          data-testid="native-file-restore"
          title=${waiting ? 'Wait for the current turn to finish' : nothing}
          ?disabled=${locked}
          @click=${() => void this.ask()}
        >
          ${action.label}
        </button>`}
    ${this.error
      ? html`<p class="error" role="alert" data-testid="native-file-restore-error">
          ${this.error}
        </p>`
      : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-file-restore': NativeFileRestore;
  }
}
