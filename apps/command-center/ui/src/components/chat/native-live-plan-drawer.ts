import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  buildLivePlanSections,
  livePlanGraphForSession,
  type LivePlanRow,
  type LivePlanSections,
  livePlanSessionTree,
  livePlanStartOfDay,
  livePlanTargetRoute,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSummary,
  type RunListRow,
  type WorkGraphProjection,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { getState, subscribe } from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

const DRAWER_STYLE = html`<style>
  .live-plan-drawer {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 25;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(340px, 92%);
    padding: 10px 12px;
    overflow-y: auto;
    border-left: 1px solid #262640;
    background: ${colors.bgSurface};
    box-shadow: -6px 0 18px rgba(0, 0, 0, 0.4);
    font-size: 11px;
  }
  .live-plan-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .live-plan-section h4 {
    margin: 0 0 4px;
    font-size: 11px;
    color: ${colors.textSecondary};
  }
  .live-plan-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
    padding: 4px 6px;
    margin-bottom: 3px;
    border: 1px solid #262640;
    border-radius: 6px;
    color: ${colors.textPrimary};
    text-decoration: none;
  }
  a.live-plan-row:hover {
    background: ${colors.bgCardHover};
  }
  a.live-plan-row:focus-visible {
    outline: 1.5px solid ${colors.accent};
    outline-offset: -1px;
  }
  .live-plan-row[data-tone='attention'] {
    border-color: ${colors.statusWarn};
  }
  .live-plan-row[data-tone='active'] {
    border-color: ${colors.accent};
  }
  .live-plan-row[data-tone='success'] {
    border-color: ${colors.statusOk};
  }
  .live-plan-muted {
    color: ${colors.textMuted};
  }
</style>`;

/**
 * Live Plan drawer (MANUAL-000245): the Lead's WorkGraph, its ADR-079 session tree and their
 * runs in four sections. Every input is an existing WebSocket-fed client cache (app state for
 * graphs and runs, the shared native session list read), so the view re-renders on events and
 * never polls.
 */
@customElement('native-live-plan-drawer')
export class NativeLivePlanDrawer extends LitElement {
  @property() sessionId = '';

  @state() private graphs: readonly WorkGraphProjection[] = getState().workGraphs;
  @state() private runs: readonly RunListRow[] = getState().runs;
  @state() private sessions: readonly NativeSessionSummary[] = [];
  @state() private shippedOpen = false;
  private unsubscribe?: () => void;
  private readonly sessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (queryState) => {
      this.sessions = this.sessionsQuery.belongsToWorkspace
        ? (queryState.data?.sessions ?? [])
        : [];
    },
  );

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.unsubscribe = subscribe((appState) => {
      if (appState.workGraphs !== this.graphs) this.graphs = appState.workGraphs;
      if (appState.runs !== this.runs) this.runs = appState.runs;
    });
    const owner = getResourceNativeOwnerId();
    this.sessionsQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('sessionId')) this.shippedOpen = false;
  }

  private sections(): { graph?: WorkGraphProjection; sections: LivePlanSections } {
    const graph = livePlanGraphForSession(this.graphs, this.sessionId);
    const sessions = livePlanSessionTree(this.sessions, this.sessionId);
    const sections = buildLivePlanSections({
      graph,
      sessions,
      runs: this.runs,
      startOfDayMs: livePlanStartOfDay(Date.now()),
    });
    return graph ? { graph, sections } : { sections };
  }

  private renderRow(row: LivePlanRow): TemplateResult {
    const body = html`<strong>${row.label}</strong> ${row.detail
        ? html`<span class="live-plan-muted">${row.detail}</span>`
        : nothing}
      ${row.badge ? html`<span class="live-plan-muted">${row.badge}</span>` : nothing}`;
    return row.target
      ? html`<a
          class="live-plan-row"
          data-testid="native-live-plan-row"
          data-key=${row.key}
          data-tone=${row.tone}
          href=${livePlanTargetRoute(row.target)}
          target=${row.target.kind === 'pr' ? '_blank' : nothing}
          rel=${row.target.kind === 'pr' ? 'noopener' : nothing}
          >${body}</a
        >`
      : html`<div
          class="live-plan-row"
          data-testid="native-live-plan-row"
          data-key=${row.key}
          data-tone=${row.tone}
        >
          ${body}
        </div>`;
  }

  private renderSection(id: string, title: string, rows: readonly LivePlanRow[], empty: string) {
    return html`<section class="live-plan-section" data-testid=${`native-live-plan-section-${id}`}>
      <h4>${title} (${rows.length})</h4>
      ${rows.length
        ? rows.map((row) => this.renderRow(row))
        : html`<span class="live-plan-muted">${empty}</span>`}
    </section>`;
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent('close'));
  }

  override render() {
    const { graph, sections } = this.sections();
    const shipped = sections.shippedToday;
    return html`${DRAWER_STYLE}
      <aside
        class="live-plan-drawer"
        role="region"
        aria-label="Live Plan"
        data-testid="native-live-plan-drawer"
        data-graph-id=${graph?.graph.id ?? ''}
      >
        <div class="live-plan-head">
          <strong>Live Plan</strong>
          <button type="button" data-testid="native-live-plan-close" @click=${() => this.close()}>
            Close
          </button>
        </div>
        ${graph
          ? html`<a
              class="live-plan-muted"
              data-testid="native-live-plan-graph-link"
              href=${livePlanTargetRoute({ kind: 'graph', graphId: graph.graph.id })}
              >${graph.graph.title}</a
            >`
          : html`<span class="live-plan-muted" data-testid="native-live-plan-no-graph"
              >No plan graph tracks this session yet. Child sessions and runs still show.</span
            >`}
        ${sections.goal
          ? html`<div
              class="live-plan-row"
              data-testid="native-live-plan-goal"
              data-tone=${sections.goal.tone}
            >
              <strong>${sections.goal.label}</strong
              ><span class="live-plan-muted">${sections.goal.detail}</span>
            </div>`
          : nothing}
        ${this.renderSection(
          'needs-your-call',
          'Needs Your Call',
          sections.needsYourCall,
          'Nothing waiting on you.',
        )}
        ${this.renderSection('in-flight', 'In Flight', sections.inFlight, 'Nothing running.')}
        ${this.renderSection(
          'up-next',
          'Dependencies & Up Next',
          sections.upNext,
          'Nothing queued.',
        )}
        <section class="live-plan-section" data-testid="native-live-plan-section-shipped-today">
          <button
            type="button"
            data-testid="native-live-plan-shipped-toggle"
            aria-expanded=${this.shippedOpen ? 'true' : 'false'}
            @click=${() => {
              this.shippedOpen = !this.shippedOpen;
            }}
          >
            Shipped Today (${shipped.count})
          </button>
          ${this.shippedOpen ? shipped.recent.map((row) => this.renderRow(row)) : nothing}
        </section>
      </aside>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-live-plan-drawer': NativeLivePlanDrawer;
  }
}
