import { html, LitElement, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  buildLivePlanSections,
  type LivePlanChatCard,
  livePlanGraphForSession,
  type LivePlanLink,
  type LivePlanRow,
  type LivePlanSections,
  livePlanSessionTree,
  livePlanStartOfDay,
  livePlanTargetRoute,
  Methods,
  type NativeSessionListResult,
  type NativeSessionSummary,
  type PRWatchListResult,
  type RunListRow,
  withLivePlanChatCards,
  type WorkGraphCardListResult,
  type WorkGraphProjection,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import { getState, subscribe } from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

/** Idle times are shown in minutes. */
const MINUTE_MS = 60_000;

const PR_MONITORS_QUERY = resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST, {});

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
    /* The last row scrolls clear of the floating Co-Pilot button. */
    padding: 10px 12px 72px;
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
  }
  .live-plan-drawer .live-plan-row .live-plan-open {
    display: flex;
    flex: 1 1 100%;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
    min-width: 0;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    text-decoration: none;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .live-plan-drawer .live-plan-row .live-plan-open:hover {
    background: ${colors.bgCardHover};
  }
  .live-plan-drawer .live-plan-row .live-plan-open:focus-visible,
  .live-plan-drawer .live-plan-row .live-plan-jump:focus-visible {
    outline: 1.5px solid ${colors.accent};
    outline-offset: 1px;
  }
  .live-plan-drawer .live-plan-row .live-plan-jump {
    padding: 1px 6px;
    border: 1px solid ${colors.borderControl};
    border-radius: 999px;
    color: ${colors.textOnAccentTint};
    text-decoration: none;
  }
  .live-plan-drawer .live-plan-row .live-plan-jump:hover {
    background: ${colors.bgCardHover};
  }
  .live-plan-group {
    margin: 6px 0 3px;
    color: ${colors.textSecondary};
    font-weight: 600;
    overflow-wrap: anywhere;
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
 * graphs, runs and backlog; shared reads for sessions, PR monitors and pinned cards), so the view
 * re-renders on events, and each minute for idle times; it never polls. It only navigates: gates are answered where they live.
 */
@customElement('native-live-plan-drawer')
export class NativeLivePlanDrawer extends LitElement {
  @property() sessionId = '';
  /** Decision cards of the open chat; a row asks the chat to show one with `live-plan-card`. */
  @property({ attribute: false }) chatCards: readonly LivePlanChatCard[] = [];

  @state() private graphs: readonly WorkGraphProjection[] = getState().workGraphs;
  @state() private runs: readonly RunListRow[] = getState().runs;
  @state() private backlog = getState().backlogItems;
  @state() private sessions: readonly NativeSessionSummary[] = [];
  @state() private shippedOpen = false;
  private unsubscribe?: () => void;
  private clock?: ReturnType<typeof setInterval>;
  private readonly sessionsQuery = new ResourceQueryController<NativeSessionListResult>(
    this,
    (queryState) => {
      this.sessions = this.sessionsQuery.belongsToWorkspace
        ? (queryState.data?.sessions ?? [])
        : [];
    },
  );
  private readonly monitorsQuery = new ResourceQueryController<PRWatchListResult>(this);
  private readonly cardsQuery = new ResourceQueryController<WorkGraphCardListResult>(this);
  private cardsGraphId?: string;
  private farm?: {
    inputs: readonly unknown[];
    graph?: WorkGraphProjection;
    plan: LivePlanSections;
  };

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.unsubscribe = subscribe((appState) => {
      if (appState.workGraphs !== this.graphs) this.graphs = appState.workGraphs;
      if (appState.runs !== this.runs) this.runs = appState.runs;
      if (appState.backlogItems !== this.backlog) this.backlog = appState.backlogItems;
    });
    this.clock = setInterval(() => this.requestUpdate(), MINUTE_MS);
    const owner = getResourceNativeOwnerId();
    this.sessionsQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner)
        : undefined,
    );
    this.monitorsQuery.setQuery(PR_MONITORS_QUERY);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.clock);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('sessionId')) this.shippedOpen = false;
    const graph = livePlanGraphForSession(this.graphs, this.sessionId);
    // The list row only counts pinned cards; read them when there are any.
    const graphId = graph?.cardCount ? graph.graph.id : undefined;
    if (graphId === this.cardsGraphId) return;
    this.cardsGraphId = graphId;
    this.cardsQuery.setQuery(
      graphId
        ? resourceQuery<WorkGraphCardListResult>(Methods.WORK_GRAPH_CARD_LIST, { graphId })
        : undefined,
    );
  }

  /** The farm projection is kept while its inputs are: a streamed chat delta must not rebuild it. */
  private farmPlan() {
    const { sessionId, graphs, sessions, runs, backlog } = this;
    const monitors = this.monitorsQuery.state.data?.monitors;
    const graphCards = this.cardsGraphId ? this.cardsQuery.state.data?.cards : undefined;
    const nowMs = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
    const startOfDayMs = livePlanStartOfDay(nowMs);
    const inputs = [
      sessionId,
      graphs,
      sessions,
      runs,
      backlog,
      monitors,
      graphCards,
      nowMs,
    ] as const;
    if (this.farm?.inputs.every((input, index) => input === inputs[index])) return this.farm;
    const graph = livePlanGraphForSession(graphs, sessionId);
    const plan = buildLivePlanSections({
      graph,
      sessions: livePlanSessionTree(sessions, sessionId),
      runs,
      monitors,
      backlog,
      graphCards,
      startOfDayMs,
      nowMs,
    });
    this.farm = { inputs, graph, plan };
    return this.farm;
  }

  private openCard(cardKey: string): void {
    this.dispatchEvent(new CustomEvent('live-plan-card', { detail: cardKey, bubbles: true }));
    // On a phone the drawer covers the chat the card is in.
    if (window.innerWidth < 700) this.close();
  }

  private renderJump({ target, label }: LivePlanLink, className: string, body: unknown = label) {
    const external = target.kind === 'pr';
    return html`<a
      class=${className}
      data-testid=${`native-${className}`}
      href=${livePlanTargetRoute(target)}
      target=${external ? '_blank' : nothing}
      rel=${external ? 'noopener' : nothing}
      >${body}</a
    >`;
  }

  private renderRow(row: LivePlanRow): TemplateResult {
    const { cardKey, target, label } = row;
    const body = html`<strong>${label}</strong> ${row.detail
        ? html`<span class="live-plan-muted">${row.detail}</span>`
        : nothing}
      ${row.badge ? html`<span class="live-plan-muted">${row.badge}</span>` : nothing}`;
    return html`<div
      class="live-plan-row"
      data-testid="native-live-plan-row"
      data-key=${row.key}
      data-tone=${row.tone}
    >
      ${cardKey
        ? html`<button
            type="button"
            class="live-plan-open"
            data-testid="native-live-plan-open"
            @click=${() => this.openCard(cardKey)}
          >
            ${body}
          </button>`
        : target
          ? this.renderJump({ target, label }, 'live-plan-open', body)
          : body}
      ${row.links?.map((link) => this.renderJump(link, 'live-plan-jump'))}
    </div>`;
  }

  private renderSection(
    id: string,
    title: string,
    rows: readonly LivePlanRow[],
    hidden: number,
    empty: string,
  ) {
    return html`<section class="live-plan-section" data-testid=${`native-live-plan-section-${id}`}>
      <h4>${title} (${rows.length + hidden})</h4>
      ${rows.map(
        (row, index) =>
          html`${row.group && row.group !== rows[index - 1]?.group
            ? html`<div class="live-plan-group" data-testid="native-live-plan-group">
                ${row.group}
              </div>`
            : nothing}${this.renderRow(row)}`,
      )}
      ${rows.length ? nothing : html`<span class="live-plan-muted">${empty}</span>`}
      ${hidden ? html`<span class="live-plan-muted">${hidden} more not shown</span>` : nothing}
    </section>`;
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent('close'));
  }

  override render() {
    const { graph, plan } = this.farmPlan();
    const sections = withLivePlanChatCards(plan, this.chatCards);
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
          sections.hidden.needsYourCall,
          'Nothing waiting on you.',
        )}
        ${this.renderSection(
          'in-flight',
          'In Flight',
          sections.inFlight,
          sections.hidden.inFlight,
          'Nothing running.',
        )}
        ${this.renderSection(
          'up-next',
          'Dependencies & Up Next',
          sections.upNext,
          sections.hidden.upNext,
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
          ${this.shippedOpen
            ? html`<p class="live-plan-muted">${shipped.summary}</p>
                ${shipped.recent.map((row) => this.renderRow(row))}`
            : nothing}
        </section>
      </aside>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-live-plan-drawer': NativeLivePlanDrawer;
  }
}
