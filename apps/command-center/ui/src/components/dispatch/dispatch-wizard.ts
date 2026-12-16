import { html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import type {
  ConfigPoolsResult,
  ConfigProjectsResult,
  ConfigTemplateOptionsResult,
  DispatchCandidatesResult,
  ExecutionTemplateCatalogOption,
  FlowType,
  HarnessProfile,
  NativeSessionCatalogResult,
  PRStatus,
  RunCancelResult,
  RunGetResult,
  RunListResult,
  RunListRow,
  SourceSelection,
} from '@farmslot/protocol';
import {
  failedRunCancelEffects,
  jiraTicketKey,
  Methods,
  parseGitHubPullUrl,
  parseGitHubRef,
  sourceObservationAge,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  defaultModelForRunner,
  resolveReviewDispatchDefaults,
  reviewLineagesForPR,
  reviewSequenceForExecution,
} from '@farmslot/review-dispatch';

import './execution-template-preview-modal.js';
import '../shared/source-status-panel.js';
import './dispatch-native-profiles.js';
import './recipe-compatibility-panel.js';

import { gateway } from '../../gateway-client.js';
import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { activeRunsQuery, runHistoryQuery } from '../../state.js';
import { type AppState, getState, isHydrating, subscribe } from '../../state.js';
import { COMPARISON_LANE_RUNNERS, RUNNER_OPTIONS } from '../../utils/runner-options.js';
import {
  NODE_CATALOG_RUNNERS,
  visibleReviewDispatchCatalog,
} from '../../utils/runner-visible-models.js';
import {
  DISPATCH_TRANSPORT_PREF_CHANGED,
  DISPATCH_TRANSPORT_PREF_KEY,
  readDispatchAdvancedOpen,
  readPreferredDispatchTransport,
  resolveDispatchPreferenceScope,
  writeDispatchAdvancedOpen,
  writePreferredDispatchTransport,
} from '../../utils/ui-preferences-storage.js';
import { navigateHash } from '../../utils/url-state.js';
import {
  deriveExecutionTemplatePickerView,
  pickCompatibleExecutionTemplateId,
} from '../shared/execution-template-picker-model.js';
import { qaInputFieldStyles } from '../shared/qa-input-fields.js';
import { readCurrent } from '../shared/read-current.js';
import { canActOn, ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  nativeDispatchNodeSlots,
  nativeDispatchProfileReason,
} from './dispatch-native-profile-model.js';
import {
  addDispatchQueueItemFromDraft,
  buildDispatchWizardPayloadDraft,
  dispatchRunCreateFromDraft,
  dispatchWizardExecutionOptions,
} from './dispatch-wizard-actions.js';
import { deriveDispatchWizardBlockingState } from './dispatch-wizard-blockers.js';
import {
  buildComparisonRunParams,
  comparisonBranchHint,
  comparisonVariantInputBlocked,
  deriveComparisonVariantState,
  exitedComparisonModeState,
  forkComparisonStateFromRun,
  hydrateComparisonEngineFromParent,
  resolveComparisonVariant,
  shouldHydrateComparisonParentEngine,
} from './dispatch-wizard-comparison-state.js';
import {
  appLabel,
  availableReviewMachines,
  effectiveQaPresetTitle,
  interactiveTemplateOption,
  modeForFlow,
  pinnedSlotApp,
  projectApps,
  projectPrepareProfiles,
  publicationReviewsEnabled,
  qaDispatchFields,
  resolveReviewWorkspaceMachine,
  resolveWorkflowSelectionError,
  selectedDispatchApp,
  selectedTaskTemplate,
  selectedTemplateMode,
  syncSelectedAppForProject,
} from './dispatch-wizard-draft.js';
import {
  comparisonPickerRunsQuery,
  filterRunsForComparisonPicker,
} from './dispatch-wizard-helpers.js';
import {
  deriveDispatchAdvancedViewState,
  resolveEffectiveDispatchTransport,
} from './dispatch-wizard-layout-model.js';
import { dispatchWizardLayoutStyles } from './dispatch-wizard-layout-styles.js';
import {
  type DispatchProjectMatchResult,
  requestDispatchProfileFit,
  requestDispatchProjectMatch,
  requestDispatchWizardCandidates,
  requestExecutionTemplatePreview,
} from './dispatch-wizard-loaders.js';
import { buildDispatchPreviewParams } from './dispatch-wizard-payload.js';
import { parseDispatchWizardHash, syncReviewSequenceHash } from './dispatch-wizard-prefill.js';
import {
  candidateDispatchable,
  dispatchableCandidates,
  findSameTaskSlot,
  pressureOverrideAvailable,
  resolveTargetBranch,
  selectedCandidate,
  selectedNudgeIntent,
  slotSummaryLabel,
} from './dispatch-wizard-selectors.js';
import { DispatchWizardState } from './dispatch-wizard-state.js';
import {
  deriveCandidateResultState,
  deriveDispatchFleetViewState,
  deriveIssueTypeFlowState,
  filterDispatchCandidatesForProject,
  findActiveRunConflict,
} from './dispatch-wizard-state-model.js';
import { dispatchWizardStyles } from './dispatch-wizard-styles.js';
import {
  clearTemplateOptionsState,
  deriveTemplateOptionsState,
} from './dispatch-wizard-template-options.js';
import {
  loadDispatchTemplatePreference,
  persistDispatchTemplatePreference,
  restoreDispatchTemplatePreference,
  selectedExecutionTemplatePreference,
} from './dispatch-wizard-template-preferences.js';
import { renderDispatchWizardView } from './dispatch-wizard-view-renderer.js';
import {
  renderDispatchNativeProfileControl,
  renderDispatchWorkflowControls,
} from './dispatch-wizard-workflow-renderer.js';

@customElement('dispatch-wizard')
export class DispatchWizard extends DispatchWizardState {
  private _matchGeneration = 0;
  private readonly comparisonQuery = new ResourceQueryController<RunListResult>(this, () =>
    this._runReadsChanged(),
  );
  private readonly baselineQuery = new ResourceQueryController<RunGetResult>(this, () =>
    this._runReadsChanged(),
  );
  private readonly nativeCatalogQuery = new ResourceQueryController<NativeSessionCatalogResult>(
    this,
    () => this._nativeCatalogChanged(),
  );
  private _nativeCatalogReaderId?: string;
  private _nativeCatalogOwnerStop?: () => void;
  private _runOwnerKey?: string;
  private _runAgeClock?: number;
  private _runActionRequest?: symbol;

  private get _comparisonRows(): RunListRow[] {
    return filterRunsForComparisonPicker(
      this.mockMode
        ? (this.mockPriorRuns ?? getState().runs)
        : this.comparisonQuery.belongsToWorkspace
          ? (this.comparisonQuery.state.data?.runs ?? [])
          : [],
      {
        projectFilters: getState().globalFilters.projects,
        machineFilters: getState().globalFilters.machines,
      },
    );
  }

  private get _comparisonReady(): boolean {
    return (
      this.mockMode ||
      (!this._hydrating &&
        !this._bootstrapFailed &&
        !this._connectionStale &&
        this.comparisonQuery.ready)
    );
  }

  private _runReadsChanged(): void {
    const key = getResourceWorkspaceKey();
    if (this._runOwnerKey !== undefined && key !== this._runOwnerKey) {
      this._runActionRequest = undefined;
      this._dispatching = false;
      this._error = '';
      this._exitComparisonMode();
    }
    this._runOwnerKey = key;
    if (this.baselineQuery.ready && this.baselineQuery.state.data?.run)
      this._tryHydrateComparisonParentEngine([this.baselineQuery.state.data.run]);
    const saved =
      (this._comparePickerOpen &&
        this.comparisonQuery.state.status !== 'ready' &&
        this.comparisonQuery.state.data) ||
      (this._comparisonParentRunId &&
        this.baselineQuery.state.status !== 'ready' &&
        this.baselineQuery.state.data);
    if (saved && !this._runAgeClock)
      this._runAgeClock = window.setInterval(() => this.requestUpdate(), 1000);
    else if (!saved && this._runAgeClock) {
      window.clearInterval(this._runAgeClock);
      this._runAgeClock = undefined;
    }
  }

  private _observeRunReads(): void {
    this.comparisonQuery.setQuery(
      this._comparePickerOpen && !this.mockMode
        ? comparisonPickerRunsQuery(getState().globalFilters.projects)
        : undefined,
    );
    this.baselineQuery.setQuery(
      this._comparisonParentRunId && !this.mockMode
        ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: this._comparisonParentRunId })
        : undefined,
    );
    this._runReadsChanged();
  }

  private _runInputsReady(): boolean {
    const cache = getResourceCache();
    return (
      this.mockMode ||
      Boolean(
        gateway.connectionState === 'connected' &&
        cache &&
        canActOn(cache.read(activeRunsQuery)) &&
        canActOn(cache.read(runHistoryQuery)) &&
        (!this._comparisonParentRunId || this.baselineQuery.ready),
      )
    );
  }

  private async _requireCurrentRunInputs(): Promise<void> {
    const cache = getResourceCache();
    // Run writes reread the run lists at most every 30 s; an action reads them first.
    if (cache && gateway.connectionState === 'connected')
      await readCurrent(cache, [activeRunsQuery, runHistoryQuery]);
    if (
      !this.isConnected ||
      gateway.connectionState !== 'connected' ||
      !cache ||
      cache !== getResourceCache() ||
      cache.read(activeRunsQuery).status !== 'ready' ||
      cache.read(runHistoryQuery).status !== 'ready'
    )
      throw new Error('Wait for current runs before dispatching.');
    if (this._comparisonParentRunId) {
      const run = this.baselineQuery.requireReady().run;
      if (
        run.id !== this._comparisonParentRunId ||
        (run.familyId || run.id) !== this._comparisonFamilyId ||
        run.project !== this._project
      )
        throw new Error('The comparison baseline changed. Pick it again before dispatching.');
    }
  }

  private _captureRunAction(): () => boolean {
    const workspace = getResourceWorkspaceKey();
    const connection = gateway.resourceConnectionId;
    // Comparison mode decides whether an active run on the ticket blocks the action.
    const scopeOf = () =>
      JSON.stringify([
        this._ticketId,
        this._project,
        this._flowType,
        this._comparisonFlow,
        this._comparisonLane,
        this._comparisonFamilyId,
        this._comparisonParentRunId,
      ]);
    const scope = scopeOf();
    return () =>
      this.isConnected &&
      workspace === getResourceWorkspaceKey() &&
      connection === gateway.resourceConnectionId &&
      gateway.connectionState === 'connected' &&
      scope === scopeOf();
  }
  @state() private _sourceSelections: SourceSelection[] = [];
  @state() private _sourceSelectionRefusal = '';
  private readonly _templateOptionsCache = new Map<string, ConfigTemplateOptionsResult>();
  private readonly _configurationCatalogs = new Map<
    string,
    ResourceQueryController<ConfigTemplateOptionsResult>
  >();
  private _observeConfigurationCatalog(project: string): void {
    if (this._configurationCatalogs.has(project)) return;
    const query = new ResourceQueryController<ConfigTemplateOptionsResult>(this, (state) => {
      if (state.data) this._templateOptionsCache.set(project, state.data);
      else this._templateOptionsCache.delete(project);
      if (this._project === project) {
        this._templateOptionsLoading = state.status === 'loading';
        this._templateOptionsError = state.error?.message ?? '';
        if (state.data) this._applyVisibleCatalog();
        else {
          this._templateOptions = [];
          this._executionTemplates = null;
        }
      }
    });
    this._configurationCatalogs.set(project, query);
    query.setQuery(
      resourceQuery<ConfigTemplateOptionsResult>(Methods.CONFIG_TEMPLATE_OPTIONS, {
        project,
        unfiltered: true,
      }),
    );
  }

  updated(changed: Map<string, unknown>) {
    super.updated(changed);
    if (
      ['_comparePickerOpen', '_comparisonParentRunId', 'mockMode'].some((key) => changed.has(key))
    )
      this._observeRunReads();
    if (changed.has('mockMode')) void this._loadNativeWorkers();
    if (this.mockMode && changed.has('mockInitial')) {
      this._applyMockInitial();
      this._syncFleet(getState());
    }
    if (this.mockMode && changed.has('mockProjectConfigs') && this.mockProjectConfigs) {
      this._projectConfigs = this.mockProjectConfigs;
      this._syncSelectedAppForProject(this._project);
      this._syncWorkflowSelection();
      this._syncFleet(getState());
    }
    if (this.mockMode && changed.has('mockCandidates') && this._project) {
      void this._fetchCandidates();
      void this._fetchTemplateOptions();
    }
    if (changed.has('_flowType') && this._project && this._flowType) {
      this._applyVisibleCatalog();
    }
    if (
      ['_slotOverride', '_slotOverrideExplicit', '_transport', '_nativeProfileSelection'].some(
        (key) => changed.has(key),
      )
    ) {
      void this._fetchProfileFitSuggestion(this._project, this._fetchGen);
    }
    // Ticket identity can change target-branch scoring and nudge rows. Keep the
    // current snapshot on screen and rescore in the background.
    const scoringTickers = ['_ticketId', '_normalizedTicket'];
    if (scoringTickers.some((k) => changed.has(k))) {
      if (this._scoringFetchTimer) clearTimeout(this._scoringFetchTimer);
      this._scoringFetchTimer = setTimeout(() => {
        this._scoringFetchTimer = null;
        void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
      }, 250);
    }
    if (changed.has('_comparePickerOpen') && this._comparePickerOpen) {
      void this.updateComplete.then(() => {
        this.shadowRoot?.querySelector<HTMLElement>('.compare-modal-backdrop')?.focus();
      });
    }
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('keydown', this._onComparePickerKeydown);
    window.addEventListener(DISPATCH_TRANSPORT_PREF_CHANGED, this._onTransportPrefChanged);
    window.addEventListener('storage', this._onStoragePrefChanged);
    this._parseHashParams();
    this._applyMockInitial();
    this._syncPreferredTransport();
    this._syncFleet(getState());
    this._nativeCatalogOwnerStop = subscribeResourceCache(() => {
      this._syncPreferredTransport();
      if (!this.mockMode) void this._loadNativeWorkers();
    });
    if (!this.mockMode) void this._loadNativeWorkers();
    if (this.mockMode && this.mockProjectConfigs) {
      this._projectConfigs = this.mockProjectConfigs;
      this._syncSelectedAppForProject(this._project);
      this._syncWorkflowSelection();
      this._syncFleet(getState());
    } else {
      void this._loadProjectConfigs();
    }
    this._unsubConn = gateway.onConnectionChange((st) => {
      if (this.mockMode) return;
      if (st !== 'connected') {
        this._nativeCatalogReady = false;
        this._nativeCatalogGeneration++;
      }
      if (st === 'connected') {
        void this._loadNativeWorkers();
        this._templateOptionsCache.clear();
        this._allCandidates = [];
        if (this._projectConfigs.length === 0) {
          void this._loadProjectConfigs();
        }
        void this._fetchTemplateOptions();
        void this._fetchCandidates();
      }
    });
    this._unsubState = subscribe((s) => this._syncFleet(s));
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    document.removeEventListener('keydown', this._onComparePickerKeydown);
    window.removeEventListener(DISPATCH_TRANSPORT_PREF_CHANGED, this._onTransportPrefChanged);
    window.removeEventListener('storage', this._onStoragePrefChanged);
    this._unsubConn?.();
    this._unsubState?.();
    this._nativeCatalogOwnerStop?.();
    this._nativeCatalogOwnerStop = undefined;
    this._nativeCatalogGeneration++;
    this._nativeCatalogReady = false;
    window.clearInterval(this._runAgeClock);
    this._runAgeClock = undefined;
    this._runActionRequest = undefined;
    this._dispatching = false;
    if (this._matchTimer) clearTimeout(this._matchTimer);
    if (this._scoringFetchTimer) clearTimeout(this._scoringFetchTimer);
  }

  private _nativeWorkersCurrent(): boolean {
    return (
      this.nativeCatalogQuery.ready && this._nativeCatalogReaderId === getResourceNativeOwnerId()
    );
  }

  private _nativeCatalogChanged(): void {
    if (this.mockMode) return;
    const previous = this._nativeCatalog;
    const wasReady = this._nativeCatalogReady;
    const currentOwner = this._nativeCatalogReaderId === getResourceNativeOwnerId();
    const state = this.nativeCatalogQuery.state;
    const readable = currentOwner && this.nativeCatalogQuery.belongsToWorkspace;
    const result = readable ? state.data : undefined;
    this._nativeCatalog = result;
    this._nativeCatalogReady = this._nativeWorkersCurrent();
    this._nativeWorkerRunners = this._nativeCatalogReady
      ? (result?.runners
          .filter((runner) => runner.supportsWorkers)
          .map((runner) => runner.runner) ?? [])
      : [];
    this._nativeQueueRunners = this._nativeCatalogReady
      ? (result?.runners
          .filter((runner) => runner.supportsWorkers && runner.supportsQueuedWorkers)
          .map((runner) => runner.runner) ?? [])
      : [];
    this._nativeCatalogError = !readable
      ? ''
      : state.error
        ? `Chat worker choices unavailable: ${state.error.message}`
        : state.status === 'unsupported'
          ? 'Chat worker choices are unavailable on this gateway.'
          : '';
    if (this._nativeCatalogReady && (!wasReady || result !== previous))
      this._nativeProfileRefreshVersion++;
    this._syncPreferredTransport();
  }

  private _runnerIsNativeOnly(runner = this._runner): boolean {
    return (
      this._nativeCatalog?.runners.find((entry) => entry.runner === runner)?.nativeOnly === true
    );
  }

  private _nativeHarnessProfiles(): Readonly<Record<string, HarnessProfile>> | undefined {
    const entries = (this._nativeCatalog?.runners ?? []).flatMap((entry) =>
      entry.harnessProfile ? ([[entry.runner, entry.harnessProfile]] as const) : [],
    );
    return entries.length ? Object.fromEntries(entries) : undefined;
  }

  private async _loadNativeWorkers(refresh = false): Promise<void> {
    if (this.mockMode) {
      this.nativeCatalogQuery.setQuery(undefined);
      return;
    }
    const generation = ++this._nativeCatalogGeneration;
    const epoch = gateway.connectionEpoch;
    const owner = getResourceNativeOwnerId();
    const scope = JSON.stringify([
      gateway.gatewayUrl,
      gateway.authenticatedPrincipalId,
      getResourceWorkspaceKey(),
      owner,
    ]);
    if (scope !== this._nativeProfileScope) {
      this._nativeProfileScope = scope;
      this._nativeProfileSelection = null;
      this._nativeCatalog = undefined;
      // Query IDs omit the owner, while dependencies include it. Clear before rebinding a new reader.
      this.nativeCatalogQuery.setQuery(undefined);
    }
    this._nativeCatalogReaderId = owner;
    this.nativeCatalogQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionCatalogResult>(
            Methods.NATIVE_SESSION_CATALOG,
            {},
            owner,
          )
        : undefined,
    );
    this._nativeCatalogChanged();
    if (!owner && gateway.connectionState === 'connected')
      this._nativeCatalogError = 'Wait for a verified account before choosing a Chat worker.';
    if (!owner || !refresh || gateway.connectionState !== 'connected') return;
    this._nativeCatalogReady = false;
    this._nativeWorkerRunners = [];
    this._nativeQueueRunners = [];
    try {
      await this.nativeCatalogQuery.retry();
    } catch (error) {
      if (
        this.isConnected &&
        generation === this._nativeCatalogGeneration &&
        epoch === gateway.connectionEpoch &&
        owner === getResourceNativeOwnerId()
      )
        this._nativeCatalogError = `Chat worker choices unavailable: ${(error as Error).message}`;
    }
  }

  private _syncFleet(s: AppState) {
    const wasHydrating = this._hydrating;
    this._hydrating = this.mockMode ? false : isHydrating(s, 'fleet');
    this._bootstrapFailed = this.mockMode ? false : s.bootstrapFailed.fleet;
    this._connectionStale = this.mockMode ? false : s.connection !== 'connected';
    const { projects: fp, machines: fm } = s.globalFilters;
    const fleetView = deriveDispatchFleetViewState({
      slots: s.fleet?.slots ?? [],
      configuredProjects: this._projectConfigs.map((project) => project.name),
      currentProject: this._project,
      globalProjectFilters: fp,
      globalMachineFilters: fm,
    });
    this._availableProjects = fleetView.availableProjects;

    // Auto-select project if exactly 1 available (from filter or fleet)
    if (fleetView.projectAutoSelected) {
      this._project = fleetView.project;
      this._slotOverride = '';
      this._slotOverrideExplicit = false;
      this._restoreTemplatePreference();
      this._syncSelectedAppForProject(this._project);
      this._applyVisibleCandidates();
      void this._fetchTemplateOptions();
      void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
    }
    // Clear project if it's no longer in the filtered list. Skip when the
    // fleet hasn't produced any projects yet (initial mount before fleet
    // state arrives) — otherwise a hash-prefilled project from an upstream
    // link (e.g. PR dashboard "Complete PR") gets clobbered on first sync.
    if (fleetView.projectCleared) {
      this._project = fleetView.project;
      this._app = '';
      this._candidates = [];
      this._allProjectSlots = [];
      this._restoreTemplatePreference();
    }

    this._allProjectSlots = fleetView.allProjectSlots;
    this._syncWorkflowSelection();
    this._queueItems = s.queueItems ?? [];

    const machineSig = fleetView.machineFilterSignature;
    const hydrationJustFinished = wasHydrating && !this._hydrating && !this._bootstrapFailed;
    const machineFilterChanged = machineSig !== this._lastFetchMachines;
    const targetBranchNow = this._resolveTargetBranch(s.prs);
    const targetBranchChanged = targetBranchNow !== this._lastFetchTargetBranch;
    this._prefetchMissingCatalogs(fleetView.availableProjects);
    if (hydrationJustFinished || machineFilterChanged || targetBranchChanged) {
      void this._fetchCandidates({
        silent: this._allCandidates.length > 0 && !machineFilterChanged && !hydrationJustFinished,
      });
    }

    this._observeRunReads();
    this._checkActiveRunConflict();
  }

  private _tryHydrateComparisonParentEngine(runs: readonly RunListRow[]): void {
    const parentTransport = runs.find((run) => run.id === this._comparisonParentRunId);
    if (parentTransport) {
      this._comparisonBaselineLabel =
        parentTransport.ticketOrPr || `run ${parentTransport.id.slice(0, 8)}`;
    }
    if (parentTransport && !this._transportChosen && this._flowType !== 'review-pr') {
      this._transportComparisonPin = parentTransport.transport ?? 'tmux';
      this._transportChosen = true;
      this._syncPreferredTransport();
    }
    if (
      !shouldHydrateComparisonParentEngine({
        hydrated: this._comparisonParentEngineHydrated,
        comparisonFlow: this._comparisonFlow,
        parentRunId: this._comparisonParentRunId,
        hashPinnedEngine: this._comparisonHashPinnedEngine,
      })
    ) {
      return;
    }
    const parent = runs.find((run) => run.id === this._comparisonParentRunId);
    if (!parent) return;
    const next = hydrateComparisonEngineFromParent(
      parent,
      { runner: this._runner, model: this._model },
      COMPARISON_LANE_RUNNERS,
    );
    this._runner = next.runner;
    this._model = next.model;
    this._comparisonParentEngineHydrated = true;
    this._recomputeVariantCollision();
  }

  private readonly _configurationProjects = new ResourceQueryController<ConfigProjectsResult>(
    this,
    (state) => {
      if (this.mockMode) return;
      this._projectConfigs = state.data?.projects ?? [];
      if (state.data) {
        this._syncSelectedAppForProject(this._project);
        this._syncWorkflowSelection();
        this._syncFleet(getState());
      }
    },
  );
  private readonly _configurationPools = new ResourceQueryController<ConfigPoolsResult>(
    this,
    (state) => {
      if (this.mockMode) return;
      this._reviewPools = state.data?.pools ?? [];
      this._reviewPoolsError = state.error?.message ?? '';
    },
  );

  private async _loadProjectConfigs(): Promise<void> {
    if (this.mockMode && this.mockProjectConfigs) {
      this._projectConfigs = this.mockProjectConfigs;
      this._syncSelectedAppForProject(this._project);
      this._syncWorkflowSelection();
      this._syncFleet(getState());
      return;
    }
    this._configurationProjects.setQuery(
      resourceQuery<ConfigProjectsResult>(Methods.CONFIG_PROJECTS),
    );
    this._configurationPools.setQuery(resourceQuery<ConfigPoolsResult>(Methods.CONFIG_POOLS));
  }

  private _syncSelectedAppForProject(projectName: string): void {
    this._app = syncSelectedAppForProject(
      projectApps(this._projectConfigs, projectName),
      this._app,
    );
  }

  /** The pick, else the pinned slot's own app: the pill's selection and what run.create sends. */
  private _dispatchApp(): string | undefined {
    return selectedDispatchApp(
      projectApps(this._projectConfigs, this._project),
      this._app,
      pinnedSlotApp(this.mockMode ? this.mockPools : this._reviewPools, this._slotOverride),
    );
  }

  private _selectedSlotPlatform(): string | undefined {
    return this._allProjectSlots.find((slot) => slot.slot === this._slotOverride)?.platform;
  }

  private _applyVisibleCatalog(): void {
    if (this._flowType === 'review-pr' || this._flowType === 'qa') {
      this._executionTemplates = null;
      this._selectedExecutionTemplateId = '';
      this._templateOptions = [];
      this._selectedTaskTemplateFileName = '';
      this._templateOptionsError = '';
      this._templateOptionsLoading = false;
      return;
    }
    if (!this._project || !this._flowType) {
      const cleared = clearTemplateOptionsState();
      this._templateOptions = cleared.options;
      this._templateOptionsError = cleared.error;
      this._selectedTaskTemplateFileName = cleared.selectedFileName;
      this._executionTemplates = null;
      this._selectedExecutionTemplateId = '';
      return;
    }
    const cached = this._templateOptionsCache.get(this._project);
    if (!cached) return;
    const workerOptions = cached.options.filter((option) => option.flowType === this._flowType);
    const previousSelectionStillValid = workerOptions.some(
      (option) => option.fileName === this._selectedTaskTemplateFileName,
    );
    const next = deriveTemplateOptionsState(workerOptions, this._selectedTaskTemplateFileName);
    if (
      !cached.executionTemplates &&
      !previousSelectionStillValid &&
      modeForFlow(this._flowType) === 'interactive'
    ) {
      next.selectedFileName =
        interactiveTemplateOption(next.options)?.fileName ?? next.selectedFileName;
    }
    this._templateOptions = next.options;
    this._templateOptionsError = next.error;
    this._selectedTaskTemplateFileName = next.selectedFileName;
    this._executionTemplates = cached.executionTemplates ?? null;
    if (!cached.executionTemplates) {
      this._selectedExecutionTemplateId = '';
      this._domain = '';
      return;
    }
    if (this._domain && !cached.executionTemplates.availableDomains.includes(this._domain)) {
      this._domain = '';
    }
    const platform = this._selectedSlotPlatform();
    const view = deriveExecutionTemplatePickerView(
      cached.executionTemplates,
      this._selectedExecutionTemplateId,
      {
        domain: this._domain,
        flow: this._flowType,
        ...(platform ? { platform } : {}),
      },
    );
    if (!view.selectionValid || !this._selectedExecutionTemplateId) {
      this._selectedExecutionTemplateId = pickCompatibleExecutionTemplateId({
        options: view.rows.map((row) => row.option),
        defaults: cached.executionTemplates.defaults,
        flow: this._flowType,
        runMode: this._catalogMode,
        domain: this._domain,
        platform,
        preferredId: this._preferredExecutionTemplateId(),
      });
    }
    this._persistTemplatePreference();
  }

  private _prefetchMissingCatalogs(projects: readonly string[]): void {
    if (this.mockMode || this._flowType === 'review-pr' || this._flowType === 'qa') return;
    for (const project of projects) if (project) this._observeConfigurationCatalog(project);
  }

  private async _fetchTemplateOptions(): Promise<void> {
    if (!this._project || this.mockMode || this._flowType === 'review-pr') {
      this._applyVisibleCatalog();
      return;
    }
    this._observeConfigurationCatalog(this._project);
    this._applyVisibleCatalog();
    this._prefetchMissingCatalogs(this._availableProjects);
  }

  private async _previewExecutionTemplate(
    option: ExecutionTemplateCatalogOption,
    trigger?: HTMLElement,
  ): Promise<void> {
    if (!this._project || !this._flowType) return;
    const activeElement = trigger ?? this.shadowRoot?.activeElement;
    if (
      activeElement instanceof HTMLElement &&
      activeElement.classList.contains('template-preview')
    ) {
      this._executionTemplatePreviewTrigger = activeElement;
    }
    const generation = ++this._executionTemplatePreviewGeneration;
    this._executionTemplatePreviewOption = option;
    this._executionTemplatePreview = null;
    this._executionTemplatePreviewError = '';
    this._executionTemplatePreviewLoading = true;
    try {
      const result = await requestExecutionTemplatePreview(this._project, this._flowType, option);
      if (this._executionTemplatePreviewGeneration !== generation) return;
      this._executionTemplatePreview = result.template;
    } catch (error) {
      if (this._executionTemplatePreviewGeneration !== generation) return;
      this._executionTemplatePreviewError =
        error instanceof Error ? error.message : 'Template preview failed to load';
    } finally {
      if (this._executionTemplatePreviewGeneration === generation) {
        this._executionTemplatePreviewLoading = false;
      }
    }
  }

  private _closeExecutionTemplatePreview(restoreFocus = true): void {
    const trigger = restoreFocus ? this._executionTemplatePreviewTrigger : null;
    this._executionTemplatePreviewGeneration += 1;
    this._executionTemplatePreviewOption = null;
    this._executionTemplatePreview = null;
    this._executionTemplatePreviewLoading = false;
    this._executionTemplatePreviewError = '';
    this._executionTemplatePreviewTrigger = null;
    if (trigger) void this.updateComplete.then(() => trigger.focus());
  }

  private async _refreshExecutionTemplatePreview(): Promise<void> {
    const previous = this._executionTemplatePreviewOption;
    const trigger = this._executionTemplatePreviewTrigger;
    this._closeExecutionTemplatePreview(false);
    await this._fetchTemplateOptions();
    const refreshed = this._executionTemplates?.options.find(
      (option) => option.id === previous?.id && option.sourceId === previous.sourceId,
    );
    if (refreshed) {
      this._executionTemplatePreviewTrigger = trigger;
      await this._previewExecutionTemplate(refreshed, trigger ?? undefined);
      return;
    }
    this._executionTemplatePreviewOption = previous;
    this._executionTemplatePreviewTrigger = trigger;
    this._executionTemplatePreviewError =
      'This template is no longer available. Close the preview and choose another template.';
  }

  private _selectProject(project: string, autoProject = ''): void {
    this._closeExecutionTemplatePreview(false);
    const preservePin = Boolean(
      autoProject && project === this._project && this._slotOverrideExplicit,
    );
    this._project = project;
    this._sourceSelections = [];
    this._autoProject = autoProject;
    if (!preservePin) {
      this._slotOverride = '';
      this._slotOverrideExplicit = false;
    }
    this._restoreTemplatePreference();
    this._prepareProfile = '';
    this._syncSelectedAppForProject(project);
    this._syncFleet(getState());
    this._applyVisibleCandidates(this._slotOverride);
    void this._fetchTemplateOptions();
    void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
    this._checkActiveRunConflict();
    if (this._projectConfigs.length === 0) {
      void this._loadProjectConfigs();
    }
  }

  private _applyMockInitial(): void {
    if (!this.mockMode || !this.mockInitial) return;
    if (this.mockInitial.flowType) this._assignFlowType(this.mockInitial.flowType);
    if (this.mockInitial.ticketId !== undefined) this._ticketId = this.mockInitial.ticketId;
    if (this.mockInitial.normalizedTicket !== undefined)
      this._normalizedTicket = this.mockInitial.normalizedTicket;
    if (this.mockInitial.runner) this._runner = this.mockInitial.runner;
    if (this.mockInitial.model) this._model = this.mockInitial.model;
    if (this.mockInitial.project && this._project !== this.mockInitial.project) {
      this._project = this.mockInitial.project;
      this._restoreTemplatePreference();
      this._syncSelectedAppForProject(this._project);
      void this._fetchCandidates();
    }
  }

  private _setTicket(ticketId: string): void {
    if (ticketId !== this._ticketId && this._nudgeIntents.size) {
      this._nudgeIntents.clear();
      this._nudgeIntentVersion++;
    }
    this._ticketId = ticketId;
    this._normalizedTicket = '';
    this._error = '';
    this._activeRunConflict = null;
    this._scheduleMatchProject(this._ticketId);
  }

  private _resolveTargetBranch(prs: ReadonlyArray<PRStatus>): string | undefined {
    return resolveTargetBranch({
      prs,
      flowType: this._flowType,
      ticketId: this._ticketId,
      normalizedTicket: this._normalizedTicket,
      project: this._project,
    });
  }

  private _applyVisibleCandidates(previousOverride?: string): void {
    if (this._flowType === 'review-pr') {
      this._candidates = [];
      this._slotOverride = '';
      this._slotOverrideExplicit = false;
      return;
    }
    let visible = filterDispatchCandidatesForProject(this._allCandidates, this._project);
    if (
      this._transport === 'native' &&
      this._nativeAutomaticSlot &&
      this._nativeProfileSelection?.executionNodeId
    ) {
      const slots = nativeDispatchNodeSlots(
        this._nativeCatalog,
        this._nativeProfileSelection.executionNodeId,
        this._project,
      );
      visible = visible.filter((candidate) => slots.includes(candidate.slotId));
    }
    this._applyCandidateResult({ candidates: visible }, previousOverride ?? this._slotOverride);
  }

  private async _fetchCandidates(
    options: { silent?: boolean; force?: boolean } = {},
  ): Promise<void> {
    if (this._flowType === 'review-pr') {
      this._fetchGen++;
      this._candidates = [];
      this._slotOverride = '';
      this._slotOverrideExplicit = false;
      this._loadingCandidates = false;
      this._candidateRefreshFailed = false;
      return;
    }
    const st = getState();
    const machines = [...st.globalFilters.machines].sort();
    this._lastFetchMachines = machines.join(',');
    // For PR-bound flows, hand the server the PR's head branch so the slot
    // already sitting on that branch wins auto-select instead of losing to
    // the +50 stale penalty. PR metadata is already in state from pr.list —
    // no extra gh round trip.
    const targetBranch = this._resolveTargetBranch(st.prs);
    this._lastFetchTargetBranch = targetBranch;
    this._lastFetchNodeModel = this._nodeCatalogModelKey();
    const gen = ++this._fetchGen;
    const hasCache = this._allCandidates.length > 0;
    const silent = options.silent === true && hasCache && options.force !== true;
    if (!silent) {
      this._loadingCandidates = true;
      this._candidateRefreshFailed = false;
    }
    const prevOverride = this._slotOverride;
    let held = hasCache;
    const applyResult = (res: DispatchCandidatesResult, cached = false) => {
      if (gen !== this._fetchGen) return;
      // Automatic cached picks are provisional; only the operator's pin outranks live scoring.
      const keep = cached || this._slotOverrideExplicit ? this._slotOverride || prevOverride : '';
      held = true;
      this._allCandidates = res.candidates;
      this._candidateRefreshFailed = false;
      // Keep a selection the operator made while the background read was in flight.
      this._applyVisibleCandidates(keep);
    };
    try {
      const res = await requestDispatchWizardCandidates(
        {
          flowType: this._flowType || undefined,
          machines,
          targetBranch,
          ticketOrPr: this._ticketId || undefined,
          app: this._app || undefined,
          prepareProfile: this._prepareProfile.trim() || undefined,
          skipPrepare: this._skipPrepare,
          runner: this._runner || undefined,
          model: this._model || undefined,
          comparison:
            this._comparisonLane && this._comparisonFamilyId
              ? {
                  familyId: this._comparisonFamilyId,
                  variant: this._resolveVariantForDispatch(),
                }
              : undefined,
          forceRefresh: options.force === true,
          mockMode: this.mockMode,
          mockCandidates: this.mockCandidates,
        },
        (snapshot) => applyResult(snapshot, true),
      );
      if (gen !== this._fetchGen) return; // superseded by newer filter/project change
      applyResult(res);
      if (this._slotOverride === prevOverride)
        void this._fetchProfileFitSuggestion(this._project, gen);
    } catch (err) {
      if (gen !== this._fetchGen) return;
      console.warn('[dispatch-wizard] dispatch.candidates failed:', err);
      this._candidateRefreshFailed = true;
      if (!silent && !held) {
        this._allCandidates = [];
        this._candidates = [];
        if (!this._slotOverrideExplicit) this._slotOverride = '';
      }
    } finally {
      if (gen === this._fetchGen) this._loadingCandidates = false;
    }
  }

  private _refreshDispatchSnapshot(): void {
    if (!this.mockMode) void this._loadNativeWorkers(true);
    this._templateOptionsCache.clear();
    void this._fetchTemplateOptions();
    void this._fetchCandidates({ force: true });
  }

  private async _fetchProfileFitSuggestion(project: string, gen: number): Promise<void> {
    const requestGen = ++this._profileFitRequestGen;
    const selectionKey = `${this._slotOverride}|${this._slotOverrideExplicit}|${this._transport}|${this._nativeProfileSelection?.executionNodeId ?? ''}`;
    if (selectionKey !== this._profileFitSelectionKey) this._profileFitSuggestion = null;
    this._profileFitSelectionKey = selectionKey;
    if (
      this._flowType === 'review-pr' ||
      this._flowType === 'qa' ||
      project !== 'farmslot-farm' ||
      !this._flowType ||
      !this._ticketId.trim() ||
      this._prepareProfile.trim() ||
      (this._transport === 'native' && this._nativeAutomaticSlot && !this._slotOverride) ||
      this.mockMode
    ) {
      this._profileFitSuggestion = null;
      return;
    }
    try {
      const suggestion = await requestDispatchProfileFit({
        project,
        flowType: this._flowType,
        ticketOrPr: this._ticketId.trim(),
        slotId: this._slotOverride || undefined,
        mode: this._catalogMode,
        domain: this._domain || undefined,
        executionTemplateId: this._selectedExecutionTemplateId || undefined,
        app: this._app || undefined,
        freshReuse:
          this._candidates.find((candidate) => candidate.slotId === this._slotOverride)
            ?.replaceableWarm === true || undefined,
        skipPrepare: this._skipPrepare,
      });
      if (gen !== this._fetchGen || requestGen !== this._profileFitRequestGen) return;
      this._profileFitSuggestion = suggestion;
    } catch (err) {
      if (gen !== this._fetchGen || requestGen !== this._profileFitRequestGen) return;
      console.warn('[dispatch-wizard] dispatch.preview profile fit failed:', err);
      this._profileFitSuggestion = null;
    }
  }

  private _applyCandidateResult(res: DispatchCandidatesResult, prevOverride: string): void {
    const next = deriveCandidateResultState({
      candidates: res.candidates,
      previousOverride: prevOverride,
      explicitOverride: this._slotOverrideExplicit,
      nudgeIntents: this._nudgeIntents,
      flowType: this._flowType,
      normalizedTicket: this._normalizedTicket,
      ticketId: this._ticketId,
      comparisonLane: this._comparisonLane,
      comparisonFamilyId: this._comparisonFamilyId,
      lastFetchScoringKey: this._lastFetchScoringKey,
    });
    this._candidates = next.candidates;
    this._nudgeIntents = next.nudgeIntents;
    if (next.nudgeIntentsChanged) this._nudgeIntentVersion++;
    this._lastFetchScoringKey = next.scoringKey;
    this._slotOverride =
      this._transport === 'native' && this._nativeAutomaticSlot ? '' : next.slotOverride;
    // Fresh candidates carry fresh pressure evidence. A half-completed
    // override confirmation must not survive onto a decision it never saw.
    this._resetPressureOverrideDraft();
    if (next.slotOverride !== prevOverride) this._applyVisibleCatalog();
  }

  // Debounced server-side project resolution
  private _scheduleMatchProject(ticket: string): void {
    const generation = ++this._matchGeneration;
    if (this._matchTimer) clearTimeout(this._matchTimer);
    if (!ticket.trim()) {
      this._autoProject = '';
      this._issueType = '';
      this._matchingProject = false;
      return;
    }
    // Jira key or URL: match immediately
    // PR number: debounce 400ms (needs GitHub API call)
    const isJira = jiraTicketKey(ticket);
    const delay = isJira ? 0 : 400;
    this._matchingProject = true;
    this._matchTimer = setTimeout(() => this._doMatchProject(ticket, generation), delay);
  }

  private async _doMatchProject(ticket: string, generation: number): Promise<void> {
    let held = false;
    const applyResult = (res: DispatchProjectMatchResult) => {
      if (generation !== this._matchGeneration || ticket !== this._ticketId) return;
      held = true;
      this._matchingProject = false;
      // Don't overwrite the user's input — server normalizes at dispatch time.
      // Store normalized form only for internal matching (active-run conflict check).
      if (res.normalizedTicket) {
        this._normalizedTicket = res.normalizedTicket;
      }
      // Auto-detect flow type from issue type
      if (res.issueType) {
        this._issueType = res.issueType;
        const flowState = deriveIssueTypeFlowState(
          res.issueType,
          this._flowType,
          this._autoFlowType,
        );
        if (flowState) {
          this._assignFlowType(flowState.flowType);
          this._autoFlowType = flowState.autoFlowType;
        }
      }
      if (res.project) {
        if (res.project !== this._autoProject) this._selectProject(res.project, res.project);
      } else {
        this._autoProject = '';
      }
    };
    try {
      applyResult(await requestDispatchProjectMatch(ticket, this._flowType, applyResult));
    } catch (err) {
      if (generation !== this._matchGeneration || ticket !== this._ticketId) return;
      // Ticket matching is an advisory wizard convenience. Dispatch itself still validates
      // normalized refs server-side, so the safe recovery is to keep manual project selection.
      console.warn('[dispatch-wizard] project match failed', err);
      if (!held) this._autoProject = '';
    } finally {
      if (generation === this._matchGeneration) {
        this._matchingProject = false;
        this._checkActiveRunConflict();
      }
    }
  }

  private _enterComparisonFlow(): void {
    this._comparisonFlow = true;
    this._error = '';
    this._checkActiveRunConflict();
    if (!this._comparisonParentRunId) {
      void this._openComparisonPicker();
    }
  }

  private async _openComparisonPicker(): Promise<void> {
    this._comparePickerSearch = '';
    this._comparePickerOpen = true;
    this._observeRunReads();
  }

  private _onComparePickerKeydown = (event: KeyboardEvent): void => {
    if (!this._comparePickerOpen || event.key !== 'Escape') return;
    event.preventDefault();
    this._comparePickerOpen = false;
  };

  private _exitComparisonMode(): void {
    this._transportComparisonPin = undefined;
    this._transportSessionOverride = undefined;
    this._transportChosen = Boolean(this._transportUrlPin);
    const next = exitedComparisonModeState();
    this._comparisonLane = next.comparisonLane;
    this._comparisonFamilyId = next.comparisonFamilyId;
    this._comparisonParentRunId = next.comparisonParentRunId;
    this._comparisonBaselineLabel = '';
    this._comparisonVariant = next.comparisonVariant;
    this._variantCollision = next.variantCollision;
    this._variantInput = next.variantInput;
    this._comparisonFlow = false;
    this._comparePickerOpen = false;
    this._comparisonParentEngineHydrated = false;
    this._comparisonHashPinnedEngine = false;
    this._syncPreferredTransport();
    this._checkActiveRunConflict();
  }

  private _applyComparisonBaseline(expected: RunListRow): void {
    let run = expected;
    if (!this.mockMode) {
      try {
        if (!this._comparisonReady)
          throw new Error('Wait for current dispatch options before selecting a baseline.');
        const latest = this.comparisonQuery
          .requireReady()
          .runs.find(({ id }) => id === expected.id);
        if (
          !latest ||
          latest.familyId !== expected.familyId ||
          latest.project !== expected.project ||
          latest.ticketOrPr !== expected.ticketOrPr
        )
          throw new Error(
            'The comparison baseline changed. Review its current row before selecting it.',
          );
        run = latest;
      } catch (error) {
        this._error = error instanceof Error ? error.message : String(error);
        return;
      }
    }
    this._transportComparisonPin = run.transport ?? 'tmux';
    this._transportSessionOverride = undefined;
    this._transportChosen = true;
    this._comparisonBaselineLabel = run.ticketOrPr || `run ${run.id.slice(0, 8)}`;
    this._comparisonFlow = true;
    this._syncPreferredTransport();
    const next = forkComparisonStateFromRun(
      run,
      { runner: this._runner, model: this._model },
      COMPARISON_LANE_RUNNERS,
    );
    this._comparisonLane = next.comparisonLane;
    this._comparisonFamilyId = next.comparisonFamilyId;
    this._comparisonParentRunId = next.comparisonParentRunId;
    this._comparisonVariant = next.comparisonVariant;
    this._runner = next.runner;
    this._model = next.model;
    this._ticketId = run.ticketOrPr;
    this._normalizedTicket = '';
    this._assignFlowType(
      run.flowType === 'review-pr' && run.reviewValidationDepth === 'full-live'
        ? 'qa'
        : run.flowType,
    );
    this._autoFlowType = false;
    this._autoProject = '';
    if (run.project) {
      this._selectProject(run.project);
    }
    if (run.flowType === 'qa' && run.qa) {
      this._qaProfileId = run.qa.profile.id;
      this._qaInputsText = JSON.stringify(run.qa.inputs, null, 2);
    }
    this._comparePickerOpen = false;
    this._comparisonParentEngineHydrated = true;
    this._recomputeVariantCollision();
    this._checkActiveRunConflict();
    void this._fetchTemplateOptions();
  }

  private _recomputeVariantCollision(): void {
    const next = deriveComparisonVariantState({
      comparisonLane: this._comparisonLane,
      comparisonFamilyId: this._comparisonFamilyId,
      runs: getState().runs ?? [],
      runner: this._runner,
      model: this._model,
      variantInput: this._variantInput,
    });
    this._variantCollision = next.variantCollision;
    this._variantInput = next.variantInput;
  }

  private _variantInputBlocked(): boolean {
    return comparisonVariantInputBlocked({
      comparisonLane: this._comparisonLane,
      comparisonFamilyId: this._comparisonFamilyId,
      runs: getState().runs ?? [],
      variantInput: this._variantInput,
      variantCollision: this._variantCollision,
    });
  }

  private _resolveVariantForDispatch(): string {
    return resolveComparisonVariant(this._variantInput, this._runner, this._model);
  }

  private async _cancelConflictingRun(): Promise<void> {
    if (!this._activeRunConflict || this._runActionRequest || !this._runInputsReady()) return;
    const request = Symbol('cancel-conflict');
    const expected = this._activeRunConflict.id;
    const current = this._captureRunAction();
    this._runActionRequest = request;
    try {
      await this._requireCurrentRunInputs();
      if (!current() || this._runActionRequest !== request) return;
      this._checkActiveRunConflict();
      if (this._activeRunConflict?.id !== expected)
        throw new Error(
          'The conflicting run changed. Review the current run before cancelling it.',
        );
      const result = await gateway.request<RunCancelResult>(Methods.RUN_CANCEL, {
        runId: expected,
      });
      if (!current()) return;
      const failed = failedRunCancelEffects(result.effects);
      if (failed.length)
        this._error = `Run cancelled, but teardown was incomplete (${failed.map((effect) => effect.name).join(', ')})`;
    } catch (error) {
      if (current()) this._error = error instanceof Error ? error.message : 'Cancel failed';
    } finally {
      if (this._runActionRequest === request) this._runActionRequest = undefined;
    }
  }

  private _checkActiveRunConflict(): void {
    // Comparison siblings intentionally run alongside the baseline (often blocked).
    if (this._comparisonFlow) {
      this._activeRunConflict = null;
      return;
    }
    this._activeRunConflict = findActiveRunConflict(getState().runs ?? [], {
      ticket: this._ticketId,
      normalizedTicket: this._normalizedTicket,
      project: this._project,
      flowType: this._flowType,
    });
  }

  private _parseHashParams() {
    let prefill;
    try {
      prefill = parseDispatchWizardHash(
        location.hash,
        this._executionPicker.catalog.runners.map((runner) => runner.id),
      );
    } catch (error) {
      this._configurationError = error instanceof Error ? error.message : String(error);
      this._error = this._configurationError;
      return;
    }
    if (!prefill) return;
    if (prefill.transport) {
      this._transportUrlPin = prefill.transport;
      this._transport = prefill.transport;
      this._transportSource = 'pinned';
      this._transportChosen = true;
    }
    if (prefill.flowType) {
      this._assignFlowType(prefill.flowType);
      if (prefill.ticketId) this._ticketId = prefill.ticketId;
    }
    if (prefill.reviewMachine) this._reviewMachine = prefill.reviewMachine;
    if (prefill.qaProfileId) this._qaProfileId = prefill.qaProfileId;
    if (prefill.qaInputs !== undefined) this._qaInputsText = prefill.qaInputs;
    this._configurationError = prefill.configurationError ?? '';
    this._reviewPicker.setContext({
      ...this._reviewPicker.context,
      reviewContext: prefill.reviewSequenceContext,
    });
    this._reviewPicker.setSequence(prefill.reviewSequence);
    if (prefill.startRefRedirectHash) {
      this._error =
        'Direct startRef dispatch moved to #evals so replay creates Reference/Candidate packages instead of a plain run.';
      navigateHash(prefill.startRefRedirectHash, 'replace');
    }
    if (prefill.comparison) {
      this._comparisonFlow = Boolean(prefill.comparison.parentRunId);
      this._comparisonLane = true;
      this._comparisonFamilyId = prefill.comparison.familyId;
      this._comparisonVariant = prefill.comparison.variant;
      this._comparisonParentRunId = prefill.comparison.parentRunId;
      const runner = prefill.comparison.runner;
      const model = prefill.comparison.model;
      this._comparisonHashPinnedEngine = Boolean(runner && COMPARISON_LANE_RUNNERS.has(runner));
      if (runner && COMPARISON_LANE_RUNNERS.has(runner)) {
        this._runner = runner;
        this._model =
          model || (defaultModelForRunner(runner, visibleReviewDispatchCatalog()) ?? '');
      }
      if (this._comparisonHashPinnedEngine) {
        this._comparisonParentEngineHydrated = true;
      }
      this._recomputeVariantCollision();
      this._checkActiveRunConflict();
      this._tryHydrateComparisonParentEngine(getState().runs ?? []);
    }
    if (prefill.comparisonIntent) {
      this._comparisonFlow = true;
      this._checkActiveRunConflict();
      void this._openComparisonPicker();
    }
    if (prefill.project) {
      this._project = prefill.project;
      this._restoreTemplatePreference();
      if (prefill.slot) {
        this._slotOverride = prefill.slot;
        this._slotOverrideExplicit = true;
      }
      void this._fetchCandidates();
      void this._fetchTemplateOptions();
      this._syncSelectedAppForProject(prefill.project);
    }
  }

  private _syncPublicationReviewsToHash(): void {
    const nextHash = syncReviewSequenceHash(
      location.hash,
      this._reviewPicker.toSequence(),
      this._reviewPicker.toReviewContext(),
    );
    if (nextHash && location.hash !== nextHash) navigateHash(nextHash, 'replace');
  }

  /** Backend pressure decision for the currently selected candidate row. */
  private _selectedPressureDecision() {
    return selectedCandidate(this._candidates, this._slotOverride)?.pressureAdmission ?? null;
  }

  private _pressureOverrideReady(): boolean {
    return this._pressureOverrideConfirmed && this._pressureOverrideReason.trim().length > 0;
  }

  /** Any change of slot or evidence invalidates a half-completed override. */
  private _resetPressureOverrideDraft(): void {
    this._pressureOverrideConfirmed = false;
    this._pressureOverrideReason = '';
  }

  private _beginPressureOverride(slotId: string, intent?: 'nudge' | 'fresh'): void {
    this._closeExecutionTemplatePreview(false);
    this._slotOverride = slotId;
    this._slotOverrideExplicit = true;
    this._resetPressureOverrideDraft();
    // A rejected busy nudge candidate keeps its explicit reuse intent through
    // the override flow. The created run carries nudgeReuse/freshReuse, never
    // an invalid busy-slot plain dispatch.
    if (intent) {
      this._nudgeIntents.set(slotId, intent);
      this._nudgeIntentVersion++;
    }
    this._applyVisibleCatalog();
  }

  private _setNudgeIntent(slotId: string, intent: 'nudge' | 'fresh'): void {
    // Defensive: the click handler closes over the candidate list at render time, but
    // `_fetchCandidates` can replace the array (machine filter flip, WS reconnect) before
    // the click fires. A non-null assertion would crash with "Cannot read properties of
    // undefined" — guard with a lookup + nullish check that mirrors `_selectedCandidate`.
    const candidate = this._candidates.find((c) => c.slotId === slotId);
    if (!candidate || !candidateDispatchable(candidate)) return;
    this._nudgeIntents.set(slotId, intent);
    this._nudgeIntentVersion++;
    // Selecting an action implies selecting the row — the operator's click on Nudge/Fresh is
    // also their pick of the slot. Without this, the intent flips on a row that's not the
    // active one and the next Dispatch click ignores it.
    this._slotOverride = slotId;
    this._slotOverrideExplicit = true;
    this._applyVisibleCatalog();
  }

  private _blockingState() {
    const state = getState();
    const base = deriveDispatchWizardBlockingState({
      flowType: this._flowType,
      ticketId: this._ticketId,
      project: this._project,
      matchingProject: this._matchingProject,
      slotOverride: this._slotOverride,
      candidates: this._candidates,
      machineFilters: state.globalFilters.machines,
      fleetSlots: state.fleet?.slots ?? [],
      dispatching: this._dispatching,
      connectionStale: this._connectionStale,
      hydrating: this._hydrating,
      bootstrapFailed: this._bootstrapFailed,
      loadingCandidates: this._loadingCandidates,
      candidateRefreshFailed: this._candidateRefreshFailed,
      activeRunConflict: !!this._activeRunConflict && !this._comparisonFlow,
      variantInputBlocked: this._variantInputBlocked(),
      comparisonFlow: this._comparisonFlow,
      comparisonParentRunId: this._comparisonParentRunId,
      pressureOverrideReady: this._pressureOverrideReady(),
    });
    const workflowReason =
      (!this._runInputsReady() ? 'Wait for current run data before dispatching.' : '') ||
      this._sourceSelectionRefusal ||
      this._workflowSelectionError();
    if (this._flowType === 'review-pr') {
      return {
        ...base,
        allowedSlots: undefined,
        dispatchBlockedReason: workflowReason ?? base.dispatchBlockedReason,
        queueBlockedReason: workflowReason ?? base.queueBlockedReason,
        dispatchBlocked: base.dispatchBlocked || !!workflowReason,
        queueBlocked: base.queueBlocked || !!workflowReason,
      };
    }
    const catalogView =
      this._executionTemplates && this._flowType
        ? deriveExecutionTemplatePickerView(
            this._executionTemplates,
            this._selectedExecutionTemplateId,
            {
              domain: this._domain,
              flow: this._flowType,
              ...(this._selectedSlotPlatform() ? { platform: this._selectedSlotPlatform() } : {}),
            },
          )
        : null;
    const templateReason =
      workflowReason ??
      (this._templateOptionsError
        ? 'Execution-template options are unavailable.'
        : this._templateOptionsLoading
          ? 'Loading execution-template options.'
          : catalogView && !this._selectedExecutionTemplateId
            ? catalogView.rows.length === 0
              ? 'No compatible execution template is available.'
              : 'Select one exact execution template.'
            : null);
    const profileContext = {
      runner: this._runner,
      slotId: this._slotOverride,
      project: this._project,
      refreshVersion: this._nativeProfileRefreshVersion,
    };
    const profileReason =
      this._transport === 'native'
        ? nativeDispatchProfileReason({
            ...profileContext,
            selection: this._nativeProfileSelection,
            catalog: this._nativeCatalog,
            catalogReady:
              this._nativeCatalogReady && (this.mockMode || this._nativeWorkersCurrent()),
          })
        : null;
    const node =
      this._transport === 'native' ? this._nativeProfileSelection?.executionNodeId : undefined;
    const allowedSlots = node
      ? nativeDispatchNodeSlots(this._nativeCatalog, node, this._project).filter(
          (slot) => !base.allowedSlots || base.allowedSlots.includes(slot),
        )
      : base.allowedSlots;
    const nodeReason =
      node && !allowedSlots?.length
        ? 'No eligible slots match the selected node and machine filters.'
        : null;
    const transportReason =
      profileReason ??
      nodeReason ??
      (this._transport === 'tmux' && this._runnerIsNativeOnly()
        ? 'The selected runner requires Farmslot Chat transport.'
        : null) ??
      (this._transport === 'native' && !this._nativeWorkerRunners.includes(this._runner)
        ? 'The selected runner does not support Chat worker dispatch.'
        : null);
    const queueTemplateReason =
      transportReason ??
      (this._transport === 'native' && !this._nativeQueueRunners.includes(this._runner)
        ? 'Chat worker queueing is unavailable on this gateway.'
        : null) ??
      templateReason ??
      (selectedNudgeIntent({
        candidates: this._candidates,
        slotOverride: this._slotOverride,
        intents: this._nudgeIntents,
      })
        ? 'The selected worker action must dispatch now; it cannot be queued against changing slot state.'
        : null) ??
      (this._executionTemplates && !this._slotOverride
        ? 'Select a slot before queuing a configured execution template.'
        : null);
    return {
      ...base,
      allowedSlots,
      dispatchBlockedReason: transportReason ?? templateReason ?? base.dispatchBlockedReason,
      dispatchBlocked: base.dispatchBlocked || templateReason !== null || transportReason !== null,
      queueBlockedReason: queueTemplateReason ?? base.queueBlockedReason,
      queueBlocked: base.queueBlocked || queueTemplateReason !== null,
    };
  }

  private _dispatchPayloadDraft() {
    if (this._transport === 'native' && !this.mockMode) {
      if (!this._nativeCatalogReady || !this._nativeWorkersCurrent()) return null;
      if (this.nativeCatalogQuery.requireReady() !== this._nativeCatalog)
        throw new Error(
          'Chat worker choices changed. Review the selected profile before dispatching.',
        );
    }
    if (
      this._configurationError ||
      !this._executionPicker.canInvoke('dispatch') ||
      !this._reviewPicker.canInvoke('dispatch')
    )
      return null;
    const mode =
      this._flowType === 'review-pr' || this._flowType === 'qa'
        ? 'autonomous'
        : this._executionTemplates
          ? this._catalogMode
          : selectedTemplateMode(
              this._flowType,
              this._templateOptions,
              this._selectedTaskTemplateFileName,
            );
    const taskTemplate = this._executionTemplates
      ? undefined
      : selectedTaskTemplate(this._templateOptions, this._selectedTaskTemplateFileName);
    // Forward the backend-rendered decision identity: a confirmed override for
    // a rejected machine, or the admitted decision's preview identity so
    // execution can reject stale evidence. Values come from the gateway
    // decision verbatim. The wizard computes nothing.
    const selectedPressure = this._selectedPressureDecision();
    const pressureOverride =
      selectedPressure?.outcome === 'rejected' &&
      selectedPressure.overridable &&
      selectedPressure.evidence.generation &&
      this._pressureOverrideReady()
        ? {
            machine: selectedPressure.machine,
            pressureGeneration: selectedPressure.evidence.generation,
            reason: this._pressureOverrideReason.trim(),
          }
        : undefined;
    const pressureAdmissionRef =
      !pressureOverride &&
      selectedPressure?.outcome === 'admitted' &&
      selectedPressure.evidence.generation
        ? {
            machine: selectedPressure.machine,
            pressureGeneration: selectedPressure.evidence.generation,
          }
        : undefined;
    return buildDispatchWizardPayloadDraft({
      sourceSelections: this._sourceSelections,
      transport: this._transport,
      nativeProfile:
        this._transport === 'native' ? this._nativeProfileSelection?.profile : undefined,
      pressureOverride,
      pressureAdmissionRef,
      flowType: this._flowType,
      project: this._project,
      ticketId: this._ticketId,
      reviewMachine: this._flowType === 'review-pr' ? this._workspaceMachine() : undefined,
      reviewAutoFinish: this._reviewAutoFinish,
      ...(this._reviewAutoFinish ? { publishReview: true } : {}),
      ...(this._flowType === 'qa' ? this._qaFields() : {}),
      slotOverride: this._slotOverride,
      allowedSlots: this._blockingState().allowedSlots,
      branch: this._resolveTargetBranch(getState().prs),
      ...dispatchWizardExecutionOptions(this._flowType, this._executionPicker),
      app: this._dispatchApp(),
      taskTemplate,
      domain: this._domain || undefined,
      executionTemplateId: this._selectedExecutionTemplateId || undefined,
      skipPrepare: this._skipPrepare,
      prepareProfile: this._prepareProfile,
      nudgeIntent: selectedNudgeIntent({
        candidates: this._candidates,
        slotOverride: this._slotOverride,
        intents: this._nudgeIntents,
      }),
      mode,
      devInteractiveProfile: this._devInteractiveProfile,

      ...(publicationReviewsEnabled(this._flowType, mode)
        ? this._reviewPicker.toDispatchOptions()
        : {}),
      comparison: buildComparisonRunParams({
        comparisonLane: this._comparisonLane,
        comparisonFamilyId: this._comparisonFamilyId,
        comparisonParentRunId: this._comparisonParentRunId,
        variant: this._resolveVariantForDispatch(),
      }),
    });
  }

  private async _dispatch() {
    if (this._runActionRequest || this._blockingState().dispatchBlocked) return;
    const request = Symbol('dispatch');
    this._runActionRequest = request;
    const current = this._captureRunAction();
    this._dispatching = true;
    this._error = '';

    try {
      // The form stays editable during the reread; dispatch what it held at the click.
      const payloadDraft = this._dispatchPayloadDraft();
      if (!payloadDraft) return;
      await this._requireCurrentRunInputs();
      if (!current() || this._runActionRequest !== request) return;
      // The reread can show a run that now holds this ticket; its notice replaces the dispatch.
      this._checkActiveRunConflict();
      if (this._activeRunConflict) return;
      const runId = await dispatchRunCreateFromDraft(payloadDraft);
      if (current()) navigateHash(`run/${runId}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Dispatch failed';
      if (current()) this._error = msg;
    } finally {
      if (this._runActionRequest === request) {
        this._runActionRequest = undefined;
        this._dispatching = false;
      }
    }
  }

  private async _addToQueue() {
    if (this._runActionRequest || this._blockingState().queueBlocked) return;
    const request = Symbol('queue-dispatch');
    this._runActionRequest = request;
    const current = this._captureRunAction();
    this._dispatching = true;
    try {
      // The form stays editable during the reread; queue what it held at the click.
      const payloadDraft = this._dispatchPayloadDraft();
      if (!payloadDraft) return;
      await this._requireCurrentRunInputs();
      if (!current() || this._runActionRequest !== request) return;
      await addDispatchQueueItemFromDraft(payloadDraft);
      if (!current()) return;
      this._ticketId = '';
      this._normalizedTicket = '';
      this._error = '';
    } catch (error) {
      if (current()) this._error = error instanceof Error ? error.message : 'Queue add failed';
    } finally {
      if (this._runActionRequest === request) {
        this._runActionRequest = undefined;
        this._dispatching = false;
      }
    }
  }

  private _selectFlowType(flowType: FlowType): void {
    this._configurationError = '';
    if (!this._comparisonFlow && !this._comparisonLane) this._transportSessionOverride = undefined;
    this._assignFlowType(flowType);
    this._autoFlowType = false;
    this._applyVisibleCatalog();
    void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
  }

  private _assignFlowType(flowType: FlowType): void {
    if (this._flowType !== flowType) this._closeExecutionTemplatePreview(false);
    this._flowType = flowType;
    this._catalogMode = modeForFlow(flowType);
    this._restoreTemplatePreference();
    this._syncWorkflowSelection();
    this._checkActiveRunConflict();
  }

  private _syncWorkflowSelection(): void {
    const freshAllowed = this._flowType === 'review-pr';
    if (this._executionPicker.context.allowFreshChain !== freshAllowed) {
      const context = this._executionPicker.toReviewContext();
      this._executionPicker.setContext({
        ...this._executionPicker.context,
        allowFreshChain: freshAllowed,
        reviewContext: context?.freshChain && !freshAllowed ? undefined : context,
      });
    }
    const pr =
      parseGitHubRef(this._normalizedTicket || this._ticketId) ??
      parseGitHubPullUrl(this._ticketId);
    const reviewLineages = pr
      ? reviewLineagesForPR(getState().runs, {
          host: 'github.com',
          repo: pr.repo,
          number: pr.number,
        })
      : [];
    for (const picker of [this._executionPicker, this._reviewPicker]) {
      if (JSON.stringify(picker.context.reviewLineages ?? []) !== JSON.stringify(reviewLineages))
        picker.setContext({
          ...picker.context,
          reviewLineages,
          reviewContext: picker.toReviewContext(),
        });
    }
    const project = this._projectConfigs.find((entry) => entry.name === this._project);
    this._reviewPicker.setContext({
      ...this._reviewPicker.context,
      defaults: resolveReviewDispatchDefaults(project, 'review-pr'),
    });
    if (this._flowType !== 'review-pr' && this._flowType !== 'qa') {
      if (this._workflowSelectionKey) {
        this._workflowSelectionKey = '';
        this._syncPreferredTransport();
      }
      return;
    }
    if (!project) return;
    const key = `${this._project}|${this._flowType}`;
    if (key === this._workflowSelectionKey) return;
    const changedContext = !!this._workflowSelectionKey;
    this._workflowSelectionKey = key;
    this._catalogMode = 'autonomous';
    if (changedContext) {
      this._qaProfileId = '';
      this._qaInputsText = '';
      this._reviewMachine = '';
      this._domain = '';
    }
    this._nativeProfileSelection = null;
    this._nativeProfileRefreshVersion++;
    const execution = project.workflowDefaults?.[this._flowType]?.execution;
    const model = execution?.models[0];
    this._reviewAutoFinish =
      project.workflowDefaults?.[this._flowType]?.review?.autoFinish === true;
    if (model && !this._comparisonLane) {
      this._executionPicker.setContext({
        ...this._executionPicker.context,
        reviewContext: project.workflowDefaults?.[this._flowType]?.review?.reviewContext,
      });
      this._executionPicker.setSequence(
        reviewSequenceForExecution(
          [model],
          project.workflowDefaults?.[this._flowType]?.review?.mode,
        ),
      );
    }
    this._syncPreferredTransport();
    if (changedContext || this._flowType === 'review-pr') {
      this._slotOverride = '';
      this._slotOverrideExplicit = false;
    }
    this._skipPrepare = false;
    this._prepareProfile = '';
  }

  private _qaFields() {
    const project = this._projectConfigs.find((entry) => entry.name === this._project);
    return qaDispatchFields(
      project?.qa,
      this._qaProfileId,
      this._qaInputsText,
      project?.workflowDefaults,
    );
  }

  private _recipeCompatibilityControl() {
    if (!this._flowType || this._flowType === 'review-pr' || !this._project) return nothing;
    try {
      const draft = this._dispatchPayloadDraft();
      return html`<recipe-compatibility-panel
        .request=${draft ? buildDispatchPreviewParams(draft) : null}
        .disabled=${this.mockMode ||
        this._dispatching ||
        this._connectionStale ||
        !this._ticketId.trim()}
      ></recipe-compatibility-panel>`;
    } catch (error) {
      return html`<recipe-compatibility-panel
        .unavailable=${error instanceof Error ? error.message : String(error)}
      ></recipe-compatibility-panel>`;
    }
  }

  private _workspaceMachine(): string {
    return resolveReviewWorkspaceMachine({
      reviewMachine: this._reviewMachine,
      project: this._project,
      projectConfigs: this._projectConfigs,
      machineFilters: getState().globalFilters.machines,
      reviewMachines: this._reviewMachines(),
    });
  }

  private _reviewMachines(): string[] {
    return availableReviewMachines({
      pools: this.mockMode ? this.mockPools : this._reviewPools,
      project: this._project,
      machineFilters: getState().globalFilters.machines,
    });
  }

  private _workflowSelectionError(): string | null {
    return resolveWorkflowSelectionError({
      flowType: this._flowType,
      configurationError: this._configurationError,
      machineFilters: getState().globalFilters.machines,
      workspaceMachine: this._workspaceMachine(),
      validateQa: () => {
        this._qaFields();
      },
    });
  }

  private _renderWorkflowControls() {
    const projectConfig = this._projectConfigs.find((entry) => entry.name === this._project);
    const availableDomains =
      this._templateOptionsCache.get(this._project)?.executionTemplates?.availableDomains ?? [];
    return renderDispatchWorkflowControls({
      flowType: this._flowType,
      project: this._project,
      projectConfig,
      reviewMachine: this._reviewMachine,
      workspaceMachine: this._workspaceMachine(),
      reviewMachines: this._reviewMachines(),
      reviewAutoFinish: this._reviewAutoFinish,
      reviewPoolsError: this._reviewPoolsError,
      workflowSelectionError: this._workflowSelectionError(),
      qaProfileId: this._qaProfileId,
      qaInputsText: this._qaInputsText,
      domain: this._domain,
      availableDomains,
      setReviewMachine: (machine) => {
        this._reviewMachine = machine;
        this._configurationError = '';
      },
      setReviewAutoFinish: (autoFinish) => {
        this._reviewAutoFinish = autoFinish;
      },
      setDomain: (domain) => {
        this._domain = domain;
      },
      setQaProfileId: (profileId) => {
        this._qaProfileId = profileId;
      },
      setQaInputsText: (text) => {
        this._qaInputsText = text;
      },
    });
  }

  private _preferredExecutionTemplateId(): string {
    if (!this._project || !this._flowType) return '';
    return selectedExecutionTemplatePreference(
      loadDispatchTemplatePreference(this._project, this._flowType),
      this._domain,
      this._catalogMode,
    );
  }

  private _restoreTemplatePreference(): void {
    const restored = restoreDispatchTemplatePreference(
      this._project,
      this._flowType,
      this._catalogMode,
    );
    this._domain = restored.domain;
    this._catalogMode = restored.mode;
    this._selectedExecutionTemplateId = restored.executionTemplateId;
  }

  private _persistTemplatePreference(): void {
    if (!this._project || !this._flowType || !this._executionTemplates) return;
    persistDispatchTemplatePreference({
      project: this._project,
      flowType: this._flowType,
      domain: this._domain,
      mode: this._catalogMode,
      executionTemplateId: this._selectedExecutionTemplateId,
    });
  }

  private _preferenceScope(): string | undefined {
    return resolveDispatchPreferenceScope(getResourceNativeOwnerId(), getResourceWorkspaceKey());
  }

  private _workflowDefaultTransport(): 'tmux' | 'native' | undefined {
    if (this._flowType !== 'review-pr' && this._flowType !== 'qa') return undefined;
    const project = this._projectConfigs.find((entry) => entry.name === this._project);
    return project?.workflowDefaults?.[this._flowType]?.execution?.transport;
  }

  private _syncPreferredTransport(): void {
    const preferred = readPreferredDispatchTransport(this._preferenceScope());
    const resolved = resolveEffectiveDispatchTransport({
      sessionOverride: this._transportSessionOverride,
      pinnedTransport: this._transportComparisonPin ?? this._transportUrlPin,
      preferredTransport: preferred,
      workflowDefaultTransport: this._workflowDefaultTransport(),
      nativeCatalogReady: this._nativeCatalogReady,
      nativeWorkerAvailable: this._nativeWorkerRunners.includes(this._runner),
      terminalWorkerAvailable: !this._runnerIsNativeOnly(),
    });
    const changed = this._transport !== resolved.transport;
    this._transport = resolved.transport;
    this._transportSource = resolved.source;
    this._transportFallbackNotice = resolved.fallbackNotice;
    if (changed && resolved.transport === 'tmux') {
      this._nativeProfileSelection = null;
      this._nativeAutomaticSlot = false;
      this._applyVisibleCandidates();
    }
  }

  private _onTransportPrefChanged = (): void => this._syncPreferredTransport();

  private _onStoragePrefChanged = (event: StorageEvent): void => {
    if (!event.key || event.key.startsWith(DISPATCH_TRANSPORT_PREF_KEY))
      this._syncPreferredTransport();
  };

  private _setTransport(transport: 'tmux' | 'native') {
    if (transport === 'tmux' && this._runnerIsNativeOnly()) return;
    if (transport === 'native' && !this._nativeWorkerRunners.includes(this._runner)) return;
    const contextPinned =
      this._comparisonFlow || this._comparisonLane || Boolean(this._transportUrlPin);
    const workflowDefault = this._workflowDefaultTransport();
    this._transport = transport;
    this._transportFallbackNotice = '';
    if (transport === 'tmux') {
      this._nativeProfileSelection = null;
      this._nativeAutomaticSlot = false;
    }
    this._applyVisibleCandidates();
    this._transportChosen = true;
    this._error = '';
    if (contextPinned || workflowDefault) {
      this._transportSessionOverride =
        !contextPinned && workflowDefault === transport ? undefined : transport;
      this._syncPreferredTransport();
      return;
    }
    const saved = writePreferredDispatchTransport(transport, this._preferenceScope());
    this._transportSessionOverride = saved ? undefined : transport;
    this._transportSource = saved ? 'preference' : 'session';
  }

  private _executionChanged() {
    this._syncPreferredTransport();
    this._recomputeVariantCollision();
    // Candidate rows check a Pi/OpenCode model against each slot's node.
    if (this._nodeCatalogModelKey() !== this._lastFetchNodeModel)
      void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
    this.requestUpdate();
  }

  private _advancedState() {
    const selectedApp = this._dispatchApp() ?? '';
    return deriveDispatchAdvancedViewState({
      runner: this._runner,
      model: this._model,
      effort: this._effort,
      transport: this._transport,
      transportSource: this._transportSource,
      flowType: this._flowType,
      skipPrepare: this._skipPrepare,
      prepareProfile: this._prepareProfile,
      selectedApp,
      appLabel: selectedApp ? appLabel(selectedApp) : undefined,
      domain: this._domain,
      selectedSlotOverride: this._slotOverride,
      explicitSlot: this._slotOverrideExplicit,
      reviewSequenceLength: this._reviewPicker.toSequence().length,
      selectedTaskTemplateNonDefault: Boolean(
        selectedTaskTemplate(this._templateOptions, this._selectedTaskTemplateFileName),
      ),
      hasQaInputsOverride: Boolean(this._qaInputsText.trim()),
      hasReviewMachineOverride: Boolean(this._reviewMachine.trim()),
      hasTemplateError: Boolean(this._templateOptionsError),
      userToggled: this._advancedUserToggled,
      currentExpanded: this._advancedExpanded,
      persistedExpanded: readDispatchAdvancedOpen(this._preferenceScope()),
    });
  }

  private _toggleAdvanced(): void {
    const next = !this._advancedState().expanded;
    this._advancedExpanded = next;
    this._advancedUserToggled = true;
    writeDispatchAdvancedOpen(next, this._preferenceScope());
  }

  private _renderNativeProfileControl() {
    return renderDispatchNativeProfileControl({
      scope: this._nativeProfileScope,
      catalog: this._nativeCatalog,
      runner: this._runner,
      slotId: this._slotOverride,
      project: this._project,
      refreshVersion: this._nativeProfileRefreshVersion,
      disabled: this._dispatching || this._connectionStale || !this._nativeCatalogReady,
      onSelect: (selection) => {
        if (this._transport !== 'native') return;
        const previousNode = this._nativeProfileSelection?.executionNodeId;
        this._nativeProfileSelection = selection;
        if (this._nativeAutomaticSlot && previousNode !== selection.executionNodeId)
          this._applyVisibleCandidates();
      },
    });
  }

  private _nodeCatalogModelKey(): string {
    return NODE_CATALOG_RUNNERS.includes(this._runner) ? `${this._runner}/${this._model}` : '';
  }

  private _effectiveQaPresetTitle(): string | null | undefined {
    return effectiveQaPresetTitle(this._projectConfigs, this._project, this._qaProfileId);
  }

  static styles = [dispatchWizardStyles, dispatchWizardLayoutStyles, qaInputFieldStyles];

  render() {
    const blockers = this._blockingState();
    const advanced = this._advancedState();
    const mode =
      this._flowType === 'review-pr' || this._flowType === 'qa'
        ? 'autonomous'
        : this._executionTemplates
          ? this._catalogMode
          : selectedTemplateMode(
              this._flowType,
              this._templateOptions,
              this._selectedTaskTemplateFileName,
            );
    const view = renderDispatchWizardView({
      discoverModels: !this.mockMode,
      transport: this._transport,
      terminalWorkerAvailable: !this._runnerIsNativeOnly(),
      nativeWorkerAvailable: this._nativeWorkerRunners.includes(this._runner),
      nativeCatalogError: this._nativeCatalogError,
      nativeProfileControl: this._renderNativeProfileControl(),
      setTransport: (transport) => this._setTransport(transport),
      transportFallbackNotice: this._transportFallbackNotice,
      transportPreferenceHint: advanced.transportPreferenceHint,
      advancedExpanded: advanced.expanded,
      hasCustomOptions: advanced.hasCustomOptions,
      toggleAdvanced: () => this._toggleAdvanced(),
      summaryEngine: advanced.summaryEngine,
      summaryDetails: advanced.summaryDetails,
      projectFilter: this._projectFilter,
      setProjectFilter: (value) => {
        this._projectFilter = value;
      },
      hydrating: this._hydrating,
      bootstrapFailed: this._bootstrapFailed,
      connectionStale: this._connectionStale,
      availableProjects: this._availableProjects,
      ticketId: this._ticketId,
      matchingProject: this._matchingProject,
      issueType: this._issueType,
      autoFlowType: this._autoFlowType,
      flowType: this._flowType,
      autoProject: this._autoProject,
      project: this._project,
      reviewMachine: this._workspaceMachine(),
      selectedSlotOverride: this._slotOverride,
      explicitSlot: this._slotOverrideExplicit,
      allowAutomaticSlot: this._transport === 'native',
      selectedSlotPlatform: this._selectedSlotPlatform() ?? '',
      allProjectSlots: this._allProjectSlots,
      refreshSlots: () => this._refreshDispatchSnapshot(),
      projectApps: projectApps(this._projectConfigs, this._project),
      selectedDispatchApp: this._dispatchApp(),
      templateOptions: this._templateOptions,
      templateOptionsLoading: this._templateOptionsLoading,
      templateOptionsError: this._templateOptionsError,
      selectedTaskTemplateFileName: this._selectedTaskTemplateFileName,
      executionTemplates: this._executionTemplates,
      selectedExecutionTemplateId: this._selectedExecutionTemplateId,
      domain: this._domain,
      runner: this._runner,
      model: this._model,
      effort: this._effort,
      workflowControls: this._renderWorkflowControls(),
      skipPrepare: this._skipPrepare,
      prepareProfiles: projectPrepareProfiles(this._projectConfigs, this._project),
      prepareProfile: this._prepareProfile,
      profileFitSuggestion: this._profileFitSuggestion,
      recipeCompatibilityControl: this._recipeCompatibilityControl(),
      mode,
      devInteractiveProfile: this._devInteractiveProfile,
      comparisonLane: this._comparisonLane,
      comparisonFamilyId: this._comparisonFamilyId,
      comparisonParentRunId: this._comparisonParentRunId,
      comparisonBaselineLabel: this._comparisonBaselineLabel,
      variantPreview: this._resolveVariantForDispatch(),
      comparisonBranchHint: comparisonBranchHint({
        comparisonLane: this._comparisonLane,
        variant: this._resolveVariantForDispatch(),
        flowType: this._flowType,
        ticketOrPr: this._ticketId,
      }),
      comparisonFlow: this._comparisonFlow,
      comparisonPickerRuns: this._comparisonRows,
      comparisonPickerLoading:
        !this.mockMode &&
        !this.comparisonQuery.state.data &&
        this.comparisonQuery.state.status === 'loading',
      comparisonPickerReady: this._comparisonReady,
      comparisonPickerError: this.comparisonQuery.state.error?.message ?? '',
      comparisonPickerSavedAge:
        this.comparisonQuery.state.status !== 'ready' &&
        this.comparisonQuery.state.data &&
        this.comparisonQuery.state.observedAt !== undefined
          ? sourceObservationAge(this.comparisonQuery.state.observedAt)
          : '',
      retryComparisonPicker: () => {
        void this.comparisonQuery.retry();
      },
      comparePickerOpen: this._comparePickerOpen,
      comparePickerSearch: this._comparePickerSearch,
      variantCollision: this._variantCollision,
      variantInput: this._variantInput,
      publicationReviewsEnabled: publicationReviewsEnabled(this._flowType, mode),
      reviewPicker: this._reviewPicker,
      reviewsChanged: () => {
        if (this._reviewPicker.valid) this._syncPublicationReviewsToHash();
        this.requestUpdate();
      },
      executionPicker: this._executionPicker,
      harnessProfiles: this._nativeHarnessProfiles(),
      executionChanged: () => this._executionChanged(),
      publicationReviewQaPreset: this._effectiveQaPresetTitle(),
      runnerOptions: RUNNER_OPTIONS,
      loadingCandidates: this._loadingCandidates,
      candidates: this._candidates,
      dispatchableCandidates: dispatchableCandidates(this._candidates),
      nudgeIntents: this._nudgeIntents,
      nudgeIntentVersion: this._nudgeIntentVersion,
      sameTaskSlot: findSameTaskSlot(this._allProjectSlots, this._ticketId),
      dispatching: this._dispatching,
      activeRunConflict: this._activeRunConflict,
      error: this._error,
      candidateRefreshFailed: this._candidateRefreshFailed,
      queueItems: this._queueItems,
      appLabel: (app) => appLabel(app),
      setTicket: (ticketId) => this._setTicket(ticketId),
      submitTicket: () => this._dispatch(),
      selectFlowType: (flowType) => this._selectFlowType(flowType),
      selectProject: (project) => this._selectProject(project),
      setApp: (app) => {
        this._app = app;
        void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
      },
      setTaskTemplateFileName: (fileName) => {
        this._selectedTaskTemplateFileName = fileName;
      },
      setExecutionTemplateId: (id) => {
        this._selectedExecutionTemplateId = id;
        this._persistTemplatePreference();
      },
      previewExecutionTemplate: (option, trigger) => {
        void this._previewExecutionTemplate(option, trigger);
      },
      setDomain: (domain) => {
        this._closeExecutionTemplatePreview(false);
        this._domain = domain;
        this._selectedExecutionTemplateId = this._preferredExecutionTemplateId();
        this._applyVisibleCatalog();
      },
      setMode: (mode) => {
        this._closeExecutionTemplatePreview(false);
        this._catalogMode = mode;
        this._selectedExecutionTemplateId = this._preferredExecutionTemplateId();
        this._applyVisibleCatalog();
      },
      setPrepareOptions: ({ skipPrepare, prepareProfile }) => {
        // Skip Prepare keeps the chosen profile for when it is turned off again.
        const nextProfile = skipPrepare ? this._prepareProfile : prepareProfile;
        if (skipPrepare === this._skipPrepare && nextProfile === this._prepareProfile) return;
        this._skipPrepare = skipPrepare;
        this._prepareProfile = nextProfile;
        this._profileFitSuggestion = null;
        // One reload with both values: slot eligibility depends on each.
        void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
      },
      applySuggestedPrepareProfile: (prepareProfile) => {
        this._prepareProfile = prepareProfile;
        this._profileFitSuggestion = null;
        void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
      },
      setDevInteractiveProfile: (profile) => {
        this._devInteractiveProfile = profile;
      },
      openEvals: () => {
        navigateHash('evals');
      },
      enterComparisonFlow: () => this._enterComparisonFlow(),
      openComparisonPicker: () => {
        void this._openComparisonPicker();
      },
      onSelectBaselineRun: (run) => this._applyComparisonBaseline(run),
      setComparePickerOpen: (open) => {
        this._comparePickerOpen = open;
      },
      setComparePickerSearch: (search) => {
        this._comparePickerSearch = search;
      },
      exitComparisonMode: () => this._exitComparisonMode(),
      setVariantInput: (variantInput) => {
        this._variantInput = variantInput;
      },
      candidateDispatchable,
      slotSummaryLabel: (slotId) =>
        slotSummaryLabel({ slotId, slots: this._allProjectSlots, runs: getState().runs ?? [] }),
      selectSlot: (slotId) => {
        this._nativeAutomaticSlot = !slotId;
        this._closeExecutionTemplatePreview(false);
        if (this._slotOverride !== slotId) this._resetPressureOverrideDraft();
        this._slotOverride = slotId;
        this._slotOverrideExplicit = Boolean(slotId);
        this._applyVisibleCandidates();
        this._applyVisibleCatalog();
      },
      setNudgeIntent: (slotId, intent) => this._setNudgeIntent(slotId, intent),
      pressureOverrideAvailable,
      beginPressureOverride: (slotId, intent) => this._beginPressureOverride(slotId, intent),
      selectedPressureDecision: this._selectedPressureDecision(),
      pressureOverrideConfirmed: this._pressureOverrideConfirmed,
      pressureOverrideReason: this._pressureOverrideReason,
      setPressureOverrideConfirmed: (confirmed) => {
        this._pressureOverrideConfirmed = confirmed;
      },
      setPressureOverrideReason: (reason) => {
        this._pressureOverrideReason = reason;
      },
      refreshPressureDecision: () => {
        void this._fetchCandidates({ silent: this._allCandidates.length > 0 });
      },
      dispatchBlocked: () => blockers.dispatchBlocked,
      dispatchBlockedReason: () => blockers.dispatchBlockedReason,
      queueBlocked: () => blockers.queueBlocked,
      queueBlockedReason: () => blockers.queueBlockedReason,
      canDispatch: () => blockers.canDispatch,
      validationHint: () => blockers.validationHint,
      dispatch: () => this._dispatch(),
      addToQueue: () => this._addToQueue(),
      cancelConflictingRun: () => this._cancelConflictingRun(),
    });
    return html`
      ${this._project && !this.mockMode
        ? html`<source-status-panel
            @source-selection-state=${(event: CustomEvent<{ refusal?: string }>) => {
              this._sourceSelectionRefusal = event.detail.refusal ?? '';
            }}
            .context=${{ actions: [], selections: this._sourceSelections }}
            @source-selections-change=${(event: CustomEvent<{ selections: SourceSelection[] }>) => {
              this._sourceSelections = event.detail.selections;
            }}
          ></source-status-panel>`
        : nothing}
      ${view}
      <execution-template-preview-modal
        .open=${this._executionTemplatePreviewOption !== null}
        .option=${this._executionTemplatePreviewOption}
        .preview=${this._executionTemplatePreview}
        .loading=${this._executionTemplatePreviewLoading}
        .error=${this._executionTemplatePreviewError}
        @preview-close=${() => this._closeExecutionTemplatePreview()}
        @preview-refresh=${() => void this._refreshExecutionTemplatePreview()}
      ></execution-template-preview-modal>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'dispatch-wizard': DispatchWizard;
  }
}
