import { html, nothing } from 'lit';

import { type EvalDatasetSummary, evalReviewRangeOf } from '@farmslot/protocol';

import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';

import {
  renderProfileBadge,
  renderProofFields,
  renderReviewFields,
  renderTaskProfileChoice,
} from './eval-case-fields.js';
import {
  criteriaFromText,
  type EvalCasePatch,
  type EvalSelectedCase,
} from './eval-suite-helpers.js';

export interface EvalBasketOptions {
  datasets: readonly EvalDatasetSummary[] | undefined;
  datasetsError: string;
  datasetId: string;
  datasetError: string;
  datasetLoading: boolean;
  datasetCases: readonly EvalSelectedCase[];
  selectedCases: readonly EvalSelectedCase[];
  chooseDataset: (datasetId: string) => void;
  toggleDatasetCase: (caseId: string) => void;
  openPicker: () => void;
  previewLinks: (selected: EvalSelectedCase) => unknown;
  updateCase: (selectionId: string, patch: EvalCasePatch) => void;
  removeCase: (selectionId: string) => void;
}

function caseSourceText(item: EvalSelectedCase): string {
  const { source } = item;
  const ref =
    source.kind === 'prior-run'
      ? `run ${source.runId.slice(0, 8)}`
      : source.kind === 'package'
        ? source.packagePath
        : source.ref;
  const { baseCommit, headCommit } = evalReviewRangeOf(item);
  const range =
    baseCommit && headCommit ? ` · ${baseCommit.slice(0, 7)}..${headCommit.slice(0, 7)}` : '';
  return `${item.project} · ${ref}${range}`;
}

function renderDatasetPicker(options: EvalBasketOptions) {
  const { datasets, datasetId } = options;
  if (options.datasetsError) return html`<p role="alert">${options.datasetsError}</p>`;
  if (!datasets) return html`<p>Reading datasets…</p>`;
  if (!datasets.length)
    return html`<p>No saved datasets yet. Add cases below, or create one under Datasets.</p>`;
  return renderChoiceButtons({
    options: ['', ...datasets.map((dataset) => dataset.datasetId)],
    value: datasetId,
    labels: {
      '': 'No dataset',
      ...Object.fromEntries(datasets.map((dataset) => [dataset.datasetId, dataset.label])),
    },
    hints: Object.fromEntries(
      datasets.map((dataset) => [
        dataset.datasetId,
        `${dataset.caseCount} case${dataset.caseCount === 1 ? '' : 's'}`,
      ]),
    ),
    ariaLabel: 'Dataset',
    testId: 'eval-dataset-choice',
    onSelect: options.chooseDataset,
  });
}

function renderDatasetCases(options: EvalBasketOptions) {
  if (options.datasetError) return html`<p role="alert">${options.datasetError}</p>`;
  if (options.datasetLoading) return html`<p role="status">Reading dataset…</p>`;
  if (!options.datasetId) return nothing;
  if (!options.datasetCases.length) return html`<p>This dataset has no launchable case.</p>`;
  const picked = new Set(
    options.selectedCases.filter((item) => item.datasetId).map((item) => item.datasetItemId),
  );
  return html`<ul class="pick-list" data-testid="eval-dataset-cases">
    ${options.datasetCases.map(
      (item) =>
        html`<li>
          <label>
            <input
              type="checkbox"
              .checked=${picked.has(item.datasetItemId)}
              @change=${() => options.toggleDatasetCase(item.datasetItemId)}
            />
            <span>
              <strong>${item.label}</strong>
              <span class="case-meta"
                >${renderProfileBadge(item.taskProfile)}<small>${caseSourceText(item)}</small></span
              >
              <span class="problem">${item.objective || 'No ticket problem stored'}</span>
            </span>
          </label>
          ${picked.has(item.datasetItemId)
            ? html`<button
                class="link-button"
                title="Edit a copy for this plan only; the dataset keeps its case"
                @click=${() => options.updateCase(item.selectionId, {})}
              >
                Edit a copy
              </button>`
            : nothing}
        </li>`,
    )}
  </ul>`;
}

function renderOwnCase(options: EvalBasketOptions, item: EvalSelectedCase) {
  const update = (patch: EvalCasePatch) => options.updateCase(item.selectionId, patch);
  const proof = item.proof ?? { acceptanceCriteria: [], qaProfileId: '' };
  return html`<article class="candidate-card" data-testid="eval-basket-case">
    <div class="candidate-card-head">
      <div>
        <strong>${item.label}</strong>
        <div class="case-meta">
          ${renderProfileBadge(item.taskProfile)}<small>${caseSourceText(item)}</small>
        </div>
        ${options.previewLinks(item)}
      </div>
      <button class="link-button" @click=${() => options.removeCase(item.selectionId)}>
        Remove
      </button>
    </div>
    <div class="eval-form-grid">
      <div class="wide field">
        <span class="field-label">Task profile</span>
        ${renderTaskProfileChoice(item.taskProfile, (taskProfile) => update({ taskProfile }))}
      </div>
      ${renderReviewFields(item.taskProfile, item, update)}
      <label class="wide"
        >Ticket problem
        <textarea
          rows="3"
          data-testid="eval-case-problem"
          placeholder="What the worker has to solve. Required to launch."
          .value=${item.objective}
          @input=${(event: InputEvent) =>
            update({ objective: (event.target as HTMLTextAreaElement).value })}
        ></textarea>
      </label>
      ${renderProofFields(
        item.taskProfile,
        proof.acceptanceCriteria.join('\n'),
        proof.qaProfileId,
        {
          criteria: (text) =>
            update({ proof: { ...proof, acceptanceCriteria: criteriaFromText(text) } }),
          qaProfile: (qaProfileId) => update({ proof: { ...proof, qaProfileId } }),
        },
      )}
      <label
        >Label
        <input
          .value=${item.label}
          @input=${(event: InputEvent) =>
            update({ label: (event.target as HTMLInputElement).value })}
      /></label>
    </div>
  </article>`;
}

export function renderEvalBasket(options: EvalBasketOptions) {
  const own = options.selectedCases.filter((item) => !item.datasetId);
  return html`<section class="eval-panel">
      <div class="eval-panel-title">Saved dataset</div>
      ${renderDatasetPicker(options)} ${renderDatasetCases(options)}
    </section>
    <section class="eval-panel">
      <div class="eval-panel-head">
        <div>
          <div class="eval-panel-title">Individual cases</div>
          <div class="eval-muted">
            Merged PRs, prior runs or pinned git refs, for this plan only.
          </div>
        </div>
        <button class="eval-button" data-testid="eval-add-cases" @click=${options.openPicker}>
          Add cases
        </button>
      </div>
      ${own.length
        ? html`<div class="candidate-card-list">
            ${own.map((item) => renderOwnCase(options, item))}
          </div>`
        : nothing}
    </section>`;
}
