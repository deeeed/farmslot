import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';

import {
  accountDisplayName,
  accountResetMessage,
  type FleetAccountSummary,
  formatResetCountdown,
  maskEmailText,
  Methods,
  type ProviderAccountsResetOptionsParams,
  type ProviderAccountsResetOptionsResult,
  type ProviderAccountsUseResetParams,
  type ProviderAccountsUseResetResult,
  type ProviderQuotaRowModel,
  quotaWindowModels,
  quotaWindowTitle,
  type ResetCreditOption,
  resetCreditsLabel,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors, radii } from '../../styles/theme-tokens.js';

import { subscriptionsStyles } from './subscriptions-styles.js';

const DEFAULT_CREDIT = 'Banked reset';
const DETAILS_TIMEOUT_MS = 45_000;
/** Longer than the gateway waits for the machine, so its own answer arrives first. */
const USE_TIMEOUT_MS = 120_000;

interface Confirmation {
  seat: ProviderQuotaRowModel;
  creditId?: string;
  /** Fixed when the dialog opens: every press in it is the same attempt. */
  requestId: string;
  retry: boolean;
}

function seatParams(seat: ProviderQuotaRowModel): ProviderAccountsResetOptionsParams {
  const { machine, runner, profile, accountRef } = seat;
  return { machine, runner, profile, accountRef: accountRef ?? '' };
}

/** Banked limit resets of one opened account: what is left, when it expires, and using one. */
@customElement('subscription-resets')
export class SubscriptionResets extends LitElement {
  static override styles = [
    subscriptionsStyles,
    css`
      :host {
        padding: 0;
      }
      :host > div {
        display: grid;
        gap: 8px;
        padding-bottom: 8px;
      }
      dialog {
        width: min(480px, calc(100vw - 24px));
        max-height: calc(100dvh - 24px);
        overflow-y: auto;
        padding: 16px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.sm)};
        background: ${unsafeCSS(colors.bgCard)};
        color: ${unsafeCSS(colors.textPrimary)};
        overflow-wrap: anywhere;
      }
      dialog::backdrop {
        background: rgba(0, 0, 0, 0.6);
      }
      dialog h3 {
        text-transform: none;
      }
      dialog .chips {
        justify-content: flex-end;
        margin-top: 12px;
      }
    `,
  ];

  @property({ attribute: false }) account!: FleetAccountSummary;
  @property({ type: Boolean }) revealed = false;
  @property({ type: Number }) now = Date.now();

  @state() private details?: ProviderAccountsResetOptionsResult;
  @state() private loading = false;
  @state() private error = '';
  @state() private message = '';
  @state() private confirming?: Confirmation;
  @state() private sending = false;
  @state() private failure = '';
  @query('dialog') private dialog?: HTMLDialogElement;

  private get seats(): ProviderQuotaRowModel[] {
    return this.account.seats.filter((seat) => seat.accountRef && seat.resetSupport === 'ready');
  }

  override connectedCallback(): void {
    super.connectedCallback();
    // Expiry and choices are not in routine samples: opening the account asks for them.
    void this.load();
  }

  private async load(): Promise<void> {
    const seat = this.seats[0];
    // With no credit left, an attempt whose answer was lost can still need its retry.
    if (!seat || !this.account.resetCredits || this.loading) return;
    this.loading = true;
    this.error = '';
    try {
      this.details = await gateway.request<ProviderAccountsResetOptionsResult>(
        Methods.PROVIDER_ACCOUNTS_RESET_OPTIONS,
        seatParams(seat),
        DETAILS_TIMEOUT_MS,
      );
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
    }
  }

  private async confirm(seat: ProviderQuotaRowModel, creditId?: string): Promise<void> {
    const unresolved = this.details?.unresolved;
    this.failure = '';
    this.message = '';
    this.confirming = {
      seat,
      creditId: unresolved ? unresolved.creditId : creditId,
      requestId: unresolved?.requestId ?? crypto.randomUUID(),
      retry: Boolean(unresolved),
    };
    await this.updateComplete;
    this.dialog?.showModal();
  }

  private async use(): Promise<void> {
    const confirming = this.confirming;
    if (!confirming || this.sending) return;
    this.sending = true;
    this.failure = '';
    const params: ProviderAccountsUseResetParams = {
      ...seatParams(confirming.seat),
      requestId: confirming.requestId,
      ...(confirming.creditId ? { creditId: confirming.creditId } : {}),
    };
    try {
      const result = await gateway.request<ProviderAccountsUseResetResult>(
        Methods.PROVIDER_ACCOUNTS_USE_RESET,
        params,
        USE_TIMEOUT_MS,
      );
      this.message = accountResetMessage(result);
      this.dialog?.close();
      void this.load();
    } catch (error) {
      // The dialog stays open with its request id, so trying again repeats this attempt.
      this.failure = error instanceof Error ? error.message : String(error);
      void this.load();
    } finally {
      this.sending = false;
    }
  }

  private expiry(option: ResetCreditOption | undefined): string {
    if (option?.expiresAt === null) return 'does not expire';
    if (!option?.expiresAt) return 'expiry not reported';
    const left = formatResetCountdown(option.expiresAt, this.now);
    const date = new Date(option.expiresAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
    return left && left !== 'now' ? `expires ${date} (in ${left})` : `expired ${date}`;
  }

  private renderUseButton(seat: ProviderQuotaRowModel, option?: ResetCreditOption) {
    return html`<button
      data-testid="subscription-use-reset"
      data-machine=${seat.machine}
      ?disabled=${this.loading || gateway.connectionState !== 'connected'}
      @click=${() => void this.confirm(seat, option?.id)}
    >
      Use reset
    </button>`;
  }

  private renderOption(option: ResetCreditOption) {
    return html`<div class="title" data-testid="subscription-reset-option">
      <span>${option.title ?? DEFAULT_CREDIT}</span>
      <span class="muted">${this.expiry(option)}</span>
      ${this.renderUseButton(this.seats[0]!, option)}
    </div>`;
  }

  private renderChoices() {
    const seat = this.seats[0];
    if (!seat) return nothing;
    if (this.loading && !this.details)
      return html`<span class="muted" role="status">Reading reset details…</span>`;
    if (this.details?.unresolved)
      return html`<div class="title" data-testid="subscription-reset-unresolved">
        <span>An earlier reset has no known outcome.</span>${this.renderUseButton(seat)}
      </div>`;
    const options = this.details?.resetCredits?.options;
    if (options?.length) return options.map((option) => this.renderOption(option));
    return html`<div class="title">
      <span class="muted">${this.expiry(undefined)}</span>${this.renderUseButton(seat)}
    </div>`;
  }

  private renderDialog({ seat, creditId, retry }: Confirmation) {
    const option = this.details?.resetCredits?.options?.find(({ id }) => id === creditId);
    const windows = this.details
      ? quotaWindowModels(this.details.windows, this.now)
      : this.account.windows;
    return html`<dialog
      data-testid="subscription-reset-dialog"
      aria-labelledby="reset-title"
      @cancel=${(event: Event) => this.sending && event.preventDefault()}
      @close=${() => (this.confirming = undefined)}
    >
      <h3 id="reset-title">${retry ? 'Retry the earlier reset?' : 'Use a banked reset?'}</h3>
      <dl>
        <dt>Account</dt>
        <dd data-testid="subscription-reset-account">
          ${accountDisplayName(this.account.email, this.revealed)}
        </dd>
        <dt>Provider</dt>
        <dd>${seat.runner}</dd>
        <dt>Machine</dt>
        <dd>${seat.machine}</dd>
        <dt>Credit</dt>
        <dd>${option?.title ?? DEFAULT_CREDIT}</dd>
        <dt>Expiry</dt>
        <dd>${this.expiry(option)}</dd>
        <dt>Usage now</dt>
        <dd>
          ${windows
            .map((w) => `${quotaWindowTitle(w)} ${w.used === null ? 'unknown' : `${w.used}% used`}`)
            .join(', ') || 'not reported'}
        </dd>
      </dl>
      ${retry
        ? html`<p>This repeats the earlier attempt and cannot use a second credit.</p>`
        : nothing}
      <p><strong>This cannot be undone.</strong></p>
      ${this.failure
        ? html`<p class="error" role="alert">${maskEmailText(this.failure)}</p>`
        : nothing}
      <div class="chips">
        <button
          autofocus
          data-testid="subscription-reset-cancel"
          ?disabled=${this.sending}
          @click=${() => this.dialog?.close()}
        >
          Cancel
        </button>
        <button
          data-testid="subscription-reset-confirm"
          ?disabled=${this.sending}
          @click=${() => void this.use()}
        >
          ${this.sending ? 'Using reset…' : this.failure ? 'Try again' : 'Use reset'}
        </button>
      </div>
    </dialog>`;
  }

  protected override render() {
    const outdated = this.account.seats.some((seat) => seat.resetSupport === 'node-outdated');
    const credits = this.details?.resetCredits ?? this.account.resetCredits;
    const label = resetCreditsLabel(credits, this.now);
    const offered = Boolean(label || this.details?.unresolved);
    if (!offered && !this.message && !this.confirming) return nothing;
    return html`<div data-testid="subscription-resets">
      ${label ? html`<strong>${label}</strong>` : nothing}
      ${offered ? this.renderChoices() : nothing}
      ${label && !this.seats.length && outdated
        ? html`<span class="muted">Update this node to use resets</span>`
        : nothing}
      ${this.message
        ? html`<p role="status" data-testid="subscription-reset-result">${this.message}</p>`
        : nothing}
      ${this.error ? html`<p class="error" role="alert">${maskEmailText(this.error)}</p>` : nothing}
      ${this.confirming ? this.renderDialog(this.confirming) : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'subscription-resets': SubscriptionResets;
  }
}
