import { html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  EVAL_DATASET_VIEW,
  EVAL_LAUNCH_VIEW,
  EVAL_PACKAGE_GROUP,
  EVAL_PACKAGE_HARNESS,
  type EvalDatasetListResult,
  type EvalLaunchStep,
  type EvalsTab,
  evalsTab,
  isEvalTrialRun,
  openEvalDatasetLaunch,
  openEvalsResults,
  openEvalsTab,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import './eval-bench-view.js';
import './eval-dataset-view.js';
import './eval-live-bakeoff.js';
import '../queue/dispatch-queue-panel.js';

import { type AppState, getState, subscribe } from '../../state.js';
import { watchVisibleModels } from '../../utils/runner-visible-models-loader.js';
import { heldDataIsSaved, ResourceQueryController } from '../shared/resource-query-controller.js';

import { evalArmBadgeStyles } from './eval-arm-badges.js';
import { evalCasePickerStyles } from './eval-cockpit-case-renderer.js';
import { renderEvalCockpitOperationalSummary } from './eval-cockpit-operational-renderer.js';
import { renderEvalCockpitPackageMatrix } from './eval-cockpit-package-renderer.js';
import { evalCockpitStyles } from './eval-cockpit-styles.js';
import { EvalCockpitSuite } from './eval-cockpit-suite.js';
import {
  evalCockpitUrlStateChanged,
  restoreEvalCockpitUrlViewState,
  writeEvalCockpitUrlViewState,
} from './eval-cockpit-url-sync.js';
import { EvalCoverageController } from './eval-coverage.js';
import { evalLaunchProblems } from './eval-dataset-launch.js';
import type { EvalDatasetLaunch } from './eval-dataset-view.js';
import {
  evalGuideChoice,
  evalGuideStartsOpen,
  evalGuideStyles,
  renderEvalGuide,
  setEvalGuideOpen,
} from './eval-guide.js';
import { EVAL_IMPORT_PANEL } from './eval-import-view.js';
import { renderEvalLaunchPlan } from './eval-launch-plan-renderer.js';
import { evalWizardStyles, renderEvalLaunchWizard } from './eval-launch-wizard-renderer.js';
import { EVAL_LIVE_SCOPE } from './eval-live-trials.js';
import { EVAL_OPEN_RUN } from './eval-open-run.js';
import { evalSplitStyles } from './eval-split-panel.js';
import { storedDatasetsQuery } from './eval-stored-datasets.js';
import {
  evalCaseBadgeStyles,
  evalPageStyles,
  renderEvalResultsSwitch,
  renderEvalTopBar,
} from './eval-top-bar.js';

/** A list saved earlier can say this gateway is in use, but not that it is still empty. */
function knownCount<T>(state: ResourceQueryState<T>, count: (data: T) => number) {
  const held = state.data && count(state.data);
  return held || !heldDataIsSaved(state) ? held : undefined;
}

@customElement('eval-cockpit')
export class EvalCockpit extends EvalCockpitSuite {
  /** Null while nothing says whether this gateway is new; the guide then stays closed. */
  @state() private _guideOpen = evalGuideChoice();
  private readonly _guideDatasets = new ResourceQueryController<EvalDatasetListResult>(this);
  private _unsubVisibleModels?: () => void;
  private readonly _coverage = new EvalCoverageController(this);

  private _tab(): EvalsTab {
    return this.mock ? 'plan' : evalsTab(this._benchView.state);
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._unsubVisibleModels = watchVisibleModels((error) => {
      this._visibleModelsError = error;
      if (!error) this._applyInitialModelDefaults();
      this.requestUpdate();
    });
    this._restoreUrlState();
    this._applyInitialModelDefaults();
    window.addEventListener('hashchange', this._onHashChange);
    this._syncState(getState());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this._onHashChange);
    this._unsub?.();
    this._unsubVisibleModels?.();
  }

  protected firstUpdated(): void {
    this._unsub = subscribe((state) => this._syncState(state));
    this._seedInitialCases();
  }

  protected override willUpdate(): void {
    this._syncDatasetQueries(this._tab() === 'plan');
    this._decideGuide();
  }

  updated(changed: Map<string, unknown>): void {
    if (changed.has('evalResultOverride') || changed.has('appendResultsOverride')) {
      this._evalResult = this.evalResultOverride;
      this._evalResultsByCase = {};
      this._appendResults = this.appendResultsOverride;
    }
    if (changed.has('caseCatalogOverride') || changed.has('initialSelectedCaseIds'))
      this._seedInitialCases();
    if (changed.has('_suiteCells')) this._maybeLoadSlotCapPreview();
    if (changed.has('_selectedCases')) {
      this._maybeLoadSlotCapPreview();
      void this._loadCandidateTemplateOptions();
    }
    if (changed.has('_project')) void this._loadCandidateTemplateOptions();
    if (this._tab() === 'plan' && evalCockpitUrlStateChanged(this._urlRestoring, changed))
      this._writeUrlState();
  }

  _restoreUrlState(): void {
    const restored = restoreEvalCockpitUrlViewState(this._lastUrlState);
    if (!restored) return;
    this._initialModelsPending = false;
    this._urlRestoring = true;
    try {
      this._caseQuery = restored.state.caseQuery;
      this._caseKindFilter = restored.state.caseKindFilter;
      this._caseProjectFilter = restored.state.caseProjectFilter;
      this._caseTaskProfileFilter = restored.state.caseTaskProfileFilter;
      this._caseStatusFilter = restored.state.caseStatusFilter;
      this._previewCaseId = restored.state.previewCaseId;
      this._referencePickerOpen = restored.state.referencePickerOpen;
      this._caseSortKey = restored.state.caseSortKey;
      this._caseSortDirection = restored.state.caseSortDirection;
      // Another plan came in through the link, so the suite launched from the last one is not its.
      this._newSuite();
      this._queriedDataset = this._benchView.state.get(EVAL_DATASET_VIEW.dataset);
      this._datasetPick = restored.state.datasetPick;
      this._selectedCases = [
        ...this._selectedCases.filter((item) => item.datasetId),
        ...restored.state.selectedCases,
      ];
      this._syncDatasetCases();
      this._candidateRows = restored.state.candidateRows;
      this._manualEntryOpen = restored.state.manualEntryOpen;
      this._advancedStrategyOpen = restored.state.advancedStrategyOpen;
      this._lastUrlState = restored.encoded;
    } finally {
      this._urlRestoring = false;
    }
  }

  private _writeUrlState(): void {
    this._lastUrlState = writeEvalCockpitUrlViewState(
      {
        caseQuery: this._caseQuery,
        caseKindFilter: this._caseKindFilter,
        caseProjectFilter: this._caseProjectFilter,
        caseTaskProfileFilter: this._caseTaskProfileFilter,
        caseStatusFilter: this._caseStatusFilter,
        previewCaseId: this._previewCaseId,
        referencePickerOpen: this._referencePickerOpen,
        caseSortKey: this._caseSortKey,
        caseSortDirection: this._caseSortDirection,
        selectedCases: this._selectedCases,
        datasetPick: this._datasetPick,
        candidateRows: this._candidateRows,
        manualEntryOpen: this._manualEntryOpen,
        advancedStrategyOpen: this._advancedStrategyOpen,
      },
      this._lastUrlState,
    );
  }

  private _syncState(state: AppState): void {
    this._runs = state.runs ?? [];
    this._prs = state.prs ?? [];
    this._queueItems = state.queueItems ?? [];
    this._slots = state.fleet?.slots ?? [];
    this._globalProjectFilters = state.globalFilters.projects ?? [];
    this._syncSuiteCellsFromRuns(this._runs);
    this._maybeLoadSlotCapPreview();
    const firstProject =
      state.runs.find((run) => run.project)?.project ??
      state.prs.find((pr) => pr.project)?.project ??
      state.fleet?.slots.find((slot) => slot.project)?.project;
    if (firstProject && this._project === 'farmslot-farm') this._project = firstProject;
  }

  private readonly _launchDataset = (event: CustomEvent<EvalDatasetLaunch>) => {
    const { datasetId, caseId } = event.detail;
    this._selectedCases = [];
    this._newSuite();
    this._benchView.state.update((values) => openEvalDatasetLaunch(values, datasetId), 'push');
    // The dataset was read for this pick: a query of another one would otherwise drop it.
    this._queriedDataset = datasetId;
    this._datasetPick = caseId ? [caseId] : null;
    this._syncDatasetCases();
  };

  private _renderPlan() {
    const cases = this._selectedCases;
    const arms = this._enabledCandidates();
    const problems = evalLaunchProblems(cases, arms, this._reviewMaxRetries());
    return renderEvalLaunchPlan({
      cases,
      arms: arms.map((row) => ({
        id: row.id,
        label: this._candidateLabel(row),
      })),
      problems,
      reviewMaxRetries: this._reviewMaxRetries(),
      slots: this._slots,
      coverage: this._coverage,
      busy: this._busy,
      evalSlotCap: this._evalSlotCap,
      setEvalSlotCap: (value) => void this._setEvalSlotCap(value),
      launch: () => void this._launchLocalSuite(),
    });
  }

  private _renderSuite() {
    return html`${renderEvalCockpitOperationalSummary({
      suiteCells: this._suiteCells,
      evalSlotCap: this._evalSlotCap,
      activeEvalCount: this._activeEvalCount(),
      queuedEvalItems: this._queuedEvalItems(),
      setEvalSlotCap: (value) => void this._setEvalSlotCap(value),
      watchLive: () => this._openTab('results', true),
      newSuite: () => this._newSuite(),
      busy: this._busy,
    })}${this._renderPackages()}`;
  }

  private _renderPackages() {
    const { state } = this._benchView;
    return renderEvalCockpitPackageMatrix(this._packageRows(), {
      harnessFilter: state.get(EVAL_PACKAGE_HARNESS),
      groupByHarnessModel: state.get(EVAL_PACKAGE_GROUP) !== 'model',
      onHarnessFilterChange: (harnessId) => state.set(EVAL_PACKAGE_HARNESS, harnessId),
      onGroupByChange: (grouped) =>
        state.set(EVAL_PACKAGE_GROUP, grouped ? 'harness-model' : 'model'),
    });
  }

  private _openTab(tab: EvalsTab, live = false): void {
    this._benchView.state.update((values) => {
      openEvalsTab(values, tab);
      // Only a dataset's own trial count narrows the matrix to it, and only its button imports.
      values.set(EVAL_LIVE_SCOPE, '');
      values.set(EVAL_IMPORT_PANEL, '');
      // Datasets shows a run of the open case, which the one left behind need not be.
      values.set(EVAL_OPEN_RUN, '');
      if (live) openEvalsResults(values, 'live');
    }, 'push');
  }

  private _renderStep(step: EvalLaunchStep) {
    if (step === 'cases') return this._renderCases();
    if (step === 'arms') return this._renderCandidateMatrix();
    return this._suiteCells.length
      ? this._renderSuite()
      : html`${this._renderPlan()}${this._evalResult || this.evalResultOverride
          ? this._renderPackages()
          : nothing}`;
  }

  private _renderLaunch() {
    const step = this._benchView.state.get(EVAL_LAUNCH_VIEW.step);
    return renderEvalLaunchWizard({
      step,
      caseCount: this._selectedCases.length,
      armCount: this._enabledCandidates().length,
      reviewMaxRetries: this._reviewMaxRetries(),
      evalSlotCap: this._evalSlotCap,
      busy: this._busy,
      error: this._error,
      setStep: (next) => this._benchView.state.set(EVAL_LAUNCH_VIEW.step, next),
      content: this._renderStep(step),
    });
  }

  private _renderTab(tab: EvalsTab) {
    if (tab === 'plan') return this._renderLaunch();
    if (tab === 'datasets')
      return html`<eval-dataset-view
        @eval-launch-dataset=${this._launchDataset}
      ></eval-dataset-view>`;
    const { state } = this._benchView;
    const mode = state.get(EVAL_DATASET_VIEW.mode);
    return html`${renderEvalResultsSwitch(mode, (next) =>
      state.update((values) => openEvalsResults(values, next)),
    )}${mode === 'live'
      ? html`<eval-live-bakeoff></eval-live-bakeoff>`
      : html`<eval-bench-view></eval-bench-view>`}`;
  }

  /** Decided once, so the guide does not close under someone saving their first dataset. */
  private _decideGuide(): void {
    const { runsObservation } = getState();
    if (this._guideOpen === null)
      this._guideOpen = evalGuideStartsOpen(
        knownCount(this._guideDatasets.state, ({ datasets }) => datasets.length),
        knownCount(runsObservation, ({ runs }) => runs.filter(isEvalTrialRun).length),
      );
    const undecided = this._guideOpen === null && !this.mock;
    this._guideDatasets.setQuery(undecided ? storedDatasetsQuery() : undefined);
  }

  private readonly _setGuide = (open: boolean) => {
    this._guideOpen = open;
    setEvalGuideOpen(open);
  };

  override render() {
    const tab = this._tab();
    return html`<div class="evals-page" data-testid="evals-page">
      ${renderEvalTopBar(tab, (next) => this._openTab(next), {
        open: Boolean(this._guideOpen),
        toggle: () => this._setGuide(!this._guideOpen),
      })}${this._guideOpen
        ? renderEvalGuide(
            (next) => this._openTab(next, next === 'results'),
            () => this._setGuide(false),
          )
        : nothing}${this._renderTab(tab)}
    </div>`;
  }

  static override styles = [
    evalCockpitStyles,
    evalArmBadgeStyles,
    evalPageStyles,
    evalGuideStyles,
    evalWizardStyles,
    evalCaseBadgeStyles,
    evalSplitStyles,
    evalCasePickerStyles,
  ];
}
