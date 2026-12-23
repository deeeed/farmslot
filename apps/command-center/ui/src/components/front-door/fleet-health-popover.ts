import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type FleetNodeHealth,
  fleetNodeLoadLabel,
  fleetNodeStateLabel,
  type FleetWorktreesPruneResult,
  type GitHubRateLimitPayload,
  Methods,
  type ProviderAccountsSnapshotResult,
  providerQuotaRows,
  quotaTone,
  quotaWindowTitle,
  type SlotStatus,
  tightestQuotaWindow,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { getState } from '../../state.js';
import { colors, radii } from '../../styles/theme-tokens.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { FleetHealthController } from '../../utils/fleet-health.js';
import { fleetSeatsQuery } from '../fleet-map/fleet-seats-query.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';
import { githubQuotaView } from '../shared/summary-bar-model.js';

import { countSlots, nodeSkew, skewedNodes } from './fleet-popover-model.js';
import { frontDoorStyles, popoverStyles } from './front-door-styles.js';

const TONES = { ok: 'ok', warn: 'warn', fail: 'fail', unknown: '' } as const;

/** Nodes, slots, skew and quotas at a glance. Every action here only reads or copies. */
@customElement('fleet-health-popover')
export class FleetHealthPopover extends LitElement {
  @property({ attribute: false }) slots: readonly SlotStatus[] = [];
  @state() private busy = false;
  @state() private error = '';
  @state() private notice = '';
  @state() private cleanup?: FleetWorktreesPruneResult;
  private readonly health = new FleetHealthController(this, true);
  private readonly seats = new ResourceQueryController<ProviderAccountsSnapshotResult>(this);

  static styles = [
    frontDoorStyles,
    popoverStyles,
    css`
      ul {
        display: grid;
        gap: 6px;
        margin: 4px 0 0;
        padding: 0;
        list-style: none;
      }
      li {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 7px 9px;
        border: 1px solid ${unsafeCSS(colors.bgCardHover)};
        border-radius: ${unsafeCSS(radii.md)};
        background: ${unsafeCSS(colors.bgCard)};
        overflow-wrap: anywhere;
      }
      li.skew {
        border-color: ${unsafeCSS(colors.statusWarn)};
      }
      li .dot {
        margin-top: 5px;
      }
      .quotas {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 4px;
      }
      .skew-line {
        color: ${unsafeCSS(colors.statusWarn)};
      }
    `,
  ];

  protected override willUpdate(): void {
    this.seats.setQuery(fleetSeatsQuery(this.slots));
  }

  private async act(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.notice = '';
    try {
      await action();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
  }

  private copyUpdate(node: FleetNodeHealth): void {
    const command = node.build.updateCommand;
    if (!command) return;
    void this.act(async () => {
      await copyTextToClipboard(command);
      this.notice = `Copied the update command for ${node.machine}. Nothing has run.`;
    });
  }

  private previewCleanup(): void {
    void this.act(async () => {
      // Without `apply` the gateway only lists what it would remove.
      this.cleanup = await gateway.request<FleetWorktreesPruneResult>(
        Methods.FLEET_WORKTREES_PRUNE,
        {},
      );
    });
  }

  private renderNode(node: FleetNodeHealth) {
    const slots = countSlots(this.slots, node.machine);
    const skew = nodeSkew(node);
    const tone = { healthy: 'ok', warning: 'warn', degraded: 'fail', offline: 'fail' }[
      node.severity
    ];
    return html`<li class=${skew.length ? 'skew' : ''} data-testid="fleet-popover-node">
      <span class="dot ${tone}"></span>
      <div class="grow">
        <div>
          <strong>${node.machine}</strong> <span class="muted">${fleetNodeStateLabel(node)}</span>
        </div>
        <div class="muted">
          ${slots.active} active · ${slots.ready} ready of ${slots.total}
          slots${node.load ? ` · ${fleetNodeLoadLabel(node.load)}` : ''}
        </div>
        ${skew.map((line) => html`<div class="skew-line">${line}</div>`)}
      </div>
      ${node.build.updateCommand
        ? html`<button type="button" class="btn" @click=${() => this.copyUpdate(node)}>
            Copy update
          </button>`
        : nothing}
    </li>`;
  }

  private renderQuotas() {
    const { data, error, status } = this.seats.state;
    const rows = data ? providerQuotaRows(data, Date.now()) : [];
    const github: GitHubRateLimitPayload | null = getState().githubQuota;
    const gh = githubQuotaView(github);
    const known = rows.flatMap((row) => {
      const window = tightestQuotaWindow(row.windows);
      return window ? [{ row, window }] : [];
    });
    if (!known.length && !gh)
      return html`<p class="muted">
        ${error?.message ??
        (status === 'loading' && this.slots.length ? 'Reading quotas…' : 'No quota reported yet.')}
      </p>`;
    return html`<ul class="quotas">
      ${known.map(
        ({ row, window }) =>
          html`<li>
            <span class="dot ${TONES[quotaTone(window.remaining)]}"></span>
            <div class="grow">
              <div>${row.runner} <span class="muted">${row.profile} · ${row.machine}</span></div>
              <div class="muted">
                ${window.remaining}% left
                ${quotaWindowTitle(window)}${window.resetIn ? ` · resets in ${window.resetIn}` : ''}
              </div>
            </div>
          </li>`,
      )}
      ${gh
        ? html`<li>
            <span class="dot ${gh.warning ? 'warn' : 'ok'}"></span>
            <div class="grow">
              <div>GitHub <span class="muted">${gh.resource}</span></div>
              <div class="muted">${gh.remaining}/${gh.limit} left</div>
            </div>
          </li>`
        : nothing}
    </ul>`;
  }

  private renderCleanup() {
    const { cleanup } = this;
    if (!cleanup) return nothing;
    return html`<div data-testid="fleet-popover-cleanup">
      ${cleanup.removed.length
        ? html`${cleanup.removed.length} finished worktree${cleanup.removed.length === 1 ? '' : 's'}
            could go on ${cleanup.machine}. Nothing was removed.
            <ul>
              ${cleanup.removed.map(
                (entry) =>
                  html`<li>
                    <div class="grow">
                      ${entry.path}
                      <div class="muted">${entry.reason}</div>
                    </div>
                  </li>`,
              )}
            </ul>`
        : html`No finished worktrees on ${cleanup.machine}.`}
    </div>`;
  }

  override render() {
    const { snapshot, connected, refreshing, error } = this.health.state;
    const skew = snapshot ? skewedNodes(snapshot).length : 0;
    return html`<div
      class="popover"
      role="dialog"
      aria-label="Fleet Health"
      tabindex="-1"
      data-testid="fleet-popover"
    >
      <div class="popover-head">
        <h2>Fleet Health</h2>
        ${skew ? html`<span class="tag warn">${skew} skewed</span>` : nothing}
        <span class="grow"></span>
        <button
          type="button"
          class="btn quiet"
          data-layer-close
          @click=${() => this.dispatchEvent(new CustomEvent('close'))}
        >
          Close
        </button>
      </div>
      <section>
        <h3>Nodes &amp; slots</h3>
        ${snapshot
          ? html`<ul>
              ${snapshot.nodes.map((node) => this.renderNode(node))}
            </ul>`
          : html`<p class="muted">
              ${error || (connected ? 'Reading fleet health…' : 'Not connected to the gateway.')}
            </p>`}
      </section>
      <section>
        <h3>Model quotas</h3>
        ${this.renderQuotas()}
      </section>
      <section>
        <h3>Safe actions</h3>
        <div class="actions">
          <button
            type="button"
            class="btn"
            data-testid="fleet-popover-check"
            ?disabled=${!connected || refreshing}
            @click=${() => this.health.refresh()}
          >
            ${refreshing ? 'Checking…' : 'Check nodes again'}
          </button>
          ${gateway.isGlobalAdmin
            ? html`<button
                type="button"
                class="btn"
                data-testid="fleet-popover-preview"
                ?disabled=${!connected || this.busy}
                @click=${() => this.previewCleanup()}
              >
                Preview worktree cleanup
              </button>`
            : nothing}
          <a class="btn" href="#doctor" @click=${() => this.dispatchEvent(new CustomEvent('close'))}
            >Open Doctor</a
          >
        </div>
      </section>
      ${this.renderCleanup()}
      ${this.notice ? html`<div class="notice" role="status">${this.notice}</div>` : nothing}
      ${this.error || (snapshot && error)
        ? html`<div class="error" role="alert">${this.error || error}</div>`
        : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fleet-health-popover': FleetHealthPopover;
  }
}
