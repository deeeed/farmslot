// The live matrix opened from a dataset: only that dataset's trials, or one case's, and the way
// back to it.
import { css, html, type LitElement, nothing, type ReactiveController, unsafeCSS } from 'lit';

import {
  EVAL_DATASET_VIEW,
  type EvalDatasetGetResult,
  type EvalDatasetListEntry,
  type EvalDatasetListResult,
  Methods,
  openEvalsTab,
  type RunListRow,
  type ViewStateContext,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { colors } from '../../styles/theme-tokens.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  EVAL_LIVE_SCOPE,
  evalDatasetTrials,
  type EvalStoredDataset,
  evalTrialCount,
  indexEvalTrials,
} from './eval-live-trials.js';
import { EVAL_OPEN_RUN } from './eval-open-run.js';
import { storedDataset, storedDatasetsQuery } from './eval-stored-datasets.js';

export class EvalTrialScope implements ReactiveController {
  private readonly list: ResourceQueryController<EvalDatasetListResult>;
  private readonly detail: ResourceQueryController<EvalDatasetGetResult>;
  /** The rows last narrowed and what they came from: scrolling the list asks on every render. */
  private last?: { from: readonly unknown[]; rows: readonly RunListRow[] };

  constructor(
    host: LitElement,
    private readonly view: ViewStateContext,
  ) {
    host.addController(this);
    this.list = new ResourceQueryController(host);
    this.detail = new ResourceQueryController(host);
  }

  hostConnected(): void {}

  hostUpdate(): void {
    const { active, datasetId } = this;
    this.list.setQuery(active ? storedDatasetsQuery() : undefined);
    // Only for a list without cases, or for a dataset it does not name, whose refusal says why.
    const own = active && this.list.state.data && !this.listed?.cases;
    this.detail.setQuery(own ? resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }) : undefined);
  }

  private get listed(): EvalDatasetListEntry | undefined {
    return this.list.state.data?.datasets.find(({ datasetId }) => datasetId === this.datasetId);
  }

  private get source(): EvalStoredDataset | undefined {
    return storedDataset(this.list.state.data, this.datasetId, this.detail.state.data);
  }

  private get datasetId(): string {
    return this.view.get(EVAL_DATASET_VIEW.dataset);
  }

  get active(): boolean {
    return this.view.get(EVAL_LIVE_SCOPE) === 'dataset' && Boolean(this.datasetId);
  }

  /** The runs the matrix lists; none while the dataset that narrows them is not read. */
  narrow(runs: readonly RunListRow[] = []): readonly RunListRow[] {
    if (!this.active) return runs;
    const caseId = this.view.get(EVAL_DATASET_VIEW.caseId);
    const from = [runs, this.list.state.data, this.detail.state.data, this.datasetId, caseId];
    if (!this.last || from.some((value, at) => value !== this.last?.from[at]))
      this.last = { from, rows: this.trials(runs, caseId) };
    return this.last.rows;
  }

  private trials(runs: readonly RunListRow[], caseId: string): readonly RunListRow[] {
    const { source } = this;
    const datasets = this.list.state.data?.datasets;
    if (!source || !datasets) return [];
    const index = indexEvalTrials(
      runs,
      datasets.map(({ datasetId }) => datasetId),
    );
    const { all, byCase } = evalDatasetTrials(index, source);
    return caseId ? (byCase.get(caseId) ?? []) : all;
  }

  private back(): void {
    this.view.update((values) => {
      openEvalsTab(values, 'datasets');
      values.set(EVAL_LIVE_SCOPE, '');
      values.set(EVAL_OPEN_RUN, '');
    }, 'push');
  }

  render(count: number) {
    if (!this.active) return nothing;
    const { source } = this;
    const error = this.detail.state.error ?? this.list.state.error;
    const caseId = this.view.get(EVAL_DATASET_VIEW.caseId);
    const entry = source?.cases.find((item) => item.caseId === caseId);
    const name = [source?.dataset.label ?? this.datasetId, caseId && (entry?.label ?? caseId)]
      .filter(Boolean)
      .join(' · ');
    const status = error
      ? `${name}: ${error.message}`
      : source && this.list.state.data
        ? `${evalTrialCount(count)} of ${name}`
        : `Reading ${name}…`;
    return html`<div class="trial-scope" data-testid="eval-trial-scope">
      <span role=${error ? 'alert' : 'status'}>${status}</span>
      <button class="eval-button" data-testid="eval-scope-back" @click=${() => this.back()}>
        ← Back to dataset
      </button>
      <button
        class="eval-button"
        data-testid="eval-scope-clear"
        @click=${() => this.view.set(EVAL_LIVE_SCOPE, '')}
      >
        Show all trials
      </button>
    </div>`;
  }
}

export const evalTrialScopeStyles = css`
  .trial-scope {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    min-width: 0;
    font-size: 12px;
    color: ${unsafeCSS(colors.textPrimary)};
  }
`;
