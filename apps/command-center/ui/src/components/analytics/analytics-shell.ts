import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  ANALYTICS_VIEW_FIELDS as F,
  type AnalyticsBackfillResult,
  analyticsCostCsv,
  analyticsCostJson,
  analyticsQueryParamsForView,
  type AnalyticsQueryResult,
  type AnalyticsRange,
  analyticsViewRangeError,
  type AnalyticsViewSelection,
  Methods,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { hashRoute } from '../../utils/url-state.js';
import { useViewState } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { renderCostView } from './analytics-cost-view.js';
import { OPS_DIMENSIONS, type OpsDimensionKey, renderOpsView } from './analytics-ops-view.js';
import { analyticsStyles } from './analytics-styles.js';

// `#analytics` shell: Ops/Cost tabs, range and project controls, URL state, query, export.

const RANGES: ReadonlyArray<{ id: AnalyticsRange; label: string }> = [
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: 'all', label: 'All' },
  { id: 'custom', label: 'Custom' },
];

/** A relative-window result older than this is re-read, since time passing emits no change. */
const WINDOW_MAX_AGE_MS = 5 * 60_000;
const WINDOW_CHECK_MS = 60_000;

/** Searchable project picker once the list no longer fits a row of chips. */
const PROJECT_SEARCH_THRESHOLD = 6;

function download(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

@customElement('analytics-panel')
export class AnalyticsPanel extends LitElement {
  /** Inject data for dev-harness / tests; when null the component fetches itself. */
  @property({ attribute: false }) injectedResult: AnalyticsQueryResult | null = null;

  @state() private result: AnalyticsQueryResult | null = null;
  @state() private loading = false;
  @state() private backfilling = false;
  @state() private error = '';
  @state() private notice = '';
  @state() private commandError = '';
  @state() private projectSearch = '';
  private commandOwner?: string;
  private queryKey = '';
  private windowTimer?: ReturnType<typeof setInterval>;
  private readonly viewState = useViewState(this);
  private readonly query = new ResourceQueryController<AnalyticsQueryResult>(this, (state) => {
    this.result = this.query.belongsToWorkspace ? (state.data ?? null) : null;
    this.loading = state.status === 'loading';
    this.error = state.error?.message ?? '';
    if (this.commandOwner !== getResourceWorkspaceKey()) {
      this.notice = '';
      this.commandError = '';
    }
  });

  static styles = analyticsStyles;

  private get selection(): AnalyticsViewSelection {
    const v = this.viewState;
    return {
      view: v.get(F.view),
      range: v.get(F.range),
      projects: v.get(F.projects),
      from: v.get(F.from),
      to: v.get(F.to),
      host: v.get(F.host),
      flowType: v.get(F.flowType),
      runner: v.get(F.runner),
      model: v.get(F.model),
    };
  }

  connectedCallback() {
    super.connectedCallback();
    if (this.injectedResult) {
      this.result = this.injectedResult;
      return;
    }
    void this.load();
    this.windowTimer = setInterval(() => this.refreshAgedWindow(), WINDOW_CHECK_MS);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this.windowTimer);
    this.windowTimer = undefined;
  }

  /**
   * Sink appends invalidate the shared read, but records also age out of 24h/7d/30d with no
   * append. Re-read a relative window once its result is older than WINDOW_MAX_AGE_MS.
   */
  private refreshAgedWindow() {
    const { range } = this.selection;
    const { status, observedAt } = this.query.state;
    if (range !== '24h' && range !== '7d' && range !== '30d') return;
    if (status !== 'ready' || observedAt === undefined) return;
    if (Date.now() - observedAt < WINDOW_MAX_AGE_MS) return;
    this.query.requireFresh().catch((err: unknown) => {
      this.error = err instanceof Error ? err.message : String(err);
    });
  }

  /** Hash changes re-render through the view-state controller; restore the query before paint. */
  protected willUpdate(): void {
    if (this.injectedResult || !this.isConnected) return;
    if (typeof location !== 'undefined' && !hashRoute().startsWith('analytics')) return;
    void this.load();
  }

  /** Select the query for the current view state. Unchanged selections keep the shared read. */
  async load() {
    if (this.injectedResult) {
      this.result = this.injectedResult;
      return;
    }
    const rangeError = analyticsViewRangeError(this.selection);
    if (rangeError) {
      // An impossible custom range never broadens into another query or export.
      this.queryKey = '';
      this.query.setQuery(undefined);
      this.result = null;
      this.loading = false;
      this.error = rangeError;
      return;
    }
    const params = analyticsQueryParamsForView(this.selection);
    const key = JSON.stringify(params);
    if (key === this.queryKey) return;
    this.queryKey = key;
    let query: ResourceQuery<AnalyticsQueryResult>;
    try {
      query = resourceQuery<AnalyticsQueryResult>(Methods.ANALYTICS_QUERY, params);
    } catch (err) {
      // Hash selectors are user input; an invalid query cannot retain the previous filter's data.
      this.query.setQuery(undefined);
      this.result = null;
      this.loading = false;
      this.error = err instanceof Error ? err.message : String(err);
      return;
    }
    this.query.setQuery(query);
  }

  private async runBackfill() {
    if (this.backfilling) return;
    this.notice = '';
    this.commandError = '';
    const owner = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    this.commandOwner = owner;
    try {
      this.query.requireReady();
      this.backfilling = true;
      const res = await gateway.request<AnalyticsBackfillResult>(Methods.ANALYTICS_BACKFILL, {
        enrich: true,
      });
      if (owner !== getResourceWorkspaceKey() || connection !== gateway.resourceConnectionId)
        return;
      this.notice = `Backfill complete — wrote ${res.written}, enriched ${res.enriched ?? 0}, skipped ${res.skipped} of ${res.scanned} terminal runs.`;
      // The owning append publishes; the shared query observes that committed state.
    } catch (err) {
      // The retired workspace cannot contribute either success or error UI to its successor.
      if (owner !== getResourceWorkspaceKey() || connection !== gateway.resourceConnectionId)
        return;
      this.commandError = err instanceof Error ? err.message : String(err);
    } finally {
      this.backfilling = false;
    }
  }

  private setProjects(projects: readonly string[]) {
    this.viewState.set(F.projects, [...projects].sort(), 'push');
  }

  private toggleProject(project: string) {
    const current = this.selection.projects;
    this.setProjects(
      current.includes(project) ? current.filter((p) => p !== project) : [...current, project],
    );
  }

  private toggleOpsFilter(key: OpsDimensionKey, value: string) {
    this.viewState.update((values) => {
      if (key === 'flowType') {
        // Dimension values are strings; the field's own reader keeps only known flows.
        const flow = F.flowType.read(new URLSearchParams({ flowType: value }));
        values.set(F.flowType, values.get(F.flowType) === flow ? '' : flow);
        return;
      }
      const field = F[key];
      values.set(field, values.get(field) === value ? '' : value);
    }, 'push');
  }

  private setRange(range: AnalyticsRange) {
    this.viewState.update((values) => {
      values.set(F.range, range);
      if (range !== 'custom') {
        values.set(F.from, '');
        values.set(F.to, '');
      }
    }, 'push');
  }

  private exportResult(format: 'csv' | 'json') {
    const cost = this.result?.cost;
    if (!cost) return;
    const stamp = cost.until.slice(0, 10);
    if (format === 'csv')
      download(`farmslot-cost-${stamp}.csv`, 'text/csv', analyticsCostCsv(cost));
    else download(`farmslot-cost-${stamp}.json`, 'application/json', analyticsCostJson(cost));
  }

  private get staleNotice(): string {
    const { status, observedAt } = this.query.state;
    if (status !== 'stale' || observedAt === undefined) return '';
    const age = Math.max(0, Math.floor((Date.now() - observedAt) / 1000));
    return `Previous analytics, ${age}s old. Backfill waits for a current read.`;
  }

  private renderTabs() {
    const view = this.selection.view;
    return html`<div class="tabs" role="tablist">
      ${(['cost', 'ops'] as const).map(
        (tab) =>
          html`<button
            role="tab"
            class=${view === tab ? 'active' : ''}
            aria-selected=${view === tab}
            data-tab=${tab}
            @click=${() => this.viewState.set(F.view, tab, 'push')}
          >
            ${tab === 'cost' ? 'Cost' : 'Ops'}
          </button>`,
      )}
    </div>`;
  }

  private renderRange() {
    const { range, from, to } = this.selection;
    return html`<div class="control-row">
      <span class="dim-label">Range</span>
      <div class="segmented" role="group" aria-label="Range">
        ${RANGES.map(
          (r) =>
            html`<button
              class=${range === r.id ? 'active' : ''}
              data-range=${r.id}
              aria-pressed=${range === r.id}
              @click=${() => this.setRange(r.id)}
            >
              ${r.label}
            </button>`,
        )}
      </div>
      ${range === 'custom'
        ? html`<input
              type="date"
              aria-label="From"
              data-range-from
              .value=${from}
              @change=${(e: Event) =>
                this.viewState.set(F.from, (e.target as HTMLInputElement).value, 'replace')}
            />
            <input
              type="date"
              aria-label="To"
              data-range-to
              .value=${to}
              @change=${(e: Event) =>
                this.viewState.set(F.to, (e.target as HTMLInputElement).value, 'replace')}
            />`
        : nothing}
    </div>`;
  }

  private renderProjects(options: readonly string[]) {
    const selected = this.selection.projects;
    const all = [...new Set([...options, ...selected])].sort();
    const search = this.projectSearch.trim().toLowerCase();
    const shown =
      all.length > PROJECT_SEARCH_THRESHOLD && search
        ? all.filter((p) => p.toLowerCase().includes(search) || selected.includes(p))
        : all;
    return html`<div class="control-row">
      <span class="dim-label">Project</span>
      <div class="pills">
        <button
          class="pill ${selected.length ? '' : 'active'}"
          data-project-chip=""
          @click=${() => this.setProjects([])}
        >
          All
        </button>
        ${shown.map(
          (p) =>
            html`<button
              class="pill ${selected.includes(p) ? 'active' : ''}"
              data-project-chip=${p}
              aria-pressed=${selected.includes(p)}
              @click=${() => this.toggleProject(p)}
            >
              ${p}
            </button>`,
        )}
      </div>
      ${all.length > PROJECT_SEARCH_THRESHOLD
        ? html`<input
            type="search"
            placeholder="Filter projects"
            aria-label="Filter projects"
            .value=${this.projectSearch}
            @input=${(e: Event) => (this.projectSearch = (e.target as HTMLInputElement).value)}
          />`
        : nothing}
    </div>`;
  }

  private renderBody(r: AnalyticsQueryResult) {
    const sel = this.selection;
    if (sel.view === 'ops') {
      const filters = Object.fromEntries(
        OPS_DIMENSIONS.flatMap((d) => (sel[d.key] ? [[d.key, sel[d.key]]] : [])),
      );
      return renderOpsView({
        result: r,
        filters,
        loading: this.loading,
        hasActiveFilters: Object.keys(filters).length > 0 || sel.projects.length > 0,
        onToggle: (key, value) => this.toggleOpsFilter(key, value),
        onClear: () =>
          this.viewState.update((values) => {
            for (const d of OPS_DIMENSIONS) values.set(F[d.key], '');
            values.set(F.projects, []);
          }, 'push'),
      });
    }
    if (!r.cost) return html`<div class="empty">Loading cost…</div>`;
    return renderCostView({
      cost: r.cost,
      projects: sel.projects,
      metric: this.viewState.get(F.metric),
      loading: this.loading,
      onMetric: (metric) => this.viewState.set(F.metric, metric, 'replace'),
      onDrill: (project) => this.setProjects([project]),
      onBack: () => this.setProjects([]),
    });
  }

  render() {
    const r = this.result;
    const cost = this.selection.view === 'cost';
    return html`
      <div class="header">
        <div>
          <h2>${cost ? 'Usage & Cost' : 'Pipeline Analytics'}</h2>
          <div class="subtitle">
            ${cost
              ? 'Billed spend (metered API) apart from API-equivalent value for subscription and local work. Unpriced usage is counted, never shown as $0.'
              : 'Per-step bottlenecks, failure attribution, loop counts, wait time, and token usage across terminal runs.'}
          </div>
        </div>
        <div class="toolbar">
          ${this.renderTabs()}
          ${cost && r?.cost
            ? html`<button data-export="csv" @click=${() => this.exportResult('csv')}>CSV</button>
                <button data-export="json" @click=${() => this.exportResult('json')}>JSON</button>`
            : nothing}
          <button
            @click=${() => this.runBackfill()}
            ?disabled=${this.backfilling || !this.query.ready}
          >
            ${this.backfilling ? 'Backfilling…' : 'Backfill from runs'}
          </button>
        </div>
      </div>
      <div class="controls">
        ${this.renderRange()} ${this.renderProjects(r?.dimensions.projects ?? [])}
      </div>
      ${this.staleNotice ? html`<p data-analytics-stale>${this.staleNotice}</p>` : nothing}
      ${this.error
        ? html`<div class="error" role="alert">
            ${this.error}
            ${this.query.state.error
              ? html`<button
                  data-action="retry"
                  @click=${() => this.query.retry()}
                  ?disabled=${this.loading}
                >
                  Retry
                </button>`
              : nothing}
          </div>`
        : nothing}
      ${this.commandError ? html`<div class="error">${this.commandError}</div>` : nothing}
      ${this.notice ? html`<div class="notice">${this.notice}</div>` : nothing}
      ${!r
        ? html`<div class="empty">
            ${this.loading ? 'Loading analytics…' : 'No analytics yet.'}
          </div>`
        : this.renderBody(r)}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'analytics-panel': AnalyticsPanel;
  }
}
