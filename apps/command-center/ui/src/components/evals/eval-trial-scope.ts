// The live matrix opened from a dataset: only that dataset's trials, or one case's, and the way
// back to it.
import { css, html, type LitElement, nothing, type ReactiveController, unsafeCSS } from 'lit';

import {
  EVAL_DATASET_VIEW,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  Methods,
  openEvalsTab,
  type RunListRow,
  type ViewStateContext,
  viewTextField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { colors } from '../../styles/theme-tokens.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  EVAL_LIVE_SCOPE,
  evalDatasetTrials,
  evalTrialCount,
  indexEvalTrials,
} from './eval-live-trials.js';

const RUN = viewTextField('run');

export class EvalTrialScope implements ReactiveController {
  private readonly list: ResourceQueryController<EvalDatasetListResult>;
  private readonly detail: ResourceQueryController<EvalDatasetGetResult>;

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
    this.list.setQuery(active ? resourceQuery(Methods.EVAL_DATASET_LIST, {}) : undefined);
    this.detail.setQuery(
      active ? resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }) : undefined,
    );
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
    const source = this.detail.state.data;
    const datasets = this.list.state.data?.datasets;
    if (!source || !datasets) return [];
    const index = indexEvalTrials(
      runs,
      datasets.map(({ datasetId }) => datasetId),
    );
    const { all, byCase } = evalDatasetTrials(index, source);
    const caseId = this.view.get(EVAL_DATASET_VIEW.caseId);
    return caseId ? (byCase.get(caseId) ?? []) : all;
  }

  private back(): void {
    this.view.update((values) => {
      openEvalsTab(values, 'datasets');
      values.set(EVAL_LIVE_SCOPE, '');
      values.set(RUN, '');
    }, 'push');
  }

  render(count: number) {
    if (!this.active) return nothing;
    const source = this.detail.state.data;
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
