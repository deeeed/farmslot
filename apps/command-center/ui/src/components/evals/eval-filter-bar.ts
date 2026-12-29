// Search and filters above an Evals list. The choices live in the link, through the shared fields.
import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import {
  clearEvalFilterGroups,
  EVAL_FILTER_VIEW,
  evalActiveFilterCount,
  type EvalFilterGroup,
  type ViewStateContext,
  viewToggleField,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';
import { browserViewState } from '../../utils/view-state.js';

import { renderEvalSort } from './eval-sort.js';

export interface EvalFilterBarInput {
  view: ViewStateContext;
  groups: readonly EvalFilterGroup[];
  /** Filters shown further down the page, which this bar still counts and clears. */
  elsewhere?: readonly EvalFilterGroup[];
  placeholder: string;
  shown: number;
  total: number;
  noun: string;
  /** Whether the list follows the date order in the link. */
  dated?: boolean;
  /** The list's own order, in place of the date order. */
  sort?: TemplateResult;
  /** What the list needs in reach besides its filters; it stays when they are folded. */
  extra?: TemplateResult | typeof nothing;
}

function renderSelect(view: ViewStateContext, { field, label, options }: EvalFilterGroup) {
  const selected = view.get(field);
  return html`<label
    >${label}<select
      data-testid=${`eval-filter-${field.key}`}
      @change=${(event: Event) => {
        if (event.target instanceof HTMLSelectElement)
          view.set(field, event.target.value, 'replace');
      }}
    >
      <option value="" .selected=${!selected}>All</option>
      ${options.map(
        (option) =>
          html`<option value=${option.value} .selected=${option.value === selected}>
            ${option.label}
          </option>`,
      )}
    </select></label
  >`;
}

/** Filters of one part of a list, apart from the bar above all of it. */
export function renderEvalFilterGroups(view: ViewStateContext, groups: readonly EvalFilterGroup[]) {
  return groups.length
    ? html`<div class="eval-filters" data-testid="eval-part-filters">
        ${groups.map((group) => renderSelect(view, group))}
      </div>`
    : nothing;
}

export function renderEvalFilterBar(input: EvalFilterBarInput) {
  const { view, groups, elsewhere = [], placeholder, shown, total, noun, dated } = input;
  const { extra = nothing, sort = nothing } = input;
  const every = [...groups, ...elsewhere];
  const search = view.get(EVAL_FILTER_VIEW.search);
  const active = evalActiveFilterCount(every, view) + (search.trim() ? 1 : 0);
  // Two lists can stand side by side, and each folds alone. A list may keep its filters out of
  // the link, but never whether they are folded.
  const fold = viewToggleField('folds', `evalFilters:${noun}`, false);
  const folded = browserViewState.get(fold);
  const clear = () => view.update((values) => clearEvalFilterGroups(every, values), 'replace');
  const toggle = html`<button
    class="eval-button"
    data-testid="eval-filters-toggle"
    aria-expanded=${!folded}
    @click=${() => browserViewState.set(fold, !folded, 'replace')}
  >
    ${folded ? 'Show filters' : 'Hide filters'}${folded && active ? ` (${active} on)` : ''}
  </button>`;
  const fields = html`<div class="eval-filters" role="search" data-testid="eval-filters">
    <label class="eval-search"
      >Search<input
        type="search"
        data-testid="eval-search"
        placeholder=${placeholder}
        .value=${search}
        @input=${(event: Event) => {
          if (event.target instanceof HTMLInputElement)
            view.set(EVAL_FILTER_VIEW.search, event.target.value, 'replace');
        }}
    /></label>
    ${groups.map((group) => renderSelect(view, group))}${dated ? renderEvalSort() : sort}${toggle}
  </div>`;
  const match = html`<div class="eval-match" role="status" data-testid="eval-match-count">
    <span
      >${shown
        ? `${shown} of ${total} ${noun}`
        : `No ${noun} match. ${total} hidden by filters.`}</span
    >
    <button class="eval-button" data-testid="eval-clear-filters" @click=${clear}>
      Clear filters
    </button>
  </div>`;
  const counted = active > 0 && total > 0;
  return html`<div class="eval-sticky" data-testid="eval-sticky">
    ${folded ? nothing : fields}
    ${folded || counted || extra !== nothing
      ? html`<div class="eval-sticky-row">
          ${folded ? toggle : nothing}${counted ? match : nothing}${extra}
        </div>`
      : nothing}
  </div>`;
}

export const evalFilterBarStyles = css`
  .eval-filters,
  .eval-sticky-row,
  .eval-match {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 8px 12px;
  }
  .eval-sticky-row,
  .eval-match {
    align-items: center;
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .eval-filters label {
    display: grid;
    /* A long model or harness name is cut in its own box and never widens the page. */
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
    min-width: 0;
    max-width: min(100%, 220px);
    font-size: 12px;
  }
  .eval-filters select {
    text-overflow: ellipsis;
  }
  .eval-filters .eval-search {
    flex: 1 1 240px;
    max-width: 100%;
  }
  .eval-filters :is(input, select) {
    box-sizing: border-box;
    width: 100%;
    min-height: 32px;
    padding: 6px 8px;
    font: inherit;
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.textMuted)};
    border-radius: 4px;
  }
  @media (max-width: 640px) {
    .eval-filters label {
      flex: 1 1 calc(33% - 12px);
      max-width: 100%;
    }
    .eval-filters .eval-search {
      flex-basis: 100%;
    }
  }
`;
