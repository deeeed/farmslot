import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import type {
  EvalExperimentCreateResult,
  EvalTaskProfile,
  EvalTrialStartResult,
  PRStatus,
  QueueItem,
  ResultPackageManifest,
  RunListRow,
  WorkerTemplateOption,
} from '@farmslot/protocol';

import type { AppState } from '../../state.js';

import { defaultRows } from './eval-candidate-model.js';
import type { CandidateRow } from './eval-cockpit-url-state.js';
import type {
  EvalCaseCatalogItem,
  EvalCaseFilterKind,
  EvalCaseFilterTaskProfile,
  EvalCaseSortDirection,
  EvalCaseSortKey,
  EvalCaseSourceKind,
  EvalSelectedCase,
} from './eval-suite-helpers.js';
import type { EvalLaunchCell } from './eval-suite-launch-model.js';

export abstract class EvalCockpitState extends LitElement {
  abstract _restoreUrlState(): void;

  @property({ type: Boolean }) mock = false;
  @property({ attribute: false }) evalResultOverride: EvalExperimentCreateResult | null = null;
  @property({ attribute: false }) appendResultsOverride: EvalTrialStartResult[] = [];
  @property({ attribute: false }) caseCatalogOverride: EvalCaseCatalogItem[] | null = null;
  @property({ attribute: false }) initialSelectedCaseIds: string[] = [];

  @state() _project = 'farmslot-farm';
  @state() _caseQuery = '';
  @state() _caseKindFilter: EvalCaseFilterKind = 'all';
  @state() _caseProjectFilter = 'all';
  @state() _caseTaskProfileFilter: EvalCaseFilterTaskProfile = 'all';
  @state() _caseStatusFilter = 'all';
  @state() _referencePickerOpen = false;
  @state() _caseSortKey: EvalCaseSortKey = 'date';
  @state() _caseSortDirection: EvalCaseSortDirection = 'desc';
  @state() _selectedCases: EvalSelectedCase[] = [];
  /** Ids taken from the link's dataset; null takes every case. */
  @state() _datasetPick: string[] | null = null;
  @state() _previewCaseId = '';
  @state() _manualKind: EvalCaseSourceKind = 'merged-pr';
  @state() _manualPrRef = '';
  @state() _manualRunId = '';
  @state() _manualPackagePath = '';
  @state() _manualGitRef = 'main';
  @state() _manualGitRepository = '';
  @state() _manualGitBaseSha = '';
  @state() _manualGitHeadSha = '';
  @state() _manualProject = '';
  @state() _manualLabel = '';
  @state() _manualObjective = '';
  @state() _manualCriteria = '';
  @state() _manualQaProfile = '';
  @state() _manualTaskProfile: EvalTaskProfile = 'fix-bug';
  @state() _candidateRows: CandidateRow[] = defaultRows();
  @state() _candidateTemplateOptions: WorkerTemplateOption[] = [];
  @state() _candidateTemplateOptionsLoading = false;
  @state() _candidateTemplateOptionsError = '';
  @state() _manualEntryOpen = false;
  @state() _advancedStrategyOpen = false;
  @state() _evalResult: EvalExperimentCreateResult | null = null;
  @state() _evalResultsByCase: Record<string, EvalExperimentCreateResult> = {};
  @state() _appendResults: EvalTrialStartResult[] = [];
  @state() _suiteCells: EvalLaunchCell[] = [];
  @state() _busy = '';
  @state() _error = '';
  @state() _runs: RunListRow[] = [];
  @state() _prs: PRStatus[] = [];
  @state() _queueItems: QueueItem[] = [];
  @state() _evalSlotCap = 1;
  @state() _suiteCapGroupId = '';
  /** Dataset the shown suite was launched for; the basket can move on without it. */
  _suiteDatasetId = '';
  /** Which suite the page shows; work of an earlier one no longer writes here. */
  _suiteRevision = 0;
  @state() _slots: NonNullable<AppState['fleet']>['slots'] = [];
  @state() _globalProjectFilters: string[] = [];
  /** Loaded packages by run id. */
  readonly _evalPackageSnapshots = new Map<
    string,
    { revision: string; pkg: ResultPackageManifest; packagePath: string }
  >();
  readonly _evalPackageLoads = new Set<string>();
  _slotCapRequestSeq = 0;
  _slotCapDirty = false;
  _slotCapDirtyGroupId = '';
  _loadedSlotCapGroupId = '';
  _urlRestoring = false;
  _lastUrlState = '';
  readonly _onHashChange = () => this._restoreUrlState();
  _unsub?: () => void;
  @state() _visibleModelsError = '';
  _catalogCache: {
    override: EvalCaseCatalogItem[] | null;
    runs: RunListRow[];
    prs: PRStatus[];
    globalProjects: string[];
    items: EvalCaseCatalogItem[];
  } | null = null;
}
