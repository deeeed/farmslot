// Live trial counts of datasets and cases, and the link each count opens.
import { css, html, nothing, type ReactiveControllerHost, unsafeCSS } from 'lit';

import {
  clearEvalListFilters,
  EVAL_DATASET_VIEW,
  type EvalDatasetGetResult,
  type EvalDatasetListEntry,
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

  /** `own` is the read of the open dataset, which can be newer than the list. */
  sync(
    datasets: readonly EvalDatasetListEntry[] | undefined,
    runs?: readonly RunListRow[],
    own?: EvalDatasetGetResult,
  ): void {
    this.stored.sync(datasets, own);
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
}

export const evalLiveCountStyles = css`
  .live-count {
    white-space: nowrap;
  }
  .live-none {
    font-size: 12px;
    color: ${unsafeCSS(colors.textSecondary)};
  }
`;
