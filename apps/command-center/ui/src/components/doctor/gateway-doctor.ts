import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import type {
  GatewayDoctorCheck,
  GatewayDoctorResult,
  GatewayDoctorSectionId,
  GatewayDoctorSectionReport,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { type PerformanceSnapshot, slowestActions } from '@farmslot/protocol/performance';

import '../shared/local-network-access-prompt.js';
import './fleet-health-overview.js';

import { gateway } from '../../gateway-client.js';
import { gatewayStatusMessage } from '../../gateway-status-message.js';
import { navigateHash, readViewChoice, viewChoiceHash } from '../../utils/url-state.js';

import {
  doctorSummary,
  initialSectionStates,
  sectionPlaceholder,
  sectionStatusClass,
  sectionStatusLabel,
} from './doctor-sections.js';
import { gatewayDoctorStyles } from './gateway-doctor-styles.js';

const performanceView = { route: 'doctor', param: 'slowest', defaultValue: 'closed' };

@customElement('gateway-doctor')
export class GatewayDoctor extends LitElement {
  @state() private sections: GatewayDoctorSectionReport[] = [];
  @state() private performanceSnapshot?: PerformanceSnapshot;
  @state() private performanceError = '';
  @state() private performanceLoading = false;
  @state() private performanceOpen = readViewChoice(performanceView) === 'open';
  private readonly restoreView = () => {
    this.performanceOpen = readViewChoice(performanceView) === 'open';
  };
  @state() private loading = false;
  @state() private error = '';
  private unsubscribeConnection: (() => void) | null = null;

  static styles = gatewayDoctorStyles;

  connectedCallback(): void {
    super.connectedCallback();
    this.restoreView();
    window.addEventListener('hashchange', this.restoreView);
    window.addEventListener('popstate', this.restoreView);
    this.unsubscribeConnection = gateway.onConnectionChange((state) => {
      // Disconnected copy names the cause (gateway down vs mixed content).
      if (state !== 'connected') this.error = gatewayStatusMessage(gateway);
      else if (!this.hasCompletedSection()) void this.loadCatalogAndRefreshAll();
      else this.error = '';
    });
    if (gateway.connectionState === 'connected') void this.loadCatalogAndRefreshAll();
    else this.error = gatewayStatusMessage(gateway);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this.restoreView);
    window.removeEventListener('popstate', this.restoreView);
    this.unsubscribeConnection?.();
    this.unsubscribeConnection = null;
  }

  private hasCompletedSection(): boolean {
    return this.sections.some((section) => section.status === 'complete');
  }

  private async loadCatalogAndRefreshAll(): Promise<void> {
    try {
      await this.loadCatalog();
      await this.refreshAll();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }

  private async loadCatalog(): Promise<GatewayDoctorSectionReport[]> {
    if (gateway.connectionState !== 'connected') {
      this.error = gatewayStatusMessage(gateway);
      return [];
    }
    const result = await gateway.request<GatewayDoctorResult>(
      Methods.GATEWAY_DOCTOR,
      { run: false },
      10_000,
    );
    const sections = initialSectionStates(result.availableSections);
    this.sections = sections;
    this.error = '';
    return sections;
  }

  private async refreshAll(): Promise<void> {
    if (gateway.connectionState !== 'connected') {
      this.error = gatewayStatusMessage(gateway);
      return;
    }
    this.loading = true;
    this.error = '';
    try {
      const sections = this.sections.length > 0 ? this.sections : await this.loadCatalog();
      this.sections = sections.map((section) => ({
        ...section,
        status: 'pending',
        section: null,
        error: '',
        checkedAt: null,
      }));
      // Each section settles on its own, so a slow one never holds the others back.
      await Promise.all(sections.map((section) => this.refreshSection(section.id)));
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      this.loading = false;
    }
  }

  private async refreshSection(id: GatewayDoctorSectionId): Promise<void> {
    if (gateway.connectionState !== 'connected') {
      this.error = gatewayStatusMessage(gateway);
      return;
    }
    this.updateSection(id, { status: 'running', error: '' });
    try {
      const result = await gateway.request<GatewayDoctorResult>(
        Methods.GATEWAY_DOCTOR,
        { sectionId: id },
        30_000,
      );
      const section = result.sections[0];
      if (!section) {
        throw new Error(`gateway.doctor returned no ${id} section`);
      }
      this.updateSection(id, {
        status: 'complete',
        section,
        error: '',
        checkedAt: result.generatedAt,
      });
    } catch (error) {
      this.updateSection(id, {
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      });
    }
  }

  private updateSection(
    id: GatewayDoctorSectionId,
    patch: Partial<GatewayDoctorSectionReport>,
  ): void {
    this.sections = this.sections.map((section) =>
      section.id === id ? { ...section, ...patch } : section,
    );
  }

  private async refreshPerformance(): Promise<void> {
    this.performanceLoading = true;
    this.performanceError = '';
    try {
      this.performanceSnapshot = await gateway.request<PerformanceSnapshot>(
        Methods.GATEWAY_PERFORMANCE_GET,
        {},
      );
    } catch (error) {
      this.performanceError = error instanceof Error ? error.message : String(error);
    } finally {
      this.performanceLoading = false;
    }
  }

  render() {
    const actions = this.performanceSnapshot ? slowestActions(this.performanceSnapshot) : [];
    return html`
      <div class="header">
        <div>
          <h1>Gateway Doctor</h1>
          <div class="copy">
            Validates the hosted Command Center connection to your local gateway, projects, slots,
            nodes, evidence capture, browser/CDP, simulator, and ADB setup. Sections refresh
            independently, so a slow check does not hold up the others.
          </div>
          <div class="meta">Connected gateway: ${gateway.gatewayUrl}</div>
        </div>
        <button @click=${() => this.refreshAll()} ?disabled=${this.loading}>
          ${this.loading ? 'Checking…' : 'Refresh all'}
        </button>
      </div>
      ${this.error ? html`<div class="error">${this.error}</div>` : nothing}
      <lna-prompt></lna-prompt>
      <fleet-health-overview></fleet-health-overview>
      <details
        class="section"
        ?open=${this.performanceOpen}
        @toggle=${(event: Event) => {
          const open = (event.target as HTMLDetailsElement).open;
          this.performanceOpen = open;
          const next = viewChoiceHash(performanceView, open ? 'open' : 'closed');
          if (location.hash !== next) navigateHash(next, 'push');
          if (open && !this.performanceSnapshot && !this.performanceLoading)
            void this.refreshPerformance();
        }}
      >
        <summary style="padding:12px;min-height:44px;box-sizing:border-box">
          Slowest actions
        </summary>
        <div style="padding:12px;overflow:auto">
          <button @click=${() => this.refreshPerformance()} ?disabled=${this.performanceLoading}>
            ${this.performanceLoading ? 'Reading…' : 'Refresh measurements'}
          </button>
          ${this.performanceError ? html`<p class="fail">${this.performanceError}</p>` : nothing}
          ${this.performanceSnapshot
            ? html`
                <p class="meta">
                  Since ${new Date(this.performanceSnapshot.startedAtMs).toLocaleString()} ·
                  ${this.performanceSnapshot.dropped} dropped samples. Percentiles use histogram
                  buckets.
                </p>
                ${actions.length
                  ? html`<table class="performance-table">
                      <thead>
                        <tr>
                          <th>Action</th>
                          <th>Count</th>
                          <th>p50 / p95 / max</th>
                          <th>p95 budget</th>
                          <th>Bytes</th>
                          <th>Processes / node calls</th>
                          <th>Observed cause</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${actions.slice(0, 20).map(
                          (row) =>
                            html`<tr>
                              <td>
                                ${row.method}
                                <div class="meta">
                                  ${row.side} ·
                                  ${row.phase}${row.cacheSource
                                    ? html` · ${row.cacheSource}`
                                    : nothing}
                                  · ${row.actionClass ?? 'gateway'}
                                </div>
                              </td>
                              <td data-label="Count">${row.count}</td>
                              <td data-label="p50 / p95 / max">
                                ${(row.p50 * 1000).toFixed(0)} / ${(row.p95 * 1000).toFixed(0)} /
                                ${(row.max * 1000).toFixed(0)} ms
                              </td>
                              <td data-label="p95 budget">
                                ${row.budgetStatus ?? 'unmeasured'}${row.budgetSeconds !== undefined
                                  ? html`<div class="meta">${row.budgetSeconds * 1000} ms</div>`
                                  : nothing}
                              </td>
                              <td data-label="Bytes">
                                ${row.bytesMeasured
                                  ? html`${Math.round(row.bytes / row.count)} / call`
                                  : html`Unmeasured`}
                              </td>
                              <td data-label="Processes / node calls">
                                ${row.processesMeasured
                                  ? html`${row.execCount} / ${row.nodeCount}
                                      <div class="meta">
                                        process ${row.execSeconds.toFixed(2)} s · node
                                        ${row.nodeSeconds.toFixed(2)} s · reconnect
                                        ${row.nodeWaitSeconds.toFixed(2)} s · loop max
                                        ${row.loopLagSeconds.toFixed(3)} s
                                      </div>`
                                  : html`Unmeasured`}
                              </td>
                              <td data-label="Observed cause">${row.causes.join(', ')}</td>
                            </tr>`,
                        )}
                      </tbody>
                    </table>`
                  : html`<p class="meta">No requests measured yet.</p>`}
              `
            : nothing}
        </div>
      </details>
      ${this.renderSummary()} ${this.sections.map((section) => this.renderSection(section))}
    `;
  }

  private renderSummary() {
    const summary = doctorSummary(this.sections);
    return html`<div class="summary">
      <span class="pill ok">${summary.ok} passing</span>
      <span class="pill warn">${summary.warn} warnings</span>
      <span class="pill fail">${summary.fail} failing</span>
      <span class="pill muted">${summary.running} running</span>
      <span class="pill muted">${summary.pending} pending</span>
    </div>`;
  }

  private async signIn({ signIn }: GatewayDoctorCheck): Promise<void> {
    if (!signIn) return;
    try {
      const { openSignInTerminal } = await import('../setup/sign-in-terminal.js');
      await openSignInTerminal(signIn);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }

  private renderSection(sectionState: GatewayDoctorSectionReport) {
    const section = sectionState.section;
    const statusLabel = sectionStatusLabel(sectionState);
    return html`
      <section class="section">
        <div class="section-title">
          <span>${sectionState.label}</span>
          <div class="section-actions">
            <span class=${sectionStatusClass(sectionState)}>${statusLabel}</span>
            ${sectionState.checkedAt
              ? html`<span>${new Date(sectionState.checkedAt).toLocaleTimeString()}</span>`
              : nothing}
            <button
              class="secondary"
              @click=${() => this.refreshSection(sectionState.id)}
              ?disabled=${sectionState.status === 'running'}
            >
              Retry
            </button>
          </div>
        </div>
        ${sectionState.error ? html`<div class="error">${sectionState.error}</div>` : nothing}
        ${sectionState.description
          ? html`<div class="section-description">${sectionState.description}</div>`
          : nothing}
        ${section
          ? section.checks.map(
              (check) => html`
                <div class="check">
                  <div class="status ${check.ok ? (check.warn ? 'warn' : 'ok') : 'fail'}">
                    ${check.ok ? (check.warn ? 'warn' : 'ok') : 'fail'}
                  </div>
                  <div class="label">${check.label}</div>
                  <div class="detail">
                    ${check.detail}
                    ${check.hint ? html`<div class="hint">${check.hint}</div>` : nothing}
                    ${check.signIn?.machine
                      ? html`<button class="secondary" @click=${() => void this.signIn(check)}>
                          Sign in
                        </button>`
                      : nothing}
                  </div>
                </div>
              `,
            )
          : html`<div class="section-placeholder">${sectionPlaceholder(sectionState)}</div>`}
      </section>
    `;
  }
}
