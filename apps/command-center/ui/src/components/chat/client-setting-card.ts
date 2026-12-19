import { css, html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ClientSettingState,
  type InteractiveClientSettingCard,
  operatorPrefLabel,
  operatorPrefValueLabel,
  resolveCommandCenterCardTarget,
} from '@farmslot/protocol';

import {
  operatorPrefs,
  operatorPrefsSyncError,
  readOperatorPrefs,
  subscribeOperatorPrefs,
} from '../../utils/operator-prefs.js';

import { nativeInteractiveCardBaseStyles } from './native-interactive-card/native-interactive-card-base-styles.js';

const PILLS: Readonly<Record<ClientSettingState, { label: string; tone: string }>> = {
  proposed: { label: 'Setting', tone: '' },
  applied: { label: 'Applied', tone: 'pill--ok' },
  'already-set': { label: 'Already set', tone: 'pill--muted' },
};

/** One proposed preference next to its live value. Only the Apply and Undo buttons change it. */
@customElement('client-setting-card')
export class ClientSettingCardElement extends LitElement {
  @property({ attribute: false }) card?: InteractiveClientSettingCard;
  @property() cardKey = '';
  @property({ type: Boolean }) superseded = false;
  @property({ attribute: false }) onDismiss?: () => void;
  @property({ attribute: false }) onOpen?: (event: MouseEvent) => void;
  @state() private busy = false;
  @state() private error = '';
  private stopPreferences?: () => void;

  static override styles = [
    nativeInteractiveCardBaseStyles,
    css`
      :host {
        margin: 0;
      }
      .value {
        font-weight: 700;
      }
    `,
  ];

  override connectedCallback(): void {
    super.connectedCallback();
    this.stopPreferences = subscribeOperatorPrefs(() => this.requestUpdate());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.stopPreferences?.();
    this.stopPreferences = undefined;
  }

  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      await action();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private renderAction(card: InteractiveClientSettingCard, status: ClientSettingState) {
    if (status === 'applied')
      return html`<button
        type="button"
        class="btn"
        data-testid="client-setting-undo"
        ?disabled=${this.busy}
        @click=${() => void this.run(() => operatorPrefs.undoCard(this.cardKey))}
      >
        Undo
      </button>`;
    if (status === 'already-set' || this.superseded) return nothing;
    return html`<button
      type="button"
      class="btn btn--primary"
      data-testid="client-setting-apply"
      ?disabled=${this.busy}
      @click=${() => void this.run(() => operatorPrefs.applyCard(this.cardKey, card))}
    >
      Apply
    </button>`;
  }

  override render() {
    const card = this.card;
    if (!card) return nothing;
    const status = operatorPrefs.cardState(this.cardKey, card);
    const replaced = this.superseded && status !== 'applied';
    const pill = replaced ? { label: 'Replaced', tone: 'pill--muted' } : PILLS[status];
    const error = this.error || operatorPrefsSyncError();
    const current = operatorPrefValueLabel(readOperatorPrefs()[card.setting]);
    return html`<section
      class="card ${replaced ? 'card--muted' : ''}"
      data-testid="client-setting-card"
      data-setting=${card.setting}
      data-state=${replaced ? 'replaced' : status}
    >
      <div class="header-main">
        <div class="eyebrow-row">
          <span class="pill ${pill.tone}" role="status">${pill.label}</span>
          <strong class="title">${card.title}</strong>
        </div>
        ${card.detail ? html`<p class="detail">${card.detail}</p>` : nothing}
        ${card.reason ? html`<p class="detail">${card.reason}</p>` : nothing}
      </div>
      <div class="summary-row">
        <span class="summary-text">${operatorPrefLabel(card.setting)}</span>
        <span class="summary-text">
          Current <span class="value" data-testid="client-setting-current">${current}</span>
          ${status === 'proposed'
            ? html`→ Proposed
                <span class="value" data-testid="client-setting-proposed"
                  >${operatorPrefValueLabel(card.value)}</span
                >`
            : nothing}
        </span>
      </div>
      ${error ? html`<div class="error" role="alert">${error}</div>` : nothing}
      <div class="actions">
        ${this.renderAction(card, status)}
        <a
          class="btn btn--ghost open-target-link"
          data-testid="client-setting-open"
          href=${resolveCommandCenterCardTarget(card.openTarget)}
          @click=${(event: MouseEvent) => this.onOpen?.(event)}
          >Show in Settings</a
        >
        ${status === 'proposed' && !replaced
          ? html`<button
              type="button"
              class="btn btn--ghost"
              data-testid="client-setting-dismiss"
              ?disabled=${this.busy}
              @click=${() => this.onDismiss?.()}
            >
              Dismiss
            </button>`
          : nothing}
      </div>
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'client-setting-card': ClientSettingCardElement;
  }
}
