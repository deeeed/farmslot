// The Cases side of the Datasets tab: which unique case the link has open, its list and its detail.
import { html, nothing } from 'lit';

import {
  EVAL_DATASET_VIEW as fields,
  type EvalDatasetListResult,
  type RunListRow,
  type ViewStateContext,
  type ViewStateHistory,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { type EvalCatalogCase, filterEvalCatalog, sortEvalCatalog } from './eval-cases-catalog.js';
import { renderEvalCaseDatasets, renderEvalCasesList } from './eval-cases-list.js';
import { type EvalCaseDetailOptions, renderEvalCaseDetail } from './eval-dataset-case-detail.js';
import { notice } from './eval-dataset-cells.js';
import { type EvalLiveCounts, renderEvalTrialBadge } from './eval-live-counts.js';
import { EVAL_LIVE_SCOPE } from './eval-live-trials.js';
import { EVAL_OPEN_RUN } from './eval-open-run.js';
import type { EvalDatasetTags } from './eval-tags.js';

type Row = EvalCatalogCase<RunListRow>;
type ListState = ResourceQueryState<EvalDatasetListResult>;

export interface EvalCasesPanelOptions extends Pick<
  EvalCaseDetailOptions,
  'saved' | 'openEvidence'
> {
  view: ViewStateContext;
  live: EvalLiveCounts;
  tags: EvalDatasetTags;
  /** Closes the detail and gives the keyboard back to its row. */
  close: () => void;
  openDataset: (datasetId: string) => void;
  launch: (datasetId: string, caseId: string) => void;
  liveCards: (trials: readonly RunListRow[] | undefined, count: unknown) => unknown;
}

export class EvalCasesPanel {
  constructor(private readonly options: EvalCasesPanelOptions) {}

  /** The case of the link, which may name any of its records. */
  private get open(): Row | undefined {
    const { view, live } = this.options;
    const datasetId = view.get(fields.dataset);
    const caseId = view.get(fields.caseId);
    if (!datasetId || !caseId) return undefined;
    const named = ({ members }: Row) =>
      members.some((it) => it.datasetId === datasetId && it.entry.caseId === caseId);
    // As the list shows it, which can be another record than the catalog's own.
    return this.shown().find(named) ?? live.catalog().find(named);
  }

  /** The row beside the detail; the link's own case while the datasets are still read. */
  get selected(): string {
    const { view } = this.options;
    return this.open?.entry.caseId ?? (view.get(fields.dataset) && view.get(fields.caseId));
  }

  /** Opens a case in the link, or none. */
  select(row?: Row, history: ViewStateHistory = 'replace'): void {
    this.options.view.update((v) => {
      v.set(EVAL_OPEN_RUN, '');
      v.set(EVAL_LIVE_SCOPE, '');
      v.set(fields.baseline, '');
      v.set(fields.dataset, row?.datasetId ?? '');
      v.set(fields.caseId, row?.entry.caseId ?? '');
    }, history);
  }

  private shown(): Row[] {
    const { view, live } = this.options;
    return sortEvalCatalog(filterEvalCatalog(live.catalog(), view), view.get(fields.caseSort));
  }

  list(state: ListState) {
    const { view, live, tags, close, openDataset, launch } = this.options;
    const datasets = state.data?.datasets ?? [];
    const { selected } = this;
    return html`${notice(state, 'cases')}
    ${renderEvalCasesList({
      view,
      datasets,
      rows: live.catalog(),
      shown: this.shown(),
      unread: live.stored.unread,
      selected,
      press: (row) => (row.entry.caseId === selected ? close() : this.select(row, 'push')),
      openDataset,
      launch: (row) => launch(row.datasetId, row.entry.caseId),
      tags: (entry) => tags.row(entry),
    })}`;
  }

  detail(state: ListState) {
    const { live, tags, close, openDataset, launch, liveCards, saved, openEvidence } = this.options;
    const row = this.open;
    if (!row)
      return html`${notice(state, 'cases')}
      ${state.data && !live.stored.unread
        ? html`<p role="alert">Case not found in any dataset.</p>`
        : nothing}`;
    const { entry, datasetId } = row;
    // A case the filters hide by now still shows, alone.
    const shown = this.shown();
    const rows = shown.some(({ key }) => key === row.key) ? shown : [row];
    return renderEvalCaseDetail({
      datasetId,
      cases: rows.map((it) => it.entry),
      caseId: entry.caseId,
      backLabel: 'Back to cases',
      membership: renderEvalCaseDatasets(row, openDataset),
      launch: () => launch(datasetId, entry.caseId),
      saved,
      tags: (it) => tags.case(datasetId, it),
      arms: [],
      open: (caseId) =>
        caseId ? this.select(rows.find((it) => it.entry.caseId === caseId)) : close(),
      pin: () => nothing,
      live: liveCards(row.trials, renderEvalTrialBadge(row.trials?.length)),
      openEvidence,
    });
  }
}
