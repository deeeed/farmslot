// The Cases list of the Datasets tab: every stored case once, with the datasets that hold it.
import { css, html, nothing, unsafeCSS } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  EVAL_CASE_SORTS,
  EVAL_DATASET_VIEW,
  type EvalCaseSort,
  type EvalDatasetCase,
  evalDatasetLaunchCase,
  type EvalDatasetSummary,
  evalReferenceView,
  type RunListRow,
  type ViewStateContext,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import { renderProfileBadge } from './eval-case-fields.js';
import {
  evalCaseDatasets,
  evalCaseTitle,
  type EvalCatalogCase,
  evalCatalogFilterGroups,
} from './eval-cases-catalog.js';
import { renderEvalFilterBar } from './eval-filter-bar.js';
import { renderEvalTrialBadge } from './eval-live-counts.js';

type Row = EvalCatalogCase<RunListRow>;

const SORT_LABELS: Record<EvalCaseSort, string> = {
  trials: 'Most trials',
  newest: 'Newest',
  name: 'Name',
};

export interface EvalCasesListOptions {
  view: ViewStateContext;
  datasets: readonly EvalDatasetSummary[];
  /** Every case, and those the filters leave, in order. */
  rows: readonly Row[];
  shown: readonly Row[];
  /** Datasets whose cases are not read yet. */
  unread: number;
  selected: string;
  press: (row: Row) => void;
  openDataset: (datasetId: string) => void;
  launch: (row: Row) => void;
  tags: (entry: EvalDatasetCase) => unknown;
}

function renderCaseSort(view: ViewStateContext) {
  const current = view.get(EVAL_DATASET_VIEW.caseSort);
  return html`<label class="eval-sort"
    >Sort<select
      data-testid="eval-case-sort"
      @change=${(event: Event) => {
        const chosen = EVAL_CASE_SORTS.find(
          (sort) => event.target instanceof HTMLSelectElement && event.target.value === sort,
        );
        if (chosen) view.set(EVAL_DATASET_VIEW.caseSort, chosen, 'replace');
      }}
    >
      ${EVAL_CASE_SORTS.map(
        (sort) =>
          html`<option value=${sort} .selected=${sort === current}>${SORT_LABELS[sort]}</option>`,
      )}
    </select></label
  >`;
}

export function renderEvalCaseDatasets(
  row: Pick<Row, 'members'>,
  openDataset: (datasetId: string) => void,
) {
  return html`<div class="dataset-chips" aria-label="Datasets with this case">
    ${evalCaseDatasets(row).map(
      ({ datasetId, label }) =>
        html`<button
          class="eval-button dataset-chip"
          data-testid="eval-case-dataset"
          data-dataset-id=${datasetId}
          title="Open this dataset"
          @click=${() => openDataset(datasetId)}
        >
          ${label}
        </button>`,
    )}
  </div>`;
}

function renderCaseCard(row: Row, options: EvalCasesListOptions) {
  const { entry } = row;
  const reference = evalReferenceView(entry.source);
  const selected = entry.caseId === options.selected;
  return html`<article
    class="eval-panel eval-open-card ${selected ? 'selected' : ''}"
    data-testid="eval-unique-case"
  >
    <button
      class="case"
      data-row-id=${entry.caseId}
      aria-expanded=${selected}
      @click=${() => options.press(row)}
    >
      ${evalCaseTitle(entry)}
    </button>
    <small
      >${reference.link?.kind === 'url'
        ? html`<a href=${reference.link.url} target="_blank" rel="noopener noreferrer"
            >${reference.label}</a
          >`
        : html`${reference.kindLabel} ${reference.label}`}</small
    >
    <div class="bar">
      ${renderProfileBadge(entry.taskProfile)}<span class="split-badge" title="Project"
        >${entry.project}</span
      >${renderEvalTrialBadge(row.trials?.length)}
    </div>
    ${options.tags(entry)} ${renderEvalCaseDatasets(row, options.openDataset)}
    <button
      class="eval-button primary"
      data-testid="eval-launch-unique-case"
      ?disabled=${!evalDatasetLaunchCase(entry)}
      @click=${() => options.launch(row)}
    >
      Launch case
    </button>
  </article>`;
}

export function renderEvalCasesList(options: EvalCasesListOptions) {
  const { view, datasets, rows, shown, unread } = options;
  return html`${rows.length
      ? renderEvalFilterBar({
          view,
          groups: evalCatalogFilterGroups(datasets, rows, view),
          placeholder: 'Case, PR, repo or problem',
          shown: shown.length,
          total: rows.length,
          noun: 'unique cases',
          sort: renderCaseSort(view),
        })
      : nothing}
    ${unread ? html`<p role="status">Reading the cases of ${unread} more datasets…</p>` : nothing}
    <div class="cards">
      ${repeat(
        shown,
        (row) => row.key,
        (row) => renderCaseCard(row, options),
      )}
    </div>`;
}

export const evalCasesListStyles = css`
  .dataset-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 8px 0;
  }
  .dataset-chip {
    min-width: 0;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .trial-badge {
    display: inline-block;
    padding: 1px 7px;
    border: 1px solid ${unsafeCSS(colors.accentHover)};
    border-radius: 999px;
    color: ${unsafeCSS(colors.textAccent)};
    font-size: 11px;
    white-space: nowrap;
  }
  .trial-badge.none {
    border: 1px dashed ${unsafeCSS(colors.textMuted)};
    color: ${unsafeCSS(colors.textSecondary)};
  }
`;
