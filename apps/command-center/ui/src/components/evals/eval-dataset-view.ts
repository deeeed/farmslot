import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  clearEvalListFilters,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_TAB,
  EVAL_DATASET_VIEW as fields,
  EVAL_SORT,
  evalBenchArchiveNotice,
  type EvalBenchResult,
  type EvalBenchTrial,
  evalCaseFilterGroups,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  filterEvalCases,
  Methods,
  openEvalsResults,
  type RunListRow,
  sortEvalCases,
  sortEvalRuns,
  type ViewStateHistory,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-dataset-editor.js';

import { getState, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { evalArmBadgeStyles } from './eval-arm-badges.js';
import { renderSplitCounts } from './eval-case-fields.js';
import { evalCasesListStyles } from './eval-cases-list.js';
import { EvalCasesPanel } from './eval-cases-panel.js';
import { EvalComparePicks, evalComparePickStyles } from './eval-compare-picks.js';
import { EvalCoverageController, renderCoverageCheck } from './eval-coverage.js';
import { renderEvalDatasetCards } from './eval-dataset-cards.js';
import { renderEvalCaseDetail } from './eval-dataset-case-detail.js';
import { notice } from './eval-dataset-cells.js';
import { renderEvalDatasetControls, renderEvalListSwitch } from './eval-dataset-controls.js';
import { DatasetListFilters } from './eval-dataset-list-filters.js';
import {
  evalCoverageTarget,
  renderArmPin,
  renderEvalDatasetMatrix,
} from './eval-dataset-matrix.js';
import { datasetMatrix, hasMiss } from './eval-dataset-model.js';
import { caseSwitchStyles, datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import { EVAL_IMPORT_PANEL } from './eval-import-view.js';
import { EvalLiveCounts, evalLiveCountStyles } from './eval-live-counts.js';
import { evalLiveTrialLabel, renderEvalLiveTrialCards } from './eval-live-trial-cards.js';
import { EVAL_LIVE_SCOPE, evalLiveBaseline } from './eval-live-trials.js';
import { EVAL_OPEN_RUN, openEvalRun } from './eval-open-run.js';
import { EvalRunPanel, evalRunPanelStyles, renderEvalPanelBack } from './eval-run-panel.js';
import { EvalSplitController, evalSplitStyles } from './eval-split-panel.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';
import { storedDataset, storedDatasetsQuery } from './eval-stored-datasets.js';
import { EvalDatasetTags } from './eval-tags.js';
import { evalCaseBadgeStyles } from './eval-top-bar.js';

type DatasetForm = 'dataset' | 'case';
/** What the import button opens in place of a dataset. */
const IMPORT_PANEL = '@import';

/** What Launch opens with: every case of the dataset, or only the one named. */
export interface EvalDatasetLaunch {
  datasetId: string;
  caseId?: string;
}

@customElement('eval-dataset-view')
export class EvalDatasetView extends LitElement {
  /** The open forms: a new dataset in the list, a new case in the open dataset. Each keeps its draft. */
  @state() private forms = { dataset: false, case: false };
  @state() private runs = getState().runsObservation;
  private readonly benchQuery = new ResourceQueryController<EvalBenchResult>(this);
  private readonly coverage = new EvalCoverageController(this);
  private readonly list = new ResourceQueryController<EvalDatasetListResult>(this);
  private readonly detail = new ResourceQueryController<EvalDatasetGetResult>(this);
  private readonly view = new ViewStateController(this).state;
  private readonly listFilters = new DatasetListFilters(() => this.requestUpdate());
  private readonly tags = new EvalDatasetTags(
    this.view,
    () =>
      !this.listsCases && (this.view.get(fields.dataset) || this.importing)
        ? this.listFilters.view
        : this.view,
    () => this.reread(),
  );
  private readonly split = new EvalSplitController(this, {
    selected: () => this.selected,
    close: () => (this.listsCases ? this.cases.select() : this.choose('', 'replace')),
    escapable: () => !this.forms.case && !this.importing,
  });
  private readonly live = new EvalLiveCounts(this, this.view);
  private readonly picks = new EvalComparePicks(this.view);
  private readonly cases = new EvalCasesPanel({
    view: this.view,
    live: this.live,
    tags: this.tags,
    close: () => this.split.close(),
    openDataset: (datasetId) => this.showList('datasets', datasetId),
    launch: (datasetId, caseId) => this.launch(datasetId, caseId),
    liveCards: (trials, count) => this.liveCards(trials, count),
    saved: () => this.refresh(),
    openEvidence: (trial, other) => this.openEvidence(trial, other),
  });
  private readonly sticky = new EvalStickyController(this);
  private readonly panel = new EvalRunPanel(this);
  private unsub?: () => void;

  override connectedCallback() {
    super.connectedCallback();
    this.runs = getState().runsObservation;
    this.unsub = subscribe(({ runsObservation }) => (this.runs = runsObservation));
  }
  override disconnectedCallback() {
    this.unsub?.();
    super.disconnectedCallback();
  }
  /** A live trial of the open case, shown in place of it. */
  private get openRun() {
    const { view } = this;
    return view.get(fields.dataset) && view.get(fields.caseId) && view.get(EVAL_OPEN_RUN);
  }
  private get importing() {
    return this.view.get(EVAL_IMPORT_PANEL) === 'import';
  }
  /** Importing shows beside the datasets it can add to. */
  private get listsCases() {
    return !this.importing && this.view.get(fields.list) === 'cases';
  }
  private get selected() {
    if (this.importing) return IMPORT_PANEL;
    return this.listsCases ? this.cases.selected : this.view.get(fields.dataset);
  }

  protected override willUpdate() {
    // The cases list and its detail read only what the dataset list brought along.
    const datasetId = this.listsCases ? '' : this.view.get(fields.dataset);
    this.list.setQuery(storedDatasetsQuery());
    this.detail.setQuery(
      datasetId ? resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }) : undefined,
    );
    this.benchQuery.setQuery(datasetId ? resourceQuery(Methods.EVAL_BENCH_GET, {}) : undefined);
    this.live.sync(this.list.state.data?.datasets, this.runs.data?.runs, this.detail.state.data);
  }
  private choose(datasetId: string, history: ViewStateHistory = 'push', importing = false) {
    // A new dataset is typed into the list, which stays as it is.
    this.showForm('case', false);
    const alone = !this.importing && !this.view.get(fields.dataset);
    const opens = Boolean(datasetId) || importing;
    if (opens && alone) this.listFilters.hold(this.view);
    this.view.update((v) => {
      v.set(EVAL_OPEN_RUN, '');
      v.set(fields.dataset, datasetId);
      v.set(EVAL_IMPORT_PANEL, importing ? 'import' : '');
      v.set(EVAL_LIVE_SCOPE, '');
      v.set(fields.caseId, '');
      v.set(fields.baseline, '');
      v.set(fields.host, '');
      v.set(fields.rows, 'all');
      v.set(fields.strict, 'all');
      clearEvalListFilters(v);
      if (!opens) this.listFilters.release(v);
    }, history);
  }
  private press(datasetId: string) {
    if (this.view.get(fields.dataset) === datasetId) this.split.close();
    else this.choose(datasetId);
  }
  private readonly refresh = () => {
    void this.reread();
    void this.benchQuery.retry();
  };
  private async reread() {
    await Promise.all([this.list.retryAfterWrite(), this.detail.retryAfterWrite()]);
  }
  private showForm(form: DatasetForm, open: boolean) {
    this.forms = { ...this.forms, [form]: open };
  }
  private saved(form: DatasetForm, datasetId: string) {
    this.showForm(form, false);
    // Opening the new dataset would drop a case still being typed into another one.
    if (!this.forms.case) this.choose(datasetId);
    this.refresh();
  }
  private editor(form: DatasetForm, datasetId: string) {
    const { slots = [] } = getState().fleet ?? {};
    const projects = [
      ...slots.map((slot) => slot.project),
      ...(this.list.state.data?.datasets.map((dataset) => dataset.project) ?? []),
    ];
    return html`<eval-dataset-editor
      .datasetId=${datasetId}
      .projects=${[...new Set(projects.filter(Boolean))].sort()}
      @eval-dataset-saved=${(event: CustomEvent<string>) => this.saved(form, event.detail)}
      @eval-dataset-cancel=${() => this.showForm(form, false)}
    ></eval-dataset-editor>`;
  }
  private launch(datasetId: string, caseId?: string) {
    this.dispatchEvent(
      new CustomEvent<EvalDatasetLaunch>('eval-launch-dataset', { detail: { datasetId, caseId } }),
    );
  }
  private launchButton(datasetId: string, caseCount: number) {
    return html`<button
      class="eval-button primary launch"
      data-testid="eval-launch-dataset"
      ?disabled=${!caseCount}
      @click=${() => this.launch(datasetId)}
    >
      Launch dataset
    </button>`;
  }
  private datasetCards() {
    const list = this.list.state;
    const datasets = list.data?.datasets;
    const selected = this.view.get(fields.dataset);
    return html`${notice(list, 'datasets')}
    ${renderEvalDatasetCards({
      link: this.view,
      view: selected || this.importing ? this.listFilters.view : this.view,
      datasets: datasets ?? [],
      selected,
      live: this.live,
      press: (datasetId) => this.press(datasetId),
      tags: (dataset) => this.tags.dataset(dataset),
      launchButton: (datasetId, caseCount) => this.launchButton(datasetId, caseCount),
    })}
    ${datasets?.length === 0 ? html`<p>No datasets stored on this gateway.</p>` : nothing}`;
  }
  /** Shows one of the two lists whole, with `datasetId` open beside the datasets. */
  private showList(list: 'datasets' | 'cases', datasetId = '') {
    this.showForm('case', false);
    this.listFilters.view.update(clearEvalListFilters);
    this.view.update((v) => {
      v.set(fields.list, list);
      v.set(EVAL_OPEN_RUN, '');
      v.set(EVAL_IMPORT_PANEL, '');
      v.set(EVAL_LIVE_SCOPE, '');
      v.set(fields.baseline, '');
      v.set(fields.dataset, datasetId);
      v.set(fields.caseId, '');
      clearEvalListFilters(v);
    }, 'push');
  }
  private editButton(form: DatasetForm) {
    const open = this.forms[form];
    return html`<button
      class="eval-button"
      data-testid=${form === 'case' ? 'eval-add-case' : 'eval-create-dataset'}
      aria-expanded=${open}
      @click=${() => this.showForm(form, !open)}
    >
      ${form === 'case' ? 'Add case' : 'New dataset'}
    </button>`;
  }
  private refreshButton() {
    return html`<button class="eval-button" @click=${this.refresh}>Refresh</button>`;
  }
  private datasets() {
    const cases = this.listsCases;
    return html`<div class="eval-cockpit eval-scroll">
      <div class="eval-panel-head">
        ${renderEvalListSwitch(cases ? 'cases' : 'datasets', (list) => this.showList(list))}
        <div class="bar">${this.refreshButton()}${cases ? nothing : this.datasetActions()}</div>
      </div>
      ${this.forms.dataset && !cases ? this.editor('dataset', '') : nothing}
      ${cases ? this.cases.list(this.list.state) : this.datasetCards()}
    </div>`;
  }
  private datasetActions() {
    return html`<button
        class="eval-button"
        data-testid="eval-import"
        data-opens-detail=${IMPORT_PANEL}
        aria-expanded=${this.importing}
        @click=${() => (this.importing ? this.split.close() : this.choose('', 'push', true))}
      >
        Import from past runs</button
      >${this.editButton('dataset')}`;
  }
  private inspector() {
    const own = this.detail.state;
    const datasetId = this.view.get(fields.dataset);
    const data = storedDataset(this.list.state.data, datasetId, own.data);
    // Until its own read answers, as without a connection, the dataset shows as the list has it.
    const state = own.data || own.error || !data ? own : this.list.state;
    if (!data)
      return html`${notice(state, 'dataset')}
        <div class="bar">${this.refreshButton()}</div>`;
    const { dataset } = data;
    const cases = sortEvalCases(data.cases, this.view.get(EVAL_SORT));
    const selected = this.view.get(fields.caseId);
    const strict = this.view.get(fields.strict) === 'unnudged';
    const host = this.view.get(fields.host);
    // The case detail walks every case; only the matrix is searched and filtered.
    const rows = selected ? cases : filterEvalCases(cases, this.view);
    const { arms, hosts, counted } = datasetMatrix(
      { ...data, cases: rows },
      this.benchQuery.state.data?.trials ?? [],
      strict,
      host,
      this.view.get(fields.axis),
    );
    const missesOnly = !selected && arms.length > 0 && this.view.get(fields.rows) === 'misses';
    const visible = missesOnly ? rows.filter((entry) => hasMiss(entry, arms)) : rows;
    const pinned = this.view.get(fields.baseline);
    const base = arms.find((arm) => arm.id === pinned) ?? arms[0];
    return html`${notice(state, 'dataset')}
      <div class="eval-panel-head">
        <div>
          <h2>${dataset.label}</h2>
          <p>
            ${[
              dataset.project,
              `${cases.length} ${cases.length === 1 ? 'case' : 'cases'}`,
              dataset.description,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          ${this.tags.dataset(dataset)}
          <div class="bar">${renderSplitCounts(cases)}${this.live.render(dataset.datasetId)}</div>
        </div>
        <div class="bar">
          ${renderCoverageCheck(
            this.coverage,
            cases.map(evalCoverageTarget),
          )}${this.refreshButton()}${this.editButton('case')}${this.launchButton(
            dataset.datasetId,
            cases.length,
          )}
        </div>
      </div>
      ${this.forms.case ? this.editor('case', dataset.datasetId) : nothing}
      ${!cases.length
        ? html`<p>No cases in this dataset.</p>`
        : html` ${this.archiveNotice()}
          ${selected
            ? nothing
            : renderEvalFilterBar({
                view: this.view,
                groups: evalCaseFilterGroups(cases, this.view),
                placeholder: 'Case, PR, repo or problem',
                shown: visible.length,
                total: cases.length,
                noun: 'cases',
                dated: true,
              })}
          ${this.benchQuery.state.data && !arms.length
            ? html`<p>
                No archived benchmark trials match. Showing the stored cases with their live trials.
              </p>`
            : nothing}
          ${arms.length
            ? html`${renderEvalDatasetControls({
                  view: this.view,
                  hosts,
                  host,
                  strict,
                  detail: Boolean(selected),
                })}
                <div class="eval-panel">
                  ${counted} archived benchmark trials across ${arms.length} arms. ${base.label} is
                  the baseline. Scores use pre-review verdicts only.
                </div>`
            : nothing}
          ${selected
            ? renderEvalCaseDetail({
                datasetId: dataset.datasetId,
                cases,
                caseId: selected,
                reference: data.references?.[selected],
                launch: () => this.launch(dataset.datasetId, selected),
                saved: this.refresh,
                tags: (entry) => this.tags.case(dataset.datasetId, entry),
                arms,
                base,
                open: (caseId) => this.view.set(fields.caseId, caseId),
                pin: (arm) => renderArmPin(this.view, arm, base),
                live: this.liveCards(
                  this.live.trials(dataset.datasetId) &&
                    (this.live.trials(dataset.datasetId)?.byCase.get(selected) ?? []),
                  this.live.render(dataset.datasetId, selected),
                  base && { label: base.label, trials: base.byCase.get(selected) ?? [] },
                ),
                openEvidence: (trial, other) => this.openEvidence(trial, other),
              })
            : rows.length
              ? renderEvalDatasetMatrix({
                  view: this.view,
                  rows: visible,
                  arms,
                  base,
                  coverage: this.coverage,
                  tags: (entry) => this.tags.row(entry),
                  liveTrials: (entry) => this.live.render(dataset.datasetId, entry.caseId),
                  openEvidence: (trial, other) => this.openEvidence(trial, other),
                })
              : nothing}`}`;
  }
  private liveCards(
    found: readonly RunListRow[] | undefined,
    count: unknown,
    archived?: { label: string; trials: EvalBenchTrial[] },
  ) {
    const trials = found && sortEvalRuns(found, this.view.get(EVAL_SORT));
    const pinned = this.view.get(fields.baseline);
    return renderEvalLiveTrialCards({
      trials,
      baseline: evalLiveBaseline(trials ?? [], pinned, archived, evalLiveTrialLabel),
      pin: (runId) => this.view.set(fields.baseline, runId),
      open: (runId, diff) => this.view.update((values) => openEvalRun(values, runId, diff), 'push'),
      count,
      pick: (run) => this.picks.button(run, trials ?? []),
      picks: this.picks.bar(trials ?? []),
    });
  }
  private archiveNotice() {
    const { state } = this.benchQuery;
    const text = evalBenchArchiveNotice(state);
    return text ? html`<p role="status">${text}</p>` : notice(state, 'benchmark trials');
  }
  private openEvidence(trial: EvalBenchTrial, base: EvalBenchTrial[] = []) {
    const [other] = base;
    const pair =
      base.length === 1 &&
      other.runId !== trial.runId &&
      JSON.stringify(other.reference) === JSON.stringify(trial.reference);
    this.view.update((v) => {
      openEvalsResults(v, 'eval');
      v.set(EVAL_BENCH_COMPARE, pair ? [other.runId, trial.runId] : [trial.runId]);
      v.set(EVAL_BENCH_TAB, 'patches');
    });
  }
  private importer() {
    return html`<eval-import-view
      .datasets=${this.list.state.data?.datasets ?? []}
      .stored=${this.live.stored.all}
      .listed=${Boolean(this.list.state.data)}
      .unread=${this.live.stored.unread}
      @eval-import-saved=${this.refresh}
      @eval-import-open=${(event: CustomEvent<string>) => this.choose(event.detail)}
    ></eval-import-view>`;
  }
  private readonly backToCase = () => {
    const run = this.openRun;
    this.view.set(EVAL_OPEN_RUN, '', 'push');
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector<HTMLElement>(`[data-opens-run="${CSS.escape(run)}"]`)?.focus(),
    );
  };
  private content() {
    if (this.importing) return this.importer();
    if (this.openRun)
      return this.panel.render({
        runId: this.openRun,
        before: renderEvalPanelBack('Back to case', this.backToCase),
      });
    return html`<div class="eval-cockpit eval-scroll">
      ${this.listsCases ? this.cases.detail(this.list.state) : this.inspector()}
    </div>`;
  }
  override render() {
    const { importing, openRun } = this;
    return this.split.render({
      testId: 'eval-dataset-layout',
      label: importing
        ? 'Import from past runs'
        : openRun
          ? 'Trial'
          : this.listsCases
            ? 'Case'
            : 'Dataset',
      list: this.datasets(),
      detail: () => this.content(),
      ...(openRun && !importing ? { runIds: [openRun], detailKey: `run:${openRun}` } : {}),
    });
  }
  static override styles = [
    datasetStyles,
    evalCaseBadgeStyles,
    evalFilterBarStyles,
    evalStickyStyles,
    evalLiveCountStyles,
    evalSplitStyles,
    evalComparePickStyles,
    evalArmBadgeStyles,
    evalRunPanelStyles,
    caseSwitchStyles,
    evalCasesListStyles,
  ];
}
