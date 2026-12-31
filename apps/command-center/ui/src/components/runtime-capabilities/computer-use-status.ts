import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ComputerUseApproveResult,
  type ComputerUseInstallResult,
  type ComputerUseRevokeResult,
  type FleetStatusResult,
  Methods,
  type NodeComputerUseHealth,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { fleetQuery } from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { COMPUTER_USE_INSTALL_TIMEOUT_MS } from '../../utils/resource-operation-timeout.js';
import { ConfirmActionTimer } from '../shared/confirm-action-model.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { computerUseView } from './computer-use-status-model.js';

type Action = 'check' | 'approve' | 'revoke';

/** One Mac's readiness for computer use (ADR-090), who holds its screen, and the stop button. */
@customElement('computer-use-status')
export class ComputerUseStatus extends LitElement {
  @property({ type: String }) slotId = '';
  @property({ type: String }) runId = '';

  @state() private busy: Action | null = null;
  @state() private outcome: { action: Action; text: string; failed: boolean } | null = null;
  @state() private pendingConfirm: string | null = null;

  private readonly fleet = new ResourceQueryController<FleetStatusResult>(this);
  private readonly confirmTimer = new ConfirmActionTimer({
    pendingConfirm: () => this.pendingConfirm,
    setPendingConfirm: (pending) => (this.pendingConfirm = pending),
  });

  connectedCallback(): void {
    super.connectedCallback();
    this.fleet.setQuery(fleetQuery);
  }

  disconnectedCallback(): void {
    this.confirmTimer.clear();
    super.disconnectedCallback();
  }

  protected willUpdate(changed: Map<string, unknown>): void {
    // Once a run holds the screen, "may use it once" is no longer true, also after it lets go.
    if (this.outcome?.action === 'approve' && this.health?.lease?.runId === this.runId)
      this.outcome = null;
    if (!changed.has('slotId') && !changed.has('runId')) return;
    this.outcome = null;
    this.confirmTimer.clear();
  }

  private get machine(): string | undefined {
    return this.fleet.state.data?.fleet.slots.find((slot) => slot.slot === this.slotId)?.machine;
  }

  private get health(): NodeComputerUseHealth | undefined {
    const { machine } = this;
    return this.fleet.state.data?.fleet.machines?.find((entry) => entry.machine === machine)
      ?.computerUse;
  }

  private async perform(action: Action, work: () => Promise<string>): Promise<void> {
    const { slotId, runId } = this;
    this.busy = action;
    this.outcome = null;
    let outcome: { text: string; failed: boolean };
    try {
      outcome = { text: await work(), failed: false };
    } catch (error) {
      outcome = { text: error instanceof Error ? error.message : String(error), failed: true };
    }
    this.busy = null;
    // The answer belongs to the slot and run it was asked for.
    if (this.slotId === slotId && this.runId === runId) this.outcome = { action, ...outcome };
  }

  private check(): Promise<void> {
    return this.perform('check', async () => {
      const { machine, health } = await gateway.request<ComputerUseInstallResult>(
        Methods.COMPUTER_USE_INSTALL,
        { slotId: this.slotId },
        COMPUTER_USE_INSTALL_TIMEOUT_MS,
      );
      return health.status === 'ready' ? `${machine} is ready.` : `${machine} was checked.`;
    });
  }

  private approve(machine: string): Promise<void> {
    return this.perform('approve', async () => {
      const { expiresAt } = await gateway.request<ComputerUseApproveResult>(
        Methods.COMPUTER_USE_APPROVE,
        { machine, runId: this.runId },
      );
      return `This run may use the screen once, if it asks before ${new Date(expiresAt).toLocaleTimeString()}.`;
    });
  }

  private revoke(machine: string): Promise<void> {
    return this.perform('revoke', async () => {
      const result = await gateway.request<ComputerUseRevokeResult>(
        Methods.COMPUTER_USE_REVOKE,
        { machine },
        90_000,
      );
      if (result.failures.length) throw new Error(result.failures.join('; '));
      return result.stopped
        ? `Stopped. Nothing controls ${machine} now.`
        : `Nothing was controlling ${machine}.`;
    });
  }

  protected render() {
    const { machine, health } = this;
    if (!machine) return nothing;
    const view = computerUseView(health);
    const busy = this.busy !== null;
    return html`
      <section
        data-testid="computer-use-status"
        data-machine=${machine}
        data-status=${view.status}
        aria-label="Computer use on ${machine}"
      >
        <div class="head">
          <strong>Screen of ${machine}</strong>
          <span class="badge ${view.status}">${view.label}</span>
        </div>
        ${view.facts.map(([name, value]) => html`<p><b>${name}</b> ${value}</p>`)}
        ${view.blockers.length
          ? html`<ul data-testid="computer-use-blockers">
              ${view.blockers.map((blocker) => html`<li>${blocker}</li>`)}
            </ul>`
          : nothing}
        ${this.outcome
          ? html`<p
              class=${this.outcome.failed ? 'failed' : 'done'}
              role=${this.outcome.failed ? 'alert' : 'status'}
              data-testid="computer-use-outcome"
            >
              ${this.outcome.text}
            </p>`
          : nothing}
        <div class="actions">
          <button data-testid="computer-use-check" ?disabled=${busy} @click=${() => this.check()}>
            ${this.busy === 'check'
              ? 'Checking…'
              : health?.status === 'absent'
                ? 'Install driver'
                : 'Check again'}
          </button>
          ${view.needsApproval && this.runId
            ? html`<button
                data-testid="computer-use-approve"
                ?disabled=${busy}
                @click=${() => this.approve(machine)}
              >
                ${this.busy === 'approve' ? 'Allowing…' : 'Allow this run once'}
              </button>`
            : nothing}
          <button
            class="stop"
            data-testid="computer-use-revoke"
            ?disabled=${busy}
            @click=${() => this.confirmTimer.confirm('revoke', () => void this.revoke(machine))}
          >
            ${this.busy === 'revoke'
              ? 'Stopping…'
              : this.pendingConfirm === 'revoke'
                ? 'Press again to stop'
                : 'Stop computer use'}
          </button>
        </div>
      </section>
    `;
  }

  static styles = css`
    section {
      margin: 10px 10px 0;
      padding: 10px;
      border: 1px solid var(--color-border, #303640);
      border-radius: 6px;
      background: ${unsafeCSS(colors.bgCard)};
      font-size: 11px;
    }
    .head {
      display: flex;
      justify-content: space-between;
      gap: 12px;
    }
    .badge {
      padding: 2px 6px;
      border-radius: 999px;
      background: #303845;
      color: #d9dee7;
      font-size: 9px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .badge.ready {
      color: ${unsafeCSS(colors.statusOk)};
    }
    .badge.blocked,
    ul {
      color: ${unsafeCSS(colors.statusWarn)};
    }
    p {
      margin: 6px 0 0;
      color: var(--color-text-secondary, #b5bdc9);
    }
    ul {
      margin: 6px 0 0;
      padding-left: 16px;
      line-height: 1.45;
      overflow-wrap: anywhere;
      user-select: text;
    }
    .failed {
      color: ${unsafeCSS(colors.textDanger)};
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    button {
      padding: 5px 8px;
      border: 1px solid var(--color-border, #394150);
      border-radius: 5px;
      background: var(--color-bg-card, #202630);
      color: inherit;
      cursor: pointer;
      font-size: 11px;
    }
    button:disabled {
      cursor: wait;
      opacity: 0.6;
    }
    .stop {
      border-color: #74443e;
      color: ${unsafeCSS(colors.textDanger)};
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'computer-use-status': ComputerUseStatus;
  }
}
