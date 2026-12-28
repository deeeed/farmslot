import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  accountDisplayName,
  ANALYTICS_WINDOWS,
  type AnalyticsQueryResult,
  type AnalyticsUsageTotals,
  analyticsWindowExpired,
  type FleetAccountSummary,
  formatAuthExpiryWarning,
  formatUsagePct,
  formatUsageTokens,
  formatUsageValue,
  maskEmailText,
  Methods,
  type ProviderAccountsSnapshotResult,
  type ProviderQuotaRowModel,
  quotaSampleAge,
  resetCreditsLabel,
  SUBSCRIPTIONS_VIEW as V,
  usageCacheHitRate,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './subscription-resets.js';

import { gateway } from '../../gateway-client.js';
import { useViewState } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { quotaMeterStyles, renderQuotaMeter } from './quota-meter.js';
import {
  accountUsageTotals,
  oldestSample,
  type SubscriptionProviderGroup,
  subscriptionsView,
  unattributedUsage,
  windowsByPool,
} from './subscriptions-model.js';
import { subscriptionsStyles } from './subscriptions-styles.js';

const TICK_MS = 30_000;
const SCOPE_NOTE =
  'Farmslot work only: usage outside Farmslot is not counted, and native sessions appear after they close, so 24h is approximate.';

/** Settings → Subscriptions: every provider account of the fleet, its quota and its usage. */
@customElement('subscriptions-panel')
export class SubscriptionsPanel extends LitElement {
  static override styles = [quotaMeterStyles, subscriptionsStyles];

  /** Never persisted or linked: every visit starts masked. */
  @state() private revealed = false;
  @state() private refreshing = false;
  @state() private refreshError = '';
  @state() private now = Date.now();
  private timer?: ReturnType<typeof setInterval>;
  private readonly view = useViewState(this);
  private readonly accounts = new ResourceQueryController<ProviderAccountsSnapshotResult>(this);
  private readonly usage = new ResourceQueryController<AnalyticsQueryResult>(this);

  override connectedCallback(): void {
    super.connectedCallback();
    this.accounts.setQuery(resourceQuery(Methods.PROVIDER_ACCOUNTS_SNAPSHOT));
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  protected override willUpdate(): void {
    this.usage.setQuery(
      resourceQuery(Methods.ANALYTICS_QUERY, {
        include: ['cost'],
        window: this.view.get(V.range),
      }),
    );
  }

  private tick(): void {
    this.now = Date.now();
    // Records also age out of a relative window with nothing new being written.
    if (analyticsWindowExpired(this.view.get(V.range), this.usage.state, this.now))
      void this.usage.retry();
  }

  /** Ask every node for a new sample; the shared query then shows what they answered. */
  private async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    this.refreshError = '';
    try {
      await gateway.request(Methods.PROVIDER_ACCOUNTS_SNAPSHOT, { forceRefresh: true }, 45_000);
    } catch (error) {
      this.refreshError = error instanceof Error ? error.message : String(error);
    } finally {
      this.refreshing = false;
    }
  }

  private renderChoices(
    label: string,
    key: 'range' | 'provider' | 'machine',
    options: readonly string[],
  ) {
    const selected: string = this.view.get(V[key]);
    // A linked choice stays visible, and removable, when nothing matches it any more.
    const shown = selected && !options.includes(selected) ? [selected, ...options] : options;
    if (key !== 'range' && shown.length < 2 && !selected) return nothing;
    return html`<div
      class="chips"
      role="group"
      aria-label=${label}
      data-testid="subscriptions-${key}"
    >
      <span class="muted">${label}</span>
      ${key === 'range'
        ? nothing
        : html`<button aria-pressed=${!selected} @click=${() => this.view.set(V[key], '', 'push')}>
            All
          </button>`}
      ${shown.map(
        (option) =>
          html`<button
            data-value=${option}
            aria-pressed=${option === selected}
            @click=${() =>
              key === 'range'
                ? this.view.set(
                    V.range,
                    ANALYTICS_WINDOWS.find((id) => id === option) ?? '7d',
                    'push',
                  )
                : this.view.set(V[key], option, 'push')}
          >
            ${option}
          </button>`,
      )}
    </div>`;
  }

  private renderHealth(account: FleetAccountSummary | ProviderQuotaRowModel, whole: boolean) {
    const warning = formatAuthExpiryWarning(account.authHealth, account.loginExpiresAt, this.now);
    // A provider only reports quota to a login it accepts.
    const signedIn = account.authHealth === 'ok' || account.windows.length > 0;
    return html`${warning
      ? html`<span class="badge ${warning.tone}" data-testid="subscription-health"
          >${warning.label}</span
        >`
      : html`<span class="badge ${signedIn ? 'ok' : ''}" data-testid="subscription-health"
          >${signedIn ? 'signed in' : 'login not checked'}</span
        >`}
    ${whole
      ? html`<span class="badge warn" data-testid="subscription-cooling"
          >cooling ${account.coolingFor ?? ''}</span
        >`
      : account.coolingPools.map(
          (pool) =>
            html`<span class="badge warn" data-testid="subscription-cooling"
              >${pool.group} cooling ${pool.coolingFor ?? ''}</span
            >`,
        )}`;
  }

  private renderUsage(account: FleetAccountSummary) {
    const cost = this.usage.state.data?.cost;
    const range = this.view.get(V.range);
    if (!cost)
      return html`<p class="muted" role="status">
        ${this.usage.state.error?.message ?? 'Loading usage…'}
      </p>`;
    const totals = accountUsageTotals(cost, account.accountRefs);
    return html`<div data-testid="subscription-usage">
      <strong>Usage, last ${range}</strong>
      ${totals
        ? this.renderTotals(totals)
        : html`<p class="muted">
            ${cost.byAccount
              ? 'No usage recorded for this account in this range.'
              : 'This gateway does not report usage per account yet.'}
          </p>`}
      <p class="muted">${SCOPE_NOTE}</p>
    </div>`;
  }

  private renderTotals(totals: AnalyticsUsageTotals) {
    return html`<dl>
      <dt>API-equivalent value</dt>
      <dd>${formatUsageValue(totals)}</dd>
      <dt>Tokens</dt>
      <dd>${formatUsageTokens(totals.totalTokens)}</dd>
      <dt>Cache hit rate</dt>
      <dd>${formatUsagePct(usageCacheHitRate(totals))}</dd>
    </dl>`;
  }

  private renderSeat(seat: ProviderQuotaRowModel) {
    return html`<div class="seat" data-testid="subscription-seat" data-machine=${seat.machine}>
      <div class="title">
        <strong>${seat.machine}</strong>
        <span class="muted">${maskEmailText(seat.profile)}</span>
        ${seat.state === 'active' ? html`<span class="badge ok">active</span>` : nothing}
        ${this.renderHealth(seat, seat.state === 'cooling')}
        ${seat.sampleAge ? html`<span class="muted">read ${seat.sampleAge} ago</span>` : nothing}
      </div>
      ${seat.windows.length
        ? this.renderPools(seat)
        : html`<span class="muted">${maskEmailText(seat.error ?? 'Quota not reported')}</span>`}
    </div>`;
  }

  private renderPools({ windows }: Pick<ProviderQuotaRowModel, 'windows'>) {
    return html`<div class="pools">
      ${windowsByPool(windows).map(
        ([group, pool]) =>
          html`<div class="pool" data-pool=${group ?? ''}>
            ${group ? html`<span class="muted">${group}</span>` : nothing}
            ${pool.map((window) => renderQuotaMeter(window, this.now))}
          </div>`,
      )}
    </div>`;
  }

  private renderResets(account: FleetAccountSummary) {
    const label = resetCreditsLabel(account.resetCredits, this.now);
    return label ? html`<span data-testid="subscription-reset-count">${label}</span>` : nothing;
  }

  private renderAccount(account: FleetAccountSummary, index: number) {
    const ref = account.accountRef ?? '';
    const selected = this.view.get(V.account);
    const open = Boolean(selected) && account.accountRefs.includes(selected);
    const sampled = oldestSample(account.windows);
    const age = quotaSampleAge(sampled, this.now);
    const detailId = `account-${account.runner}-${index}`;
    return html`<article class="account" data-testid="subscription-account" data-account=${ref}>
      <div class="row">
        <div class="who">
          <div class="title">
            <strong data-testid="subscription-email"
              >${accountDisplayName(account.email, this.revealed)}</strong
            >
            ${this.renderHealth(account, account.cooling)}
          </div>
          ${account.loginMethod
            ? html`<span class="muted">${maskEmailText(account.loginMethod)}</span>`
            : nothing}
          <span class="muted" data-testid="subscription-machines"
            >on ${account.machines.join(', ')}</span
          >
          <span class="muted" data-testid="subscription-sample-age"
            >${!account.windows.length
              ? 'quota not reported'
              : age
                ? `read ${age} ago`
                : sampled
                  ? 'read just now'
                  : 'sample age unknown'}</span
          >
          ${this.renderResets(account)}
          <div>
            <button
              data-testid="subscription-expand"
              aria-expanded=${open}
              aria-controls=${detailId}
              ?disabled=${!ref}
              @click=${() => this.view.set(V.account, open ? '' : ref, 'push')}
            >
              ${open ? 'Hide details' : 'Machines and usage'}
            </button>
          </div>
        </div>
        ${this.renderPools(account)}
      </div>
      <div id=${detailId} class=${open ? 'detail' : ''} ?hidden=${!open}>
        ${open
          ? html`${this.renderUsage(account)}
              <div>
                <subscription-resets
                  .account=${account}
                  .revealed=${this.revealed}
                  .now=${this.now}
                ></subscription-resets>
                ${account.seats.map((seat) => this.renderSeat(seat))}
              </div>`
          : nothing}
      </div>
    </article>`;
  }

  private renderGroup({ provider, capacity, accounts }: SubscriptionProviderGroup) {
    return html`<section
      class="group"
      data-testid="subscription-provider"
      data-provider=${provider}
    >
      <div class="group-head">
        <h3>${provider}</h3>
        <span class="muted" data-testid="subscription-capacity">${capacity}</span>
      </div>
      ${accounts.map((account, index) => this.renderAccount(account, index))}
    </section>`;
  }

  private renderUnattributed() {
    const cost = this.usage.state.data?.cost;
    const rest = cost && unattributedUsage(cost);
    if (!rest) return nothing;
    return html`<section class="group" data-testid="subscription-unattributed">
      <h3>Unattributed</h3>
      <p class="muted">
        Subscription work of all providers whose account was not recorded, last
        ${this.view.get(V.range)}.
      </p>
      ${this.renderTotals(rest)}
    </section>`;
  }

  protected override render() {
    const { data, error, status } = this.accounts.state;
    const filter = { provider: this.view.get(V.provider), machine: this.view.get(V.machine) };
    const problem = this.refreshError || error?.message;
    const view = data && subscriptionsView(data, filter, this.now);
    return html`
      <div class="head">
        <h2>Subscriptions</h2>
        <div class="chips">
          <button
            data-testid="subscriptions-reveal"
            aria-pressed=${this.revealed}
            @click=${() => (this.revealed = !this.revealed)}
          >
            ${this.revealed ? 'Hide emails' : 'Show emails'}
          </button>
          <button
            data-testid="subscriptions-refresh"
            ?disabled=${this.refreshing}
            @click=${() => void this.refresh()}
          >
            ${this.refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>
      <p class="muted">${SCOPE_NOTE}</p>
      <div class="controls">
        ${this.renderChoices('Usage', 'range', ANALYTICS_WINDOWS)}
        ${this.renderChoices('Provider', 'provider', view?.providers ?? [])}
        ${this.renderChoices('Machine', 'machine', view?.machines ?? [])}
      </div>
      ${problem ? html`<p class="error" role="alert">${maskEmailText(problem)}</p>` : nothing}
      ${status === 'stale'
        ? html`<p class="muted" role="status">Saved snapshot, not live.</p>`
        : nothing}
      ${view
        ? view.groups.length
          ? view.groups.map((group) => this.renderGroup(group))
          : html`<p class="muted">No accounts match.</p>`
        : error
          ? nothing
          : html`<p class="muted" role="status">Loading accounts…</p>`}
      ${this.renderUnattributed()}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'subscriptions-panel': SubscriptionsPanel;
  }
}
