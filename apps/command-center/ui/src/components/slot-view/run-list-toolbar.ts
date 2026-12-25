import { html, type LitElement, nothing, type ReactiveController } from 'lit';

type ToolbarHost = LitElement & { readonly open: boolean };

interface SearchedRun {
  ticketOrPr: string;
  summary?: string;
  branch?: string | null;
  status: string;
}

/**
 * The search, status filter and count over a scrolling list of runs. The bar sticks to the top of
 * the scroll region, and `stuck` says when it does, so it can lift off the rows passing under it.
 */
export class RunListToolbar implements ReactiveController {
  search = '';
  status = '';
  stuck = false;

  constructor(private readonly host: ToolbarHost) {
    host.addController(this);
  }

  hostConnected(): void {
    document.addEventListener('keydown', this.onKeydown);
  }

  hostDisconnected(): void {
    document.removeEventListener('keydown', this.onKeydown);
  }

  reset(): void {
    this.search = '';
    this.status = '';
    this.stuck = false;
    this.host.requestUpdate();
  }

  matches(run: SearchedRun, id: string): boolean {
    if (this.status && run.status !== this.status) return false;
    const query = this.search.trim().toLowerCase();
    return (
      !query ||
      [run.ticketOrPr, run.summary, run.branch, id].some((text) =>
        text?.toLowerCase().includes(query),
      )
    );
  }

  readonly onScroll = (): void => {
    const body = this.find('.sm-body');
    const bar = this.find('.sm-toolbar');
    const stuck = Boolean(
      body &&
      bar &&
      body.scrollTop > 0 &&
      bar.getBoundingClientRect().top <= body.getBoundingClientRect().top + 1,
    );
    if (stuck === this.stuck) return;
    this.stuck = stuck;
    this.host.requestUpdate();
  };

  scrollToTop(): void {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.find('.sm-body')?.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  }

  /** `prefix` names the dialog's own classes; `context` stays hidden until the bar sticks. */
  render(options: { prefix: string; statuses: string[]; count: unknown; context?: unknown }) {
    const { prefix } = options;
    // The chosen status stays listed after its last run moved on, or the filter would be invisible.
    const statuses = [
      ...new Set([...options.statuses, ...(this.status ? [this.status] : [])]),
    ].sort();
    return html`<div
      class="sm-toolbar ${prefix}-filters ${this.stuck ? 'is-stuck' : ''}"
      role="search"
    >
      <span class="sm-search">
        <input
          class="sm-field ${prefix}-input"
          type="text"
          aria-label="Search runs"
          aria-keyshortcuts="/"
          placeholder="Search ticket/PR, summary, branch, run ID…"
          .value=${this.search}
          @input=${(event: Event) => this.setSearch((event.target as HTMLInputElement).value)}
        />
        ${this.search
          ? html`<button
              type="button"
              class="sm-clear"
              aria-label="Clear search"
              @click=${() => {
                this.setSearch('');
                this.find('.sm-search input')?.focus();
              }}
            >
              ×
            </button>`
          : html`<kbd class="sm-key" title="Press / to search">/</kbd>`}
      </span>
      <select
        class="sm-field ${prefix}-select"
        aria-label="Filter by status"
        @change=${(event: Event) => {
          this.status = (event.target as HTMLSelectElement).value;
          this.showFirstMatch();
        }}
      >
        <option value="" ?selected=${!this.status}>All statuses</option>
        ${statuses.map(
          (status) =>
            html`<option value=${status} ?selected=${this.status === status}>${status}</option>`,
        )}
      </select>
      ${options.context ?? nothing}
      <span class="sm-count ${prefix}-result-count" role="status">${options.count}</span>
    </div>`;
  }

  private find(selector: string): HTMLElement | null {
    return this.host.renderRoot.querySelector<HTMLElement>(selector);
  }

  private setSearch(value: string): void {
    this.search = value;
    this.showFirstMatch();
  }

  /** While stuck, a new filter starts at its first match, not where the longer list was scrolled. */
  private showFirstMatch(): void {
    this.host.requestUpdate();
    if (!this.stuck) return;
    void this.host.updateComplete.then(() => {
      const body = this.find('.sm-body');
      const results = this.find('.sm-toolbar + *');
      const bar = this.find('.sm-toolbar');
      if (!body || !results || !bar) return;
      const hidden = bar.getBoundingClientRect().bottom - results.getBoundingClientRect().top;
      if (hidden > 0) body.scrollTop -= hidden;
    });
  }

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (!this.host.open || event.key !== '/' || event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const [target] = event.composedPath();
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.matches('input, textarea, select'))
    )
      return;
    const input = this.find('.sm-search input');
    if (!input) return;
    event.preventDefault();
    input.focus();
  };
}
