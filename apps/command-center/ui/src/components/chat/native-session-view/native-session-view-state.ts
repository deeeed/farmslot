import { LitElement, type TemplateResult } from 'lit';
import { property, state } from 'lit/decorators.js';

import type {
  ChatMessage,
  CopilotRuntimeSession,
  CopilotStatusResult,
  GatewayStatusResult,
  GatewayVoiceSttCapability,
  InteractiveCardReceipt,
  NativeApprovalMode,
  NativeCommandReceipt,
  NativeProfileInfo,
  NativeSessionCatalogResult,
  NativeSessionEvent,
  NativeSessionInfo,
  NativeSessionListResult,
  NativeSessionReadResult,
  NativeSessionResponse,
  NativeSessionSendResult,
  NativeSessionTargetParams,
  NativeTurnUsage,
  NativeWorkerHistoryScope,
  QuickAskConfig,
  QuickAskContext,
  RunCreateParams,
  RunListRow,
  SlotStatus,
  TaskProgressResult,
  TaskProgressStructured,
} from '@farmslot/protocol';
import { DEFAULT_STANDALONE_APPROVAL_MODE, LIVE_PLAN_PANEL_FIELD } from '@farmslot/protocol';
import {
  NATIVE_FOLLOW_LATEST,
  type NativeContextFillMetrics,
  type NativeConversationState,
  type NativeFollow,
  nativeHistoryCanAct,
  nativeSendLabel,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  type NativeTranscript,
  type NativeWork,
  type ResourceQuery,
} from '@farmslot/protocol/client-cache';
import type { ComposerReplyTarget } from '@farmslot/protocol/native-session-models/composer-extras';
import { defaultModelForRunner, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import { getResourceCache, getResourceWorkspaceAccess } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { loadPersistedCardReceipts } from '../../../utils/native-session-card-receipts.js';
import type { ComposerDelivery, ComposerShortcut } from '../../../utils/operator-prefs.js';
import { getQuickAskConfig } from '../../../utils/quick-asks.js';
import { ToolbarRevealController } from '../../../utils/toolbar-actions.js';
import { browserViewState } from '../../../utils/view-state.js';
import { DiffTestFilterController } from '../../shared/diff-test-filter-controller.js';
import { ResourceQueryController } from '../../shared/resource-query-controller.js';
import type { UnifiedLauncherMode } from '../../shared/unified-session-launcher-model.js';
import type { ChatOpenSessionDetail } from '../chat-session-link.js';
import type { DraftNativeAttachment } from '../native-attachments.js';
import type { NativeDisplayMode, NativeModeDisplayRow } from '../native-display-mode.js';
import { readNativeDisplayMode } from '../native-display-mode.js';
import type {
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from '../native-interactive-card.js';
import type { NativeRunStripModel } from '../native-run-progress-model.js';
import type { NativeSessionCockpitChips } from '../native-session-cockpit-chips.js';
import type { NativeSessionCopilotTarget } from '../native-session-header.js';
import type { NativeSlashCommandSpec } from '../native-slash-commands.js';
import { nativeWorkerViewControl, type NativeWorkerViewTarget } from '../native-worker-target.js';
import type { NativeSessionApi } from '../native-workspace.js';
import type { SessionOutlineChoices } from '../session-outline/native-session-outline.js';
import type { VirtualTimelineHandle } from '../virtual-timeline/virtual-timeline.js';
import { VoiceDictationController } from '../voice-dictation-controller.js';

import type { ManualSlotClosePromptState } from './native-session-manual-slot-close.js';
import { readSavedChatWorkspaceSplit } from './native-session-split.js';
import type {
  ApprovalAcknowledgement,
  ArtifactsCacheEntry,
  LivenessSummaryCache,
  LocalCommand,
  NativeSessionFixture,
  ParsedCardCacheEntry,
  PreservedLaunchModel,
  QueuedEditState,
  RecoveredFirstPrompt,
  RunStripMemoEntry,
  SupersededCards,
} from './native-session-view-types.js';
import { nativeSessionViewBindings } from './native-session-view-url-bindings.js';
import { NativeSessionWatchesController } from './native-session-watches-controller.js';
import { setWorkspaceOpen } from './native-workspace-open.js';

export abstract class NativeSessionViewState extends LitElement {
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  /** Fixture reads are supplied before connection; production always follows gateway authentication. */
  @property({ attribute: false }) fixture?: NativeSessionFixture;
  @property({ attribute: false }) worker?: NativeWorkerViewTarget;
  /** A configured singleton uses this launch policy, with the same composer and receipts. */
  @property({ attribute: false }) ensureSession?: (options?: {
    resume?: NativeSessionInfo;
  }) => Promise<NativeSessionInfo>;
  @property({ type: Boolean }) fixedTarget = false;
  @property({ type: Boolean, reflect: true }) compact = false;
  @property({ attribute: false }) quickAskContext?: QuickAskContext;
  @property({ type: Boolean }) hideQuickAsks = false;
  @property({ attribute: false }) messageContextPrefix?: string;
  @state() quickAskConfig: QuickAskConfig = getQuickAskConfig();
  @property({ attribute: false }) copilotTarget?: NativeSessionCopilotTarget;
  @property() initialSessionId = '';
  @property() navigationRoute: 'native' | 'terminal' | 'copilot' = 'native';
  @property() initialExecutionNodeId = '';
  @property({ attribute: false }) gatewayStatus?: GatewayStatusResult | null;
  @state() copilotSession: CopilotRuntimeSession | null = null;
  /** Persona label from a host that already holds Co-Pilot status (the `#copilot` panel). */
  @property() copilotLabel = '';
  readonly gatewayStatusQuery = new ResourceQueryController<GatewayStatusResult>(this);
  readonly voiceDictation = new VoiceDictationController(this);
  /** The selected session's active watches, for the Activity pill and drawer. */
  readonly sessionWatches = new NativeSessionWatchesController(this);
  lastVoiceComposerScope = '';
  readonly copilotQuery = new ResourceQueryController<CopilotStatusResult>(this, (state) => {
    this.copilotSession = this.copilotQuery.belongsToWorkspace
      ? (state.data?.session ?? null)
      : null;
  });
  catalogCurrent = false;
  creatingAttempt?: { token: symbol; target?: string };
  recoveredFirstPrompt?: RecoveredFirstPrompt;
  @state() catalog?: NativeSessionCatalogResult;
  @state() sessions: NativeSessionInfo[] = [];
  @state() session?: NativeSessionInfo;
  @state() selectedId = '';
  @state() selectedNodeId = 'local';
  @state() executionNodeId = 'local';
  @state() unavailableNodes: NonNullable<NativeSessionListResult['unavailableExecutionNodes']> = [];
  @state() creating = false;
  @state() profile?: NativeProfileInfo;
  @state() profileReady = true;
  @state() composerShortcut: ComposerShortcut = 'default';
  @state() composerDelivery: ComposerDelivery = 'queue';
  @state() showAccountProfiles = false;
  profileNodeId = 'local';
  executionPicker = new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } });
  @state() mode: 'default' | 'plan' = 'default';
  @state() approvalMode: NativeApprovalMode = DEFAULT_STANDALONE_APPROVAL_MODE;
  @state() cwd = '';
  @state() customCwd = false;
  @state() sessionName = '';
  @state() observableWork = false;
  @state() prompt = '';
  @state() launchMode: UnifiedLauncherMode = 'chat';
  launchUrlRestored = false;
  globalStop?: () => void;
  @state() transcript: NativeTranscript = { events: [], cursor: 0 };
  @state() historyScope?: NativeWorkerHistoryScope;
  @state() receipts: NativeCommandReceipt[] = [];
  @state() requests: NativeSessionEvent[] = [];
  @state() draft = '';
  @state() draftAttachments: DraftNativeAttachment[] = [];
  @state() newSessionAttachments: DraftNativeAttachment[] = [];
  @state() pastePreviewId = '';
  /** The message the next one replies to; dropped when the view shows another session. */
  @state() replyTarget?: ComposerReplyTarget;
  @state() dragOver = false;
  sentAttachmentPreviews = new Map<string, string>();
  @state() localCommand?: LocalCommand;
  @state() queuedCommands: LocalCommand[] = [];
  @state() connected = false;
  @state() caughtUp = false;
  @state() busy = false;
  @state() error = '';
  @state() pollError = '';
  @state() inventoryError = '';
  @state() inventoryErrorCode?: string;
  @state() catalogError = '';
  @state() catalogErrorCode?: string;
  @state() workspace = false;
  /** The session whose saved Workspace state is shown. */
  workspaceShownFor?: { session: string; scope?: string };
  /** What Workspace showed when it was closed, for opening it again. */
  closedWorkspaceItem?: { key: string; file: string; line: number; drop: string };
  @state() workspaceSplitRatio = readSavedChatWorkspaceSplit();
  @state() workspaceExpanded = false;
  @state() workspaceSplitDragging = false;
  @state() peekSession?: ChatOpenSessionDetail;
  /** Controls hidden by Interface & Toolbar that ✦ Quick Actions or ⌘K revealed for this view. */
  readonly toolbarReveal = new ToolbarRevealController(
    this,
    (control) => {
      if (control === 'workspace') setWorkspaceOpen(this, true);
      if (control === 'livePlan') browserViewState.set(LIVE_PLAN_PANEL_FIELD, 'open');
      if (control === 'skills') {
        void this.updateComplete.then(() => {
          void this.renderRoot
            ?.querySelector<NativeSessionCockpitChips>('native-session-cockpit-chips')
            ?.openSkills();
        });
      }
    },
    () => this.navigationRoute === 'native',
  );
  @state() fullscreen = false;
  @state() responseAttempts = new Set<string>();
  @state() invalidDelivery = false;
  revision = 0;
  timer?: ReturnType<typeof setTimeout>;
  livenessSummaryCache?: LivenessSummaryCache;
  readUnavailableSince?: number;
  savedHistoryBoundary?: ReturnType<typeof setTimeout>;
  inventoryCurrent = false;
  @state() inventoryUnsupported = false;
  @state() catalogUnsupported = false;
  unsubscribe?: () => void;
  inventoryRevision = 0;
  storageScope = '';
  polling = false;
  historyStop?: () => void;
  inventoryStops: Array<() => void> = [];
  ownerStop?: () => void;
  cardReceiptStop?: () => void;
  preferencesStop?: () => void;
  runStop?: () => void;
  runProgressStop?: () => void;
  observedRunId?: string;
  observedProgressKey?: string;
  observedRunCache?: ReturnType<typeof getResourceCache>;
  observedRunWorkspaceKey?: string;
  observedProgressQuery?: ResourceQuery<TaskProgressResult>;
  linkedRunProgressResult?: TaskProgressResult;
  retiredProgressData?: TaskProgressResult;
  runStripMemo?: RunStripMemoEntry;
  @state() linkedRun?: RunListRow;
  @state() linkedRunProgress?: TaskProgressStructured | null;
  @state() linkedRunProgressStale = false;
  @state() linkedRunProgressError = '';
  @state() runStripExpanded = false;
  historyQuery?: ResourceQuery<NativeSessionReadResult>;
  historyTarget?: NativeSessionTargetParams;
  @state() historyObservation: NativeConversationState = { status: 'loading' };
  approvalAcknowledgement?: ApprovalAcknowledgement;
  timelineEvents?: NativeSessionEvent[];
  timelineEntries: NativeTimelineEntry[] = [];
  /** Expanded message/command and tool keys, shared with the URL display-choice owner. */
  @state() expandedMessages = new Set<string>();
  /** Thinking entries toggled by hand and large tool diffs expanded, keyed by entry sequence. */
  @state() thinkingOpen = new Map<number, boolean>();
  @state() expandedToolDiffs = new Set<number>();
  /** Activity groups (consecutive reads/searches) explicitly expanded, keyed by first entry key. */
  @state() expandedActivityGroups = new Set<number>();
  /** User-selected conversation display density (`quiet` | `standard` | `verbose`). */
  @state() displayMode: NativeDisplayMode = readNativeDisplayMode();
  /** Quiet-mode turn pills explicitly expanded by the reader, keyed by `turnKey`. */
  @state() expandedQuietTurns = new Set<string>();
  /** Tool disclosures explicitly collapsed while in verbose mode. */
  @state() collapsedVerboseTools = new Set<string>();
  /** Slash-command popup navigation state and local feedback notice. */
  @state() slashActiveIndex = 0;
  @state() slashDismissedDraft = '';
  @state() slashNotice = '';
  /** Whether the conversation artifacts drawer and the context window fill popover are open. */
  @state() artifactsDrawerOpen = false;
  @state() contextPopoverOpen = false;
  /** Subagents popover, and the subagent shown in place of the parent timeline (none: Parent). */
  @state() subagentsPopoverOpen = false;
  @state() subagentView?: { id: string; parentScrollTop?: number };
  /** Inline header rename editor state for standalone native sessions. */
  @state() renameOpen = false;
  @state() renameDraft = '';
  @state() renameSaving = false;
  @state() renameError = '';
  @state() cwdCopied = false;
  cwdCopyTimer?: ReturnType<typeof setTimeout>;
  /** Explicit prompt-first close confirmation when this session backs a manual slot reservation (ADR-076). */
  @state() manualClosePrompt?: ManualSlotClosePromptState;
  /** Optional fleet slots override for isolated tests. */
  @property({ attribute: false }) fleetSlotsOverride?: readonly SlotStatus[];
  /** Active inline editor state for a queued follow-up item (scoped by view revision). */
  @state() queuedEdit?: QueuedEditState;
  /** View revision currently executing `steerAllQueued`, preventing stale state across session switches. */
  @state() steeringAllRevision?: number;
  /** Whether the pinned opening prompt card is expanded. */
  @state() openingPromptOpen = false;
  /** Whether the optional session instructions disclosure is expanded. */
  @state() instructionsOpen = false;
  /** Instruction file shown in the preview dialog; empty when it is closed. */
  @state() instructionFile = '';
  /** Bounded single-entry last-known context occupancy for the active session across projection rollovers. */
  retainedContextFill?: { scope: string; metrics: NativeContextFillMetrics };
  /** Explicit model prefilled by "New session here" so node-change reset in updated() preserves it. */
  preservedLaunchModel?: PreservedLaunchModel;
  /** Temporarily highlighted entry key jumped to from the artifacts drawer. */
  @state() highlightedArtifactEntryKey?: number;
  artifactHighlightTimer?: ReturnType<typeof setTimeout>;
  artifactsCache?: ArtifactsCacheEntry;
  /** Explicit operator decision receipts for interactive cards, persisted across reloads per session/card key. */
  @state() cardReceipts = loadPersistedCardReceipts();
  supersededCardsCache?: { entries: readonly NativeTimelineEntry[]; keys: SupersededCards };
  /** The proposed plan last copied, by entry key, and whether the copy worked. */
  @state() planCopy?: { key: number; copied: boolean };
  /** Turn file diffs fetched, by `sequence:path`; a diff never changes, so each is fetched once. */
  @state() turnDiffs = new Map<string, { diff?: string; error?: string }>();
  /** Turn files whose diff is open, by `sequence:path`. */
  @state() openTurnFiles = new Set<string>();
  // A turn's changed files hide tests like every diff list. Native sessions carry no project,
  // so the default test globs apply.
  readonly testFilter = new DiffTestFilterController(this);
  @state() follow: NativeFollow = NATIVE_FOLLOW_LATEST;
  jumpAfterLoad?: { sessionId: string; sequence: number }; // where to scroll once history loaded
  displayRows: readonly NativeModeDisplayRow[] = [];
  virtualRows?: VirtualTimelineHandle;
  @state() outlineChoices: SessionOutlineChoices = { tab: 'closed', hiddenKinds: [], term: '' };
  /** The selection the timeline DOM was last rendered for. */
  renderedRevision = -1;
  workEvents?: NativeSessionEvent[];
  workState?: NativeWork;
  /** The proposal Implement is offered on in this render (`nativeImplementableKey`). */
  implementKey?: number;
  rowsEntries?: NativeTimelineEntry[];
  rows: NativeTimelineRow[] = [];
  folds = new Map<number, Extract<NativeTimelineRow, { kind: 'work' }>>();
  watchedTools = new Set<number>();
  /** Folds the reader opened or closed, by the key of the entry that ended the turn. */
  @state() foldOpen = new Map<number, boolean>();
  /** Parsed interactive card segments cached per entry so unrelated rerenders preserve card edits. */
  readonly parsedCardCache = new WeakMap<NativeTimelineEntry, ParsedCardCacheEntry>();
  /** Each entry's message, the same object while its text is unchanged, so Lit skips it. */
  readonly chatMessages = new WeakMap<NativeTimelineEntry, ChatMessage>();

  /** URL-backed disclosures and the selected subagent, restored before first paint. */
  readonly displayChoices = nativeSessionViewBindings(this);

  get runner(): string {
    return this.executionPicker.selection!.runner;
  }
  set runner(value: string) {
    this.executionPicker.setRunner(this.executionPicker.rows[0].id, value);
    this.requestUpdate();
  }
  get model(): string {
    return (
      this.executionPicker.selection!.model ??
      defaultModelForRunner(this.runner, this.executionPicker.catalog) ??
      ''
    );
  }
  set model(value: string) {
    this.executionPicker.setModel(this.executionPicker.rows[0].id, value || null);
    this.requestUpdate();
  }

  get workerControl() {
    if (this.historyScope?.released) return undefined;
    return this.worker ? nativeWorkerViewControl(this.worker, this.session) : undefined;
  }
  get currentApprovalAcknowledgement() {
    const approval = this.approvalAcknowledgement;
    return approval?.revision === this.revision ? approval : undefined;
  }
  get historyCurrent() {
    if (this.fixture && !this.fixture.conversations) return this.caughtUp;
    const state = this.historyObservation;
    return (
      nativeHistoryCanAct(state, this.historyObservation.data, this.connected) &&
      state?.data?.session === this.session
    );
  }
  get inputAllowed() {
    const approval = this.currentApprovalAcknowledgement;
    return (
      this.historyCurrent &&
      !this.session?.approvalModePending &&
      (!approval || this.session === approval.confirmed) &&
      (!this.worker || Boolean(this.workerControl))
    );
  }
  get taskHistory() {
    return Boolean(
      this.worker &&
      (this.worker.readOnly ||
        this.worker.binding.closedAt ||
        this.worker.binding.releasedAt ||
        this.historyScope?.released),
    );
  }
  get workspaceAllowed() {
    return !this.worker || (!this.taskHistory && Boolean(this.workerControl));
  }
  get hasFarmWorkspaceAccess(): boolean {
    const appState = getState();
    const workspaceAccess =
      appState.workspaceAccess && appState.workspaceAccess !== 'none'
        ? appState.workspaceAccess
        : getResourceWorkspaceAccess();
    return workspaceAccess === 'farm';
  }
  get voiceSttCapability(): GatewayVoiceSttCapability | undefined {
    const statusVoiceStt =
      this.gatewayStatus?.voiceStt ??
      (this.gatewayStatusQuery.belongsToWorkspace
        ? this.gatewayStatusQuery.state.data?.voiceStt
        : undefined);
    return statusVoiceStt ?? gateway.authenticatedConnection?.capabilities?.voiceStt;
  }
  get canChangeApprovalMode() {
    // Wait for the ordered stream before issuing a second mutation. The RPC and stream
    // have no common approval revision that could order two overlapping confirmations.
    return (
      !this.busy &&
      this.historyCurrent &&
      this.session?.state === 'idle' &&
      !this.currentApprovalAcknowledgement
    );
  }
  get canSend() {
    return (
      this.connected &&
      this.inputAllowed &&
      !this.invalidDelivery &&
      !this.busy &&
      !this.localCommand &&
      !!nativeSendLabel(this.session?.state)
    );
  }
  abstract timeline(): NativeTimelineEntry[];
  abstract timelineRows(): NativeTimelineRow[];
  abstract foldIsOpen(key: number): boolean;
  abstract work(): NativeWork | undefined;
  abstract key(suffix: string): string;
  abstract sessionKey(suffix: string): string;
  abstract legacyCopilotSessionKey(suffix: string): string;
  abstract connect(): Promise<void>;
  abstract loadLocal(): void;
  abstract refreshSessions(): Promise<void>;
  abstract observeHistory(): void;
  abstract schedule(delay?: number): void;
  abstract poll(): Promise<void>;
  abstract select(id: string, executionNodeId?: string): void;
  abstract selectRouted(id: string, executionNodeId?: string): void;
  abstract create(
    resume?: NativeSessionInfo,
    resumeDraft?: { text: string; attachments?: DraftNativeAttachment[] },
  ): Promise<void>;
  abstract send(delivery?: 'steer'): Promise<void>;
  abstract deliver(
    command: LocalCommand,
    delivery?: 'steer',
  ): Promise<NativeSessionSendResult | undefined>;
  abstract releaseLocalCommand(receipt?: NativeCommandReceipt): void;
  abstract setApprovalMode(approvalMode: NativeApprovalMode): Promise<void>;
  abstract implement(plan: string): Promise<void>;
  abstract editQueued(): Promise<void>;
  abstract respond(event: NativeSessionEvent, response: NativeSessionResponse): Promise<void>;
  abstract responseDisabled(event: NativeSessionEvent): boolean;
  abstract followTimeline(before: number): void;
  abstract revealNewRequests(previous: readonly NativeSessionEvent[] | undefined): void;
  abstract syncLaunchUrl(): void;
  abstract syncRunProgressObservation(): void;
  abstract syncTaskProgressObservation(): void;
  abstract stopRunProgressObservation(): void;
  abstract syncCopilotObservation(): void;
  abstract runStripModel(): NativeRunStripModel | null;
  abstract cachedAssistantSegments(entry: NativeTimelineEntry): ParsedCardCacheEntry;
  abstract resolveSupersededCards(entries: readonly NativeTimelineEntry[]): SupersededCards;
  abstract reconcileQueuedCardReceipts(extraReceipts?: readonly NativeCommandReceipt[]): void;
  abstract recordCardReceipt(cardKey: string, receipt: InteractiveCardReceipt): void;
  abstract handleInteractiveCardSubmit(
    cardKey: string,
    detail: NativeInteractiveCardSubmitDetail,
  ): Promise<NativeInteractiveCardSubmitOutcome>;
  abstract handleInteractiveCardDispatch(
    cardKey: string,
    params: RunCreateParams,
  ): Promise<{ runId: string } | { status: 'uncertain'; message?: string }>;
  abstract toggleInPlace(
    target: EventTarget | null,
    collapsing: boolean,
    toggle: () => void,
  ): Promise<void>;
  abstract toggleTurnDiff(sequence: number, path: string): void;
  abstract handleSelectSlashCommand(spec: NativeSlashCommandSpec): void;
  abstract dispatchCompact(): Promise<void>;
  abstract startNewSessionHere(session: NativeSessionInfo): void;
  abstract prepareUnsentDraft(text: string): void;
  abstract submitPrompt(text: string): Promise<void>;
  abstract renderEntry(
    entry: NativeTimelineEntry,
    session: NativeSessionInfo,
    hidden?: boolean,
    planOpen?: boolean,
    options?: {
      thinkingStreaming?: boolean;
      toolLive?: boolean;
      turnUsage?: NativeTurnUsage;
      supersededCards?: ReadonlySet<number>;
    },
  ): TemplateResult;
  abstract renderApprovalMode(session?: NativeSessionInfo): unknown;
  abstract renderPlan(entry: NativeTimelineEntry, open: boolean): unknown;
}
