import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  NativeSessionInfo,
  NativeSessionQuotaStop,
  NativeSessionSwitchProfileResult,
  NativeSessionWatch,
} from '@farmslot/protocol';
import { resolveNativeQuotaBanner } from '@farmslot/protocol/native-session-models';

import './native-session-profile-switch.js';

import { gateway } from '../../gateway-client.js';

import type { NativeSessionApi } from './native-workspace.js';

export interface QuotaBannerActions {
  resumeAtReset(failedCommandId: string): Promise<void>;
  cancel(watchId: string): Promise<void>;
  switched(session: NativeSessionInfo): void;
}

/** Stops dismissed in this tab, by chat; a later failed turn shows the banner again. */
const dismissed = new Map<string, string>();

/** A chat stopped on its account's usage limit: resume at the reset, switch account, or dismiss. */
@customElement('native-session-quota-banner')
export class NativeSessionQuotaBanner extends LitElement {
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  @property({ attribute: false }) session?: NativeSessionInfo;
  @property({ attribute: false }) stop?: NativeSessionQuotaStop;
  @property({ attribute: false }) watches: readonly NativeSessionWatch[] = [];
  @property({ attribute: false }) actions?: QuotaBannerActions;
  @property({ type: Boolean }) disabled = false;
  @state() private switching = false;
  @state() private busy = false;
  @state() private error = '';

  static styles = css`
    :host {
      display: block;
      flex-shrink: 0;
      min-width: 0;
    }
    .banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 10px;
      margin: 4px 10px;
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid rgba(245, 158, 11, 0.5);
      background: rgba(245, 158, 11, 0.1);
      font-size: 12px;
      line-height: 1.35;
    }
    .text {
      flex: 1 1 200px;
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .detail {
      color: var(--text-secondary, #a1a1aa);
    }
    .actions,
    .switch {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .switch {
      flex-basis: 100%;
      align-items: center;
    }
    .error {
      flex-basis: 100%;
      color: var(--status-fail, #dc2626);
    }
    button {
      font: inherit;
      padding: 4px 9px;
      border-radius: 6px;
      border: 1px solid var(--border, rgba(148, 163, 184, 0.35));
      background: var(--bg-surface, transparent);
      color: var(--text-primary, inherit);
      cursor: pointer;
    }
    button.primary {
      border-color: rgba(245, 158, 11, 0.7);
      font-weight: 600;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    @media (max-width: 520px) {
      .banner {
        margin: 4px 6px;
      }
      button {
        min-height: 32px;
      }
    }
  `;

  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    const previous = changed.get('session') as NativeSessionInfo | undefined;
    if (!changed.has('session') || previous?.id === this.session?.id) return;
    this.switching = false;
    this.error = '';
  }

  private async run(action: () => Promise<void> | undefined) {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      await action();
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      this.busy = false;
    }
  }

  protected override render() {
    const { session } = this;
    if (!session || session.workerManaged) return nothing;
    const model = resolveNativeQuotaBanner({
      stop: this.stop,
      watches: this.watches,
      dismissedCommandId: dismissed.get(session.id),
      nowMs: Date.now(),
    });
    if (!model) return nothing;
    const { failedCommandId, watchId } = model;
    const blocked = this.disabled || this.busy;
    return html`<div class="banner" role="status" data-testid="native-quota-banner">
      <div class="text">
        <strong>${model.title}</strong>
        <span class="detail" data-testid="native-quota-detail"> · ${model.detail}</span>
      </div>
      <div class="actions">
        ${model.canResume
          ? html`<button
              type="button"
              class="primary"
              data-testid="native-quota-resume"
              ?disabled=${blocked}
              @click=${() => void this.run(() => this.actions?.resumeAtReset(failedCommandId))}
            >
              Resume at reset
            </button>`
          : nothing}
        ${watchId
          ? html`<button
              type="button"
              data-testid="native-quota-cancel"
              ?disabled=${blocked}
              @click=${() => void this.run(() => this.actions?.cancel(watchId))}
            >
              Cancel auto-resume
            </button>`
          : nothing}
        <button
          type="button"
          data-testid="native-quota-switch"
          aria-expanded=${this.switching ? 'true' : 'false'}
          ?disabled=${blocked}
          @click=${() => {
            this.switching = !this.switching;
          }}
        >
          Switch account
        </button>
        <button
          type="button"
          data-testid="native-quota-dismiss"
          @click=${() => {
            dismissed.set(session.id, failedCommandId);
            this.requestUpdate();
          }}
        >
          Dismiss
        </button>
      </div>
      ${this.switching
        ? html`<div class="switch" data-testid="native-quota-switch-panel">
            <native-session-profile-switch
              .api=${this.api}
              .session=${session}
              ?disabled=${blocked}
              @native-session-profile-switched=${(
                event: CustomEvent<NativeSessionSwitchProfileResult>,
              ) => this.actions?.switched(event.detail.session)}
            ></native-session-profile-switch>
            <span class="detail">Accounts come from this machine's subscriptions.</span>
          </div>`
        : nothing}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-session-quota-banner': NativeSessionQuotaBanner;
  }
}
