import { html } from 'lit';

import {
  EVAL_DATASET_VIEW,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  evalReviewRangeProblem,
  type EvalTaskProfile,
  isFullCommit,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { ViewStateController } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { renderEvalBasket } from './eval-basket-renderer.js';
import { renderEvalCockpitCaseBrowser } from './eval-cockpit-case-renderer.js';
import {
  evalCatalogProjectOptions,
  evalCatalogStatusOptions,
} from './eval-cockpit-catalog-options.js';
import { renderEvalCockpitManualEntry } from './eval-cockpit-manual-renderer.js';
import { manualEvalProjectOptions, manualEvalProjectValue } from './eval-cockpit-model.js';
import { renderEvalPreviewLinks, renderEvalPreviewStats } from './eval-cockpit-render-helpers.js';
import { EvalCockpitState } from './eval-cockpit-state.js';
import {
  datasetSelectedCases,
  launchableDatasetCases,
  pickedDatasetCases,
  withStoredQaInputs,
} from './eval-dataset-launch.js';
import type { EvalStoredDataset } from './eval-live-trials.js';
import {
  addCasesToBasket,
  selectedCaseFromCatalog,
  updateSelectedCase,
} from './eval-selected-case.js';
import { EvalSplitController } from './eval-split-panel.js';
import { newestStoredDataset, storedDatasetsQuery } from './eval-stored-datasets.js';
import {
  buildCaseCatalog,
  catalogItemFromManual,
  criteriaFromText,
  type EvalCaseCatalogItem,
  type EvalCasePatch,
  type EvalCaseSortKey,
  type EvalSelectedCase,
  filterCaseCatalog,
  findCatalogItemForPrRef,
  sortCaseCatalog,
} from './eval-suite-helpers.js';

/** The cases of a planned suite: a stored dataset's, plus any the operator adds. */
export abstract class EvalCockpitBasket extends EvalCockpitState {
  protected readonly _benchView = new ViewStateController(this);
  protected readonly _datasetList = new ResourceQueryController<EvalDatasetListResult>(this, () =>
    this._syncDatasetCases(),
  );
  protected readonly _dataset = new ResourceQueryController<EvalDatasetGetResult>(this, () =>
    this._syncDatasetCases(),
  );
  protected _queriedDataset = '';

  /** Drops the shown suite; its trials keep running and stay under Live. */
  protected abstract _newSuite(): void;
  protected abstract _alignDefaultCandidatesToTaskProfile(taskProfile: EvalTaskProfile): void;

  /** Reads the datasets while the launch flow shows them, and drops the cases of one left behind. */
  protected _syncDatasetQueries(planning: boolean): void {
    const reading = planning && !this.mock;
    const datasetId = this._benchView.state.get(EVAL_DATASET_VIEW.dataset);
    this._datasetList.setQuery(reading ? storedDatasetsQuery() : undefined);
    if (!reading) return;
    if (this._queriedDataset !== datasetId) {
      if (this._queriedDataset) this._datasetPick = null;
      this._newSuite();
    }
    this._queriedDataset = datasetId;
    this._dataset.setQuery(
      datasetId ? resourceQuery(Methods.EVAL_DATASET_GET, { datasetId }) : undefined,
    );
    if (this._selectedCases.some((item) => item.datasetId && item.datasetId !== datasetId))
      this._selectedCases = this._selectedCases.filter(
        (item) => !item.datasetId || item.datasetId === datasetId,
      );
  }

  /** The chosen dataset. The list is read on every visit, the dataset only when it is chosen. */
  private get _storedDataset(): EvalStoredDataset | undefined {
    const datasetId = this._benchView.state.get(EVAL_DATASET_VIEW.dataset);
    const listed = this._datasetList.state.data?.datasets.find(
      (entry) => entry.datasetId === datasetId,
    );
    const data = newestStoredDataset(listed, this._dataset?.state.data);
    return data?.dataset.datasetId === datasetId ? data : undefined;
  }

  protected _syncDatasetCases(): void {
    const data = this._storedDataset;
    if (!data) return;
    const stored = datasetSelectedCases(data, this._datasetPick);
    const own = withStoredQaInputs(
      this._selectedCases.filter((item) => !item.datasetId),
      data,
    );
    const wasEmpty = this._selectedCases.length === 0;
    this._selectedCases = addCasesToBasket(stored, own);
    if (wasEmpty && this._selectedCases.length)
      this._alignDefaultCandidatesToTaskProfile(this._selectedCases[0].taskProfile);
  }

  /** Keeps which stored cases stay in the plan, so a link restores the same matrix. */
  private _rememberDatasetPick(): void {
    const data = this._storedDataset;
    if (data) this._datasetPick = pickedDatasetCases(data, this._selectedCases);
  }

  private _toggleDatasetCase(caseId: string): void {
    const picked = this._selectedCases.flatMap((item) =>
      item.datasetId ? [item.datasetItemId] : [],
    );
    this._datasetPick = picked.includes(caseId)
      ? picked.filter((id) => id !== caseId)
      : [...picked, caseId];
    this._syncDatasetCases();
    this._rememberDatasetPick();
  }

  private _chooseDataset(datasetId: string): void {
    if (datasetId === this._benchView.state.get(EVAL_DATASET_VIEW.dataset)) return;
    this._datasetPick = null;
    this._selectedCases = this._selectedCases.filter((item) => !item.datasetId);
    this._benchView.state.set(EVAL_DATASET_VIEW.dataset, datasetId);
  }

  protected _catalogItems(): EvalCaseCatalogItem[] {
    const cached = this._catalogCache;
    // AppState replaces runs/prs arrays on update; it does not mutate them in
    // place. Reference equality is therefore the cache invalidation boundary.
    if (
      cached &&
      cached.override === this.caseCatalogOverride &&
      cached.runs === this._runs &&
      cached.prs === this._prs &&
      cached.globalProjects === this._globalProjectFilters
    ) {
      return cached.items;
    }
    const globalProjectSet = new Set(this._globalProjectFilters);
    const items = (
      this.caseCatalogOverride ?? buildCaseCatalog({ prs: this._prs, runs: this._runs })
    ).filter((item) => globalProjectSet.size === 0 || globalProjectSet.has(item.project));
    this._catalogCache = {
      override: this.caseCatalogOverride,
      runs: this._runs,
      prs: this._prs,
      globalProjects: this._globalProjectFilters,
      items,
    };
    return items;
  }

  protected _filteredCatalogItems(): EvalCaseCatalogItem[] {
    return sortCaseCatalog(
      filterCaseCatalog(this._catalogItems(), {
        query: this._caseQuery,
        kind: this._caseKindFilter,
        project: this._caseProjectFilter,
        taskProfile: this._caseTaskProfileFilter,
        status: this._caseStatusFilter,
      }),
      this._caseSortKey,
      this._caseSortDirection,
    );
  }

  protected _setCaseSort(sortKey: EvalCaseSortKey): void {
    if (this._caseSortKey === sortKey) {
      this._caseSortDirection = this._caseSortDirection === 'asc' ? 'desc' : 'asc';
    } else {
      this._caseSortKey = sortKey;
      this._caseSortDirection = sortKey === 'date' ? 'desc' : 'asc';
    }
  }

  protected _manualProjectValue(): string {
    return manualEvalProjectValue({
      manualProject: this._manualProject,
      currentProject: this._project,
      catalogProjects: evalCatalogProjectOptions(this._catalogItems()),
    });
  }

  protected _manualProjectOptions(): string[] {
    return manualEvalProjectOptions({
      manualProjectValue: this._manualProjectValue(),
      currentProject: this._project,
      catalogProjects: evalCatalogProjectOptions(this._catalogItems()),
      selectedProjects: this._selectedCases.map((item) => item.project),
    });
  }

  private readonly _caseSplit = new EvalSplitController(this, {
    selected: () => this._previewCase()?.id ?? '',
    close: () => {
      this._previewCaseId = '';
    },
  });

  protected _previewCase(): EvalCaseCatalogItem | null {
    if (!this._referencePickerOpen || !this._previewCaseId) return null;
    return this._filteredCatalogItems().find((item) => item.id === this._previewCaseId) ?? null;
  }

  protected _catalogItemForSelectedCase(selected: EvalSelectedCase): EvalCaseCatalogItem | null {
    return (
      this._catalogItems().find(
        (item) =>
          item.sourceKey === selected.sourceKey ||
          (selected.runId && item.runId === selected.runId) ||
          (selected.familyId &&
            item.familyId === selected.familyId &&
            item.label === selected.label),
      ) ?? null
    );
  }

  protected _seedInitialCases(): void {
    if (!this.initialSelectedCaseIds.length || this._selectedCases.length) return;
    const byId = new Map(this._catalogItems().map((item) => [item.id, item]));
    const selected = this.initialSelectedCaseIds.flatMap((id) => {
      const item = byId.get(id);
      return item ? [selectedCaseFromCatalog(item)] : [];
    });
    if (selected.length) this._selectedCases = selected;
  }

  _addCaseToBasket(item: EvalCaseCatalogItem, patch: EvalCasePatch = {}): void {
    if (!item.selectable) {
      this._error = item.warnings[0] ?? 'Case cannot be selected yet';
      return;
    }
    const wasEmpty = this._selectedCases.length === 0;
    this._selectedCases = addCasesToBasket(this._selectedCases, [
      selectedCaseFromCatalog(item, patch),
    ]);
    if (wasEmpty) this._alignDefaultCandidatesToTaskProfile(this._selectedCases[0].taskProfile);
    this._error = '';
    if (this._project === 'farmslot-farm') this._project = item.project;
  }

  protected _manualItem(): EvalCaseCatalogItem | null {
    return catalogItemFromManual({
      kind: this._manualKind,
      project: this._manualProjectValue(),
      label: this._manualLabel,
      taskProfile: this._manualTaskProfile,
      objective: this._manualObjective,
      prRef: this._manualPrRef,
      runId: this._manualRunId,
      packagePath: this._manualPackagePath,
      gitRef: this._manualGitRef,
      gitRepository: this._manualGitRepository,
      gitBaseSha: this._manualGitBaseSha,
      gitHeadSha: this._manualGitHeadSha,
    });
  }

  protected _matchingManualPrCatalogItem(): EvalCaseCatalogItem | null {
    // A review reads its own pinned range, so the run that made the PR is not its source.
    if (this._manualKind !== 'merged-pr' || this._manualTaskProfile === 'review') return null;
    return findCatalogItemForPrRef(this._catalogItems(), this._manualPrRef);
  }

  protected _addManualCase(): void {
    const item = this._matchingManualPrCatalogItem() ?? this._manualItem();
    if (!item) {
      this._error = 'Fill the manual case source before adding it';
      return;
    }
    const range = {
      baseCommit: this._manualGitBaseSha.trim(),
      headCommit: this._manualGitHeadSha.trim(),
    };
    const review = this._manualTaskProfile === 'review';
    const rangeProblem = review ? evalReviewRangeProblem(range) : null;
    if (rangeProblem) {
      this._error = rangeProblem;
      return;
    }
    if (item.source.kind === 'git-ref' && !isFullCommit(item.source.baseSha)) {
      this._error = 'Enter the full base commit the worker starts from.';
      return;
    }
    this._addCaseToBasket(item, {
      label: this._manualLabel,
      objective: this._manualObjective,
      taskProfile: this._manualTaskProfile,
      proof: {
        acceptanceCriteria: criteriaFromText(this._manualCriteria),
        qaProfileId: this._manualQaProfile.trim(),
      },
      ...(review ? range : {}),
    });
    this._manualLabel = '';
    this._manualObjective = '';
    this._manualCriteria = '';
  }

  protected _removeBasketCase(selectionId: string): void {
    this._selectedCases = this._selectedCases.filter((item) => item.selectionId !== selectionId);
    this._rememberDatasetPick();
  }

  protected _updateBasketCase(selectionId: string, patch: EvalCasePatch): void {
    const current = this._selectedCases.find((item) => item.selectionId === selectionId);
    if (!current) return;
    const updated = updateSelectedCase(current, patch);
    const others = this._selectedCases.filter((item) => item.selectionId !== selectionId);
    const collision = others.find((item) => item.datasetItemId === updated.datasetItemId);
    if (collision) {
      this._error = `Basket edit would duplicate "${collision.label}". Change the objective or task profile, or remove the duplicate case first.`;
      return;
    }
    this._selectedCases = this._selectedCases.map((item) =>
      item.selectionId === selectionId ? updated : item,
    );
    this._rememberDatasetPick();
    if ('taskProfile' in patch) this._alignDefaultCandidatesToTaskProfile(updated.taskProfile);
    this._error = '';
  }

  protected _renderCases() {
    const { error } = this._dataset.state;
    const data = this._storedDataset;
    const datasetId = this._benchView.state.get(EVAL_DATASET_VIEW.dataset);
    return html`${renderEvalBasket({
      datasets: this._datasetList.state.data?.datasets,
      datasetsError: this._datasetList.state.error?.message ?? '',
      datasetId,
      datasetError: error?.message ?? '',
      datasetLoading: Boolean(datasetId) && !data && !error,
      datasetCases: data ? launchableDatasetCases(data) : [],
      selectedCases: this._selectedCases,
      chooseDataset: (id) => this._chooseDataset(id),
      toggleDatasetCase: (caseId) => this._toggleDatasetCase(caseId),
      openPicker: () => {
        this._referencePickerOpen = true;
      },
      previewLinks: (selected) => {
        const source = this._catalogItemForSelectedCase(selected);
        return source ? renderEvalPreviewLinks(source) : '';
      },
      updateCase: (selectionId, patch) => this._updateBasketCase(selectionId, patch),
      removeCase: (selectionId) => this._removeBasketCase(selectionId),
    })}${this._renderCaseBrowser()}`;
  }

  protected _renderCaseBrowser() {
    const preview = this._previewCase();
    return renderEvalCockpitCaseBrowser({
      items: this._filteredCatalogItems(),
      preview,
      projects: evalCatalogProjectOptions(this._catalogItems()),
      statuses: evalCatalogStatusOptions(this._catalogItems()),
      referencePickerOpen: this._referencePickerOpen,
      caseQuery: this._caseQuery,
      caseProjectFilter: this._caseProjectFilter,
      caseTaskProfileFilter: this._caseTaskProfileFilter,
      caseStatusFilter: this._caseStatusFilter,
      caseKindFilter: this._caseKindFilter,
      caseSortKey: this._caseSortKey,
      caseSortDirection: this._caseSortDirection,
      previewCaseId: this._previewCaseId,
      manualEntryOpen: this._manualEntryOpen,
      closeReferencePicker: () => {
        this._referencePickerOpen = false;
      },
      renderPreviewLinks: renderEvalPreviewLinks,
      renderPreviewStats: renderEvalPreviewStats,
      setCaseQuery: (value) => {
        this._caseQuery = value;
      },
      setCaseProjectFilter: (value) => {
        this._caseProjectFilter = value;
      },
      setCaseTaskProfileFilter: (value) => {
        this._caseTaskProfileFilter = value;
      },
      setCaseStatusFilter: (value) => {
        this._caseStatusFilter = value;
      },
      setCaseKindFilter: (value) => {
        this._caseKindFilter = value;
      },
      setCaseSort: (sortKey) => this._setCaseSort(sortKey),
      setPreviewCaseId: (id) => {
        this._previewCaseId = id;
      },
      addCaseToBasket: (item) => this._addCaseToBasket(item),
      setManualEntryOpen: (open) => {
        this._manualEntryOpen = open;
      },
      renderManualEntry: () => this._renderManualEntry(),
      renderSplit: (list, detail) =>
        this._caseSplit.render({
          testId: 'eval-case-layout',
          label: 'Case preview',
          list,
          detail,
          runIds: preview?.runId ? [preview.runId] : [],
        }),
    });
  }

  protected _renderManualEntry() {
    return renderEvalCockpitManualEntry({
      manualProject: this._manualProjectValue(),
      manualProjects: this._manualProjectOptions(),
      manualKind: this._manualKind,
      manualTaskProfile: this._manualTaskProfile,
      manualPrRef: this._manualPrRef,
      manualRunId: this._manualRunId,
      manualPackagePath: this._manualPackagePath,
      manualGitRef: this._manualGitRef,
      manualGitRepository: this._manualGitRepository,
      manualGitBaseSha: this._manualGitBaseSha,
      manualGitHeadSha: this._manualGitHeadSha,
      manualLabel: this._manualLabel,
      manualObjective: this._manualObjective,
      manualCriteria: this._manualCriteria,
      manualQaProfile: this._manualQaProfile,
      setManualCriteria: (value) => {
        this._manualCriteria = value;
      },
      setManualQaProfile: (value) => {
        this._manualQaProfile = value;
      },
      matchingPrReference: this._matchingManualPrCatalogItem(),
      setManualProject: (value) => {
        this._manualProject = value;
      },
      setManualKind: (value) => {
        this._manualKind = value;
      },
      setManualTaskProfile: (value) => {
        this._manualTaskProfile = value;
      },
      setManualPrRef: (value) => {
        this._manualPrRef = value;
      },
      setManualRunId: (value) => {
        this._manualRunId = value;
      },
      setManualPackagePath: (value) => {
        this._manualPackagePath = value;
      },
      setManualGitRef: (value) => {
        this._manualGitRef = value;
      },
      setManualGitRepository: (value) => {
        this._manualGitRepository = value;
      },
      setManualGitBaseSha: (value) => {
        this._manualGitBaseSha = value;
      },
      setManualGitHeadSha: (value) => {
        this._manualGitHeadSha = value;
      },
      setManualLabel: (value) => {
        this._manualLabel = value;
      },
      setManualObjective: (value) => {
        this._manualObjective = value;
      },
      addManualCase: () => this._addManualCase(),
    });
  }
}
