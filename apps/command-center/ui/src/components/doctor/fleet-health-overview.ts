import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  filterFleetHealthNodes,
  FLEET_HEALTH_FILTER_FIELD,
  FLEET_HEALTH_FILTERS,
  FLEET_HEALTH_NODES_FIELD,
  FLEET_HEALTH_SEVERITY_LABELS,
  fleetGatewayIssues,
  fleetGatewayLabel,
  type FleetHealthCheck,
  type FleetHealthFact,
  type FleetHealthIncident,
  fleetHealthPillLabel,
  type FleetHealthSnapshot,
  fleetNodeFacts,
  type FleetNodeHealth,
  fleetNodeStateLabel,
  summarizeFleetHealth,
} from '@farmslot/protocol';

import { copyTextToClipboard } from '../../utils/clipboard.js';
import { FleetHealthController } from '../../utils/fleet-health.js';
import { useViewState } from '../../utils/view-state.js';

import { fleetHealthOverviewStyles } from './fleet-health-overview-styles.js';

const checkedLabel = (at: string | null | undefined) =>
  at ? new Date(at).toLocaleTimeString() : 'not yet';

function renderFact(fact: FleetHealthCheck | FleetHealthFact) {
  return html`<li class="fact" data-fact=${fact.id}>
    <span class=${fact.status}>${fact.status}</span>
    <span>${fact.label}</span>
    <span class="muted">${fact.detail}${fact.hint ? html`<div>${fact.hint}</div>` : nothing}</span>
  </li>`;
}

/** The live Gateway and node cards above the Doctor's own sections. */
@customElement('fleet-health-overview')
export class FleetHealthOverview extends LitElement {
  private readonly health = new FleetHealthController(this, true);
  private readonly view = useViewState(this);
  /** The machine whose update command was copied last, or why copying it failed. */
  @state() private copied?: { machine: string; error?: string };

  static styles = fleetHealthOverviewStyles;

  private toggle(machine: string): void {
    const open = this.view.get(FLEET_HEALTH_NODES_FIELD);
    this.view.set(
      FLEET_HEALTH_NODES_FIELD,
      open.includes(machine) ? open.filter((entry) => entry !== machine) : [...open, machine],
    );
  }

  private async copy(machine: string, command: string): Promise<void> {
    try {
      await copyTextToClipboard(command);
      this.copied = { machine };
    } catch (error) {
      this.copied = { machine, error: error instanceof Error ? error.message : String(error) };
    }
  }

  render() {
    const { snapshot, connected, refreshing, error } = this.health.state;
    return html`
      <header>
        <div>
          <h2>Fleet health</h2>
          <div class="muted" data-testid="fleet-health-checked">
            ${snapshot
              ? html`${fleetHealthPillLabel(summarizeFleetHealth(snapshot))} · nodes checked
                ${checkedLabel(snapshot.checkedAt.fast)} · parity checked
                ${checkedLabel(snapshot.checkedAt.parity)}`
              : connected
                ? 'Reading fleet health…'
                : 'Not connected to the gateway'}
          </div>
        </div>
        <button
          type="button"
          class="primary"
          data-testid="fleet-health-recheck"
          ?disabled=${refreshing || !connected}
          @click=${() => this.health.refresh()}
        >
          ${refreshing ? 'Checking…' : 'Recheck now'}
        </button>
      </header>
      ${error ? html`<p class="fail" role="alert">${error}</p>` : nothing}
      ${snapshot?.errors.map((text) => html`<p class="warn">Check incomplete: ${text}</p>`)}
      ${snapshot ? this.renderSnapshot(snapshot, connected && !refreshing) : nothing}
    `;
  }

  private renderSnapshot(snapshot: FleetHealthSnapshot, canCheck: boolean) {
    const { gateway, nodes, incidents } = snapshot;
    const filter = this.view.get(FLEET_HEALTH_FILTER_FIELD);
    const shown = filterFleetHealthNodes(nodes, filter);
    return html`
      <section class="card gateway ${gateway.severity}" data-testid="fleet-health-gateway">
        <div class="title ${gateway.severity}">
          <h3>Gateway</h3>
          <span class="grow muted">${fleetGatewayLabel(gateway)}</span>
          <span class="severity">${FLEET_HEALTH_SEVERITY_LABELS[gateway.severity]}</span>
        </div>
        <ul>
          ${fleetGatewayIssues(gateway).map(renderFact)}
        </ul>
      </section>
      <div class="filters" role="group" aria-label="Filter nodes by health">
        ${FLEET_HEALTH_FILTERS.map(
          ({ id, label }) =>
            html`<button
              type="button"
              data-testid=${`fleet-health-filter-${id}`}
              aria-pressed=${String(filter === id)}
              @click=${() => this.view.set(FLEET_HEALTH_FILTER_FIELD, id)}
            >
              ${label} ${filterFleetHealthNodes(nodes, id).length}
            </button>`,
        )}
      </div>
      ${shown.length > 0
        ? shown.map((node) => this.renderNode(node, canCheck))
        : html`<p class="muted">
            ${nodes.length > 0 ? 'No node matches this filter.' : 'No node is known yet.'}
          </p>`}
      <section class="incidents" data-testid="fleet-health-incidents">
        <h3>Recent incidents</h3>
        ${incidents.length > 0
          ? html`<ul>
              ${incidents.map((incident) => this.renderIncident(incident))}
            </ul>`
          : html`<span class="muted">None since the gateway started.</span>`}
      </section>
    `;
  }

  private renderIncident({ at, severity, summary }: FleetHealthIncident) {
    return html`<li class="incident ${severity}">
      <time class="muted" datetime=${at}>${new Date(at).toLocaleString()}</time>
      <span class="severity">${summary}</span>
    </li>`;
  }

  private renderNode(node: FleetNodeHealth, canCheck: boolean) {
    const { machine, severity, reasons } = node;
    const open = this.view.get(FLEET_HEALTH_NODES_FIELD).includes(machine);
    const more = reasons.length > 1 ? ` (+${reasons.length - 1} more)` : '';
    return html`<section class="card ${severity}" data-testid=${`fleet-health-node-${machine}`}>
      <button
        type="button"
        class="title ${severity}"
        aria-expanded=${String(open)}
        @click=${() => this.toggle(machine)}
      >
        <span aria-hidden="true">${open ? '▾' : '▸'}</span>
        <h3>${machine}</h3>
        <span class="grow muted">
          ${fleetNodeStateLabel(node)}${reasons[0] ? html` · ${reasons[0].text}${more}` : nothing}
        </span>
        <span class="severity">${FLEET_HEALTH_SEVERITY_LABELS[severity]}</span>
      </button>
      ${open ? this.renderNodeBody(node, canCheck) : nothing}
    </section>`;
  }

  private renderNodeBody(node: FleetNodeHealth, canCheck: boolean) {
    const { machine } = node;
    const { updateCommand } = node.build;
    const copied = this.copied?.machine === machine ? this.copied : undefined;
    return html`<div class="body">
      ${updateCommand
        ? html`<div class="command">
            <code>${updateCommand}</code>
            <button
              type="button"
              data-testid=${`fleet-health-copy-${machine}`}
              @click=${() => this.copy(machine, updateCommand)}
            >
              ${copied && !copied.error ? 'Copied' : 'Copy update command'}
            </button>
            ${copied?.error
              ? html`<span class="fail" role="alert">${copied.error}</span>`
              : nothing}
          </div>`
        : nothing}
      <ul>
        ${fleetNodeFacts(node).map(renderFact)}
      </ul>
      <div class="command">
        <button
          type="button"
          ?disabled=${!canCheck || !node.connected}
          @click=${() => this.health.refresh({ tier: 'parity', machine })}
        >
          Recheck ${machine}
        </button>
        <span class="muted">Parity checked ${checkedLabel(node.parityCheckedAt)}</span>
      </div>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'fleet-health-overview': FleetHealthOverview;
  }
}
