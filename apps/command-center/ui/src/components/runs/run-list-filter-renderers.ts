import { html, nothing } from 'lit';

interface Option<T extends string> {
  label: string;
  value: T;
}

export interface RunListToolbarContext<Tab extends string> {
  totalCount: number;
  tab: Tab;
  activeCount: number;
  manageMode: boolean;
  actionsReady?: boolean;
  setTab: (tab: Tab) => void;
  setManageMode: (manageMode: boolean) => void;
  openNewRun: () => void;
}

export function renderRunListToolbar<Tab extends string>(ctx: RunListToolbarContext<Tab>) {
  return html`
    <div class="header">
      <h2>Runs</h2>
      <span class="count">${ctx.totalCount} total</span>
    </div>
    <div class="toolbar">
      <button
        class="tab ${ctx.tab === 'active' ? 'active' : ''}"
        data-testid="runs-view-active"
        @click=${() => ctx.setTab('active' as Tab)}
      >
        Active (${ctx.activeCount})
      </button>
      <button
        class="tab ${ctx.tab !== 'active' ? 'active' : ''}"
        data-testid="runs-view-all"
        @click=${() => ctx.setTab('all' as Tab)}
      >
        All
      </button>
      <button
        class="manage-btn ${ctx.manageMode ? 'active' : ''}"
        @click=${() => ctx.setManageMode(!ctx.manageMode)}
      >
        ${ctx.manageMode ? 'Done managing' : 'Manage runs'}
      </button>
      <button class="new-run-btn" ?disabled=${ctx.actionsReady === false} @click=${ctx.openNewRun}>
        + New Run
      </button>
    </div>
  `;
}

export interface RunListSearchContext<Flow extends string, Sort extends string> {
  searchQuery: string;
  tagFilter: string;
  flowFilter: Flow;
  sortBy: Sort;
  filteredCount: number;
  totalCount: number;
  flowOptions: Option<Flow>[];
  sortOptions: Option<Sort>[];
  setSearchQuery: (value: string) => void;
  setTagFilter: (value: string) => void;
  setFlowFilter: (value: Flow) => void;
  setSortBy: (value: Sort) => void;
}

export function renderRunListSearchRow<Flow extends string, Sort extends string>(
  ctx: RunListSearchContext<Flow, Sort>,
) {
  return html`
    <div class="search-row">
      <input
        class="search-input"
        type="text"
        placeholder="Search ticket, PR, tag, slot..."
        .value=${ctx.searchQuery}
        @input=${(event: Event) => {
          ctx.setSearchQuery((event.target as HTMLInputElement).value);
        }}
      />
      <input
        class="tag-input"
        type="text"
        placeholder="Tag filter..."
        .value=${ctx.tagFilter}
        @change=${(event: Event) => {
          ctx.setTagFilter((event.target as HTMLInputElement).value);
        }}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Enter') ctx.setTagFilter((event.target as HTMLInputElement).value);
        }}
      />
      <select
        class="filter-select"
        data-testid="runs-flow-filter"
        @change=${(event: Event) => {
          ctx.setFlowFilter((event.target as HTMLSelectElement).value as Flow);
        }}
      >
        ${ctx.flowOptions.map(
          (option) =>
            html`<option value=${option.value} ?selected=${ctx.flowFilter === option.value}>
              ${option.label}
            </option>`,
        )}
      </select>
      <select
        class="filter-select"
        @change=${(event: Event) => {
          ctx.setSortBy((event.target as HTMLSelectElement).value as Sort);
        }}
      >
        ${ctx.sortOptions.map(
          (option) =>
            html`<option value=${option.value} ?selected=${ctx.sortBy === option.value}>
              ${option.label}
            </option>`,
        )}
      </select>
      <span class="result-count">Showing ${ctx.filteredCount} of ${ctx.totalCount} runs</span>
    </div>
  `;
}

export interface RunListFilterBarContext<Status extends string, Lane extends string> {
  /** History is the `runsTab=history` deep link: All, finished runs only. */
  history: boolean;
  showStatus: boolean;
  statusFilter: Status;
  statusPills: Option<Status>[];
  laneFilter: Lane;
  lanePills: Option<Lane>[];
  /** A deep-linked lane the pills do not offer, shown as a removable chip. */
  extraLaneLabel: string;
  familyFilter: string;
  tagFilter: string;
  quickTags: readonly string[];
  hasFilters: boolean;
  actionInProgress: boolean;
  setStatusFilter: (value: Status) => void;
  setLaneFilter: (value: Lane) => void;
  toggleTag: (tag: string) => void;
  clearHistory: () => void;
  clearFamilyFilter: () => void;
  clearFilters: () => void;
  startCleanup: () => void | Promise<void>;
  shortId: (id: string) => string;
}

function renderPills<T extends string>(
  label: string,
  pills: Option<T>[],
  current: T,
  select: (value: T) => void,
  testId: string,
) {
  return html`
    <span class="filter-label">${label}</span>
    ${pills.map(
      (pill) => html`
        <button
          class="pill ${current === pill.value ? 'active' : ''}"
          data-testid="${testId}-${pill.value || 'all'}"
          @click=${() => select(pill.value)}
        >
          ${pill.label}
        </button>
      `,
    )}
  `;
}

export function renderRunListFilterBar<Status extends string, Lane extends string>(
  ctx: RunListFilterBarContext<Status, Lane>,
) {
  return html`
    <div class="filter-bar" data-testid="runs-filter-bar">
      ${renderPills('Lane:', ctx.lanePills, ctx.laneFilter, ctx.setLaneFilter, 'runs-lane')}
      ${ctx.extraLaneLabel
        ? html`<button class="pill active" @click=${() => ctx.setLaneFilter('' as Lane)}>
            Lane ${ctx.extraLaneLabel} ×
          </button>`
        : nothing}
      ${ctx.showStatus
        ? renderPills(
            'Status:',
            ctx.statusPills,
            ctx.statusFilter,
            ctx.setStatusFilter,
            'runs-status',
          )
        : nothing}
      ${ctx.history
        ? html`<button class="pill active" @click=${ctx.clearHistory}>Finished only ×</button>`
        : nothing}
      ${ctx.familyFilter
        ? html`<button class="pill active" @click=${ctx.clearFamilyFilter}>
            Family ${ctx.shortId(ctx.familyFilter)} ×
          </button>`
        : nothing}
      ${ctx.hasFilters
        ? html`<button class="pill" data-testid="runs-clear-filters" @click=${ctx.clearFilters}>
            Clear filters
          </button>`
        : nothing}
      ${ctx.showStatus
        ? html`<button
            class="action-btn cleanup"
            style="margin-left: auto"
            ?disabled=${ctx.actionInProgress}
            @click=${ctx.startCleanup}
          >
            Cleanup
          </button>`
        : nothing}
    </div>
    ${ctx.quickTags.length
      ? html`<div class="filter-bar" data-testid="runs-quick-tags">
          <span class="filter-label">Tags:</span>
          ${ctx.quickTags.map(
            (tag) => html`
              <button
                class="pill ${ctx.tagFilter === tag ? 'active' : ''}"
                data-tag=${tag}
                title=${ctx.tagFilter === tag ? 'Clear tag filter' : `Filter by ${tag}`}
                @click=${() => ctx.toggleTag(tag)}
              >
                ${tag}${ctx.tagFilter === tag ? ' ×' : ''}
              </button>
            `,
          )}
        </div>`
      : nothing}
  `;
}

export interface RunListManageBarContext {
  selectedCount: number;
  selectedTerminalCount: number;
  /** Terminal or settled-blocked selections — what Archive can act on. */
  selectedArchivableCount: number;
  compareAllowed: boolean;
  actionInProgress: boolean;
  selectVisible: () => void;
  selectVisibleTerminal: () => void;
  clearSelection: () => void;
  compareSelected: () => void;
  archiveSelected: () => void | Promise<void>;
  deleteSelected: () => void | Promise<void>;
}

export function renderRunListManageBar(ctx: RunListManageBarContext) {
  return html`
    <div class="actions-bar manage">
      <span
        >${ctx.selectedCount}
        selected${ctx.selectedArchivableCount !== ctx.selectedCount
          ? ` · ${ctx.selectedArchivableCount} archivable`
          : ''}</span
      >
      <button class="action-secondary" @click=${ctx.selectVisible}>Select visible</button>
      <button class="action-secondary" @click=${ctx.selectVisibleTerminal}>
        Select visible terminal
      </button>
      <button
        class="action-secondary"
        ?disabled=${ctx.selectedCount === 0}
        @click=${ctx.clearSelection}
      >
        Clear
      </button>
      ${ctx.selectedCount === 2
        ? html`
            <button
              class="action-btn compare"
              title=${ctx.compareAllowed
                ? 'Compare runs'
                : 'Pick two runs from the same family to compare'}
              ?disabled=${!ctx.compareAllowed}
              @click=${ctx.compareSelected}
            >
              Compare
            </button>
          `
        : nothing}
      <button
        class="action-btn cleanup"
        ?disabled=${ctx.actionInProgress || ctx.selectedArchivableCount === 0}
        @click=${ctx.archiveSelected}
      >
        Archive
      </button>
      <button
        class="action-btn"
        ?disabled=${ctx.actionInProgress || ctx.selectedTerminalCount === 0}
        @click=${ctx.deleteSelected}
      >
        Delete
      </button>
    </div>
  `;
}
