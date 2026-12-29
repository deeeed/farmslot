// The Datasets list of the Datasets tab: one card per stored dataset, and what may be left out.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  EVAL_DATASET_VIEW,
  EVAL_SORT,
  evalDatasetFilterGroups,
  type EvalDatasetListEntry,
  type EvalDatasetSummary,
  filterEvalDatasets,
  sortEvalDatasets,
  type ViewStateContext,
} from '@farmslot/protocol';

import { renderProfileBadge } from './eval-case-fields.js';
import {
  EVAL_COVERAGE_GROUP,
  matchesEvalCoverage,
  supersededEvalDatasets,
} from './eval-cases-catalog.js';
import { renderEvalDatasetHygiene } from './eval-dataset-controls.js';
import { renderEvalFilterBar } from './eval-filter-bar.js';
import type { EvalLiveCounts } from './eval-live-counts.js';

export interface EvalDatasetCardsOptions {
  /** The link, and the filters of this list, which leave the link while a dataset is open. */
  link: ViewStateContext;
  view: ViewStateContext;
  datasets: readonly EvalDatasetListEntry[];
  selected: string;
  live: EvalLiveCounts;
  press: (datasetId: string) => void;
  tags: (dataset: EvalDatasetSummary) => unknown;
  launchButton: (datasetId: string, caseCount: number) => unknown;
}

function renderDatasetCard(
  d: EvalDatasetSummary,
  replaced: boolean,
  options: EvalDatasetCardsOptions,
) {
  const { live } = options;
  const selected = d.datasetId === options.selected;
  const profiles = new Set(live.stored.get(d.datasetId)?.cases.map((entry) => entry.taskProfile));
  return html`<article
    class="eval-panel eval-open-card ${selected ? 'selected' : ''}"
    data-testid="eval-dataset-card"
  >
    <button
      class="case"
      data-row-id=${d.datasetId}
      aria-expanded=${selected}
      @click=${() => options.press(d.datasetId)}
    >
      ${d.label}
    </button>
    <small>${d.project} · ${d.datasetId}</small>
    <p>${d.description}</p>
    <div class="bar" data-testid="eval-dataset-profiles">
      ${[...profiles].sort().map(renderProfileBadge)}${replaced
        ? html`<span class="split-badge" title="A newer version of this dataset is stored"
            >superseded</span
          >`
        : nothing}
    </div>
    ${options.tags(d)}
    <div class="eval-panel-head">
      <span>${d.caseCount} ${d.caseCount === 1 ? 'case' : 'cases'}</span>
      ${live.render(d.datasetId)}${options.launchButton(d.datasetId, d.caseCount)}
    </div>
  </article>`;
}

export function renderEvalDatasetCards(options: EvalDatasetCardsOptions) {
  const { link, view, datasets, selected, live } = options;
  const trials = (datasetId: string) => live.trials(datasetId)?.all.length;
  const replaced = supersededEvalDatasets(datasets);
  // The open dataset stays listed beside its detail.
  const stale = ({ datasetId }: EvalDatasetSummary) =>
    datasetId !== selected && (replaced.has(datasetId) || trials(datasetId) === 0);
  const hiding = link.get(EVAL_DATASET_VIEW.hide) === 'stale';
  const listed = hiding ? datasets.filter((dataset) => !stale(dataset)) : datasets;
  const shown = sortEvalDatasets(
    filterEvalDatasets(listed, view).filter(({ datasetId }) =>
      matchesEvalCoverage(view, trials(datasetId)),
    ),
    link.get(EVAL_SORT),
  );
  return html`${datasets.length
      ? renderEvalFilterBar({
          view,
          groups: [...evalDatasetFilterGroups(datasets, view), EVAL_COVERAGE_GROUP],
          placeholder: 'Dataset name, project or description',
          shown: shown.length,
          total: listed.length,
          noun: 'datasets',
          dated: true,
          extra: renderEvalDatasetHygiene(link, hiding, datasets.length - listed.length),
        })
      : nothing}
    <div class="cards">
      ${repeat(
        shown,
        (d) => d.datasetId,
        (d) => renderDatasetCard(d, replaced.has(d.datasetId), options),
      )}
    </div>`;
}
