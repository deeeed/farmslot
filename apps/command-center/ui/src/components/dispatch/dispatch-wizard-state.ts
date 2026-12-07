import { LitElement } from 'lit';
import { property, state } from 'lit/decorators.js';

import type {
  DevInteractiveProfile,
  DispatchCandidatesResult,
  ExecutionTemplateCatalogOption,
  ExecutionTemplateOptions,
  FlowType,
  NativeSessionCatalogResult,
  PoolConfig,
  ProfileFitSuggestion,
  ProjectConfig,
  QueueItem,
  Run,
  RunListRow,
  SlotStatus,
  TemplatePreview,
  WorkerTemplateOption,
} from '@farmslot/protocol';
import { resolveReviewDispatchDefaults, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { type EffortLevel } from '../../utils/runner-options.js';

import type { DispatchNativeProfileSelection } from './dispatch-native-profile-model.js';
import type { EffectiveDispatchTransportSource } from './dispatch-wizard-layout-model.js';

interface DispatchWizardMockInitialState {
  flowType?: FlowType;
  ticketId?: string;
  normalizedTicket?: string;
  project?: string;
  runner?: string;
  model?: string;
}

export abstract class DispatchWizardState extends LitElement {
  @property({ type: Boolean, attribute: 'mock-mode' }) mockMode = false;
  @property({ attribute: false }) mockCandidates: DispatchCandidatesResult['candidates'] | null =
    null;
  @property({ attribute: false }) mockProjectConfigs: ProjectConfig[] | null = null;
  @property({ attribute: false }) mockPools: PoolConfig[] = [];
  @state() _reviewPools: PoolConfig[] = [];
  @state() _reviewPoolsError = '';
  @property({ attribute: false }) mockPriorRuns: RunListRow[] | null = null;
  @property({ attribute: false }) mockInitial: DispatchWizardMockInitialState | null = null;

  @state() _flowType: FlowType | null = null;
  @state() _ticketId = '';
  _normalizedTicket = ''; // server-normalized form for internal matching only
  _executionPicker = new ReviewDispatchViewModel({
    context: {
      allowedActions: ['dispatch'],
      defaults: resolveReviewDispatchDefaults(undefined, 'dev', { runner: 'claude' }),
    },
  });
  get _runner() {
    return this._executionPicker.selection!.runner;
  }
  set _runner(value: string) {
    this._executionPicker.setRunner(this._executionPicker.rows[0].id, value);
    this.requestUpdate();
  }
  get _model() {
    return this._executionPicker.selection!.model ?? '';
  }
  set _model(value: string) {
    this._executionPicker.setModel(this._executionPicker.rows[0].id, value || null);
    this.requestUpdate();
  }
  get _effort(): EffortLevel {
    return (this._executionPicker.selection!.effort ?? '') as EffortLevel;
  }
  set _effort(value: EffortLevel) {
    this._executionPicker.setEffort(this._executionPicker.rows[0].id, value || null);
    this.requestUpdate();
  }
  @state() _transport: 'tmux' | 'native' = 'tmux';
  _transportChosen = false;
  _transportUrlPin: 'tmux' | 'native' | undefined = undefined;
  _transportComparisonPin: 'tmux' | 'native' | undefined = undefined;
  _transportSessionOverride: 'tmux' | 'native' | undefined = undefined;
  @state() _transportSource: EffectiveDispatchTransportSource = 'default';
  @state() _transportFallbackNotice = '';
  @state() _advancedExpanded = false;
  _advancedUserToggled = false;
  @state() _projectFilter = '';
  @state() _nativeWorkerRunners: string[] = [];
  @state() _nativeQueueRunners: string[] = [];
  @state() _nativeCatalogError = '';
  @state() _nativeCatalog?: NativeSessionCatalogResult;
  @state() _nativeCatalogReady = false;
  @state() _nativeProfileSelection: DispatchNativeProfileSelection | null = null;
  @state() _nativeProfileRefreshVersion = 0;
  @state() _nativeProfileScope = '';
  _nativeCatalogGeneration = 0;
  _nativeAutomaticSlot = false;
  @state() _slotOverride = '';
  @state() _slotOverrideExplicit = false;
  @state() _project = '';
  @state() _app = '';
  @state() _availableProjects: string[] = [];
  @state() _projectConfigs: ProjectConfig[] = [];
  @state() _templateOptions: WorkerTemplateOption[] = [];
  @state() _templateOptionsLoading = false;
  @state() _templateOptionsError = '';
  @state() _selectedTaskTemplateFileName = '';
  @state() _executionTemplates: ExecutionTemplateOptions | null = null;
  @state() _selectedExecutionTemplateId = '';
  @state() _domain = '';
  @state() _catalogMode: 'interactive' | 'autonomous' = 'autonomous';
  @state() _executionTemplatePreviewOption: ExecutionTemplateCatalogOption | null = null;
  @state() _executionTemplatePreview: TemplatePreview | null = null;
  @state() _executionTemplatePreviewLoading = false;
  @state() _executionTemplatePreviewError = '';
  _executionTemplatePreviewGeneration = 0;
  _executionTemplatePreviewTrigger: HTMLElement | null = null;
  @state() _dispatching = false;
  @state() _error = '';
  @state() _queueItems: QueueItem[] = [];
  @state() _matchingProject = false;
  @state() _autoProject = ''; // project matched from ticket input
  @state() _autoFlowType = false; // flow type was auto-detected from issue type
  @state() _issueType = ''; // Jira issue type (Bug, Task, etc.)
  @state() _skipPrepare = false;
  /** Named prepare profile; '' = project default (ADR-037). */
  @state() _prepareProfile = '';
  @state() _profileFitSuggestion: ProfileFitSuggestion | null = null;
  _profileFitRequestGen = 0;
  _profileFitSelectionKey = '';
  @state() _devInteractiveProfile: DevInteractiveProfile = 'lightweight';
  @state() _reviewMachine = '';
  @state() _configurationError = '';
  @state() _qaProfileId = '';
  @state() _qaInputsText = '';
  _workflowSelectionKey = '';
  @state() _reviewAutoFinish = false;
  _reviewPicker = new ReviewDispatchViewModel({
    context: {
      allowedActions: ['dispatch'],
      allowSequence: true,
      allowEmpty: true,
    },
    sequence: [],
  });
  @state() _candidates: DispatchCandidatesResult['candidates'] = [];
  /** Full-fleet snapshot from the last dispatch.candidates load. `_candidates` is the farm filter. */
  _allCandidates: DispatchCandidatesResult['candidates'] = [];
  /** Per-slot intent for nudge-eligible rows. Tracked separately from `_slotOverride` so
   * flipping selection doesn't lose the intent the operator picked on the other row. */
  _nudgeIntents = new Map<string, 'nudge' | 'fresh'>();
  /** Bumped whenever `_nudgeIntents` mutates so Lit re-renders the wizard rows. (Map mutation
   * isn't observable to @state shallow-equality, so we route changes through a counter.) */
  @state() _nudgeIntentVersion = 0;
  /** Deliberate pressure-override collection for the selected rejected row.
   * Cleared on slot change and candidate refresh. The confirmation is bound
   * to the exact rendered decision, never carried across evidence. */
  @state() _pressureOverrideConfirmed = false;
  @state() _pressureOverrideReason = '';
  @state() _loadingCandidates = false;
  @state() _allProjectSlots: SlotStatus[] = [];
  @state() _activeRunConflict: Pick<Run, 'id' | 'status'> | null = null;
  @state() _hydrating = false;
  @state() _bootstrapFailed = false;
  @state() _connectionStale = false;
  @state() _candidateRefreshFailed = false;
  /** First dispatch.candidates call after a gateway restart pays the SSH cost to
   * refresh branches for every free slot. The default 15s gateway-client timeout is
   * too tight for cold cache (10-30s typical, see refreshBranches in dispatch.ts).
   * Bump the budget for the first call only; once we've seen one success we know the
   * cache is warm and subsequent calls hit it in <50ms. The flag is set ONLY on the
   * success path — a failure means we still don't know whether the cache warmed, so
   * the next attempt keeps the cold-cache budget. */
  /** Comparison-lane fork context, parsed from #dispatch?lane=comparison&familyId=…&variant=…&parentRunId=… */
  @state() _comparisonLane = false;
  /** Operator chose comparison-sibling dispatch (run picker before ticket entry). */
  @state() _comparisonFlow = false;
  @state() _comparisonFamilyId = '';
  @state() _comparisonVariant = '';
  @state() _comparisonParentRunId = '';
  @state() _comparisonBaselineLabel = '';
  @state() _comparePickerOpen = false;
  @state() _comparePickerSearch = '';
  /** Operator-supplied variant suffix used only when the default <runner>-<model> tag would
   *  collide with an existing sibling (same-runner+same-model template/recipe edit comparison). */
  @state() _variantInput = '';
  @state() _variantCollision = false;

  _unsubState?: () => void;
  _unsubConn?: () => void;
  _matchTimer: ReturnType<typeof setTimeout> | null = null;
  _scoringFetchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last machine filter applied to candidate fetch; used to detect filter flips while the project is unchanged. */
  _lastFetchMachines = '';
  /** Last targetBranch passed to dispatch.candidates; re-fetches when pr.list hydrates and flips this from undefined to a branch. */
  _lastFetchTargetBranch: string | undefined;
  /** Last Pi/OpenCode runner and model passed to dispatch.candidates; their node check depends on it. */
  _lastFetchNodeModel = '';
  /** Tracks which `(flow, ticket)` pair the previous candidate fetch was for. The scoring
   * context isn't just the ticket — `_resolveTargetBranch` ALSO depends on `_flowType` (only
   * `review-pr` / `pr-complete` look up the PR's head branch). Switching from
   * "no flow" → "PR Complete" with the same ticket re-ranks the candidates server-side, so
   * the prior `_slotOverride` (chosen under no-targetBranch scoring) is stale. Without this
   * key the wizard renders the correct order but highlights a different row. */
  _lastFetchScoringKey: string | undefined;
  /** Monotonic fetch generation. Only the latest fetch's response is applied; earlier in-flight responses are discarded. */
  _fetchGen = 0;
  /** True once baseline runner/model were copied from parentRunId (picker or hydrate). */
  _comparisonParentEngineHydrated = false;
  /** Hash explicitly pinned runner/model — skip parent-engine hydrate. */
  _comparisonHashPinnedEngine = false;
}
