// Live trial counts of datasets and cases, and the link each count opens.
import { css, html, nothing, type ReactiveControllerHost, unsafeCSS } from 'lit';

import {
  clearEvalListFilters,
  EVAL_DATASET_VIEW,
  type EvalDatasetSummary,
  evalRunIdentityView,
  evalRunModel,
  openEvalsResults,
  type RunListRow,
  type ViewStateContext,
  viewTextField,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import {
  EVAL_LIVE_SCOPE,
  type EvalDatasetTrials,
  evalDatasetTrials,
  evalTrialCount,
  type EvalTrialIndex,
  indexEvalTrials,
} from './eval-live-trials.js';
import { StoredDatasetsController } from './eval-stored-datasets.js';

/** The run whose detail is open, under the parameter run detail knows. */
const RUN = viewTextField('run');

/**
 * Shows the live trials of a dataset, or of one of its cases, in the live matrix. The dataset
 * stays in the link, which is how the matrix leads back to it.
 */
export function openEvalLiveTrials(
  view: ViewStateContext,
  datasetId: string,
  caseId: string,
  runId: string,
): void {
  view.update((values) => {
    openEvalsResults(values, 'live');
    clearEvalListFilters(values);
    values.set(EVAL_LIVE_SCOPE, 'dataset');
    values.set(EVAL_DATASET_VIEW.dataset, datasetId);
    values.set(EVAL_DATASET_VIEW.caseId, caseId);
    values.set(RUN, runId);
  }, 'push');
}

/** Counts are made once per run list and dataset read, not once per card or row. */
export class EvalLiveCounts {
  readonly stored: StoredDatasetsController;
  private runs?: readonly RunListRow[];
  private ids = '';
  private index?: EvalTrialIndex<RunListRow>;
  private readonly counted = new Map<
    string,
    { source: unknown; trials: EvalDatasetTrials<RunListRow> }
  >();

  constructor(
    host: ReactiveControllerHost,
    private readonly view: ViewStateContext,
  ) {
    this.stored = new StoredDatasetsController(host);
  }

  sync(datasets: readonly EvalDatasetSummary[] | undefined, runs?: readonly RunListRow[]): void {
    if (datasets) this.stored.sync(datasets);
    const ids = (datasets ?? []).map(({ datasetId }) => datasetId);
    if (runs === this.runs && ids.join() === this.ids) return;
    this.runs = runs;
    this.ids = ids.join();
    this.index = runs && indexEvalTrials(runs, ids);
    this.counted.clear();
  }

  /** Undefined until both the runs and the cases of this dataset are read. */
  trials(datasetId: string): EvalDatasetTrials<RunListRow> | undefined {
    const source = this.stored.get(datasetId);
    if (!source || !this.index) return undefined;
    const held = this.counted.get(datasetId);
    if (held?.source === source) return held.trials;
    const trials = evalDatasetTrials(this.index, source);
    this.counted.set(datasetId, { source, trials });
    return trials;
  }

  /** A count that opens its trials, straight to the run when there is only one. */
  render(datasetId: string, caseId = '') {
    const found = this.trials(datasetId);
    if (!found) {
      const error = this.stored.error(datasetId);
      return html`<span class="live-none" data-testid="eval-live-count" title=${error || nothing}
        >${error ? 'Live trials unknown' : 'Counting live trials…'}</span
      >`;
    }
    const trials = caseId ? (found.byCase.get(caseId) ?? []) : found.all;
    if (!trials.length)
      return html`<span class="live-none" data-testid="eval-live-count">No live trials</span>`;
    return html`<button
      class="eval-button live-count"
      data-testid="eval-live-count"
      title="Open in the live matrix"
      @click=${() =>
        openEvalLiveTrials(this.view, datasetId, caseId, trials.length === 1 ? trials[0].id : '')}
    >
      ${evalTrialCount(trials.length)} →
    </button>`;
  }

  /** Each live trial of one case, one press from its run. */
  renderCaseTrials(datasetId: string, caseId: string) {
    const trials = this.trials(datasetId)?.byCase.get(caseId) ?? [];
    return html`<section class="eval-panel" data-testid="eval-case-live-trials">
      <div class="eval-panel-head">
        <strong>Live trials</strong>${this.render(datasetId, caseId)}
      </div>
      ${trials.length
        ? html`<div class="live-list">
            ${trials.map((run) => {
              const identity = evalRunIdentityView(run);
              const arm = identity?.trialLabel || identity?.arm || run.variant || 'Trial';
              return html`<button
                class="eval-button"
                data-testid="eval-case-live-trial"
                @click=${() => openEvalLiveTrials(this.view, datasetId, caseId, run.id)}
              >
                ${arm}<small
                  >${[run.status, evalRunModel(run), run.id.slice(0, 8)]
                    .filter(Boolean)
                    .join(' · ')}</small
                >
              </button>`;
            })}
          </div>`
        : nothing}
    </section>`;
  }
}

export const evalLiveCountStyles = css`
  .live-count {
    white-space: nowrap;
  }
  .live-none {
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .live-list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
    gap: 6px;
    max-height: 260px;
    margin-top: 8px;
    overflow-y: auto;
  }
  .live-list button {
    text-align: left;
  }
  .live-list small {
    margin: 2px 0 0;
  }
`;
