// ADR-080 Part A: Left-hand rail renderer for the `#sessions` workbench.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  buildWorkbenchGroups,
  flattenWorkbenchTree,
  formatPrStackBadge,
  formatPrStackTooltip,
  formatSecondaryReposBadge,
  formatSecondaryReposTooltip,
  resolveWorkbenchRecordRepos,
  type RuntimeCapabilityClaimEntry,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  type SessionGroupMode,
  WORKBENCH_ARCHETYPE_LABELS,
  WORKBENCH_FACET_LABELS,
  WORKBENCH_FACETS,
  WORKBENCH_KIND_FILTERS,
  type WorkbenchFacet,
  workbenchFacetCountHolds,
  type WorkbenchFacetCounts,
  type WorkbenchKindFilter,
  type WorkbenchRecord,
  type WorkbenchRowKey,
  type WorkbenchTreeNode,
} from '@farmslot/protocol';

import { renderObservableWork } from '../shared/observable-work-strip.js';

import { renderWorkbenchLeaseStrip } from './workbench-lease-strip.js';

export interface WorkbenchRailCallbacks {
  onGroupChange(mode: SessionGroupMode): void;
  onFacetChange(facet: WorkbenchFacet): void;
  onKindChange(kind: WorkbenchKindFilter): void;
  onQueryInput(query: string): void;
  onSearchKeyDown(event: KeyboardEvent): void;
  onSearchBlur(): void;
  onSelectRow(key: WorkbenchRowKey): void;
  onLoadMoreRows(): void;
  onLoadMoreClaims(): void;
  onSwitchClassic(): void;
}

export interface WorkbenchRailState {
  rows: readonly WorkbenchRecord[];
  totalRows: number;
  hasMoreRows: boolean;
  loadingMoreRows: boolean;
  counts: WorkbenchFacetCounts;
  claims: readonly RuntimeCapabilityClaimEntry[];
  totalClaims: number;
  hasMoreClaims: boolean;
  loadingMoreClaims: boolean;
  groupMode: SessionGroupMode;
  facet: WorkbenchFacet;
  kind: WorkbenchKindFilter;
  query: string;
  selectedKey: string;
  loading: boolean;
  error: string;
}

const KIND_LABELS: Readonly<Record<WorkbenchKindFilter, string>> = {
  all: 'Any kind',
  run: 'Run',
  native: 'Native',
  terminal: 'Terminal',
};

function renderRowRepoBadges(
  record: WorkbenchRecord,
  primaryRepo: string | undefined,
  secondaryRepos: readonly string[],
  secondaryRepoCount: number | undefined,
  groupMode: SessionGroupMode,
) {
  if (record.foreignRedacted) return nothing;
  const secondaryCount = Math.max(secondaryRepoCount ?? 0, secondaryRepos.length);
  const secondaryTooltip =
    secondaryCount > 0
      ? formatSecondaryReposTooltip(primaryRepo, secondaryRepos, secondaryCount)
      : '';
  const showPrStack = groupMode === 'work' && record.links.prCount > 1;
  const prStackTooltip = showPrStack
    ? formatPrStackTooltip(record.links.prs, record.links.prCount)
    : '';
  return html`${secondaryCount > 0
    ? html`<span
        class="wb-multi-repo-pill"
        data-testid="workbench-multi-repo-pill"
        aria-label=${secondaryTooltip}
        data-tooltip=${secondaryTooltip}
        data-tooltip-pos="bottom-end"
        >${formatSecondaryReposBadge(secondaryCount)}</span
      >`
    : nothing}${showPrStack
    ? html`<span
        class="wb-pr-stack-pill"
        data-testid="workbench-pr-stack-pill"
        aria-label=${prStackTooltip}
        data-tooltip=${prStackTooltip}
        data-tooltip-pos="bottom-end"
        >${formatPrStackBadge(record.links.prCount)}</span
      >`
    : nothing}`;
}

function renderRow(
  node: WorkbenchTreeNode,
  selectedKey: string,
  onSelect: (key: WorkbenchRowKey) => void,
  groupMode: SessionGroupMode,
) {
  const { record, depth } = node;
  const selected = selectedKey === record.key;
  const stateLabel = record.current?.state ?? record.layers.run?.status ?? 'idle';
  const childCount = record.roles.lead?.childCount ?? 0;
  const descAttention = record.attention.descendantCount;
  const indentStyle = depth > 0 ? `margin-left:${depth * 14}px;border-left:2px solid #2d2d52;` : '';
  const { primaryRepo, secondaryRepos, secondaryRepoCount } = resolveWorkbenchRecordRepos(record);

  return html`<button
    type="button"
    class="wb-row ${selected ? 'selected' : ''} ${record.foreignRedacted ? 'redacted' : ''}"
    style=${indentStyle}
    data-workbench-row=${record.key}
    data-archetype=${record.archetype}
    data-depth=${depth}
    data-parent-key=${record.parentKey ?? nothing}
    data-foreign-redacted=${record.foreignRedacted ? 'true' : nothing}
    @click=${() => onSelect(record.key)}
  >
    <div class="wb-row-top">
      <span class="wb-badge" data-archetype=${record.archetype}
        >${WORKBENCH_ARCHETYPE_LABELS[record.archetype]}</span
      >
      <span class="wb-row-title">${record.title}</span>
      ${renderRowRepoBadges(record, primaryRepo, secondaryRepos, secondaryRepoCount, groupMode)}
      ${record.attention.direct
        ? html`<span class="wb-attention" data-attention-reason=${record.attention.direct.reason}
            >${record.attention.direct.reason}</span
          >`
        : nothing}
    </div>
    <div class="wb-row-meta">
      <span>${stateLabel}</span>
      ${!record.foreignRedacted && primaryRepo ? html`<span>${primaryRepo}</span>` : nothing}
      ${!record.foreignRedacted && record.workspace?.branch
        ? html`<span>${record.workspace.branch}</span>`
        : nothing}
      ${record.ref.entity === 'terminal' && record.executionCount > 1
        ? html`<span data-testid="workbench-row-panes">${record.executionCount} panes</span>`
        : nothing}
      ${!record.foreignRedacted && childCount > 0
        ? html`<span data-testid="workbench-row-rollup"
            >${childCount}
            ${childCount === 1 ? 'child' : 'children'}${descAttention > 0
              ? ` · ${descAttention} need you`
              : ''}</span
          >`
        : nothing}
      ${record.leases.map(
        (lease) =>
          html`<span class="wb-lease-pill"
            >${lease.label} (${lease.role}${lease.position ? ` #${lease.position}` : ''})</span
          >`,
      )}
      ${record.leasesOverflow ? html`<span class="wb-lease-pill">+more</span>` : nothing}
      ${!record.foreignRedacted && record.links.prs.length > 0
        ? record.links.prs.map(
            (pr) => html`<span>#${pr.number}${pr.ci ? ` (${pr.ci})` : ''}</span>`,
          )
        : nothing}
    </div>
    ${record.foreignRedacted
      ? nothing
      : renderObservableWork(record.layers.observableWork, {
          facts: { journalBytes: record.layers.passive.journalBytes },
        })}
  </button>`;
}

function renderRailFilters(state: WorkbenchRailState, cb: WorkbenchRailCallbacks) {
  return html`<div class="wb-controls">
    <div class="wb-chip-row" role="group" aria-label="Group workbench rows">
      ${SESSION_GROUP_MODES.map(
        (mode) =>
          html`<button
            type="button"
            class="wb-chip ${state.groupMode === mode ? 'active' : ''}"
            data-testid=${`workbench-group-${mode}`}
            aria-pressed=${state.groupMode === mode ? 'true' : 'false'}
            @click=${() => cb.onGroupChange(mode)}
          >
            ${SESSION_GROUP_LABELS[mode]}
          </button>`,
      )}
    </div>

    <div class="wb-chip-row" role="group" aria-label="Filter workbench facets">
      ${WORKBENCH_FACETS.map(
        (facet) =>
          html`<button
            type="button"
            class="wb-chip ${state.facet === facet ? 'active' : ''}"
            data-testid=${`workbench-facet-${facet}`}
            aria-pressed=${state.facet === facet ? 'true' : 'false'}
            @click=${() => cb.onFacetChange(facet)}
          >
            ${WORKBENCH_FACET_LABELS[facet]}
            ${workbenchFacetCountHolds(facet, state.kind)
              ? html`<span>${state.counts[facet]}</span>`
              : nothing}
          </button>`,
      )}
    </div>

    <div class="wb-chip-row" role="group" aria-label="Filter workbench kind">
      ${WORKBENCH_KIND_FILTERS.map(
        (kind) =>
          html`<button
            type="button"
            class="wb-chip ${state.kind === kind ? 'active' : ''}"
            data-testid=${`workbench-kind-${kind}`}
            aria-pressed=${state.kind === kind ? 'true' : 'false'}
            @click=${() => cb.onKindChange(kind)}
          >
            ${KIND_LABELS[kind]}
          </button>`,
      )}
    </div>

    <input
      type="search"
      class="wb-search"
      data-testid="workbench-search-input"
      placeholder="Search text or repo: pr: ticket: branch: run: kind: lease: state:"
      .value=${state.query}
      @input=${(event: Event) => {
        cb.onQueryInput((event.target as HTMLInputElement).value);
      }}
      @keydown=${cb.onSearchKeyDown}
      @blur=${cb.onSearchBlur}
    />
  </div>`;
}

/** Every row in the order the rail shows them. */
export function shownWorkbenchRows(
  rows: readonly WorkbenchRecord[],
  groupMode: SessionGroupMode,
): WorkbenchRecord[] {
  return buildWorkbenchGroups(rows, groupMode).flatMap((group) =>
    flattenWorkbenchTree(group.nodes).map((node) => node.record),
  );
}

export function renderWorkbenchRail(state: WorkbenchRailState, cb: WorkbenchRailCallbacks) {
  const groups = buildWorkbenchGroups(state.rows, state.groupMode);
  const headed = state.groupMode === 'project' || state.groupMode === 'work';

  return html`<aside class="wb-rail" data-testid="workbench-rail">
    <div class="wb-rail-header">
      <span class="wb-rail-title">
        Sessions Workbench
        <span class="wb-badge">${state.rows.length}</span>
      </span>
      <a class="wb-chip" data-testid="sessions-run-list-link" href="#sessions?kind=run">Run list</a>
      <button
        type="button"
        class="wb-chip"
        data-testid="sessions-workbench-classic-btn"
        @click=${() => cb.onSwitchClassic()}
      >
        Classic view
      </button>
    </div>

    ${state.error ? html`<div class="wb-error" role="alert">${state.error}</div>` : nothing}
    ${renderRailFilters(state, cb)}

    <div class="wb-list" data-testid="workbench-row-list">
      ${state.loading && state.rows.length === 0
        ? html`<div class="wb-empty">Loading sessions workbench…</div>`
        : state.rows.length === 0
          ? html`<div class="wb-empty">No matching entities in this facet.</div>`
          : repeat(
              groups,
              (group) => group.key,
              (group) =>
                html`${headed
                  ? html`<div class="wb-group-head" data-workbench-group=${group.key}>
                      <span>${group.label}</span>
                      <span
                        >${group.count}${group.attentionCount
                          ? ` · ${group.attentionCount} need you`
                          : ''}</span
                      >
                    </div>`
                  : nothing}
                ${repeat(
                  flattenWorkbenchTree(group.nodes),
                  (node) => node.record.key,
                  (node) => renderRow(node, state.selectedKey, cb.onSelectRow, state.groupMode),
                )}`,
            )}
      ${state.hasMoreRows
        ? html`<div style="padding:8px 10px">
            <button
              type="button"
              class="wb-btn"
              data-testid="workbench-load-more"
              ?disabled=${state.loadingMoreRows}
              @click=${cb.onLoadMoreRows}
            >
              ${state.loadingMoreRows
                ? 'Loading more…'
                : `Load more (${state.rows.length} of ${Math.max(state.totalRows, state.rows.length)})`}
            </button>
          </div>`
        : nothing}
    </div>

    ${renderWorkbenchLeaseStrip(state.claims, cb.onSelectRow, {
      total: state.totalClaims,
      hasMore: state.hasMoreClaims,
      loadingMore: state.loadingMoreClaims,
      onLoadMore: cb.onLoadMoreClaims,
    })}
  </aside>`;
}
