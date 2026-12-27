// Search and filters above an Evals list. The choices live in the link, through the shared fields.
import { css, html, nothing, unsafeCSS } from 'lit';

import {
  clearEvalFilterGroups,
  EVAL_FILTER_VIEW,
  evalActiveFilterCount,
  type EvalFilterGroup,
  type ViewStateContext,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

export interface EvalFilterBarInput {
  view: ViewStateContext;
  groups: readonly EvalFilterGroup[];
  placeholder: string;
  shown: number;
  total: number;
  noun: string;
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

export function renderEvalFilterBar(input: EvalFilterBarInput) {
  const { view, groups, placeholder, shown, total, noun } = input;
  const search = view.get(EVAL_FILTER_VIEW.search);
  const filtered = Boolean(search.trim()) || evalActiveFilterCount(groups, view) > 0;
  const clear = () => view.update((values) => clearEvalFilterGroups(groups, values), 'replace');
  return html`<div class="eval-filters" role="search" data-testid="eval-filters">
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
      ${groups.map((group) => renderSelect(view, group))}
    </div>
    ${filtered && total
      ? html`<div class="eval-match" role="status" data-testid="eval-match-count">
          <span
            >${shown
              ? `${shown} of ${total} ${noun}`
              : `No ${noun} match. ${total} hidden by filters.`}</span
          >
          <button class="eval-button" data-testid="eval-clear-filters" @click=${clear}>
            Clear filters
          </button>
        </div>`
      : nothing}`;
}

export const evalFilterBarStyles = css`
  .eval-filters,
  .eval-match {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 8px 12px;
  }
  .eval-match {
    align-items: center;
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .eval-filters label {
    display: grid;
    gap: 4px;
    min-width: 0;
    max-width: 100%;
    font-size: 12px;
  }
  .eval-filters .eval-search {
    flex: 1 1 240px;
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
      flex: 1 1 calc(50% - 12px);
    }
    .eval-filters .eval-search {
      flex-basis: 100%;
    }
  }
`;
