import { html, LitElement, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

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
  evalDatasetFilterGroups,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  filterEvalCases,
  filterEvalDatasets,
  Methods,
  openEvalsResults,
  sortEvalCases,
  sortEvalDatasets,
  sortEvalRuns,
  type ViewStateHistory,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './eval-dataset-editor.js';

import { getState, subscribe } from '../../state.js';
import { ViewStateController } from '../../utils/view-state.js';
import { renderChoiceButtons } from '../shared/planning-choice-buttons.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { renderSplitCounts } from './eval-case-fields.js';
import { EvalComparePicks, evalComparePickStyles } from './eval-compare-picks.js';
import { EvalCoverageController, renderCoverageCheck } from './eval-coverage.js';
import { renderEvalCaseDetail } from './eval-dataset-case-detail.js';
import { notice } from './eval-dataset-cells.js';
import { DatasetListFilters } from './eval-dataset-list-filters.js';
import {
  evalCoverageTarget,
  renderArmPin,
  renderEvalDatasetMatrix,
} from './eval-dataset-matrix.js';
import { datasetMatrix, type EvalArm, hasMiss } from './eval-dataset-model.js';
import { caseSwitchStyles, datasetStyles } from './eval-dataset-styles.js';
import { evalFilterBarStyles, renderEvalFilterBar } from './eval-filter-bar.js';
import { EVAL_IMPORT_PANEL } from './eval-import-view.js';
import { EvalLiveCounts, evalLiveCountStyles } from './eval-live-counts.js';
import { evalLiveTrialLabel, renderEvalLiveTrialCards } from './eval-live-trial-cards.js';
import { EVAL_LIVE_SCOPE, evalLiveBaseline } from './eval-live-trials.js';
import { EvalSplitController, evalSplitStyles } from './eval-split-panel.js';
import { EvalStickyController, evalStickyStyles } from './eval-sticky.js';
import { newestStoredDataset, storedDatasetsQuery } from './eval-stored-datasets.js';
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
    () => (this.view.get(fields.dataset) || this.importing ? this.listFilters.view : this.view),
    () => this.reread(),
  );
  private readonly split = new EvalSplitController(this, {
    selected: () => (this.importing ? IMPORT_PANEL : this.view.get(fields.dataset)),
    close: () => this.choose('', 'replace'),
    escapable: () => !this.forms.case && !this.importing,
  });
  private readonly live = new EvalLiveCounts(this, this.view);
  private readonly picks = new EvalComparePicks(this.view);
  private readonly sticky = new EvalStickyController(this);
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
  private get importing() {
    return this.view.get(EVAL_IMPORT_PANEL) === 'import';
  }

  protected override willUpdate() {
    const datasetId = this.view.get(fields.dataset);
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
    const view = selected || this.importing ? this.listFilters.view : this.view;
    const shown = sortEvalDatasets(
      filterEvalDatasets(datasets ?? [], view),
      this.view.get(EVAL_SORT),
    );
    return html`${notice(list, 'datasets')}
      ${datasets?.length
        ? renderEvalFilterBar({
            view,
            groups: evalDatasetFilterGroups(datasets, view),
            placeholder: 'Dataset name, project or description',
            shown: shown.length,
            total: datasets.length,
            noun: 'datasets',
            dated: true,
          })
        : nothing}
      <div class="cards">
        ${repeat(
          shown,
          (d) => d.datasetId,
          (d) =>
            html`<article
              class="eval-panel eval-open-card ${d.datasetId === selected ? 'selected' : ''}"
              data-testid="eval-dataset-card"
            >
              <button
                class="case"
                data-row-id=${d.datasetId}
                aria-expanded=${d.datasetId === selected}
                @click=${() => this.press(d.datasetId)}
              >
                ${d.label}
              </button>
              <small>${d.project} · ${d.datasetId}</small>
              <p>${d.description}</p>
              ${this.tags.dataset(d)}
              <div class="eval-panel-head">
                <span>${d.caseCount} ${d.caseCount === 1 ? 'case' : 'cases'}</span>
                ${this.live.render(d.datasetId)}${this.launchButton(d.datasetId, d.caseCount)}
              </div>
            </article>`,
        )}
      </div>
      ${datasets?.length === 0 ? html`<p>No datasets stored on this gateway.</p>` : nothing}`;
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
    return html`<div class="eval-cockpit eval-scroll">
      <div class="eval-panel-head">
        <h2>Saved datasets</h2>
        <div class="bar">
          ${this.refreshButton()}<button
            class="eval-button"
            data-testid="eval-import"
            data-opens-detail=${IMPORT_PANEL}
            aria-expanded=${this.importing}
            @click=${() => (this.importing ? this.split.close() : this.choose('', 'push', true))}
          >
            Import from past runs</button
          >${this.editButton('dataset')}
        </div>
      </div>
      ${this.forms.dataset ? this.editor('dataset', '') : nothing} ${this.datasetCards()}
    </div>`;
  }
  private inspector() {
    const own = this.detail.state;
    const datasetId = this.view.get(fields.dataset);
    const listed = this.list.state.data?.datasets.find((entry) => entry.datasetId === datasetId);
    const data = newestStoredDataset(listed, own.data);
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
            ? html`${this.controls(hosts, host, strict, Boolean(selected))}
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
                live: this.liveCards(dataset.datasetId, selected, base),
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
  private liveCards(datasetId: string, caseId: string, base?: EvalArm) {
    const found = this.live.trials(datasetId);
    const trials = found && sortEvalRuns(found.byCase.get(caseId) ?? [], this.view.get(EVAL_SORT));
    const archived = base && { label: base.label, trials: base.byCase.get(caseId) ?? [] };
    const pinned = this.view.get(fields.baseline);
    return renderEvalLiveTrialCards({
      trials,
      baseline: evalLiveBaseline(trials ?? [], pinned, archived, evalLiveTrialLabel),
      pin: (runId) => this.view.set(fields.baseline, runId),
      count: this.live.render(datasetId, caseId),
      pick: (run) => this.picks.button(run, trials ?? []),
      picks: this.picks.bar(trials ?? []),
    });
  }
  private archiveNotice() {
    const { state } = this.benchQuery;
    const text = evalBenchArchiveNotice(state);
    return text ? html`<p role="status">${text}</p>` : notice(state, 'benchmark trials');
  }
  private controls(hosts: string[], host: string, strict: boolean, detail: boolean) {
    const misses = this.view.get(fields.rows) === 'misses';
    const axes = ['wave', 'model', 'harness', 'host'] as const;
    return html`<div class="bar">
      <div>
        <small>Compare by</small>${renderChoiceButtons({
          options: axes,
          value: this.view.get(fields.axis),
          keys: true,
          ariaLabel: 'Compare by',
          labels: { wave: 'Wave', model: 'Model', harness: 'Harness', host: 'Host' },
          onSelect: (axis) =>
            this.view.update((v) => {
              v.set(fields.axis, axis);
              v.set(fields.baseline, '');
            }),
        })}
      </div>
      ${detail
        ? nothing
        : html`<button
            class="eval-button"
            aria-pressed=${misses}
            @click=${() => this.view.set(fields.rows, misses ? 'all' : 'misses')}
          >
            Flips & misses only
          </button>`}
      ${detail
        ? nothing
        : renderChoiceButtons({
            options: ['outcome', 'efficiency', 'friction', 'media'] as const,
            value: this.view.get(fields.lens),
            keys: true,
            ariaLabel: 'Trial metrics',
            labels: {
              outcome: 'Outcome',
              efficiency: 'Efficiency',
              friction: 'Integrity & friction',
              media: 'Diff & media',
            },
            onSelect: (lens) => this.view.set(fields.lens, lens),
          })}
      <button
        class="eval-button"
        aria-pressed=${strict}
        @click=${() => this.view.set(fields.strict, strict ? 'all' : 'unnudged')}
      >
        Strict unnudged only
      </button>
      <label
        >Host<select
          @change=${(e: Event) => this.view.set(fields.host, (e.target as HTMLSelectElement).value)}
        >
          <option value="" .selected=${!host}>All hosts</option>
          ${[...new Set([...hosts, ...(host ? [host] : [])])].map(
            (h) => html`<option .selected=${host === h}>${h}</option>`,
          )}
        </select></label
      >
    </div>`;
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
  override render() {
    return this.split.render({
      testId: 'eval-dataset-layout',
      label: this.importing ? 'Import from past runs' : 'Dataset',
      list: this.datasets(),
      detail: () =>
        this.importing
          ? this.importer()
          : html`<div class="eval-cockpit eval-scroll">${this.inspector()}</div>`,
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
    caseSwitchStyles,
  ];
}
