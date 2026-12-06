import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { live } from 'lit/directives/live.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  type ChatMessage,
  type CopilotRuntimeSession,
  type CopilotStatusResult,
  type GatewayStatusResult,
  type GatewayVoiceSttCapability,
  type InteractiveCardReceipt,
  type InteractiveCardSegment,
  Methods,
  type NativeApprovalMode,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  nativeMultimodalCapabilities,
  type NativeProfileInfo,
  type NativeSessionCatalogResult,
  type NativeSessionCreateParams,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionReadParams,
  type NativeSessionReadResult,
  type NativeSessionResponse,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
  type NativeSessionTool,
  type NativeSessionTurnDiffResult,
  type NativeTurnUsage,
  type NativeWorkerHistoryScope,
  parseInteractiveCards,
  type QuickAskConfig,
  type QuickAskContext,
  reconcileQueuedCardReceipt,
  resolveQuickAsksForContext,
  type RunCreateParams,
  type RunCreateResult,
  type RunGetResult,
  type RunListRow,
  type TaskProgressResult,
  type TaskProgressStructured,
  viewListField,
  viewToggleMapField,
} from '@farmslot/protocol';
import {
  appendNativePage,
  NATIVE_FOLLOW_LATEST,
  nativeCommandLockSettled,
  nativeCommandText,
  type NativeContextFillMetrics,
  type NativeConversationCache,
  nativeConversationOmissionNotice,
  type NativeConversationState,
  nativeDeliveryLabel,
  nativeEntryPreview,
  type NativeFollow,
  nativeFollowGrew,
  nativeFollowLabel,
  nativeFollowScrolled,
  nativeHistoryCanAct,
  nativeHistoryQuery,
  nativeImplementableKey,
  nativeImplementPrompt,
  nativeImplementSession,
  nativeMessageCancelable,
  nativeMessageDropped,
  type NativeMessagePreview,
  nativeMessagePreview,
  nativeMessageShown,
  nativeMessageToggleLabel,
  nativeObservationQuery,
  nativePlanCopyLabel,
  nativePlanOpen,
  nativePlanStepMark,
  nativeSendLabel,
  nativeSteerAvailable,
  nativeTimeline,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeTimelineRows,
  nativeToolDiffText,
  nativeToolDisclosureKey,
  type NativeTranscript,
  nativeWatchTools,
  type NativeWork,
  nativeWork,
  observeNativeConversation,
  resolveNativeSessionContextFill,
  type ResourceQuery,
  resourceQuery,
  SUPERSEDED_READ_GRACE_MS,
} from '@farmslot/protocol/client-cache';
import {
  catalogForNativeRunners,
  defaultModelForRunner,
  nativeLaunchChoices,
  nativeLaunchContextKey,
  nativeLaunchModel,
  nativeLaunchModelSelection,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import '../shared/sleek-select.js';
import './chat-message.js';
import './native-interactive-card.js';
import '../diff-viewer/pierre-views.js';
import './native-workspace.js';
import './native-workspace-picker.js';
import './native-profiles.js';

import { gateway } from '../../gateway-client.js';
import { GatewayRequestTimeoutError } from '../../gateway-request-timeout.js';
import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceAccess,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { getState, subscribe } from '../../state.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import {
  getQuickAskConfig,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
} from '../../utils/quick-asks.js';
import { safeLsGet, safeLsRemove, safeLsSet } from '../../utils/storage.js';
import { resolvePathLinkTarget, splitFilePathPosition } from '../../utils/t3/fileLinks.js';
import { isAbsolutePath, workspaceRelativeFilePath } from '../../utils/t3/path.js';
import { buildHash, hashParams, navigateHash, parseHashRoute } from '../../utils/url-state.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import { readStored } from '../shared/read-current.js';
import {
  heldDataIsSaved,
  isSupersededRead,
  ResourceQueryController,
} from '../shared/resource-query-controller.js';

import type { ChatOpenFileDetail } from './chat-message.js';
import {
  type ConversationArtifactItem,
  extractConversationArtifacts,
  renderConversationArtifactsDrawer,
} from './native-artifacts-drawer.js';
import {
  type DraftNativeAttachment,
  extractFilesFromDataTransfer,
  renderAttachButton,
  renderComposerAttachmentStrip,
  renderMessageAttachments,
  uploadNativeAttachment,
  validateDraftAttachments,
} from './native-attachments.js';
import { draftWithContext, takeNativeChatContext } from './native-chat-context.js';
import {
  type NativeQueuedFollowUp,
  renderComposerActionButton,
  renderComposerStopButton,
  renderQueuedFollowUpsStrip,
  resolveCommandCenterComposerState,
  resolveNativeQueuedFollowUps,
} from './native-composer-actions.js';
import { renderContextFillPopover } from './native-context-meter-ui.js';
import {
  buildNativeDisplayRowsForMode,
  type NativeDisplayMode,
  nextNativeDisplayMode,
  readNativeDisplayMode,
  renderQuietTurnPill,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  resolveToolExpandedForMode,
  writeNativeDisplayMode,
} from './native-display-mode.js';
import type {
  NativeInteractiveCardSubmitDetail,
  NativeInteractiveCardSubmitOutcome,
} from './native-interactive-card.js';
import type { NativeProfileSelection } from './native-profiles.js';
import {
  buildNativeRunStripModel,
  type NativeRunStripModel,
  renderNativeRunProgressStrip,
  resolveNativeWorkerRunId,
  runProgressQueryTarget,
  selectMatchingTaskProgress,
} from './native-run-progress-model.js';
import {
  type NativeSessionCopilotTarget,
  renderNativeSessionHeader,
} from './native-session-header.js';
import {
  observeNativeConversationResource,
  observeNativeResource,
} from './native-session-observation.js';
import { renderNativeSessionRequest } from './native-session-request.js';
import {
  buildNativeSessionSteerChips,
  isSplitDrawerShortcutKey,
  type NativeSessionSteerChip,
} from './native-session-steer-model.js';
import {
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  nativeToolLiveTail,
  renderThinkingDrawer,
  renderToolInlineDiffs,
  renderToolTail,
  renderTurnTelemetryPill,
  resolveTurnUsageByEntryKey,
  summarizeToolDiffs,
} from './native-session-streaming.js';
import { nativeSessionStyles } from './native-session-styles.js';
import {
  buildCompactSlashPrompt,
  dispatchSlashCommand,
  matchSlashCommandQuery,
  type NativeSlashCommandSpec,
  renderSlashCommandMenu,
  selectSlashCommandItem,
} from './native-slash-commands.js';
import {
  assertNativeWorkerViewPage,
  nativeWorkerAttemptKey,
  nativeWorkerViewControl,
  nativeWorkerViewKey,
  nativeWorkerViewPin,
  type NativeWorkerViewTarget,
} from './native-worker-target.js';
import { type NativeSessionApi } from './native-workspace.js';
import type { NativeWorkspacePickDetail } from './native-workspace-picker.js';
import {
  isBrowserVoiceDictationSupported,
  mergeDictatedText,
  renderVoiceDictationBar,
  renderVoiceDictationButton,
  VoiceDictationController,
} from './voice-dictation-controller.js';

const INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY = 'farmslot:interactive-card-receipts:v1';
const MAX_PERSISTED_CARD_RECEIPTS = 200;
const DISPATCH_UNCERTAIN_MESSAGE = 'Dispatch status unknown — check Runs before retrying';
const activeDispatchReceipts = new Map<string, InteractiveCardReceipt>();
const cardReceiptListeners = new Set<() => void>();

function notifyCardReceiptListeners(): void {
  for (const listener of cardReceiptListeners) {
    listener();
  }
}

const CONFIRMED_PRE_ADMISSION_ERROR_CODES = new Set([
  'INVALID_PARAMS',
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'UNSUPPORTED',
  'CONFLICT',
  'RUN_ALREADY_ACTIVE',
  'VALIDATION_ERROR',
]);

function isConfirmedPreAdmissionRejection(cause: unknown): boolean {
  if (!(cause instanceof Error) || cause.name !== 'GatewayRequestError') return false;
  if (
    'code' in cause &&
    typeof cause.code === 'string' &&
    CONFIRMED_PRE_ADMISSION_ERROR_CODES.has(cause.code)
  ) {
    return true;
  }
  for (const field of ['data', 'details'] as const) {
    if (field in cause) {
      const payload: unknown = Reflect.get(cause, field);
      if (
        payload &&
        typeof payload === 'object' &&
        'admitted' in payload &&
        Reflect.get(payload, 'admitted') === false
      ) {
        return true;
      }
    }
  }
  return false;
}

function isPersistedCardReceipt(value: unknown): value is InteractiveCardReceipt {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!('phase' in value)) return false;
  if (value.phase === 'dismissed') return true;
  if (
    value.phase === 'queued' &&
    'commandId' in value &&
    typeof value.commandId === 'string' &&
    'summary' in value &&
    typeof value.summary === 'string'
  ) {
    return true;
  }
  if (value.phase === 'submitted' && 'summary' in value && typeof value.summary === 'string') {
    return true;
  }
  if (value.phase === 'dispatching' && 'summary' in value && typeof value.summary === 'string') {
    return true;
  }
  if (
    value.phase === 'dispatched' &&
    'runId' in value &&
    typeof value.runId === 'string' &&
    'summary' in value &&
    typeof value.summary === 'string'
  ) {
    return true;
  }
  if (
    value.phase === 'dispatch-uncertain' &&
    'summary' in value &&
    typeof value.summary === 'string' &&
    (!('message' in value) || value.message === undefined || typeof value.message === 'string')
  ) {
    return true;
  }
  return false;
}

function readRawPersistedCardReceipts(): Map<string, InteractiveCardReceipt> {
  const out = new Map<string, InteractiveCardReceipt>();
  try {
    const raw = safeLsGet(INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY);
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, receipt] = item;
      if (typeof key === 'string' && isPersistedCardReceipt(receipt)) {
        out.set(key, receipt);
      }
    }
  } catch {
    // Storage unavailable or malformed: degrade cleanly to empty in-memory map.
  }
  return out;
}

function loadPersistedCardReceipts(): Map<string, InteractiveCardReceipt> {
  const out = readRawPersistedCardReceipts();
  for (const [key, receipt] of out) {
    // If a full page reload occurred while `run.create` was in flight, no live promise remains in
    // `activeDispatchReceipts`; upgrade to locked uncertain status instead of hanging or reopening.
    if (receipt.phase === 'dispatching' && !activeDispatchReceipts.has(key)) {
      out.set(key, {
        phase: 'dispatch-uncertain',
        summary: receipt.summary,
        message: DISPATCH_UNCERTAIN_MESSAGE,
      });
    }
  }
  for (const [key, receipt] of activeDispatchReceipts) {
    out.set(key, receipt);
  }
  return out;
}

function isPinnedDispatchLock(receipt: InteractiveCardReceipt): boolean {
  return receipt.phase === 'dispatching' || receipt.phase === 'dispatch-uncertain';
}

function writePersistedCardReceipts(persisted: Map<string, InteractiveCardReceipt>): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    if (persisted.size > MAX_PERSISTED_CARD_RECEIPTS) {
      for (const [entryKey, receipt] of persisted) {
        if (persisted.size <= MAX_PERSISTED_CARD_RECEIPTS) break;
        if (isPinnedDispatchLock(receipt)) continue;
        persisted.delete(entryKey);
      }
    }
    return safeLsSet(
      INTERACTIVE_CARD_RECEIPTS_STORAGE_KEY,
      JSON.stringify([...persisted.entries()]),
    );
  } catch {
    return false;
  }
}

function savePersistedCardReceipt(key: string, receipt: InteractiveCardReceipt): boolean {
  if (!key || !isPersistedCardReceipt(receipt)) return false;
  const persisted = readRawPersistedCardReceipts();
  persisted.delete(key);
  persisted.set(key, receipt);
  return writePersistedCardReceipts(persisted);
}

function deletePersistedCardReceipt(key: string): void {
  if (!key) return;
  const persisted = readRawPersistedCardReceipts();
  if (!persisted.delete(key)) return;
  writePersistedCardReceipts(persisted);
}

type LocalCommand = {
  sessionId: string;
  executionNodeId?: string;
  generation: string;
  commandId: string;
  text: string;
  attachments?: NativeChatAttachmentRef[];
  origin?: 'composer' | 'card';
};

type ApprovalPolicy = Pick<NativeSessionInfo, 'approvalMode' | 'approvalModePending'>;

function sameApprovalPolicy(left: ApprovalPolicy, right: ApprovalPolicy): boolean {
  return (
    left.approvalMode === right.approvalMode &&
    left.approvalModePending === right.approvalModePending
  );
}

interface ApprovalReplayCheck {
  subscriptionId: string;
  session: NativeSessionInfo;
  error?: string;
}

interface ApprovalAcknowledgement {
  revision: number;
  subscriptionId?: string;
  observed?: NativeSessionInfo;
  confirmed: NativeSessionInfo;
  refreshRequested?: boolean;
  checkedReplay?: ApprovalReplayCheck;
}

/** Static preview reads that dev harnesses inject in place of the shared resource cache. */
export interface NativeSessionFixture {
  catalog(): Promise<NativeSessionCatalogResult>;
  list(): Promise<NativeSessionListResult>;
  read(params: NativeSessionReadParams): Promise<NativeSessionReadResult>;
  /** A preview that streams: history then follows this conversation cache instead of `read`. */
  conversations?: NativeConversationCache;
}

function timelineDistance(timeline: Element) {
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
}

const disclosureFields = {
  messages: viewListField('messages'),
  files: viewListField('turnFiles'),
  folds: viewToggleMapField('folds'),
};
function restoredFolds(values: Readonly<Record<string, boolean>>) {
  return new Map(
    Object.entries(values).flatMap(([key, open]) => {
      const value = Number(key);
      return Number.isSafeInteger(value) && value >= 0 ? [[value, open] as const] : [];
    }),
  );
}

@customElement('native-session-view')
export class NativeSessionView extends LitElement {
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  /** Fixture reads are supplied before connection; production always follows gateway authentication. */
  @property({ attribute: false }) fixture?: NativeSessionFixture;
  @property({ attribute: false }) worker?: NativeWorkerViewTarget;
  /** A configured singleton uses this launch policy, with the same composer and receipts. */
  @property({ attribute: false }) ensureSession?: () => Promise<NativeSessionInfo>;
  @property({ type: Boolean }) fixedTarget = false;
  @property({ type: Boolean, reflect: true }) compact = false;
  @property({ attribute: false }) quickAskContext?: QuickAskContext;
  @property({ type: Boolean }) hideQuickAsks = false;
  @property({ attribute: false }) messageContextPrefix?: string;
  @state() private quickAskConfig: QuickAskConfig = getQuickAskConfig();
  @property({ attribute: false }) copilotTarget?: NativeSessionCopilotTarget;
  @property() initialSessionId = '';
  @property() navigationRoute: 'native' | 'terminal' | 'copilot' = 'native';
  @property() initialExecutionNodeId = '';
  @property({ attribute: false }) gatewayStatus?: GatewayStatusResult | null;
  @state() private copilotSession: CopilotRuntimeSession | null = null;
  private readonly gatewayStatusQuery = new ResourceQueryController<GatewayStatusResult>(this);
  private readonly voiceDictation = new VoiceDictationController(this);
  private lastVoiceComposerScope = '';
  private readonly copilotQuery = new ResourceQueryController<CopilotStatusResult>(
    this,
    (state) => {
      this.copilotSession = this.copilotQuery.belongsToWorkspace
        ? (state.data?.session ?? null)
        : null;
    },
  );
  private catalogCurrent = false;
  private creatingAttempt?: { token: symbol; target?: string };
  private recoveredFirstPrompt?: {
    sessionId: string;
    text: string;
    previous: string;
    visible: string;
  };
  @state() private catalog?: NativeSessionCatalogResult;
  @state() private sessions: NativeSessionInfo[] = [];
  @state() private session?: NativeSessionInfo;
  @state() private selectedId = '';
  @state() private selectedNodeId = 'local';
  @state() private executionNodeId = 'local';
  @state() private unavailableNodes: NonNullable<
    NativeSessionListResult['unavailableExecutionNodes']
  > = [];
  @state() private creating = false;
  @state() private profile?: NativeProfileInfo;
  @state() private profileReady = true;
  private profileNodeId = 'local';
  private executionPicker = new ReviewDispatchViewModel({ context: { allowedActions: ['chat'] } });
  private get runner() {
    return this.executionPicker.selection!.runner;
  }
  private set runner(value: string) {
    this.executionPicker.setRunner(this.executionPicker.rows[0].id, value);
    this.requestUpdate();
  }
  private get model() {
    return (
      this.executionPicker.selection!.model ??
      defaultModelForRunner(this.runner, this.executionPicker.catalog) ??
      ''
    );
  }
  private set model(value: string) {
    this.executionPicker.setModel(this.executionPicker.rows[0].id, value || null);
    this.requestUpdate();
  }
  @state() private mode: 'default' | 'plan' = 'default';
  @state() private approvalMode: NativeApprovalMode = 'ask';
  @state() private cwd = '';
  @state() private customCwd = false;
  @state() private prompt = '';
  private launchUrlRestored = false;
  private globalStop?: () => void;
  private get launchChoices() {
    return this.catalog
      ? nativeLaunchChoices(this.catalog, getState().globalFilters, getState().fleet?.slots ?? [])
      : [];
  }
  private get launchSelectionKey() {
    const key = this.customCwd
      ? `custom:${this.executionNodeId}`
      : nativeLaunchContextKey({ cwd: this.cwd, executionNodeId: this.executionNodeId });
    return this.launchChoices.some((choice) => choice.key === key) ? key : '';
  }
  private get defaultLaunchChoice() {
    return this.launchChoices.find(
      (choice) =>
        !choice.unavailableReason &&
        (!this.initialExecutionNodeId || choice.executionNodeId === this.initialExecutionNodeId),
    );
  }
  private get launchReady() {
    return (
      !!this.cwd.trim() &&
      this.launchChoices.some(
        (choice) =>
          choice.executionNodeId === this.executionNodeId &&
          !choice.unavailableReason &&
          (this.customCwd
            ? choice.kind === 'custom'
            : choice.kind === 'workspace' && choice.cwd === this.cwd),
      )
    );
  }
  private chooseLaunch(value: string) {
    const previousNode = this.executionNodeId;
    const choice = this.launchChoices.find((entry) => entry.key === value);
    if (!choice || choice.unavailableReason) return;
    this.customCwd = choice.kind === 'custom';
    this.executionNodeId = choice.executionNodeId;
    this.cwd = choice.cwd;
    this.error = '';
    if (previousNode !== this.executionNodeId) {
      this.profile = undefined;
      this.profileReady = true;
      this.profileNodeId = this.executionNodeId;
    }
    this.syncLaunchUrl();
  }
  private chooseCustomLaunch(executionNodeId: string, cwd: string) {
    const previousNode = this.executionNodeId;
    const choice = this.launchChoices.find(
      (entry) => entry.kind === 'custom' && entry.executionNodeId === executionNodeId,
    );
    if (!choice || choice.unavailableReason) return;
    this.customCwd = true;
    this.executionNodeId = choice.executionNodeId;
    this.cwd = cwd.trim() || choice.cwd;
    this.error = '';
    if (previousNode !== this.executionNodeId) {
      this.profile = undefined;
      this.profileReady = true;
      this.profileNodeId = this.executionNodeId;
    }
    this.syncLaunchUrl();
  }
  private renderLaunchSummaryText() {
    const selected = this.launchChoices.find((choice) => choice.key === this.launchSelectionKey);
    const unavailableNode = this.catalog?.executionNodes?.find(
      (node) => node.executionNodeId === this.executionNodeId && node.unavailableReason,
    );
    const summaryParts = [
      selected ? `${selected.label} · ${selected.cwd}` : '',
      unavailableNode ? `${unavailableNode.executionNodeId} · Unavailable` : '',
    ].filter(Boolean);
    if (summaryParts.length === 0) {
      const first = this.launchChoices[0];
      if (first) {
        summaryParts.push(
          `${first.label} · ${first.cwd}${first.unavailableReason ? ' · Unavailable' : ''}`,
        );
      }
    }
    return summaryParts.length
      ? html`<span class="sr-only">${summaryParts.join(' — ')}</span>`
      : nothing;
  }
  private syncLaunchUrl() {
    if (
      this.worker ||
      this.compact ||
      this.selectedId ||
      this.fixture ||
      parseHashRoute().route !== this.navigationRoute
    )
      return;
    const params = hashParams();
    params.set('cwd', this.cwd);
    params.set('executionNodeId', this.executionNodeId);
    params.set('custom', String(this.customCwd));
    params.set('runner', this.runner);
    params.set('model', this.model);
    params.set('mode', this.mode);
    if (this.approvalMode === 'bypass') params.set('approvalMode', 'bypass');
    else params.delete('approvalMode');
    const effort = this.executionPicker.toSelection().effort;
    if (effort) params.set('effort', effort);
    else params.delete('effort');
    navigateHash(buildHash(this.navigationRoute, params), 'replace');
  }
  @state() private transcript: NativeTranscript = { events: [], cursor: 0 };
  @state() private historyScope?: NativeWorkerHistoryScope;
  @state() private receipts: NativeCommandReceipt[] = [];
  @state() private requests: NativeSessionEvent[] = [];
  @state() private draft = '';
  @state() private draftAttachments: DraftNativeAttachment[] = [];
  @state() private newSessionAttachments: DraftNativeAttachment[] = [];
  @state() private dragOver = false;
  private sentAttachmentPreviews = new Map<string, string>();
  @state() private localCommand?: LocalCommand;
  @state() private connected = false;
  @state() private caughtUp = false;
  @state() private busy = false;
  @state() private error = '';
  @state() private pollError = '';
  @state() private inventoryError = '';
  @state() private inventoryErrorCode?: string;
  @state() private catalogError = '';
  @state() private catalogErrorCode?: string;
  @state() private workspace = false;
  @state() private fullscreen = false;
  private readonly fullscreenChanged = () => {
    this.fullscreen = this.matches(':fullscreen');
  };
  private async toggleFullscreen() {
    try {
      if (this.matches(':fullscreen')) await document.exitFullscreen();
      else await this.requestFullscreen();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }
  @state() private responseAttempts = new Set<string>();
  @state() private invalidDelivery = false;
  private revision = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readUnavailableSince?: number;
  private savedHistoryBoundary?: ReturnType<typeof setTimeout>;
  private inventoryCurrent = false;
  @state() private inventoryUnsupported = false;
  @state() private catalogUnsupported = false;
  private unsubscribe?: () => void;
  private inventoryRevision = 0;
  private storageScope = '';
  private polling = false;
  private historyStop?: () => void;
  private inventoryStops: Array<() => void> = [];
  private ownerStop?: () => void;
  private runStop?: () => void;
  private runProgressStop?: () => void;
  private observedRunId?: string;
  private observedProgressKey?: string;
  private observedRunCache?: ReturnType<typeof getResourceCache>;
  private observedRunWorkspaceKey?: string;
  private observedProgressQuery?: ResourceQuery<TaskProgressResult>;
  private linkedRunProgressResult?: TaskProgressResult;
  private retiredProgressData?: TaskProgressResult;
  private runStripMemo?: {
    run: RunListRow | undefined;
    progress: TaskProgressStructured | null | undefined;
    expanded: boolean;
    model: NativeRunStripModel | null;
  };
  @state() private linkedRun?: RunListRow;
  @state() private linkedRunProgress?: TaskProgressStructured | null;
  @state() private linkedRunProgressStale = false;
  @state() private linkedRunProgressError = '';
  @state() private runStripExpanded = false;
  private historyQuery?: ResourceQuery<NativeSessionReadResult>;
  private historyTarget?: NativeSessionTargetParams;
  @state() private historyObservation: NativeConversationState = {
    status: 'loading',
  };
  private approvalAcknowledgement?: ApprovalAcknowledgement;
  private timelineEvents?: NativeSessionEvent[];
  private timelineEntries: ReturnType<typeof nativeTimeline> = [];
  /** Expanded message/command and tool keys, shared with the URL display-choice owner. */
  @state() private expandedMessages = new Set<string>();
  /** Manual expand/collapse toggles for thinking entries, keyed by entry sequence. */
  @state() private thinkingOpen = new Map<number, boolean>();
  /** Large inline tool diffs explicitly expanded by the reader, keyed by entry sequence. */
  @state() private expandedToolDiffs = new Set<number>();
  /** Activity groups (consecutive reads/searches) explicitly expanded, keyed by first entry key. */
  @state() private expandedActivityGroups = new Set<number>();
  /** User-selected conversation display density (`quiet` | `standard` | `verbose`). */
  @state() private displayMode: NativeDisplayMode = readNativeDisplayMode();
  /** Quiet-mode turn pills explicitly expanded by the reader, keyed by `turnKey`. */
  @state() private expandedQuietTurns = new Set<string>();
  /** Tool disclosures explicitly collapsed while in verbose mode. */
  @state() private collapsedVerboseTools = new Set<string>();
  /** Slash-command popup navigation state and local feedback notice. */
  @state() private slashActiveIndex = 0;
  @state() private slashDismissedDraft = '';
  @state() private slashNotice = '';
  /** Whether the conversation artifacts drawer is open. */
  @state() private artifactsDrawerOpen = false;
  /** Whether the context window fill popover is open. */
  @state() private contextPopoverOpen = false;
  /** Bounded single-entry last-known context occupancy for the active session across projection rollovers. */
  private retainedContextFill?: { scope: string; metrics: NativeContextFillMetrics };
  /** Explicit model prefilled by "New session here" so node-change reset in updated() preserves it. */
  private preservedLaunchModel?: { executionNodeId: string; runner: string; model: string };
  /** Temporarily highlighted entry key jumped to from the artifacts drawer. */
  @state() private highlightedArtifactEntryKey?: number;
  private artifactHighlightTimer?: ReturnType<typeof setTimeout>;
  private artifactsCache?: {
    entries: readonly NativeTimelineEntry[];
    receipts: ReadonlyMap<string, InteractiveCardReceipt>;
    sessionScope: string;
    items: ConversationArtifactItem[];
  };
  /** Explicit operator decision receipts for interactive cards, persisted across reloads per session/card key. */
  @state() private cardReceipts = loadPersistedCardReceipts();
  private supersededCardsCache?: { entries: readonly NativeTimelineEntry[]; keys: Set<number> };
  /** The proposed plan last copied, by entry key, and whether the copy worked. */
  @state() private planCopy?: { key: number; copied: boolean };
  /** Turn file diffs fetched, by `sequence:path`; a diff never changes, so each is fetched once. */
  @state() private turnDiffs = new Map<string, { diff?: string; error?: string }>();
  /** Turn files whose diff is open, by `sequence:path`. */
  @state() private openTurnFiles = new Set<string>();
  // A turn's changed files hide tests like every diff list. Native sessions carry no project,
  // so the default test globs apply.
  private readonly testFilter = new DiffTestFilterController(this);
  @state() private follow: NativeFollow = NATIVE_FOLLOW_LATEST;
  /** The selection the timeline DOM was last rendered for. */
  private renderedRevision = -1;

  private workEvents?: NativeSessionEvent[];
  private workState?: NativeWork;

  private timeline() {
    if (this.timelineEvents !== this.transcript.events) {
      this.timelineEvents = this.transcript.events;
      // Unchanged entries stay the same objects, so their rows and messages are not rendered again.
      this.timelineEntries = nativeTimeline(this.transcript.events, this.timelineEntries, {
        includeThinking: true,
      });
    }
    return this.timelineEntries;
  }

  /** The proposal Implement is offered on in this render (`nativeImplementableKey`). */
  private implementKey?: number;
  private rowsEntries?: NativeTimelineEntry[];
  private rows: NativeTimelineRow[] = [];
  private folds = new Map<number, Extract<NativeTimelineRow, { kind: 'work' }>>();
  private watchedTools = new Set<number>();
  /** Folds the reader opened or closed, by the key of the entry that ended the turn. */
  @state() private foldOpen = new Map<number, boolean>();

  private timelineRows() {
    const entries = this.timeline();
    if (this.rowsEntries !== entries) {
      this.rowsEntries = entries;
      this.rows = nativeTimelineRows(entries, this.rows);
      this.folds = new Map(
        this.rows.flatMap((row) => (row.kind === 'work' ? [[row.key, row] as const] : [])),
      );
    }
    nativeWatchTools(
      this.rows,
      this.watchedTools,
      Boolean(this.fixture) || this.historyObservation.status === 'ready',
    );
    return this.rows;
  }

  private foldIsOpen(key: number) {
    const fold = this.folds.get(key);
    return resolveFoldOpenForMode(key, fold, this.watchedTools, this.foldOpen, this.displayMode);
  }

  private applyDisplayMode(next: NativeDisplayMode, notice = '') {
    this.displayMode = next;
    writeNativeDisplayMode(next);
    this.collapsedVerboseTools = new Set();
    this.slashNotice = notice;
  }

  private cycleDisplayMode() {
    const next = nextNativeDisplayMode(this.displayMode);
    this.applyDisplayMode(next);
  }

  private toggleQuietTurn(turnKey: string) {
    const next = new Set(this.expandedQuietTurns);
    if (!next.delete(turnKey)) next.add(turnKey);
    this.expandedQuietTurns = next;
  }

  private handleSelectSlashCommand(spec: NativeSlashCommandSpec) {
    const action = selectSlashCommandItem(spec);
    if (action.kind === 'set-display-mode') {
      this.applyDisplayMode(action.mode, action.notice);
      this.draft = '';
      if (this.selectedId) safeLsRemove(this.sessionKey(`draft:${this.selectedId}`));
    } else if (action.kind === 'update-draft') {
      this.draft = action.draft;
      if (this.selectedId) safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
      this.slashNotice = action.notice ?? '';
    }
    this.slashActiveIndex = 0;
    this.slashDismissedDraft = '';
    const textarea = this.renderRoot?.querySelector<HTMLTextAreaElement>(
      '[data-testid="native-message"]',
    );
    textarea?.focus();
  }

  private scrollToArtifact(item: ConversationArtifactItem) {
    this.artifactsDrawerOpen = false;
    this.highlightedArtifactEntryKey = item.entryKey;
    if (this.artifactHighlightTimer) clearTimeout(this.artifactHighlightTimer);
    this.artifactHighlightTimer = setTimeout(() => {
      this.highlightedArtifactEntryKey = undefined;
    }, 1800);
    const escapedKey =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(item.cardKey)
        : item.cardKey.replace(/"/g, '\\"');
    const cardTarget = this.renderRoot?.querySelector<HTMLElement>(
      `native-interactive-card[data-card-key="${escapedKey}"]`,
    );
    const target =
      cardTarget ??
      this.renderRoot?.querySelector<HTMLElement>(`article[data-sequence="${item.entryKey}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  private cachedArtifacts(
    entries: readonly NativeTimelineEntry[],
    sessionScope: string,
  ): ConversationArtifactItem[] {
    if (
      this.artifactsCache &&
      this.artifactsCache.entries === entries &&
      this.artifactsCache.receipts === this.cardReceipts &&
      this.artifactsCache.sessionScope === sessionScope
    ) {
      return this.artifactsCache.items;
    }
    const items = extractConversationArtifacts(entries, {
      sessionScope,
      cardReceipts: this.cardReceipts,
    });
    this.artifactsCache = {
      entries,
      receipts: this.cardReceipts,
      sessionScope,
      items,
    };
    return items;
  }

  private work() {
    if (this.workEvents !== this.transcript.events) {
      this.workEvents = this.transcript.events;
      this.workState = nativeWork(this.transcript.events);
    }
    return this.workState;
  }

  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      disclosureFields.folds,
      () =>
        this.compact
          ? browserViewState.get(disclosureFields.folds)
          : Object.fromEntries(this.foldOpen),
      (values) => {
        if (!this.compact) this.foldOpen = restoredFolds(values);
      },
    ),
    viewBinding(
      disclosureFields.messages,
      () =>
        this.compact ? browserViewState.get(disclosureFields.messages) : [...this.expandedMessages],
      (value) => {
        if (!this.compact) this.expandedMessages = new Set(value);
      },
    ),
    viewBinding(
      disclosureFields.files,
      () => (this.compact ? browserViewState.get(disclosureFields.files) : [...this.openTurnFiles]),
      (value) => {
        if (!this.compact) this.openTurnFiles = new Set(value);
      },
    ),
  ]);

  static styles = nativeSessionStyles;

  protected willUpdate() {
    const nextVoiceScope = this.currentVoiceComposerScope();
    if (
      this.lastVoiceComposerScope &&
      this.lastVoiceComposerScope !== nextVoiceScope &&
      this.voiceDictation.active
    ) {
      this.voiceDictation.cancel();
    }
    this.lastVoiceComposerScope = nextVoiceScope;
    if (!this.connected || this.pollError || this.inventoryError || this.catalogError)
      this.readUnavailableSince ??= Date.now();
    else if (
      isSupersededRead(this.historyObservation.error) ||
      (this.worker || this.compact
        ? this.historyObservation.status === 'ready'
        : this.inventoryCurrent &&
          this.catalogCurrent &&
          (!this.selectedId || this.historyObservation.status === 'ready'))
    )
      this.readUnavailableSince = undefined;
    clearTimeout(this.savedHistoryBoundary);
    const observation = this.historyObservation;
    if (
      this.connected &&
      observation.status === 'stale' &&
      observation.data !== undefined &&
      observation.observedAt !== undefined &&
      isSupersededRead(observation.error) &&
      !heldDataIsSaved(observation, this.connected)
    ) {
      // Re-evaluate action controls once when held history becomes saved. Age ticks stay in the row.
      this.savedHistoryBoundary = setTimeout(
        () => {
          if (this.isConnected) this.requestUpdate();
        },
        observation.observedAt + SUPERSEDED_READ_GRACE_MS - Date.now(),
      );
    }
  }

  protected override updated(changed: PropertyValues): void {
    try {
      this.renderedRevision = this.revision;
      this.scrollStreamingTails();
      if (changed.has('requests'))
        this.revealNewRequests(changed.get('requests') as NativeSessionEvent[] | undefined);
      if (
        !this.fixture &&
        !this.compact &&
        parseHashRoute().route === this.navigationRoute &&
        !this.worker &&
        !this.selectedId &&
        this.catalog &&
        !this.launchUrlRestored
      ) {
        this.launchUrlRestored = true;
        const params = hashParams();
        const requestedRunner = params.get('runner');
        if (
          requestedRunner &&
          this.catalog.runners.some((entry) => entry.runner === requestedRunner)
        )
          this.runner = requestedRunner;
        const requestedModel = params.get('model');
        const runner = this.executionPicker.catalog.runners.find(
          (entry) => entry.id === this.runner,
        );
        if (requestedModel) this.model = nativeLaunchModel(runner, requestedModel);
        this.mode = params.get('mode') === 'plan' ? 'plan' : 'default';
        this.approvalMode = params.get('approvalMode') === 'bypass' ? 'bypass' : 'ask';
        const effort = params.get('effort');
        const row = this.executionPicker.rows[0];
        if (effort && row && runner?.efforts.includes(effort))
          this.executionPicker.setEffort(row.id, effort);
      }

      if (
        changed.has('initialSessionId') &&
        changed.get('initialSessionId') &&
        !this.initialSessionId &&
        this.connected &&
        !this.worker
      )
        this.select('');
      if (
        (changed.has('initialSessionId') || changed.has('initialExecutionNodeId')) &&
        this.initialSessionId &&
        (this.initialExecutionNodeId || this.compact) &&
        this.connected &&
        !this.worker &&
        (this.selectedId !== this.initialSessionId ||
          this.selectedNodeId !== (this.initialExecutionNodeId || 'local'))
      )
        this.select(this.initialSessionId, this.initialExecutionNodeId || 'local');
      if (
        (changed.has('profile') || changed.has('catalog') || changed.has('executionNodeId')) &&
        this.catalog
      ) {
        this.executionPicker.setCatalog(
          catalogForNativeRunners(
            this.catalog.runners.filter(
              (runner) => !this.profile || runner.runner === this.profile.runner,
            ),
            undefined,
            this.executionNodeId,
          ),
        );
        // Another node may not list the previous model or saved global default.
        const row = this.executionPicker.rows[0];
        const preserved = this.preservedLaunchModel;
        this.preservedLaunchModel = undefined;
        const keepPrefilledModel =
          preserved &&
          preserved.executionNodeId === this.executionNodeId &&
          preserved.runner === row?.selection.runner &&
          preserved.model === row?.selection.model;
        if (
          changed.has('executionNodeId') &&
          !keepPrefilledModel &&
          row?.selection.model &&
          !nativeLaunchModelSelection(
            this.executionPicker.catalog.runners.find(
              (option) => option.id === row.selection.runner,
            ),
            row.selection.model,
            true,
          )
        ) {
          const runner = this.executionPicker.catalog.runners.find(
            (option) => option.id === row.selection.runner,
          );
          this.executionPicker.setModel(row.id, runner?.defaultModel ?? null);
        }
      }
      if (
        (changed.has('worker') || changed.has('fixedTarget') || changed.has('compact')) &&
        this.isConnected
      ) {
        this.syncRunProgressObservation();
        this.syncCopilotObservation();
      }
      if (!changed.has('worker') || !this.isConnected) return;
      const previous = changed.get('worker') as NativeWorkerViewTarget | undefined;
      if (
        this.worker &&
        (!previous || nativeWorkerViewKey(previous) !== nativeWorkerViewKey(this.worker))
      )
        this.select(this.worker.binding.sessionId, this.worker.binding.executionNodeId);
      else if (this.worker && previous?.binding.generation !== this.worker.binding.generation)
        this.schedule(0);
      else if (!this.worker && previous) void this.connect();
    } finally {
      this.dispatchEvent(
        new CustomEvent('native-command-readiness', { bubbles: true, composed: true }),
      );
    }
  }

  private get workerControl() {
    if (this.historyScope?.released) return undefined;
    return this.worker ? nativeWorkerViewControl(this.worker, this.session) : undefined;
  }

  private get inputAllowed() {
    const approval = this.currentApprovalAcknowledgement;
    return (
      this.historyCurrent &&
      !this.session?.approvalModePending &&
      (!approval || this.session === approval.confirmed) &&
      (!this.worker || Boolean(this.workerControl))
    );
  }

  private get currentApprovalAcknowledgement() {
    const approval = this.approvalAcknowledgement;
    return approval?.revision === this.revision ? approval : undefined;
  }

  private get historyCurrent() {
    if (this.fixture && !this.fixture.conversations) return this.caughtUp;
    const state = this.historyObservation;
    return (
      nativeHistoryCanAct(state, this.historyObservation.data, this.connected) &&
      state?.data?.session === this.session
    );
  }

  private observeHistory() {
    this.historyStop?.();
    this.historyStop = undefined;
    this.historyQuery = undefined;
    this.historyTarget = undefined;
    const conversations = this.fixture?.conversations;
    if (!this.selectedId || (this.fixture && !conversations)) return;
    const owner = conversations ? undefined : getResourceNativeOwnerId();
    if (!conversations && !owner) return;
    const revision = this.revision;
    const target: NativeSessionTargetParams = {
      sessionId: this.selectedId,
      executionNodeId: this.selectedNodeId,
      ...(this.worker ? { worker: nativeWorkerViewPin(this.worker) } : {}),
    };
    this.historyTarget = target;
    if (owner) this.historyQuery = nativeHistoryQuery(target, owner);
    const changed = (state: NativeConversationState) => {
      if (!this.isConnected || revision !== this.revision) return;
      const before = this.timeline().length;
      const page = state.data;
      const approval = this.currentApprovalAcknowledgement;
      if (
        page &&
        approval &&
        state.subscriptionId === approval.subscriptionId &&
        page.session === approval.observed
      ) {
        this.session = approval.confirmed;
        this.historyObservation = { ...state, data: { ...page, session: approval.confirmed } };
      } else {
        // Keep Send fenced across stale or conflicting observations. A same-subscription
        // frame can be delayed or can skip the confirmed policy during metadata batching.
        if (
          !approval ||
          (page &&
            (page.session.generation !== approval.confirmed.generation ||
              (state.status === 'ready' &&
                !page.session.approvalModePending &&
                page.session.approvalMode === approval.confirmed.approvalMode)))
        )
          this.approvalAcknowledgement = undefined;
        this.historyObservation = state;
        this.session = page?.session;
      }
      this.transcript = { events: page?.events ?? [], cursor: page?.cursor ?? 0 };
      this.historyScope = page?.scope;
      this.receipts = page?.commands ?? [];
      this.requests = page?.pendingRequests ?? [];
      this.reconcileQueuedCardReceipts();
      this.caughtUp = state.status === 'ready' && !!page && !page.hasMore;
      this.pollError = isSupersededRead(state.error) ? '' : (state.error?.message ?? '');
      if (page && this.caughtUp)
        for (const event of page.events) {
          if (event.type === 'approval.resolved' && event.request) {
            safeLsRemove(this.sessionKey(`response:${event.sessionId}:${event.request.id}`));
            this.responseAttempts = new Set(
              [...this.responseAttempts].filter((id) => id !== event.request?.id),
            );
          }
        }
      if (this.caughtUp && page && this.localCommand) {
        const receipt = page.commands.find(
          (item) =>
            item.commandId === this.localCommand?.commandId &&
            item.generation === this.localCommand?.generation,
        );
        if (
          nativeCommandLockSettled(this.localCommand, page.session.generation, receipt, page.events)
        )
          this.releaseLocalCommand(receipt);
      }
      this.followTimeline(before);
      this.refreshConflictingApprovalHistory();
    };
    this.historyStop = conversations
      ? observeNativeConversation({ conversations }, target, changed)
      : observeNativeConversationResource(target, changed);
  }

  private refreshConflictingApprovalHistory() {
    const approval = this.currentApprovalAcknowledgement;
    const session = this.session;
    const subscriptionId = this.historyObservation.subscriptionId;
    if (
      !approval ||
      !session ||
      !subscriptionId ||
      !this.historyCurrent ||
      session === approval.confirmed
    )
      return;
    const target = this.historyTarget;
    const conversations = this.fixture?.conversations ?? getResourceCache()?.conversations;
    if (!target || !conversations) return;

    // Another viewer can keep the original gateway journal open. A replacement viewer
    // that disagrees with the acknowledgement needs independent host verification.
    if (subscriptionId !== approval.subscriptionId) {
      const checked = approval.checkedReplay;
      if (
        checked?.subscriptionId === subscriptionId &&
        sameApprovalPolicy(checked.session, session)
      ) {
        if (!this.pollError && checked.error) this.pollError = checked.error;
        return;
      }
      const check = { subscriptionId, session };
      approval.checkedReplay = check;
      void this.reconcileApprovalHistory(approval, check, conversations, target);
      return;
    }
    if (approval.refreshRequested) return;
    approval.refreshRequested = true;
    // Retry notifies observers while detaching. Let the current notification finish first.
    queueMicrotask(() => {
      if (!this.isConnected || this.currentApprovalAcknowledgement !== approval) return;
      if (
        this.historyCurrent &&
        this.historyObservation.subscriptionId === subscriptionId &&
        this.session !== approval.confirmed
      )
        conversations.retry(target);
      else approval.refreshRequested = false;
    });
  }

  private async reconcileApprovalHistory(
    approval: ApprovalAcknowledgement,
    check: ApprovalReplayCheck,
    conversations: NativeConversationCache,
    target: NativeSessionTargetParams,
  ) {
    const { subscriptionId, session: replay } = check;
    const replayIsCurrent = () =>
      this.isConnected &&
      this.currentApprovalAcknowledgement === approval &&
      approval.checkedReplay === check &&
      this.historyCurrent &&
      this.historyObservation.subscriptionId === subscriptionId &&
      this.session?.generation === replay.generation &&
      this.session.ownerPrincipalId === replay.ownerPrincipalId &&
      sameApprovalPolicy(this.session, replay);
    try {
      const host = await conversations.readSessionFromHost(target);
      // A verified pending change still fences Send and can now be retried explicitly.
      if (replayIsCurrent() && sameApprovalPolicy(host, replay)) {
        this.approvalAcknowledgement = undefined;
        this.requestUpdate();
      }
    } catch (error) {
      // The stream can still settle the acknowledgement. The history Retry button
      // can also attach a new viewer and check the returned policy again.
      if (replayIsCurrent()) {
        check.error = error instanceof Error ? error.message : String(error);
        this.pollError = check.error;
      }
    }
  }

  /** Releases the sent message; one the host failed without submitting goes back to the composer. */
  private releaseLocalCommand(receipt?: NativeCommandReceipt) {
    const command = this.localCommand;
    const text = command?.text;
    safeLsRemove(this.sessionKey(`command:${this.selectedId}`));
    safeLsRemove(this.legacyCopilotSessionKey(`command:${this.selectedId}`));
    this.localCommand = undefined;
    this.reconcileQueuedCardReceipts(receipt ? [receipt] : undefined);
    if (!text || !nativeMessageDropped(receipt) || command?.origin === 'card') return;
    this.draft = [text, this.draft.trim()].filter(Boolean).join('\n\n');
    safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
  }

  private readonly syncCardReceipts = () => {
    this.cardReceipts = loadPersistedCardReceipts();
  };

  private recordCardReceipt(cardKey: string, receipt: InteractiveCardReceipt) {
    this.cardReceipts = new Map(this.cardReceipts).set(cardKey, receipt);
    savePersistedCardReceipt(cardKey, receipt);
  }

  private reconcileQueuedCardReceipts(extraReceipts?: readonly NativeCommandReceipt[]) {
    if (!this.cardReceipts?.size) return;
    const activeNode = this.session?.executionNodeId ?? this.selectedNodeId;
    const activeSessionId = this.session?.id ?? this.selectedId;
    if (!activeSessionId) return;
    const activePrefix = `${activeNode}:${activeSessionId}:`;
    const commands = extraReceipts ? [...this.receipts, ...extraReceipts] : this.receipts;
    let changed = false;
    const next = new Map(this.cardReceipts);
    for (const [key, receipt] of this.cardReceipts) {
      if (receipt.phase !== 'queued' || !key.startsWith(activePrefix)) continue;
      const reconciled = reconcileQueuedCardReceipt(receipt, commands, this.transcript.events);
      if (reconciled !== receipt) {
        changed = true;
        if (reconciled) {
          next.set(key, reconciled);
          savePersistedCardReceipt(key, reconciled);
        } else {
          next.delete(key);
          deletePersistedCardReceipt(key);
        }
      }
    }
    if (changed) this.cardReceipts = next;
  }

  /** A reader at the end keeps new output in view; one who scrolled up counts what arrived. */
  private followTimeline(before: number) {
    // The DOM still shows the last render: opening an entry may have moved the reader off the end.
    const timeline = this.renderRoot.querySelector('.timeline');
    if (timeline && this.renderedRevision === this.revision)
      this.follow = nativeFollowScrolled(this.follow, timelineDistance(timeline));
    this.follow = nativeFollowGrew(this.follow, this.timeline().length - before);
    if (this.follow.following) void this.updateComplete.then(() => this.scrollTimelineToEnd());
  }

  private readonly timelineScrolled = (event: Event) => {
    this.follow = nativeFollowScrolled(
      this.follow,
      timelineDistance(event.currentTarget as Element),
    );
  };

  private renderJumpLatest() {
    const label = nativeFollowLabel(this.follow);
    return label
      ? html`<button
          class="jump-latest"
          data-testid="native-jump-latest"
          @click=${() => {
            this.follow = NATIVE_FOLLOW_LATEST;
            this.scrollTimelineToEnd();
          }}
        >
          ${label}
        </button>`
      : nothing;
  }

  private scrollStreamingTails() {
    if (typeof this.renderRoot?.querySelectorAll !== 'function') return;
    for (const box of this.renderRoot.querySelectorAll<HTMLElement>(
      '.tool-live-tail, .thinking-card.streaming .thinking-body',
    )) {
      if (box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight;
    }
  }

  private renderEntry(
    entry: NativeTimelineEntry,
    session: NativeSessionInfo,
    hidden = false,
    planOpen = true,
    options?: {
      thinkingStreaming?: boolean;
      toolLive?: boolean;
      turnUsage?: NativeTurnUsage;
      supersededCard?: boolean;
    },
  ) {
    const proposal = entry.event.plan?.kind === 'proposal';
    const unfinishedTool = entry.kind === 'tool' && isToolEntryInProgress(entry);
    const toolLive =
      unfinishedTool &&
      (options?.toolLive !== undefined
        ? options.toolLive
        : !['closed', 'failed', 'idle'].includes(session.state));
    const toolTail =
      !hidden && unfinishedTool
        ? nativeToolLiveTail(entry.event.tool, { live: toolLive })
        : undefined;
    const diffSummary =
      !hidden && entry.kind === 'tool' ? summarizeToolDiffs(entry.event.tool?.diffs) : undefined;
    const thinkingStreaming = options?.thinkingStreaming ?? false;
    const turnUsage = options ? options.turnUsage : entry.usage;
    const toolExpanded =
      entry.kind === 'tool'
        ? resolveToolExpandedForMode(
            entry.key,
            this.displayMode,
            this.expandedMessages,
            this.collapsedVerboseTools,
          )
        : false;
    const highlighted = this.highlightedArtifactEntryKey === entry.key;
    return html`<article
      class="${entry.kind}${proposal ? ' proposal' : ''}${highlighted ? ' artifact-highlight' : ''}"
      data-sequence=${entry.key}
      ?hidden=${hidden}
    >
      ${hidden
        ? nothing
        : entry.kind === 'thinking'
          ? renderThinkingDrawer({
              entry,
              streaming: thinkingStreaming,
              open: resolveThinkingOpenForMode(
                entry.key,
                thinkingStreaming,
                this.thinkingOpen,
                this.displayMode,
              ),
              onToggle: (key, nextOpen) => {
                this.thinkingOpen = new Map(this.thinkingOpen).set(key, nextOpen);
              },
            })
          : entry.kind === 'tool'
            ? html`<details
                  .open=${toolExpanded}
                  @toggle=${(event: Event) => {
                    const details = event.currentTarget as HTMLDetailsElement;
                    const key = nativeToolDisclosureKey(entry.key);
                    if (this.displayMode === 'verbose') {
                      const currentlyOpen = !this.collapsedVerboseTools.has(key);
                      if (details.open === currentlyOpen) return;
                      const next = new Set(this.collapsedVerboseTools);
                      if (details.open) next.delete(key);
                      else next.add(key);
                      this.collapsedVerboseTools = next;
                      return;
                    }
                    if (details.open === this.expandedMessages.has(key)) return;
                    const next = new Set(this.expandedMessages);
                    if (details.open) next.add(key);
                    else next.delete(key);
                    this.expandedMessages = next;
                  }}
                >
                  <summary>
                    ${entry.text} ·
                    ${entry.event.type === 'tool.started'
                      ? toolLive
                        ? 'Started'
                        : 'Stopped'
                      : (entry.event.tool?.status ?? 'Finished')}${diffSummary
                      ? html`<span class="tool-diff-stats">${diffSummary.label}</span>`
                      : nothing}
                  </summary>
                  ${toolExpanded
                    ? this.renderToolBody(entry.event.tool, {
                        skipDiffs: Boolean(diffSummary),
                        skipCommand: Boolean(toolTail),
                      })
                    : nothing}
                </details>
                ${toolTail ? renderToolTail(toolTail, toolLive) : nothing}
                ${diffSummary
                  ? renderToolInlineDiffs({
                      entryKey: entry.key,
                      tool: entry.event.tool,
                      summary: diffSummary,
                      testFilter: this.testFilter,
                      diffExpanded: this.expandedToolDiffs.has(entry.key),
                      onToggleDiff: (key) => {
                        const next = new Set(this.expandedToolDiffs);
                        if (!next.delete(key)) next.add(key);
                        this.expandedToolDiffs = next;
                      },
                    })
                  : nothing}`
            : entry.kind === 'plan'
              ? this.renderPlan(entry, planOpen)
              : entry.kind === 'changes'
                ? this.renderTurnChanges(entry)
                : html`<span class="meta"
                      >${entry.kind === 'user'
                        ? 'You'
                        : entry.kind === 'assistant'
                          ? session.runner
                          : entry.event.at}</span
                    >
                    <div class="text">
                      ${entry.kind === 'user'
                        ? renderMessageAttachments(
                            entry.event.attachments,
                            this.sentAttachmentPreviews,
                          )
                        : nothing}
                      ${entry.kind === 'assistant'
                        ? this.renderAssistantContent(entry, options?.supersededCard ?? false)
                        : entry.text
                          ? this.renderMessageBody(
                              entry.text,
                              nativeEntryPreview(entry),
                              entry.event.commandId ?? String(entry.key),
                            )
                          : nothing}
                    </div>
                    ${entry.event.type === 'error' && entry.event.data
                      ? html`<details>
                          <summary>Error details</summary>
                          <pre>${JSON.stringify(entry.event.data, null, 2)}</pre>
                        </details>`
                      : nothing}
                    ${entry.kind === 'assistant' || entry.kind === 'status'
                      ? renderTurnTelemetryPill(turnUsage)
                      : nothing}`}
    </article>`;
  }

  /** Parsed interactive card segments cached per entry so unrelated rerenders preserve card edits. */
  private readonly parsedCardCache = new WeakMap<
    NativeTimelineEntry,
    {
      text: string;
      segments: InteractiveCardSegment[];
      messages: Map<number, ChatMessage>;
    }
  >();

  private cachedAssistantSegments(entry: NativeTimelineEntry) {
    const cached = this.parsedCardCache.get(entry);
    if (cached && cached.text === entry.text) return cached;
    const segments = parseInteractiveCards(entry.text);
    const messages = new Map<number, ChatMessage>();
    segments.forEach((segment, index) => {
      if (segment.type === 'markdown') {
        messages.set(index, {
          id: `${entry.event.sessionId}:${entry.key}:md:${index}`,
          role: 'assistant',
          content: segment.text,
          timestamp: entry.event.at,
        });
      }
    });
    const next = { text: entry.text, segments, messages };
    this.parsedCardCache.set(entry, next);
    return next;
  }

  private resolveSupersededCards(entries: readonly NativeTimelineEntry[]): Set<number> {
    if (this.supersededCardsCache?.entries === entries) {
      return this.supersededCardsCache.keys;
    }
    const keys = new Set<number>();
    let seenLaterTurnOrCard = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (
        entry.kind === 'assistant' &&
        this.cachedAssistantSegments(entry).segments.some((segment) => segment.type === 'card')
      ) {
        if (seenLaterTurnOrCard) keys.add(entry.key);
        seenLaterTurnOrCard = true;
      } else if (entry.kind === 'user') {
        seenLaterTurnOrCard = true;
      }
    }
    this.supersededCardsCache = { entries, keys };
    return keys;
  }

  private renderAssistantContent(entry: NativeTimelineEntry, supersededCard: boolean) {
    const cached = this.cachedAssistantSegments(entry);
    if (!cached.segments.some((segment) => segment.type === 'card')) {
      return this.renderMarkdown(entry, entry.text);
    }
    const disabledReason = !this.connected
      ? 'Disconnected'
      : !this.canSend
        ? 'Session busy or unavailable'
        : '';
    const canDirectDispatch = this.connected && !this.worker;
    const sessionScope = `${this.session?.executionNodeId ?? this.selectedNodeId}:${this.session?.id ?? entry.event.sessionId}`;
    return cached.segments.map((segment, segIndex) => {
      if (segment.type === 'markdown') {
        const message = cached.messages.get(segIndex)!;
        return html`<chat-message
          .message=${message}
          ?fileLinks=${this.workspaceAllowed}
        ></chat-message>`;
      }
      const cardKey = `${sessionScope}:${entry.key}:${segment.index}`;
      return html`<native-interactive-card
        data-card-key=${cardKey}
        .card=${segment.card}
        .cardKey=${cardKey}
        .receipt=${this.cardReceipts.get(cardKey)}
        ?superseded=${supersededCard}
        ?disabled=${!this.canSend}
        .disabledReason=${disabledReason}
        .modelCatalog=${this.executionPicker.catalog}
        .discoverModels=${!this.fixture}
        .onSubmitReply=${(detail: NativeInteractiveCardSubmitDetail) =>
          this.handleInteractiveCardSubmit(cardKey, detail)}
        .onDispatch=${canDirectDispatch
          ? (params: RunCreateParams) => this.handleInteractiveCardDispatch(cardKey, params)
          : undefined}
        @card-dismiss=${() => {
          this.recordCardReceipt(cardKey, { phase: 'dismissed' });
        }}
      ></native-interactive-card>`;
    });
  }

  /** Each entry's message, the same object while its text is unchanged, so Lit skips it. */
  private readonly chatMessages = new WeakMap<NativeTimelineEntry, ChatMessage>();

  private renderMarkdown(entry: NativeTimelineEntry, content: string) {
    let message = this.chatMessages.get(entry);
    if (message?.content !== content) {
      message = {
        id: `${entry.event.sessionId}:${entry.key}`,
        role: 'assistant',
        content,
        timestamp: entry.event.at,
      };
      this.chatMessages.set(entry, message);
    }
    return html`<chat-message
      .message=${message}
      ?fileLinks=${this.workspaceAllowed}
    ></chat-message>`;
  }

  /**
   * A checklist shows its steps while its turn runs, then folds to its progress unless the reader
   * watched it run. A proposed plan is a card: markdown, collapsed when long, with a copy action.
   */
  private renderPlan(entry: NativeTimelineEntry, open: boolean) {
    const plan = entry.event.plan!;
    if (plan.kind === 'checklist')
      return html`<details ?open=${open}>
        <summary>Plan · ${entry.text}</summary>
        ${plan.text
          ? html`<div class="text"><span class="body">${plan.text}</span></div>`
          : nothing}
        <ol class="plan-steps">
          ${plan.steps.map(
            (step) =>
              html`<li class=${step.status} data-mark=${nativePlanStepMark(step.status)}>
                ${step.text}
              </li>`,
          )}
        </ol>
      </details>`;
    const copied = this.planCopy?.key === entry.key ? this.planCopy.copied : undefined;
    return html`<span class="meta">Proposed plan</span>
      <div class="text">
        ${this.renderMessageBody(
          entry.text,
          nativeEntryPreview(entry),
          `plan:${entry.key}`,
          (text) => this.renderMarkdown(entry, text),
        )}
      </div>
      <button
        class="plan-copy"
        data-testid="native-plan-copy"
        @click=${() =>
          copyTextToClipboard(plan.text).then(
            () => (this.planCopy = { key: entry.key, copied: true }),
            () => (this.planCopy = { key: entry.key, copied: false }),
          )}
      >
        ${nativePlanCopyLabel(copied)}
      </button>
      ${this.implementKey === entry.key
        ? html`<button
            class="plan-copy"
            data-testid="native-plan-implement"
            ?disabled=${this.busy || !this.connected}
            @click=${() => void this.implement(plan.text)}
          >
            Implement
          </button>`
        : this.compact &&
            this.session &&
            nativeImplementableKey(
              this.session,
              this.rows,
              this.requests,
              Boolean(this.localCommand),
            ) === entry.key
          ? html`<span class="meta" data-testid="native-plan-open-full-hint"
              >Open full to implement this plan.</span
            >`
          : nothing}`;
  }

  /** What a turn changed in the working tree; each file opens its diff between the turn's checkpoints. */
  private renderTurnChanges(entry: NativeTimelineEntry) {
    const changes = entry.event.changes!;
    if (!changes.files.length) return html`<span class="meta">${entry.text}</span>`;
    const split = this.testFilter.split(
      changes.files.map((file) => ({
        file,
        path: file.path,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
      })),
    );
    return html`<details>
      <summary>${entry.text}</summary>
      ${this.testFilter.renderControls(split.summary)}
      <ul class="turn-files">
        ${split.visible.map(({ file }) => {
          const key = `${entry.event.sequence}:${file.path}`;
          const opened = this.openTurnFiles.has(key);
          const fetched = this.turnDiffs.get(key);
          return html`<li>
            <button
              class="turn-file"
              data-testid="native-turn-file"
              aria-expanded=${opened ? 'true' : 'false'}
              @click=${(event: Event) =>
                void this.toggleInPlace(event.currentTarget, opened, () =>
                  this.toggleTurnDiff(entry.event.sequence, file.path),
                )}
            >
              ${file.status === 'added'
                ? 'Added'
                : file.status === 'deleted'
                  ? 'Deleted'
                  : 'Changed'}
              ${file.path}
              ${file.additions === undefined
                ? nothing
                : html`<span class="meta">+${file.additions} −${file.deletions}</span>`}
            </button>
            ${!opened
              ? nothing
              : fetched?.diff
                ? html`<pierre-diff-view
                    .filename=${file.path}
                    .diff=${fetched.diff}
                  ></pierre-diff-view>`
                : html`<p class="meta">
                    ${fetched?.error ??
                    (fetched?.diff === ''
                      ? 'No text changes (a binary or mode change).'
                      : 'Loading…')}
                  </p>`}
          </li>`;
        })}
      </ul>
    </details>`;
  }

  private toggleTurnDiff(sequence: number, path: string) {
    const key = `${sequence}:${path}`;
    const open = new Set(this.openTurnFiles);
    if (open.delete(key)) {
      this.openTurnFiles = open;
      return;
    }
    this.openTurnFiles = open.add(key);
    const session = this.session;
    // A fetched or pending diff is kept; a failed fetch is tried again when the file is reopened.
    const known = this.turnDiffs.get(key);
    if (!session || (known && !known.error)) return;
    const revision = this.revision;
    const settle = (value: { diff?: string; error?: string }) => {
      if (revision === this.revision) this.turnDiffs = new Map(this.turnDiffs).set(key, value);
    };
    this.turnDiffs = new Map(this.turnDiffs).set(key, {});
    const applyStored = (result: NativeSessionTurnDiffResult) => settle({ diff: result.diff });
    readStored<NativeSessionTurnDiffResult>(
      resourceQuery<NativeSessionTurnDiffResult>(Methods.NATIVE_SESSION_TURN_DIFF, {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        sequence,
        path,
        ...(this.worker ? { worker: this.workerControl } : {}),
      }),
      applyStored,
    ).then(applyStored, (error: unknown) => settle({ error: (error as Error).message }));
  }

  /** A command shows what it ran and its last lines, its raw input and output one tap away. */
  private renderToolBody(
    tool: NativeSessionTool | undefined,
    options?: { skipDiffs?: boolean; skipCommand?: boolean },
  ) {
    const raw = html`<pre>
${JSON.stringify(
        {
          ...(tool?.input !== undefined ? { input: tool.input } : {}),
          ...(tool?.output !== undefined ? { output: tool.output } : {}),
        },
        null,
        2,
      )}</pre
    >`;
    const command = options?.skipCommand ? undefined : nativeCommandText(tool);
    const diffs = this.testFilter.split(
      (tool?.diffs ?? []).map((diff) => ({ diff, path: diff.path, additions: 0, deletions: 0 })),
    );
    const changes =
      !options?.skipDiffs && tool?.diffs?.length
        ? html`<section data-testid="native-tool-diffs">
            ${this.testFilter.renderControls(diffs.summary)}
            ${diffs.visible.map(
              ({ diff }) =>
                html`<pierre-diff-view
                  .filename=${diff.path}
                  .diff=${nativeToolDiffText(diff)}
                ></pierre-diff-view>`,
            )}
          </section>`
        : nothing;
    return command
      ? html`<pre>${command}</pre>
          ${changes}
          <details>
            <summary>Raw input and output</summary>
            ${raw}
          </details>`
      : html`${changes}${raw}`;
  }

  /** `full` renders the whole text; a collapsed preview is always plain text. */
  private renderMessageBody(
    text: string,
    preview: NativeMessagePreview | undefined,
    key: string,
    full: (text: string) => unknown = (body) => html`<span class="body">${body}</span>`,
  ) {
    if (!preview) return full(text);
    const expanded = this.expandedMessages.has(key);
    return html`${expanded ? full(text) : html`<span class="body">${preview.text}</span>`}
      <button
        class="message-toggle"
        data-testid="native-message-toggle"
        aria-expanded=${expanded ? 'true' : 'false'}
        @click=${(event: Event) => {
          const toggle = () => {
            const next = new Set(this.expandedMessages);
            if (!next.delete(key)) next.add(key);
            this.expandedMessages = next;
          };
          void this.toggleInPlace(event.currentTarget, expanded, toggle);
        }}
      >
        ${nativeMessageToggleLabel(preview, expanded)}
      </button>`;
  }

  /**
   * Collapsing shrinks the content above its toggle; keep the toggle where the reader saw it.
   * At the top of the timeline there may not be enough content above to scroll back by: the
   * toggle then moves up only by the space that doesn't exist, and stays in view. Expanding
   * keeps the default, so the reader reads on from where the preview stopped.
   */
  private async toggleInPlace(target: EventTarget | null, collapsing: boolean, toggle: () => void) {
    const timeline = this.renderRoot.querySelector('.timeline');
    if (!collapsing || !(target instanceof Element) || !timeline) return toggle();
    const before = target.getBoundingClientRect().top;
    toggle();
    await this.updateComplete;
    if (target.isConnected) timeline.scrollTop += target.getBoundingClientRect().top - before;
  }

  private scrollTimelineToEnd() {
    const timeline = this.renderRoot.querySelector('.timeline');
    if (timeline) timeline.scrollTop = timeline.scrollHeight;
  }

  private get taskHistory() {
    return Boolean(
      this.worker &&
      (this.worker.readOnly ||
        this.worker.binding.closedAt ||
        this.worker.binding.releasedAt ||
        this.historyScope?.released),
    );
  }

  private get workspaceAllowed() {
    return !this.worker || (!this.taskHistory && Boolean(this.workerControl));
  }

  /**
   * A file chip in the conversation opens that file in the session's workspace panel, at its line.
   * A path outside the session's directory cannot be read there, and says so.
   */
  private readonly openFile = (event: CustomEvent<ChatOpenFileDetail>) => {
    const cwd = this.session?.cwd;
    if (!cwd || !this.workspaceAllowed) return;
    const { path, line } = event.detail;
    const relative = isAbsolutePath(path)
      ? workspaceRelativeFilePath(path, cwd)
      : path.startsWith('~/')
        ? workspaceRelativeFilePath(
            splitFilePathPosition(resolvePathLinkTarget(path, cwd)).path,
            cwd,
          )
        : path.replace(/^(?:\.\/)+/, '');
    if (!relative || relative === '.' || relative.split('/').includes('..')) {
      this.error = `${path} is outside this conversation's workspace (${cwd}).`;
      return;
    }
    this.workspace = true;
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector('native-workspace')?.openPath(relative, line ?? 0),
    );
  };

  private stopRunProgressObservation() {
    this.runStop?.();
    this.runStop = undefined;
    this.runProgressStop?.();
    this.runProgressStop = undefined;
    this.observedRunId = undefined;
    this.observedProgressKey = undefined;
    this.observedRunCache = undefined;
    this.observedRunWorkspaceKey = undefined;
    this.observedProgressQuery = undefined;
    this.linkedRunProgressResult = undefined;
    this.retiredProgressData = undefined;
    this.runStripMemo = undefined;
    this.linkedRun = undefined;
    this.linkedRunProgress = undefined;
    this.linkedRunProgressStale = false;
    this.linkedRunProgressError = '';
    this.runStripExpanded = false;
  }

  private runStripModel(): NativeRunStripModel | null {
    const run = this.linkedRun;
    const progress = this.linkedRunProgress;
    const expanded = this.runStripExpanded;
    if (
      this.runStripMemo &&
      this.runStripMemo.run === run &&
      this.runStripMemo.progress === progress &&
      this.runStripMemo.expanded === expanded
    ) {
      return this.runStripMemo.model;
    }
    const model = buildNativeRunStripModel(run, progress, { includeItems: expanded });
    this.runStripMemo = { run, progress, expanded, model };
    return model;
  }

  private syncTaskProgressObservation() {
    const target = runProgressQueryTarget(this.linkedRun);
    const cache = this.observedRunCache;
    const workspaceKey = this.observedRunWorkspaceKey;
    const progressKey = target ? `${workspaceKey ?? ''}:${target.key}` : undefined;
    if (progressKey === this.observedProgressKey) {
      if (this.linkedRunProgressResult) {
        this.linkedRunProgress =
          this.linkedRunProgressResult === this.retiredProgressData
            ? null
            : selectMatchingTaskProgress(this.linkedRun, this.linkedRunProgressResult);
      }
      return;
    }
    const previousKey = this.observedProgressKey;
    this.runProgressStop?.();
    this.runProgressStop = undefined;
    this.observedProgressKey = progressKey;
    this.retiredProgressData = previousKey ? this.linkedRunProgressResult : undefined;
    this.linkedRunProgressResult = undefined;
    this.linkedRunProgress = undefined;
    this.linkedRunProgressStale = false;
    this.linkedRunProgressError = '';
    if (!target || !cache) {
      this.observedProgressQuery = undefined;
      return;
    }
    const query = resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, target.params);
    this.observedProgressQuery = query;
    this.runProgressStop = cache.observe(query, (state) => {
      if (this.observedProgressKey !== progressKey || this.observedRunCache !== cache) return;
      const raw = state.data;
      if (raw && raw === this.retiredProgressData) {
        this.linkedRunProgress = null;
        this.linkedRunProgressStale = false;
        this.linkedRunProgressError = isSupersededRead(state.error)
          ? ''
          : (state.error?.message ?? '');
        return;
      }
      if (raw) this.retiredProgressData = undefined;
      this.linkedRunProgressResult = raw;
      this.linkedRunProgress = selectMatchingTaskProgress(this.linkedRun, raw);
      this.linkedRunProgressStale = heldDataIsSaved(state, this.connected);
      this.linkedRunProgressError = isSupersededRead(state.error)
        ? ''
        : (state.error?.message ?? '');
    });
  }

  private syncRunProgressObservation() {
    const runId = resolveNativeWorkerRunId(this.worker, { fixedTarget: this.fixedTarget });
    const appState = getState();
    const workspaceAccess =
      appState.workspaceAccess && appState.workspaceAccess !== 'none'
        ? appState.workspaceAccess
        : getResourceWorkspaceAccess();
    const farmAccess = !this.fixture && workspaceAccess === 'farm';
    if (!runId || !farmAccess) {
      this.stopRunProgressObservation();
      return;
    }
    const cache = getResourceCache();
    const workspaceKey = getResourceWorkspaceKey();
    if (
      runId !== this.observedRunId ||
      cache !== this.observedRunCache ||
      workspaceKey !== this.observedRunWorkspaceKey
    ) {
      const changedRun = runId !== this.observedRunId;
      this.runStop?.();
      this.runStop = undefined;
      this.runProgressStop?.();
      this.runProgressStop = undefined;
      this.observedProgressKey = undefined;
      this.observedProgressQuery = undefined;
      this.linkedRunProgressResult = undefined;
      this.retiredProgressData = undefined;
      this.linkedRunProgress = undefined;
      this.linkedRunProgressStale = false;
      this.linkedRunProgressError = '';
      if (changedRun) this.runStripExpanded = false;
      this.observedRunId = runId;
      this.observedRunCache = cache;
      this.observedRunWorkspaceKey = workspaceKey;
      this.linkedRun = appState.runs?.find((row) => row.id === runId);
      if (cache) {
        const query = resourceQuery<RunGetResult>(Methods.RUN_GET, { runId });
        this.runStop = cache.observe(query, (state) => {
          if (
            this.observedRunId !== runId ||
            this.observedRunCache !== cache ||
            this.observedRunWorkspaceKey !== workspaceKey
          )
            return;
          this.linkedRun = state.data?.run ?? getState().runs?.find((row) => row.id === runId);
          this.syncTaskProgressObservation();
        });
      }
    } else if (!this.linkedRun) {
      const standIn = appState.runs?.find((row) => row.id === runId);
      if (standIn) this.linkedRun = standIn;
    }
    this.syncTaskProgressObservation();
  }

  private get hasFarmWorkspaceAccess(): boolean {
    const appState = getState();
    const workspaceAccess =
      appState.workspaceAccess && appState.workspaceAccess !== 'none'
        ? appState.workspaceAccess
        : getResourceWorkspaceAccess();
    return workspaceAccess === 'farm';
  }

  private syncCopilotObservation() {
    const shouldObserve =
      !this.fixture &&
      !this.worker &&
      !this.fixedTarget &&
      !this.compact &&
      this.hasFarmWorkspaceAccess;
    this.copilotQuery.setQuery(
      shouldObserve ? resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {}) : undefined,
    );
    this.gatewayStatusQuery.setQuery(
      !this.fixture && this.hasFarmWorkspaceAccess
        ? resourceQuery<GatewayStatusResult>(Methods.GATEWAY_STATUS)
        : undefined,
    );
    if (!shouldObserve) this.copilotSession = null;
  }

  private get voiceSttCapability(): GatewayVoiceSttCapability | undefined {
    const statusVoiceStt =
      this.gatewayStatus?.voiceStt ??
      (this.gatewayStatusQuery.belongsToWorkspace
        ? this.gatewayStatusQuery.state.data?.voiceStt
        : undefined);
    return statusVoiceStt ?? gateway.authenticatedConnection?.capabilities?.voiceStt;
  }

  private currentVoiceComposerScope(): string {
    return this.creating ? 'new-prompt' : `${this.selectedNodeId}:${this.selectedId}`;
  }

  private startVoiceDictation(target: 'draft' | 'new-prompt'): void {
    const originScope = this.currentVoiceComposerScope();
    void this.voiceDictation.start(this.voiceSttCapability, target, (text) => {
      if (this.currentVoiceComposerScope() !== originScope) return;
      if (target === 'new-prompt') {
        this.prompt = mergeDictatedText(this.prompt, text);
        safeLsSet(this.key('new-prompt'), this.prompt);
        return;
      }
      this.draft = mergeDictatedText(this.draft, text);
      safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
    });
  }

  private resolvedCopilotTarget(): NativeSessionCopilotTarget | undefined {
    if (this.copilotTarget) return this.copilotTarget;
    const runtime = this.copilotSession;
    if (
      !runtime ||
      !['starting', 'running', 'reconnecting'].includes(runtime.status) ||
      !runtime.nativeSession?.sessionId
    )
      return undefined;
    return {
      sessionId: runtime.nativeSession.sessionId,
      executionNodeId: runtime.nativeSession.executionNodeId ?? 'local',
    };
  }

  connectedCallback() {
    super.connectedCallback();
    cardReceiptListeners.add(this.syncCardReceipts);
    this.cardReceipts = loadPersistedCardReceipts();
    this.addEventListener('chat-open-file', this.openFile);
    this.syncCopilotObservation();
    this.globalStop = subscribe(() => {
      this.syncRunProgressObservation();
      this.syncCopilotObservation();
      this.requestUpdate();
    });
    const params = hashParams();
    if (this.initialExecutionNodeId) this.executionNodeId = this.initialExecutionNodeId;
    if (!this.compact && params.has('cwd')) {
      this.cwd = params.get('cwd') ?? '';
      this.executionNodeId = params.get('executionNodeId') ?? 'local';
      this.customCwd = params.get('custom') === 'true';
    }
    document.addEventListener('fullscreenchange', this.fullscreenChanged);
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.onWindowKeyDown);
      window.addEventListener(QUICK_ASKS_CHANGED, this.onQuickAsksChanged as EventListener);
    }
    this.connected = Boolean(this.fixture) || gateway.connectionState === 'connected';
    if (!this.fixture) {
      this.ownerStop = subscribeResourceCache(() => {
        void this.connect();
      });
      void this.connect();
    }
    if (this.fixture) void this.connect();
    else {
      this.unsubscribe = gateway.onConnectionChange((status) => {
        this.connected = status === 'connected';
        if (this.connected) void this.connect();
        else {
          this.caughtUp = false;
          clearTimeout(this.timer);
          this.inventoryRevision++;
          if (this.voiceDictation.active) this.voiceDictation.cancel();
        }
      });
      if (this.connected) void this.connect();
    }
  }

  disconnectedCallback() {
    if (this.artifactHighlightTimer) {
      clearTimeout(this.artifactHighlightTimer);
      this.artifactHighlightTimer = undefined;
    }
    super.disconnectedCallback();
    cardReceiptListeners.delete(this.syncCardReceipts);
    this.removeEventListener('chat-open-file', this.openFile);
    clearTimeout(this.savedHistoryBoundary);
    document.removeEventListener('fullscreenchange', this.fullscreenChanged);
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.onWindowKeyDown);
      window.removeEventListener(QUICK_ASKS_CHANGED, this.onQuickAsksChanged as EventListener);
    }
    this.revision++;
    clearTimeout(this.timer);
    this.globalStop?.();
    this.unsubscribe?.();
    this.historyStop?.();
    this.ownerStop?.();
    this.stopRunProgressObservation();
    this.inventoryStops.forEach((stop) => stop());
    this.inventoryStops = [];
    this.revokeDraftPreviews(this.draftAttachments);
    this.revokeDraftPreviews(this.newSessionAttachments);
    this.revokeSentPreviews();
  }

  private isActiveShortcutTarget(event: KeyboardEvent): boolean {
    if (!this.isConnected || this.hidden || this.compact) return false;
    const composedTarget =
      typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target;
    if (typeof Node !== 'undefined' && composedTarget instanceof Node) {
      if (this.contains(composedTarget) || this.renderRoot?.contains(composedTarget)) {
        return true;
      }
      if (
        typeof Element !== 'undefined' &&
        composedTarget instanceof Element &&
        composedTarget.closest('native-session-view:not([compact])')
      ) {
        return false;
      }
    }
    if (this.offsetParent !== null) return true;
    const rect = this.getBoundingClientRect?.();
    return Boolean(rect && (rect.width > 0 || rect.height > 0));
  }

  private onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isSplitDrawerShortcutKey(event)) return;
    if (!this.isActiveShortcutTarget(event)) return;
    const session = this.session;
    if (!session) return;
    if (this.workspaceAllowed) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.workspace = !this.workspace;
      return;
    }
    const sessionScope = `${session.executionNodeId}:${session.id}`;
    const artifacts = this.cachedArtifacts(this.timeline(), sessionScope);
    if (artifacts.length > 0 || this.artifactsDrawerOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.artifactsDrawerOpen = !this.artifactsDrawerOpen;
      if (this.artifactsDrawerOpen) this.contextPopoverOpen = false;
    }
  };

  private onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    this.quickAskConfig = event.detail?.config ?? getQuickAskConfig();
  };

  private resolveEffectiveQuickAskContext(): QuickAskContext {
    if (this.quickAskContext) return this.quickAskContext;
    if (this.worker?.runId || this.linkedRun?.id) return 'run';
    if (this.navigationRoute === 'terminal' && hashParams().get('slot')) return 'slot';
    return 'session';
  }

  private openQuickAsksSettings() {
    navigateHash('#config/settings?section=quick-asks');
  }

  private applyQuickSteerChip(chip: NativeSessionSteerChip) {
    if (chip.submit && this.canSubmitPrompt && !this.busy && this.session?.state !== 'running') {
      this.slashActiveIndex = 0;
      this.slashDismissedDraft = '';
      if (this.slashNotice) this.slashNotice = '';
      void this.submitPrompt(chip.prompt).catch((err: unknown) => {
        this.error = err instanceof Error ? err.message : String(err);
      });
      return;
    }
    this.draft = chip.prompt;
    this.slashActiveIndex = 0;
    this.slashDismissedDraft = '';
    if (this.slashNotice) this.slashNotice = '';
    if (this.selectedId) {
      safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
    }
    void this.updateComplete.then(() => {
      const textarea = this.renderRoot?.querySelector<HTMLTextAreaElement>(
        '[data-testid="native-message"]',
      );
      if (textarea) {
        textarea.focus();
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      }
    });
  }

  private revokeSentPreviews() {
    if (!this.sentAttachmentPreviews?.size) return;
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of this.sentAttachmentPreviews.values()) URL.revokeObjectURL(url);
    }
    this.sentAttachmentPreviews.clear();
  }

  private revokeDraftPreviews(items?: readonly DraftNativeAttachment[]) {
    if (!items?.length || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function')
      return;
    for (const item of items) {
      if (item.previewUrl && !this.sentAttachmentPreviews?.has(item.attachmentId)) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
  }

  private currentMultimodalCapabilities() {
    if (this.creating) {
      const selectedRunner = this.executionPicker?.selection?.runner;
      const selectedModel = this.executionPicker?.selection?.model ?? undefined;
      return nativeMultimodalCapabilities(selectedRunner, selectedModel);
    }
    return nativeMultimodalCapabilities(
      this.session?.runner,
      this.session?.observedModel ?? this.session?.model,
      this.session?.capabilities,
    );
  }

  private currentAttachmentTarget(): NativeSessionTargetParams | undefined {
    if (!this.session) return undefined;
    return {
      sessionId: this.session.id,
      executionNodeId: this.session.executionNodeId,
      ...(this.worker && this.workerControl ? { worker: this.workerControl } : {}),
    };
  }

  private addDraftFiles(files: readonly File[], forNewSession: boolean) {
    if (!files.length) return;
    const caps = this.currentMultimodalCapabilities();
    const existing = forNewSession ? this.newSessionAttachments : this.draftAttachments;
    const { accepted, errors } = validateDraftAttachments(files, existing.length, caps);
    if (errors.length) {
      this.error = errors.join(' ');
    } else if (accepted.length) {
      this.error = '';
    }
    if (!accepted.length) return;
    if (forNewSession) {
      this.newSessionAttachments = [...this.newSessionAttachments, ...accepted];
      return;
    }
    this.draftAttachments = [...this.draftAttachments, ...accepted];
    for (const item of accepted) {
      void this.uploadDraftAttachment(item.attachmentId);
    }
  }

  private async uploadDraftAttachment(
    attachmentId: string,
  ): Promise<NativeChatAttachmentRef | undefined> {
    const target = this.currentAttachmentTarget();
    const draft = this.draftAttachments.find((item) => item.attachmentId === attachmentId);
    if (!target || !draft) return undefined;
    if (draft.status === 'uploaded' && draft.ref) return draft.ref;
    const revision = this.revision;
    this.updateDraftAttachment(attachmentId, {
      status: 'uploading',
      progress: 0,
      error: undefined,
    });
    try {
      const ref = await uploadNativeAttachment(this.api, target, draft, (progress) => {
        if (revision === this.revision) this.updateDraftAttachment(attachmentId, { progress });
      });
      if (revision === this.revision) {
        this.updateDraftAttachment(attachmentId, { status: 'uploaded', progress: 1, ref });
      }
      return ref;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (revision === this.revision) {
        this.updateDraftAttachment(attachmentId, { status: 'error', error: message });
      }
      return undefined;
    }
  }

  private updateDraftAttachment(attachmentId: string, patch: Partial<DraftNativeAttachment>) {
    this.draftAttachments = this.draftAttachments.map((item) =>
      item.attachmentId === attachmentId ? { ...item, ...patch } : item,
    );
  }

  private removeDraftAttachment(attachmentId: string, forNewSession: boolean) {
    const list = forNewSession ? this.newSessionAttachments : this.draftAttachments;
    const target = list.find((item) => item.attachmentId === attachmentId);
    if (
      target?.previewUrl &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(target.previewUrl);
    }
    if (forNewSession) {
      this.newSessionAttachments = list.filter((item) => item.attachmentId !== attachmentId);
    } else {
      this.draftAttachments = list.filter((item) => item.attachmentId !== attachmentId);
    }
  }

  private handleComposerPaste(event: ClipboardEvent, forNewSession: boolean) {
    const files = extractFilesFromDataTransfer(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    this.addDraftFiles(files, forNewSession);
  }

  private handleComposerDragOver(event: DragEvent) {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    if (!this.dragOver) this.dragOver = true;
  }

  private handleComposerDragLeave(event: DragEvent) {
    const current = event.currentTarget as HTMLElement | null;
    const related = event.relatedTarget as Node | null;
    if (current && related && current.contains(related)) return;
    this.dragOver = false;
  }

  private handleComposerDrop(event: DragEvent, forNewSession: boolean) {
    event.preventDefault();
    this.dragOver = false;
    const files = extractFilesFromDataTransfer(event.dataTransfer);
    if (files.length) this.addDraftFiles(files, forNewSession);
  }

  private triggerFilePicker(selector: string) {
    const input = this.renderRoot.querySelector<HTMLInputElement>(selector);
    if (!input) return;
    input.value = '';
    input.click();
  }

  private key(suffix: string) {
    return `${this.fixedTarget ? 'farmslot-copilot' : 'farmslot-native'}:${this.storageScope}:${suffix}`;
  }

  /** Session-scoped storage key (drafts, delivery locks, response locks), invariant across Co-Pilot/native view modes. */
  private sessionKey(suffix: string) {
    if (this.worker)
      return `farmslot-native:${this.storageScope}:worker:${nativeWorkerViewKey(this.worker)}:${suffix}`;
    const scopedSuffix =
      this.selectedNodeId === 'local'
        ? suffix
        : `node:${encodeURIComponent(this.selectedNodeId)}:${suffix}`;
    return `farmslot-native:${this.storageScope}:${scopedSuffix}`;
  }

  private legacyCopilotSessionKey(suffix: string) {
    const scopedSuffix =
      this.selectedNodeId === 'local'
        ? suffix
        : `node:${encodeURIComponent(this.selectedNodeId)}:${suffix}`;
    return `farmslot-copilot:${this.storageScope}:${scopedSuffix}`;
  }

  private sessionChoice(session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) {
    return session.executionNodeId === 'local'
      ? session.id
      : JSON.stringify([session.executionNodeId, session.id]);
  }

  private async connect() {
    const scope = this.fixture ? 'fixture' : (getResourceWorkspaceKey() ?? '');
    if (scope !== this.storageScope) {
      this.storageScope = scope;
      this.creatingAttempt = undefined;
      this.recoveredFirstPrompt = undefined;
      this.busy = false;
      this.readUnavailableSince = undefined;
      this.inventoryCurrent = false;
      this.inventoryUnsupported = false;
      this.catalogUnsupported = false;
      this.revision++;
      this.selectedId = this.fixture
        ? (safeLsGet(this.key('selected')) ?? '')
        : this.initialSessionId;
      this.selectedNodeId = this.compact
        ? this.initialExecutionNodeId || 'local'
        : (safeLsGet(this.key('selected-node')) ?? 'local');
      this.session = undefined;
      this.sessions = [];
      this.catalog = undefined;
      this.responseAttempts = new Set();
      this.transcript = { events: [], cursor: 0 };
      this.timelineEntries = [];
      this.rows = [];
      this.thinkingOpen = new Map();
      this.expandedToolDiffs = new Set();
      this.expandedActivityGroups = new Set();
      this.expandedQuietTurns = new Set();
      this.collapsedVerboseTools = new Set();
      this.artifactsDrawerOpen = false;
      this.contextPopoverOpen = false;
      this.retainedContextFill = undefined;
      this.slashNotice = '';
      this.slashDismissedDraft = '';
      this.follow = NATIVE_FOLLOW_LATEST;
      this.historyScope = undefined;
      this.requests = [];
      this.receipts = [];
      this.loadLocal();
    }
    if (this.fixedTarget) {
      this.stopRunProgressObservation();
      const targetNode = this.initialExecutionNodeId || 'local';
      if (this.selectedId !== this.initialSessionId || this.selectedNodeId !== targetNode)
        this.select(this.initialSessionId, targetNode);
      if (!this.selectedId && !this.compact) this.creating = true;
      this.observeHistory();
      return;
    }
    if (this.compact) {
      this.stopRunProgressObservation();
      const targetNode = this.initialExecutionNodeId || 'local';
      if (
        this.initialSessionId &&
        (this.selectedId !== this.initialSessionId || this.selectedNodeId !== targetNode)
      ) {
        this.select(this.initialSessionId, targetNode);
        return;
      }
      this.observeHistory();
      return;
    }
    if (this.worker) {
      this.syncRunProgressObservation();
      this.select(this.worker.binding.sessionId, this.worker.binding.executionNodeId);
      return;
    }
    this.syncRunProgressObservation();
    if (
      this.initialSessionId &&
      this.initialExecutionNodeId &&
      (this.selectedId !== this.initialSessionId ||
        this.selectedNodeId !== this.initialExecutionNodeId)
    )
      this.select(this.initialSessionId, this.initialExecutionNodeId);
    await this.refreshSessions();
    this.schedule(0);
  }

  private loadLocal() {
    this.draft =
      safeLsGet(this.sessionKey(`draft:${this.selectedId}`)) ??
      (this.fixedTarget
        ? safeLsGet(this.legacyCopilotSessionKey(`draft:${this.selectedId}`))
        : null) ??
      '';
    if (!this.selectedId) this.prompt = safeLsGet(this.key('new-prompt')) ?? '';
    // Terminal text the reader added to this conversation before it opened: taken only once the
    // view reads the worker's own session (connect() first loads the standalone selection).
    const context =
      this.worker &&
      this.selectedId === this.worker.binding.sessionId &&
      this.selectedNodeId === this.worker.binding.executionNodeId &&
      takeNativeChatContext(nativeWorkerAttemptKey(this.worker));
    if (context) {
      this.draft = draftWithContext(this.draft, context);
      safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
    }
    const raw =
      safeLsGet(this.sessionKey(`command:${this.selectedId}`)) ??
      (this.fixedTarget
        ? safeLsGet(this.legacyCopilotSessionKey(`command:${this.selectedId}`))
        : null);
    this.localCommand = undefined;
    this.invalidDelivery = false;
    if (raw) {
      try {
        const value: unknown = JSON.parse(raw);
        if (
          value &&
          typeof value === 'object' &&
          'sessionId' in value &&
          value.sessionId === this.selectedId &&
          (('executionNodeId' in value ? value.executionNodeId : undefined) ?? 'local') ===
            this.selectedNodeId &&
          'generation' in value &&
          typeof value.generation === 'string' &&
          'commandId' in value &&
          typeof value.commandId === 'string' &&
          'text' in value &&
          typeof value.text === 'string'
        )
          this.localCommand = value as LocalCommand;
        else {
          this.invalidDelivery = true;
          this.error =
            'Saved delivery receipt is invalid. Use another session to avoid duplicate delivery.';
        }
      } catch {
        this.invalidDelivery = true;
        this.error =
          'Saved delivery receipt could not be read. Use another session to avoid duplicate delivery.';
      }
    }
    if (this.fixedTarget && !this.compact && this.selectedId && !this.localCommand) {
      const pending = safeLsGet(this.key('new-prompt'));
      if (pending) {
        const previous = this.draft;
        this.draft = previous ? `${previous}\n\n${pending}` : pending;
        this.recoveredFirstPrompt = {
          sessionId: this.selectedId,
          text: pending,
          previous,
          visible: this.draft,
        };
        this.prompt = '';
        if (safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft))
          safeLsRemove(this.key('new-prompt'));
      }
    }
  }

  private async refreshSessions() {
    if (this.fixedTarget || this.compact) {
      this.observeHistory();
      return;
    }
    if (!this.fixture) {
      this.inventoryStops.forEach((stop) => stop());
      this.inventoryStops = [];
      if (this.worker) {
        this.observeHistory();
        return;
      }
      const owner = getResourceNativeOwnerId();
      if (!owner) return;
      this.inventoryStops.push(
        observeNativeResource(
          nativeObservationQuery<NativeSessionListResult>(Methods.NATIVE_SESSION_LIST, {}, owner),
          (state) => {
            this.inventoryCurrent = state.status === 'ready';
            this.inventoryUnsupported = state.status === 'unsupported';
            this.inventoryError = state.error?.message ?? '';
            this.inventoryErrorCode = state.error?.code;
            const sessions = state.data?.sessions ?? [];
            this.sessions = sessions
              .filter((session) => !session.workerManaged)
              .slice()
              .reverse();
            this.unavailableNodes = state.data?.unavailableExecutionNodes ?? [];
            if (
              sessions.some(
                (session) =>
                  session.workerManaged &&
                  session.id === this.selectedId &&
                  session.executionNodeId === this.selectedNodeId,
              )
            ) {
              this.select('');
              if (this.initialSessionId) this.error = 'Open this task conversation from its run.';
            }
          },
        ),
      );
      this.inventoryStops.push(
        observeNativeResource(
          nativeObservationQuery<NativeSessionCatalogResult>(
            Methods.NATIVE_SESSION_CATALOG,
            {},
            owner,
          ),
          (state) => {
            this.catalogUnsupported = state.status === 'unsupported';
            this.catalogError = state.error?.message ?? '';
            this.catalogErrorCode = state.error?.code;
            this.catalog = state.data;
            this.catalogCurrent = state.status === 'ready';
            if (this.catalog && !this.selectedId) this.creating = true;
            if (this.catalog)
              this.executionPicker.setCatalog(
                catalogForNativeRunners(this.catalog.runners, undefined, this.executionNodeId),
              );
            if (!this.cwd && !this.customCwd && this.catalog) {
              const choice = this.defaultLaunchChoice;
              if (choice) this.chooseLaunch(choice.key);
            }
          },
        ),
      );
      return;
    }
    if (this.worker) {
      this.schedule(0);
      return;
    }
    // Connection status represents transport loss; reconnect reloads inventory.
    if (!this.connected) return;
    // Inventory belongs to the principal, independent of the selected conversation.
    // Selecting New while the catalog loads must not discard the only catalog response.
    const storageScope = this.storageScope;
    const inventoryRevision = ++this.inventoryRevision;
    try {
      const [catalog, result] = await Promise.all([this.fixture.catalog(), this.fixture.list()]);
      if (
        !this.isConnected ||
        !this.connected ||
        storageScope !== this.storageScope ||
        inventoryRevision !== this.inventoryRevision
      )
        return;
      this.catalog = catalog;
      this.sessions = result.sessions.filter((session) => !session.workerManaged).reverse();
      if (
        result.sessions.some(
          (session) =>
            session.workerManaged &&
            session.id === this.selectedId &&
            session.executionNodeId === this.selectedNodeId,
        )
      ) {
        this.select('');
        if (this.initialSessionId) {
          this.unavailableNodes = result.unavailableExecutionNodes ?? [];
          this.executionPicker.setCatalog(
            catalogForNativeRunners(catalog.runners, undefined, this.executionNodeId),
          );
          this.error = 'Open this task conversation from its run.';
          return;
        }
      }
      this.unavailableNodes = result.unavailableExecutionNodes ?? [];
      this.executionPicker.setCatalog(
        catalogForNativeRunners(catalog.runners, undefined, this.executionNodeId),
      );
      if (!catalog.runners.some((option) => option.runner === this.runner)) {
        this.runner = catalog.runners[0]?.runner ?? '';
        this.model = catalog.runners[0]?.defaultModel ?? '';
      }
      if (!this.cwd && !this.customCwd) {
        const choice = this.defaultLaunchChoice;
        if (choice) this.chooseLaunch(choice.key);
      }
      if (!this.selectedId) this.creating = true;
    } catch (error) {
      if (
        this.connected &&
        storageScope === this.storageScope &&
        inventoryRevision === this.inventoryRevision
      )
        this.error = (error as Error).message;
    }
  }

  private schedule(delay = 0) {
    if (!this.fixture || this.fixture.conversations) {
      this.observeHistory();
      return;
    }
    clearTimeout(this.timer);
    if (this.isConnected && this.connected) this.timer = setTimeout(() => void this.poll(), delay);
  }

  private async poll() {
    const fixture = this.fixture;
    if (!fixture) return;
    if (this.polling || !this.selectedId || !this.connected) {
      this.schedule();
      return;
    }
    const revision = this.revision;
    this.polling = true;
    try {
      for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
        const page = await fixture.read({
          sessionId: this.selectedId,
          executionNodeId: this.selectedNodeId,
          ...(this.worker ? { worker: nativeWorkerViewPin(this.worker) } : {}),
          ...(this.worker && !this.historyScope ? {} : { after: this.transcript.cursor }),
          limit: 200,
        });
        if (!this.isConnected || revision !== this.revision) return;
        if (
          page.session.id !== this.selectedId ||
          page.session.executionNodeId !== this.selectedNodeId
        )
          throw new Error('Native replay returned another session or execution node');
        if (this.worker) {
          assertNativeWorkerViewPage(this.worker, page);
          const scope = page.scope!;
          if (
            this.historyScope &&
            (scope.startAfter !== this.historyScope.startAfter ||
              scope.endAt < this.historyScope.endAt ||
              (this.historyScope.released &&
                (!scope.released || scope.endAt !== this.historyScope.endAt)))
          )
            throw new Error('Task history boundaries changed');
          if (!this.historyScope) this.transcript = { events: [], cursor: scope.startAfter };
          this.historyScope = scope;
        }
        this.pollError = '';
        const before = this.timeline().length;
        this.transcript = appendNativePage(this.transcript, page);
        for (const event of page.events) {
          if (event.type === 'approval.resolved' && event.request) {
            safeLsRemove(this.sessionKey(`response:${event.sessionId}:${event.request.id}`));
            const attempts = new Set(this.responseAttempts);
            attempts.delete(event.request.id);
            this.responseAttempts = attempts;
          }
        }
        this.session = page.session;
        this.receipts = page.commands;
        this.requests = page.pendingRequests;
        this.reconcileQueuedCardReceipts();
        this.caughtUp = !page.hasMore;
        if (this.localCommand) {
          const receipt = page.commands.find(
            (command) =>
              command.commandId === this.localCommand?.commandId &&
              command.generation === this.localCommand?.generation,
          );
          if (
            receipt?.queued ||
            receipt?.accepted ||
            nativeCommandLockSettled(
              this.localCommand,
              page.session.generation,
              receipt,
              this.transcript.events,
            )
          )
            this.releaseLocalCommand(receipt);
        }
        this.followTimeline(before);
        await this.updateComplete;
        if (!page.hasMore) break;
      }
    } catch (error) {
      if (revision === this.revision) {
        this.pollError = (error as Error).message;
        this.caughtUp = false;
      }
    } finally {
      this.polling = false;
      // Fixture previews drain on explicit events only; production observes the shared cache.
    }
  }

  /** Selects a session and keeps it in the page address, so a refresh reopens it. */
  private selectRouted(id: string, executionNodeId = 'local') {
    this.select(id, executionNodeId);
    if (
      this.worker ||
      this.compact ||
      this.fixture ||
      parseHashRoute().route !== this.navigationRoute
    )
      return;
    this.initialSessionId = id;
    this.initialExecutionNodeId = id ? executionNodeId : this.executionNodeId;
    const params = hashParams();
    if (id) {
      params.set('sessionId', id);
      params.set('executionNodeId', executionNodeId);
    } else {
      params.delete('sessionId');
      params.set('executionNodeId', this.executionNodeId);
    }
    navigateHash(buildHash(this.navigationRoute, params), 'replace');
  }

  private select(id: string, executionNodeId = 'local') {
    this.revision++;
    const params = typeof location === 'undefined' ? new URLSearchParams() : hashParams();
    const addressed =
      !this.compact &&
      (Boolean(this.worker) ||
        (params.get('sessionId') === id &&
          (params.get('executionNodeId') || 'local') === executionNodeId));
    this.expandedMessages = new Set(
      addressed ? browserViewState.get(disclosureFields.messages) : [],
    );
    this.thinkingOpen = new Map();
    this.expandedToolDiffs = new Set();
    this.expandedActivityGroups = new Set();
    this.expandedQuietTurns = new Set();
    this.collapsedVerboseTools = new Set();
    this.artifactsDrawerOpen = false;
    this.contextPopoverOpen = false;
    this.retainedContextFill = undefined;
    this.slashNotice = '';
    this.slashDismissedDraft = '';
    this.cardReceipts = loadPersistedCardReceipts();
    this.supersededCardsCache = undefined;
    this.planCopy = undefined;
    this.turnDiffs = new Map();
    this.openTurnFiles = new Set(addressed ? browserViewState.get(disclosureFields.files) : []);
    this.watchedTools = new Set();
    this.foldOpen = addressed
      ? restoredFolds(browserViewState.get(disclosureFields.folds))
      : new Map();
    this.follow = NATIVE_FOLLOW_LATEST;
    this.selectedId = id;
    this.selectedNodeId = executionNodeId;
    this.responseAttempts = new Set();
    this.creating = !id;
    this.profile = undefined;
    this.profileReady = true;
    this.session = undefined;
    this.transcript = { events: [], cursor: 0 };
    // Another conversation's entries and rows are never reused.
    this.timelineEntries = [];
    this.rows = [];
    this.historyScope = undefined;
    this.historyObservation = { status: 'loading' };
    this.receipts = [];
    this.requests = [];
    this.caughtUp = false;
    this.error = '';
    this.pollError = '';
    this.revokeDraftPreviews(this.draftAttachments);
    this.revokeSentPreviews();
    this.draftAttachments = [];
    this.dragOver = false;
    this.readUnavailableSince = undefined;
    if (this.fixedTarget && this.creatingAttempt && id) {
      this.creatingAttempt.target ??= id;
      if (this.creatingAttempt.target !== id) this.creatingAttempt = undefined;
    }
    this.busy = this.fixedTarget && Boolean(this.creatingAttempt);
    if (!this.worker && !this.compact) {
      safeLsSet(this.key('selected'), id);
      safeLsSet(this.key('selected-node'), executionNodeId);
    }
    this.loadLocal();
    if (this.fixedTarget && !this.compact && parseHashRoute().route === 'copilot') {
      const params = hashParams();
      if (id) {
        params.set('sessionId', id);
        params.set('executionNodeId', executionNodeId);
      } else {
        params.delete('sessionId');
        params.delete('executionNodeId');
      }
      navigateHash(buildHash('copilot', params), 'replace');
    }
    this.schedule(0);
  }

  private get canChangeApprovalMode() {
    // Wait for the ordered stream before issuing a second mutation. The RPC and stream
    // have no common approval revision that could order two overlapping confirmations.
    return (
      !this.busy &&
      this.historyCurrent &&
      this.session?.state === 'idle' &&
      !this.currentApprovalAcknowledgement
    );
  }

  private async setApprovalMode(approvalMode: NativeApprovalMode) {
    const session = this.session;
    if (!session || this.worker || !this.canChangeApprovalMode) return;
    this.busy = true;
    this.error = '';
    const revision = this.revision;
    const subscriptionId = this.historyObservation.subscriptionId;
    try {
      const result = await this.api.request<{ session: NativeSessionInfo }>(
        Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
        { sessionId: session.id, executionNodeId: session.executionNodeId, approvalMode },
      );
      if (revision !== this.revision) return;
      if (this.fixture && !this.fixture.conversations) {
        this.session = result.session;
        this.schedule(0);
        return;
      }
      const current = this.session;
      const history = this.historyObservation.data;
      const confirmed = result.session;
      if (
        confirmed.state !== 'idle' ||
        session.id !== confirmed.id ||
        session.executionNodeId !== confirmed.executionNodeId ||
        session.generation !== confirmed.generation ||
        (current && current.generation !== confirmed.generation)
      )
        return;

      const currentHistory = this.historyCurrent && history;
      const currentSubscriptionId = this.historyObservation.subscriptionId;
      if (
        currentHistory &&
        current &&
        !current.approvalModePending &&
        current.approvalMode === confirmed.approvalMode
      )
        return;
      if (
        !currentHistory ||
        current?.state !== 'idle' ||
        currentSubscriptionId !== subscriptionId ||
        (current !== session && current.approvalModePending !== approvalMode)
      ) {
        this.approvalAcknowledgement = {
          revision,
          subscriptionId,
          confirmed,
        };
        this.refreshConflictingApprovalHistory();
        return;
      }

      // Keep the rendered history coherent until the active stream delivers the confirmation.
      const updated = {
        ...current,
        approvalMode: confirmed.approvalMode,
        approvalModePending: confirmed.approvalModePending,
      };
      this.approvalAcknowledgement = {
        revision,
        subscriptionId,
        observed: current,
        confirmed: updated,
      };
      this.historyObservation = {
        ...this.historyObservation,
        data: { ...currentHistory, session: updated },
      };
      this.session = updated;
    } catch (error) {
      if (revision === this.revision) this.error = (error as Error).message;
    } finally {
      if (revision === this.revision) this.busy = false;
    }
  }

  private renderApprovalMode(session?: NativeSessionInfo) {
    if (this.fixedTarget)
      return html`<span class="meta">Tool policy follows the Co-Pilot launch confirmation.</span>`;
    if (this.worker) return nothing;
    const pending = session?.approvalModePending;
    const selected = pending ?? session?.approvalMode ?? this.approvalMode;
    return html`<label
        >Tool approvals<sleek-select
          compact
          mode="modal"
          heading="Tool approvals"
          description="Control whether native tools ask for approval before running."
          data-testid="native-approval-mode"
          .value=${live(selected)}
          ?disabled=${session
            ? !this.canChangeApprovalMode || !session.capabilities.approvalModes
            : this.busy}
          @change=${(event: Event) => {
            const mode: NativeApprovalMode =
              (event.target as HTMLElement & { value: string }).value === 'bypass'
                ? 'bypass'
                : 'ask';
            if (session) void this.setApprovalMode(mode);
            else {
              this.approvalMode = mode;
              this.syncLaunchUrl();
            }
          }}
        >
          <option value="ask" data-subtitle="Prompt before running shell or file-modifying tools">
            Ask
          </option>
          <option
            value="bypass"
            data-subtitle="Run tools automatically without confirmation prompts"
            data-badge="Yolo"
            data-badge-tone="warn"
          >
            Bypass / yolo
          </option>
        </sleek-select></label
      >
      ${session && pending && !this.currentApprovalAcknowledgement
        ? html`<span class="meta">Approval change unconfirmed. Retry before sending.</span>
            <button
              data-testid="native-approval-retry"
              ?disabled=${!this.canChangeApprovalMode}
              @click=${() => void this.setApprovalMode(pending)}
            >
              Retry approval change
            </button>`
        : nothing}
      ${session && !session.capabilities.approvals
        ? html`<span class="meta">This runner's native tools do not request approval.</span>`
        : nothing}`;
  }

  private applyMessageContextPrefix(text: string): string {
    const trimmed = text.trim();
    if (!trimmed) return '';
    const prefix = this.messageContextPrefix?.trim();
    if (!prefix || trimmed.startsWith('[Current screen:')) return trimmed;
    return `${prefix}\n\n${trimmed}`;
  }

  private async create(resume?: NativeSessionInfo) {
    if (this.busy) return;
    const firstPrompt = resume ? '' : this.applyMessageContextPrefix(this.prompt);
    const pendingNewAttachments = resume ? [] : [...(this.newSessionAttachments ?? [])];
    if (this.fixedTarget && resume) return;
    if (
      !resume &&
      ((!firstPrompt && !pendingNewAttachments.length) ||
        (!this.ensureSession && !this.launchReady))
    )
      return;
    if (
      this.worker ||
      !this.connected ||
      (resume && !this.historyCurrent) ||
      (!resume && !this.ensureSession && !this.fixture && !this.catalogCurrent)
    )
      return;
    if (
      !resume &&
      !this.ensureSession &&
      (!this.profileReady || (this.profile && this.profileNodeId !== this.executionNodeId))
    ) {
      this.error = 'Select a ready account profile for this node';
      return;
    }
    const target = this.catalog?.executionNodes?.find(
      (node) => node.executionNodeId === this.executionNodeId,
    );
    if (!resume && target?.unavailableReason) {
      this.error = target.unavailableReason;
      return;
    }
    const attempt = { token: Symbol('native first-message intent') };
    this.creatingAttempt = attempt;
    this.busy = true;
    this.error = '';
    let revision = this.revision;
    const creatingScope = this.storageScope;
    const creatingConnection = this.fixture ? undefined : gateway.resourceConnectionId;
    const params: NativeSessionCreateParams = resume
      ? {
          executionNodeId: resume.executionNodeId,
          runner: resume.runner,
          model: resume.model,
          mode: resume.mode,
          approvalMode: resume.approvalMode ?? 'ask',
          cwd: resume.cwd,
          resumeSessionId: resume.nativeSessionId,
          ...(resume.profileId
            ? { profileId: resume.profileId, accountContextId: resume.accountContextId }
            : {}),
        }
      : {
          executionNodeId: this.executionNodeId,
          runner: this.runner,
          model: this.model || undefined,
          effort: this.executionPicker.toSelection().effort ?? undefined,
          mode: this.mode,
          approvalMode: this.approvalMode,
          cwd: this.cwd,
          ...(this.profile
            ? { profileId: this.profile.id, accountContextId: this.profile.accountContextId }
            : {}),
        };
    try {
      const result = this.ensureSession
        ? { session: await this.ensureSession() }
        : await this.api.request<{ session: NativeSessionInfo }>(
            Methods.NATIVE_SESSION_CREATE,
            params,
          );
      if (
        !this.isConnected ||
        creatingScope !== this.storageScope ||
        (!this.fixture && creatingConnection !== gateway.resourceConnectionId)
      )
        return;
      // The singleton's status may bind this exact target before ensure's continuation.
      // That is the same creation, not permission to replay into another view or account.
      if (
        revision !== this.revision &&
        !(
          this.fixedTarget &&
          this.selectedId === result.session.id &&
          this.selectedNodeId === result.session.executionNodeId
        )
      )
        return;
      if (this.fixedTarget) this.select(result.session.id, result.session.executionNodeId);
      else this.selectRouted(result.session.id, result.session.executionNodeId);
      revision = this.revision;
      this.session = result.session;
      this.busy = true;
      if (firstPrompt || pendingNewAttachments.length) {
        const uploadedRefs: NativeChatAttachmentRef[] = [];
        const migratedDrafts: DraftNativeAttachment[] = pendingNewAttachments.map((item) => ({
          ...item,
        }));
        for (let i = 0; i < migratedDrafts.length; i += 1) {
          const item = migratedDrafts[i]!;
          try {
            const ref = await uploadNativeAttachment(
              this.api,
              {
                sessionId: result.session.id,
                executionNodeId: result.session.executionNodeId,
              },
              item,
            );
            migratedDrafts[i] = { ...item, status: 'uploaded', progress: 1, error: undefined, ref };
            uploadedRefs.push(ref);
          } catch (uploadError) {
            const uploadMessage =
              uploadError instanceof Error ? uploadError.message : String(uploadError);
            migratedDrafts[i] = { ...item, status: 'error', error: uploadMessage };
            // Session is already selected: migrate prompt + attachments into the active composer
            // so Retry / Send work cleanly instead of stranding them in the hidden creation form.
            this.draft = firstPrompt;
            if (firstPrompt) safeLsSet(this.sessionKey(`draft:${result.session.id}`), firstPrompt);
            this.draftAttachments = migratedDrafts;
            this.newSessionAttachments = [];
            this.prompt = '';
            safeLsRemove(this.key('new-prompt'));
            this.error = `The session started, but uploading "${item.filename}" failed: ${uploadMessage}`;
            await this.refreshSessions();
            return;
          }
        }
        const command: LocalCommand = {
          sessionId: result.session.id,
          executionNodeId: result.session.executionNodeId,
          generation: result.session.generation,
          commandId: crypto.randomUUID(),
          text: firstPrompt,
          ...(uploadedRefs.length ? { attachments: uploadedRefs } : {}),
        };
        if (!safeLsSet(this.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
          this.draft = firstPrompt;
          if (migratedDrafts.length) {
            this.draftAttachments = migratedDrafts;
            this.newSessionAttachments = [];
          }
          this.prompt = '';
          safeLsRemove(this.key('new-prompt'));
          this.error =
            'The session started. Browser storage is unavailable; send the prompt from this conversation.';
          return;
        }
        for (const item of migratedDrafts) {
          if (item.previewUrl) {
            (this.sentAttachmentPreviews ??= new Map()).set(item.attachmentId, item.previewUrl);
          }
        }
        this.localCommand = command;
        this.newSessionAttachments = [];
        const recovered = this.recoveredFirstPrompt;
        if (
          recovered?.sessionId === command.sessionId &&
          recovered.text === firstPrompt &&
          this.draft === recovered.visible
        ) {
          this.draft = recovered.previous;
          if (this.draft) safeLsSet(this.sessionKey(`draft:${command.sessionId}`), this.draft);
          else safeLsRemove(this.sessionKey(`draft:${command.sessionId}`));
          this.recoveredFirstPrompt = undefined;
        }
        this.prompt = '';
        safeLsRemove(this.key('new-prompt'));
        await this.deliver(command);
      }
      await this.refreshSessions();
    } catch (cause) {
      if (
        this.creatingAttempt === attempt &&
        this.isConnected &&
        creatingScope === this.storageScope &&
        (this.fixture || creatingConnection === gateway.resourceConnectionId)
      ) {
        revision = this.revision;
        this.error =
          cause instanceof GatewayRequestTimeoutError || !(cause instanceof Error)
            ? 'Session start was not confirmed. Check Sessions before trying again.'
            : cause.message;
      }
    } finally {
      if (this.creatingAttempt === attempt) {
        this.creatingAttempt = undefined;
        if (revision === this.revision) this.busy = false;
      }
    }
  }

  /** Move only unsent composer text when the operator changes launch targets. */
  public takeUnsentDraft(): string {
    const text = this.selectedId ? this.draft : this.prompt;
    if (this.selectedId) {
      this.draft = '';
      safeLsRemove(this.sessionKey(`draft:${this.selectedId}`));
    } else {
      this.prompt = '';
      safeLsRemove(this.key('new-prompt'));
    }
    return text;
  }
  public prepareUnsentDraft(text: string): void {
    if (!text) return;
    if (this.selectedId) {
      this.draft = text;
      safeLsSet(this.sessionKey(`draft:${this.selectedId}`), text);
    } else {
      this.prompt = text;
      safeLsSet(this.key('new-prompt'), text);
    }
  }

  /** Explicit caller intent, through the same persisted command path as the composer. */
  public get canSubmitPrompt(): boolean {
    return this.selectedId
      ? Boolean(this.session && this.canSend)
      : Boolean(this.connected && !this.busy && (this.ensureSession || this.launchReady));
  }

  public async submitPrompt(text: string): Promise<void> {
    if (!text.trim()) return;
    if (this.session && this.selectedId) {
      this.draft = text;
      safeLsSet(this.sessionKey(`draft:${this.selectedId}`), text);
      await this.send();
    } else {
      this.prompt = text;
      safeLsSet(this.key('new-prompt'), text);
      await this.create();
    }
  }

  private get canSend() {
    return (
      this.connected &&
      this.inputAllowed &&
      !this.invalidDelivery &&
      !this.busy &&
      !this.localCommand &&
      !!nativeSendLabel(this.session?.state)
    );
  }

  /** `steer`: the message joins the running turn when the host can take it there. */
  private async send(delivery?: 'steer') {
    const hasDraft = Boolean(this.draft.trim());
    const currentAttachments = this.draftAttachments ?? [];
    const hasAttachments = currentAttachments.length > 0;
    let promptText = this.draft.trim();
    let skipContextPrefix = false;
    if (hasDraft) {
      const slash = dispatchSlashCommand(this.draft);
      if (slash.kind === 'set-display-mode') {
        this.applyDisplayMode(slash.mode, slash.notice);
        this.draft = '';
        if (this.selectedId) safeLsRemove(this.sessionKey(`draft:${this.selectedId}`));
        this.slashActiveIndex = 0;
        this.slashDismissedDraft = '';
        return;
      }
      if (slash.kind === 'update-draft') {
        this.draft = slash.draft;
        if (this.selectedId) safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
        this.slashNotice = slash.notice ?? '';
        this.slashActiveIndex = 0;
        this.slashDismissedDraft = '';
        return;
      }
      if (slash.kind === 'send-prompt') {
        promptText = slash.prompt;
        skipContextPrefix = true;
        this.slashNotice = '';
      }
    }
    if (!this.canSend || (!hasDraft && !hasAttachments) || !this.session) return;
    if (currentAttachments.some((item) => item.status === 'uploading')) {
      this.error = 'Wait for attachments to finish uploading before sending.';
      return;
    }
    const uploadedRefs: NativeChatAttachmentRef[] = [];
    for (const item of currentAttachments) {
      const ref =
        item.status === 'uploaded' && item.ref
          ? item.ref
          : await this.uploadDraftAttachment(item.attachmentId);
      if (!ref) {
        this.error = `Attachment "${item.filename}" failed to upload. Retry or remove it before sending.`;
        return;
      }
      uploadedRefs.push(ref);
    }
    const command: LocalCommand = {
      sessionId: this.session.id,
      executionNodeId: this.session.executionNodeId,
      generation: this.session.generation,
      commandId: crypto.randomUUID(),
      text: skipContextPrefix ? promptText : this.applyMessageContextPrefix(promptText),
      ...(uploadedRefs.length ? { attachments: uploadedRefs } : {}),
    };
    if (!safeLsSet(this.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
      this.error =
        'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
      return;
    }
    for (const item of currentAttachments) {
      if (item.previewUrl) {
        (this.sentAttachmentPreviews ??= new Map()).set(item.attachmentId, item.previewUrl);
      }
    }
    this.draftAttachments = [];
    this.localCommand = command;
    this.draft = '';
    safeLsRemove(this.sessionKey(`draft:${command.sessionId}`));
    await this.deliver(command, delivery);
  }

  private async sendInteractiveReply(text: string): Promise<NativeInteractiveCardSubmitOutcome> {
    const trimmed = text.trim();
    const originSession = this.session;
    const originRevision = this.revision;
    if (!this.canSend || !trimmed || !originSession) return { status: 'failed' };
    const command: LocalCommand = {
      sessionId: originSession.id,
      executionNodeId: originSession.executionNodeId,
      generation: originSession.generation,
      commandId: crypto.randomUUID(),
      text: trimmed,
      origin: 'card',
    };
    if (!safeLsSet(this.sessionKey(`command:${command.sessionId}`), JSON.stringify(command))) {
      this.error =
        'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
      return { status: 'failed' };
    }
    this.localCommand = command;
    const result = await this.deliver(command);
    if (this.revision !== originRevision || this.session?.id !== originSession.id) {
      return { status: 'failed' };
    }
    if (!result || this.error) return { status: 'failed' };
    if (result.queued && !result.submitted) {
      return { status: 'queued', commandId: result.commandId || command.commandId };
    }
    return { status: 'submitted' };
  }

  private async handleInteractiveCardSubmit(
    cardKey: string,
    detail: NativeInteractiveCardSubmitDetail,
  ): Promise<NativeInteractiveCardSubmitOutcome> {
    const originRevision = this.revision;
    const originSessionId = this.session?.id;
    const outcome = await this.sendInteractiveReply(detail.replyText);
    if (this.revision !== originRevision || this.session?.id !== originSessionId) {
      return { status: 'failed' };
    }
    if (typeof outcome === 'object' && outcome.status === 'queued') {
      if (this.cardReceipts.get(cardKey)?.phase !== 'dispatched') {
        const queuedReceipt: InteractiveCardReceipt = {
          phase: 'queued',
          commandId: outcome.commandId,
          summary: detail.summary,
        };
        const reconciled = reconcileQueuedCardReceipt(
          queuedReceipt,
          this.receipts,
          this.transcript.events,
        );
        if (!reconciled) {
          return { status: 'failed' };
        }
        this.recordCardReceipt(cardKey, reconciled);
        return reconciled.phase === 'submitted' ? { status: 'submitted' } : outcome;
      }
      return outcome;
    }
    if (outcome === true || (typeof outcome === 'object' && outcome.status === 'submitted')) {
      if (this.cardReceipts.get(cardKey)?.phase !== 'dispatched') {
        this.recordCardReceipt(cardKey, {
          phase: 'submitted',
          summary: detail.summary,
        });
      }
      return outcome;
    }
    return { status: 'failed' };
  }

  private async handleInteractiveCardDispatch(
    cardKey: string,
    params: RunCreateParams,
  ): Promise<{ runId: string } | { status: 'uncertain'; message?: string }> {
    const persistedReceipts = loadPersistedCardReceipts();
    const existing =
      activeDispatchReceipts.get(cardKey) ??
      persistedReceipts.get(cardKey) ??
      this.cardReceipts.get(cardKey);
    if (existing?.phase === 'dispatched') {
      this.cardReceipts = persistedReceipts;
      return { runId: existing.runId };
    }
    if (existing?.phase === 'dispatching' || existing?.phase === 'dispatch-uncertain') {
      this.cardReceipts = persistedReceipts;
      return { status: 'uncertain', message: DISPATCH_UNCERTAIN_MESSAGE };
    }
    const summary = [
      params.project,
      params.ticketOrPr,
      params.flowType,
      [params.runner, params.model, params.effort].filter(Boolean).join(' / '),
    ]
      .filter(Boolean)
      .join(' · ');
    const pendingReceipt: InteractiveCardReceipt = {
      phase: 'dispatching',
      summary,
    };
    // Persist pending dispatch intent BEFORE sending `run.create` so navigating away or remounting
    // mid-flight keeps the card locked and updates live when the gateway responds.
    activeDispatchReceipts.set(cardKey, pendingReceipt);
    if (!savePersistedCardReceipt(cardKey, pendingReceipt)) {
      activeDispatchReceipts.delete(cardKey);
      this.cardReceipts = loadPersistedCardReceipts();
      notifyCardReceiptListeners();
      throw new Error(
        'Browser storage is unavailable — cannot safely lock dispatch. Use Confirm in chat instead.',
      );
    }
    this.cardReceipts = loadPersistedCardReceipts();
    notifyCardReceiptListeners();

    try {
      const result = await gateway.request<RunCreateResult>(Methods.RUN_CREATE, params);
      const runId = result.run.id;
      const dispatchedReceipt: InteractiveCardReceipt = {
        phase: 'dispatched',
        runId,
        summary,
      };
      activeDispatchReceipts.delete(cardKey);
      savePersistedCardReceipt(cardKey, dispatchedReceipt);
      this.cardReceipts = loadPersistedCardReceipts();
      notifyCardReceiptListeners();
      return { runId };
    } catch (cause) {
      activeDispatchReceipts.delete(cardKey);
      if (isConfirmedPreAdmissionRejection(cause)) {
        // Gateway proved pre-admission rejection: unlock the card so the operator can fix fields.
        deletePersistedCardReceipt(cardKey);
        this.cardReceipts = loadPersistedCardReceipts();
        notifyCardReceiptListeners();
        throw cause;
      }
      // Generic server error (METHOD_ERROR/INTERNAL_ERROR) or transport drop may have committed.
      const uncertainReceipt: InteractiveCardReceipt = {
        phase: 'dispatch-uncertain',
        summary,
        message: DISPATCH_UNCERTAIN_MESSAGE,
      };
      savePersistedCardReceipt(cardKey, uncertainReceipt);
      this.cardReceipts = loadPersistedCardReceipts();
      notifyCardReceiptListeners();
      return { status: 'uncertain', message: DISPATCH_UNCERTAIN_MESSAGE };
    }
  }

  /**
   * Implement: a new default-mode session like this one, whose first message is the plan. Its
   * delivery is kept like a typed message's, so it shows, and survives a refresh, in the new
   * session.
   */
  private async implement(plan: string) {
    const source = this.session;
    if (
      !source ||
      this.worker ||
      this.compact ||
      this.busy ||
      !this.connected ||
      !this.historyCurrent ||
      !this.inputAllowed ||
      this.localCommand
    )
      return;
    const revision = this.revision;
    this.busy = true;
    this.error = '';
    let created: NativeSessionInfo;
    try {
      ({ session: created } = await this.api.request<{ session: NativeSessionInfo }>(
        Methods.NATIVE_SESSION_CREATE,
        nativeImplementSession(source),
      ));
    } catch (error) {
      if (revision === this.revision) {
        this.error = `${(error as Error).message}. Check Sessions before implementing again.`;
        this.busy = false;
      }
      return;
    }
    if (revision !== this.revision || !this.isConnected) return;
    const command: LocalCommand = {
      sessionId: created.id,
      executionNodeId: created.executionNodeId,
      generation: created.generation,
      commandId: crypto.randomUUID(),
      text: nativeImplementPrompt(plan),
    };
    const stored = safeLsSet(this.sessionKey(`command:${created.id}`), JSON.stringify(command));
    this.selectRouted(created.id, created.executionNodeId);
    this.session = created;
    void this.refreshSessions();
    if (!stored) {
      // Nothing can track its delivery: leave the message for the reader to send.
      this.draft = command.text;
      this.error =
        'Browser storage is unavailable. Enable storage to preserve delivery receipts across refresh.';
      return;
    }
    await this.deliver(command);
  }

  /** Sends a command already kept as this session's pending message. */
  private async deliver(
    command: LocalCommand,
    delivery?: 'steer',
  ): Promise<NativeSessionSendResult | undefined> {
    this.error = '';
    const revision = this.revision;
    try {
      return await this.api.request<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
        sessionId: command.sessionId,
        executionNodeId: command.executionNodeId,
        commandId: command.commandId,
        text: command.text,
        ...(command.attachments?.length
          ? { attachments: command.attachments.map((att) => ({ attachmentId: att.attachmentId })) }
          : {}),
        ...(delivery ? { delivery } : {}),
        ...(this.worker ? { worker: this.workerControl } : {}),
      });
    } catch (error) {
      if (revision === this.revision)
        this.error = `${(error as Error).message}. Delivery is unconfirmed; this message will not be resent.`;
      return undefined;
    } finally {
      this.schedule(0);
    }
  }

  private async sessionAction(
    method:
      | typeof Methods.NATIVE_SESSION_INTERRUPT
      | typeof Methods.NATIVE_SESSION_CLOSE
      | typeof Methods.NATIVE_SESSION_CANCEL,
    params: { commandId?: string } = {},
  ) {
    if (!this.session || this.busy || !this.connected || !this.inputAllowed) return;
    const revision = this.revision;
    this.busy = true;
    this.error = '';
    try {
      await this.api.request(method, {
        sessionId: this.session.id,
        executionNodeId: this.session.executionNodeId,
        ...params,
        ...(this.worker ? { worker: this.workerControl } : {}),
      });
    } catch (error) {
      if (revision === this.revision) this.error = (error as Error).message;
    } finally {
      if (revision === this.revision) this.busy = false;
      this.schedule(0);
    }
  }

  /** Edit: the host removes the queued message, and its release puts the text back here. */
  private async editQueued() {
    const commandId = this.localCommand?.commandId;
    const receipt = this.receipts.find((item) => item.commandId === commandId);
    if (commandId && nativeMessageCancelable(this.session, receipt))
      await this.sessionAction(Methods.NATIVE_SESSION_CANCEL, { commandId });
  }

  private async cancelQueuedFollowUp(item: NativeQueuedFollowUp) {
    if (item.isLocal) {
      await this.editQueued();
      return;
    }
    const receipt = this.receipts.find((entry) => entry.commandId === item.commandId);
    if (nativeMessageCancelable(this.session, receipt)) {
      await this.sessionAction(Methods.NATIVE_SESSION_CANCEL, { commandId: item.commandId });
    }
  }

  private async dispatchCompact() {
    this.contextPopoverOpen = false;
    if (!this.canSend || !this.session) return;
    await this.sendInteractiveReply(buildCompactSlashPrompt(''));
  }

  private startNewSessionHere(session: NativeSessionInfo) {
    const targetNode = session.executionNodeId || 'local';
    const targetCwd = session.cwd;
    const targetRunner = session.runner;
    const targetModel = session.observedModel ?? session.model ?? '';
    const targetMode = session.mode;

    this.contextPopoverOpen = false;
    this.selectRouted('');

    const choices = this.launchChoices;
    const exactKey = nativeLaunchContextKey({ cwd: targetCwd, executionNodeId: targetNode });
    const exactMatch = choices.find(
      (choice) =>
        choice.kind === 'workspace' && choice.key === exactKey && !choice.unavailableReason,
    );
    if (exactMatch) {
      this.chooseLaunch(exactMatch.key);
    } else {
      const customChoice = choices.find(
        (choice) =>
          choice.kind === 'custom' &&
          choice.executionNodeId === targetNode &&
          !choice.unavailableReason,
      );
      if (customChoice) {
        this.chooseCustomLaunch(targetNode, targetCwd);
      } else {
        this.executionNodeId = targetNode;
        this.cwd = targetCwd;
        this.customCwd = true;
      }
    }

    if (this.catalog) {
      this.executionPicker.setCatalog(
        catalogForNativeRunners(this.catalog.runners, undefined, this.executionNodeId),
      );
    }
    if (targetRunner) {
      this.runner = targetRunner;
    }
    if (targetModel) {
      this.model = targetModel;
      this.preservedLaunchModel = {
        executionNodeId: this.executionNodeId,
        runner: this.runner,
        model: targetModel,
      };
    } else {
      this.preservedLaunchModel = undefined;
    }
    this.mode = targetMode;
    // Per ADR-057, standalone launches always default to Ask; bypass requires a fresh opt-in.
    this.approvalMode = 'ask';
    this.syncLaunchUrl();
  }

  private async respond(event: NativeSessionEvent, response: NativeSessionResponse) {
    const request = event.request;
    if (
      !request ||
      !this.session ||
      event.sessionId !== this.session.id ||
      event.generation !== this.session.generation ||
      this.responseDisabled(event)
    )
      return;
    const attempt = this.sessionKey(`response:${event.sessionId}:${request.id}`);
    if (!safeLsSet(attempt, 'attempted')) {
      this.error = 'Browser storage is unavailable. Enable it before answering.';
      return;
    }
    this.responseAttempts = new Set([...this.responseAttempts, request.id]);
    const revision = this.revision;
    this.error = '';
    try {
      await this.api.request(Methods.NATIVE_SESSION_RESPOND, {
        sessionId: event.sessionId,
        executionNodeId: this.session.executionNodeId,
        requestId: request.id,
        ...response,
        ...(this.worker ? { worker: this.workerControl } : {}),
      });
    } catch (error) {
      if (revision === this.revision)
        this.error = `${(error as Error).message}. The answer will not be resent.`;
    } finally {
      this.schedule(0);
    }
  }

  private responseDisabled(event: NativeSessionEvent) {
    return (
      !this.connected ||
      !this.inputAllowed ||
      !this.requests.some(
        (current) =>
          current.request?.id === event.request?.id && current.generation === event.generation,
      ) ||
      event.generation !== this.session?.generation ||
      !!event.responseState ||
      this.responseAttempts.has(event.request?.id ?? '') ||
      !!safeLsGet(this.sessionKey(`response:${event.sessionId}:${event.request?.id}`))
    );
  }

  private answer(event: NativeSessionEvent, form: HTMLFormElement) {
    const data = new FormData(form);
    const answers: Record<string, string[]> = {};
    for (const question of event.request?.questions ?? []) {
      const values = data.getAll(question.id).map(String).filter(Boolean);
      const free = String(data.get(`free:${question.id}`) ?? '').trim();
      answers[question.id] = free ? [free] : values;
      if (!answers[question.id].length) {
        this.error = 'Answer every question before sending.';
        return;
      }
    }
    void this.respond(event, { answers });
  }

  /**
   * Co-Pilot's panel can scroll the composer out of sight (short window, settings open), so a
   * request the operator has not seen yet scrolls its approval controls into view.
   */
  private revealNewRequests(previous: readonly NativeSessionEvent[] | undefined): void {
    if (this.navigationRoute !== 'copilot') return;
    const seen = new Set((previous ?? []).map((event) => event.request?.id));
    const unseen = this.requests.find((event) => event.request && !seen.has(event.request.id));
    if (!unseen?.request) return;
    // Align the request's end: its answer controls are last, and a long request can exceed the view.
    const id = unseen.request.id;
    [...this.renderRoot.querySelectorAll<HTMLElement>('.request')]
      .find((element) => element.dataset.requestId === id)
      ?.scrollIntoView({ block: 'end' });
  }

  private renderRequest(event: NativeSessionEvent) {
    return renderNativeSessionRequest({
      event,
      disabled: this.responseDisabled(event),
      session: this.session,
      connected: this.connected,
      answer: (form) => this.answer(event, form),
      respond: (response) => {
        void this.respond(event, response);
      },
    });
  }

  private readSavedPage(after?: number): void {
    if (!this.historyTarget) return;
    const data = this.historyObservation.data;
    const start =
      after ??
      data?.omissions?.[0]?.after ??
      Math.max(data?.scope?.startAfter ?? 0, (data?.historyBefore ?? 200) - 200);
    void getResourceCache()
      ?.conversations?.readPage(this.historyTarget, start)
      .catch((error) => {
        this.error = error instanceof Error ? error.message : String(error);
      });
  }
  private renderSavedPage() {
    const history = this.historyObservation.history;
    if (!history) return nothing;
    return html`<dialog open class="saved-native-page" aria-label="Saved journal page">
      <button
        @click=${() =>
          this.historyTarget &&
          getResourceCache()?.conversations?.dismissHistory(this.historyTarget)}
      >
        Close saved output
      </button>
      <p>${history.loading ? 'Reading saved page…' : history.error || 'Saved output, read-only'}</p>
      ${history.page
        ? nativeTimeline(history.page.events).map(
            (entry) =>
              html`<article>
                <small>${entry.kind}</small>
                <pre>${entry.text}</pre>
              </article>`,
          )
        : nothing}
      ${history.page?.hasMore
        ? html`<button @click=${() => this.readSavedPage(history.page!.cursor)}>
            Next saved page
          </button>`
        : nothing}
    </dialog>`;
  }

  render() {
    const session = this.session;
    const implementable = Boolean(
      session && !this.worker && !this.compact && this.historyCurrent && this.inputAllowed,
    );
    // Rows once per render: they feed both Implement and the timeline.
    const rows = implementable || (session && !this.creating) ? this.timelineRows() : [];
    const displayRows = buildNativeDisplayRowsForMode(rows, {
      mode: this.displayMode,
      expandedMessages: this.expandedMessages,
      sessionState: session?.state,
      inspectVerb: 'Click',
    });
    const turnUsageByEntryKey = resolveTurnUsageByEntryKey(rows);
    const timelineEntries = this.timeline();
    const supersededCardKeys = this.resolveSupersededCards(timelineEntries);
    const sessionScope = session ? `${session.executionNodeId}:${session.id}` : '';
    const artifacts = session ? this.cachedArtifacts(timelineEntries, sessionScope) : [];
    const retainedFill =
      session && this.retainedContextFill?.scope === sessionScope
        ? this.retainedContextFill.metrics
        : null;
    const contextFill = session
      ? resolveNativeSessionContextFill(session, this.transcript.events, retainedFill)
      : null;
    if (session && contextFill) {
      this.retainedContextFill = { scope: sessionScope, metrics: contextFill };
    }
    const slashMatches =
      this.draft && this.draft !== this.slashDismissedDraft
        ? matchSlashCommandQuery(this.draft)
        : [];
    const localSlashReady =
      Boolean(this.draft.trim()) && dispatchSlashCommand(this.draft).kind === 'set-display-mode';
    const uploadingAttachments = (this.draftAttachments ?? []).some(
      (item) => item.status === 'uploading',
    );
    const canStop = Boolean(
      session &&
      this.connected &&
      this.inputAllowed &&
      !this.busy &&
      session.capabilities.interrupt &&
      ['running', 'waiting'].includes(session.state),
    );
    const composerState = resolveCommandCenterComposerState({
      session,
      draft: this.draft,
      hasAttachments: (this.draftAttachments?.length ?? 0) > 0,
      uploadingAttachments,
      canSend: this.canSend,
      canStop,
      steerAvailable: nativeSteerAvailable(session, this.requests),
      localSlashReady,
      sendLabel: nativeSendLabel(session?.state),
    });
    const queuedFollowUps = resolveNativeQueuedFollowUps({
      session,
      localCommand: this.localCommand,
      receipts: this.receipts,
      events: this.transcript.events,
    });
    this.implementKey =
      session && implementable
        ? nativeImplementableKey(session, rows, this.requests, Boolean(this.localCommand))
        : undefined;
    const lastReceipt = this.localCommand
      ? this.receipts.find((receipt) => receipt.commandId === this.localCommand?.commandId)
      : this.receipts.at(-1);
    const canResume =
      !this.worker &&
      !this.fixedTarget &&
      !this.compact &&
      session &&
      session.capabilities.resume &&
      session.nativeSessionId &&
      ['closed', 'failed'].includes(session.state) &&
      (!session.processPid || session.processStopped);
    const omissionNotice = nativeConversationOmissionNotice(this.historyObservation.data);
    const readError = this.pollError || this.inventoryError || this.catalogError;
    const headerContext = {
      worker: this.worker,
      fixedTarget: this.fixedTarget,
      copilotTarget: this.resolvedCopilotTarget(),
      pinAllowed: this.hasFarmWorkspaceAccess,
      workspaceScope: this.storageScope || getResourceWorkspaceKey() || '',
      sessions: this.sessions,
      selectedId: this.selectedId,
      selectedNodeId: this.selectedNodeId,
      session,
      connected: this.connected,
      caughtUp: this.caughtUp,
      refreshingHistory:
        isSupersededRead(this.historyObservation.error) ||
        Boolean(this.currentApprovalAcknowledgement),
      work: this.work(),
      busy: this.busy,
      workspace: this.workspace,
      workspaceAllowed: this.workspaceAllowed,
      taskHistory: this.taskHistory,
      fullscreen: this.fullscreen,
      toggleFullscreen: () => void this.toggleFullscreen(),
      requestCount: this.requests.length,
      sessionChoice: (item: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>) =>
        this.sessionChoice(item),
      select: (id: string, node = 'local') => this.selectRouted(id, node),
      readError,
      readErrorCode: this.pollError
        ? this.historyObservation.error?.code
        : this.inventoryError
          ? this.inventoryErrorCode
          : this.catalogErrorCode,
      unavailableSince: this.readUnavailableSince,
      observedAt: this.historyObservation.observedAt,
      historyObservation: this.historyObservation,
      unsupported:
        this.historyObservation.status === 'unsupported' ||
        this.inventoryUnsupported ||
        this.catalogUnsupported,
      refresh: () => {
        const cache = getResourceCache();
        const owner = getResourceNativeOwnerId();
        if (!cache || !owner) return;
        if (this.historyTarget) {
          cache.conversations?.retry(this.historyTarget);
          return;
        }
        const queries = [
          nativeObservationQuery(Methods.NATIVE_SESSION_LIST, {}, owner),
          nativeObservationQuery(Methods.NATIVE_SESSION_CATALOG, {}, owner),
        ];
        void Promise.all(
          queries.filter((query) => cache.read(query).error).map((query) => cache.retry(query)),
        ).catch((cause) => {
          this.error = cause instanceof Error ? cause.message : String(cause);
        });
      },
      toggleWorkspace: () => {
        this.workspace = !this.workspace;
      },
      displayMode: this.displayMode,
      onCycleDisplayMode: () => this.cycleDisplayMode(),
      artifactCount: artifacts.length,
      artifactsOpen: this.artifactsDrawerOpen,
      onToggleArtifacts: () => {
        this.artifactsDrawerOpen = !this.artifactsDrawerOpen;
        if (this.artifactsDrawerOpen) this.contextPopoverOpen = false;
      },
      contextFill,
      contextPopoverOpen: this.contextPopoverOpen,
      onToggleContextPopover: () => {
        this.contextPopoverOpen = !this.contextPopoverOpen;
        if (this.contextPopoverOpen) this.artifactsDrawerOpen = false;
      },
    };
    const showCompactStatus =
      this.compact &&
      (!this.connected ||
        Boolean(readError) ||
        !this.caughtUp ||
        Boolean(this.readUnavailableSince) ||
        this.historyObservation.status === 'stale' ||
        headerContext.unsupported);
    return html`
      <style>
        .saved-native-page {
          position: fixed;
          inset: 24px;
          z-index: 1000;
          overflow: auto;
          max-height: calc(100vh - 48px);
          max-width: calc(100vw - 48px);
          background: var(--fs-bg-surface, #181818);
          color: inherit;
        }
        .saved-native-page pre {
          white-space: pre-wrap;
          overflow-wrap: anywhere;
        }
        .native-history-notice {
          min-height: 26px;
          max-height: 26px;
          overflow: hidden;
          font-size: 12px;
        }
      </style>
      ${this.renderSavedPage()}
      ${!this.compact || omissionNotice
        ? html`<div class="native-history-notice" role="status">
            ${omissionNotice}
            ${omissionNotice
              ? html`<button @click=${() => this.readSavedPage()}>Read saved output</button>`
              : nothing}
          </div>`
        : nothing}
      ${this.compact
        ? showCompactStatus
          ? html`<native-read-status
              .context=${{
                ...headerContext,
                selected: Boolean(this.selectedId),
                sessionState: session?.state,
              }}
            ></native-read-status>`
          : nothing
        : renderNativeSessionHeader(headerContext)}
      ${renderConversationArtifactsDrawer({
        open: this.artifactsDrawerOpen,
        items: artifacts,
        onClose: () => {
          this.artifactsDrawerOpen = false;
        },
        onSelect: (item) => this.scrollToArtifact(item),
      })}
      ${renderContextFillPopover({
        open: this.contextPopoverOpen,
        metrics: contextFill,
        canCompact: Boolean(session && this.canSend),
        compactPending: this.busy,
        canNewSessionHere: Boolean(session && !this.worker && !this.fixedTarget && !this.compact),
        onClose: () => {
          this.contextPopoverOpen = false;
        },
        onCompact: () => {
          void this.dispatchCompact();
        },
        onNewSessionHere: () => {
          if (session) this.startNewSessionHere(session);
        },
      })}
      ${this.linkedRun
        ? renderNativeRunProgressStrip({
            run: this.linkedRun,
            model: this.runStripModel(),
            progress: this.linkedRunProgress,
            stale: this.linkedRunProgressStale,
            progressError: this.linkedRunProgressError || undefined,
            expanded: this.runStripExpanded,
            onToggle: () => {
              this.runStripExpanded = !this.runStripExpanded;
            },
            onRetryProgress: this.observedProgressQuery
              ? () => {
                  const cache = getResourceCache();
                  if (cache && this.observedProgressQuery) {
                    void cache.retry(this.observedProgressQuery);
                  }
                }
              : undefined,
          })
        : nothing}
      ${!this.compact || this.error
        ? html`<div
            class="error launch-error"
            role=${this.error ? 'alert' : 'status'}
            aria-live="polite"
          >
            ${this.error || nothing}
          </div>`
        : nothing}
      ${this.worker && (this.taskHistory || (this.session && !this.workerControl))
        ? html`<p class="meta" data-testid="native-worker-read-only">
            ${this.taskHistory
              ? 'This task history is read-only. Slot files reflect the current workspace.'
              : 'Input unavailable for this task. Use its task controls for recovery, or select the current worker.'}
          </p>`
        : nothing}
      ${this.creating
        ? html`<section
            class="new-session ${this.dragOver ? 'drag-over' : ''}"
            @dragover=${(event: DragEvent) => this.handleComposerDragOver(event)}
            @dragleave=${(event: DragEvent) => this.handleComposerDragLeave(event)}
            @drop=${(event: DragEvent) => this.handleComposerDrop(event, true)}
          >
            <label class="launch-prompt"
              >What would you like to work on?
              ${renderComposerAttachmentStrip(this.newSessionAttachments ?? [], (id) =>
                this.removeDraftAttachment(id, true),
              )}
              ${renderVoiceDictationBar({
                controller: this.voiceDictation,
                target: 'new-prompt',
              })}
              ${this.fixedTarget && !this.hideQuickAsks && !this.prompt.trim() && !this.busy
                ? (() => {
                    const asks = resolveQuickAsksForContext(
                      this.resolveEffectiveQuickAskContext(),
                      this.quickAskConfig,
                    );
                    return html`<div
                      class="quick-steer-bar"
                      role="toolbar"
                      aria-label="Quick Asks"
                      data-testid="native-launch-quick-asks"
                    >
                      ${asks.map(
                        (ask) =>
                          html`<button
                            type="button"
                            class="quick-steer-chip"
                            data-quick-ask="true"
                            data-testid=${`native-quick-ask-chip-${ask.id}`}
                            title=${ask.prompt}
                            @click=${() => {
                              void this.submitPrompt(ask.prompt).catch((err: unknown) => {
                                this.error = err instanceof Error ? err.message : String(err);
                              });
                            }}
                          >
                            <span class="quick-steer-chip-glyph" aria-hidden="true">✦</span>
                            <span>${ask.label}</span>
                          </button>`,
                      )}
                      <button
                        type="button"
                        class="quick-steer-chip quick-steer-chip--config"
                        data-testid="native-quick-asks-config"
                        aria-label="Configure Quick Asks"
                        title="Configure Quick Asks in Settings"
                        @click=${() => this.openQuickAsksSettings()}
                      >
                        <span aria-hidden="true">⚙</span>
                      </button>
                    </div>`;
                  })()
                : nothing}
              <textarea
                data-testid="native-prompt"
                rows="7"
                .value=${this.prompt}
                ?disabled=${this.busy}
                @paste=${(event: ClipboardEvent) => this.handleComposerPaste(event, true)}
                @input=${(event: Event) => {
                  this.prompt = (event.target as HTMLTextAreaElement).value;
                  safeLsSet(this.key('new-prompt'), this.prompt);
                }}
                @keydown=${(event: KeyboardEvent) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                    event.preventDefault();
                    void this.create();
                  }
                }}
              ></textarea>
            </label>
            ${this.fixedTarget
              ? nothing
              : html`<div class="launch-controls">
                    <label
                      >Where to run<native-workspace-picker
                        data-testid="native-context"
                        .choices=${this.launchChoices}
                        .catalogNodes=${this.catalog?.executionNodes ?? []}
                        .unavailableNodes=${this.unavailableNodes}
                        .sessions=${this.sessions}
                        .value=${this.launchSelectionKey}
                        .executionNodeId=${this.executionNodeId}
                        .cwd=${this.cwd}
                        .customCwd=${this.customCwd}
                        ?disabled=${this.busy}
                        @change=${(event: Event) => {
                          const detail = (event as CustomEvent<NativeWorkspacePickDetail | null>)
                            .detail;
                          if (detail?.kind === 'custom' && detail.executionNodeId) {
                            this.chooseCustomLaunch(detail.executionNodeId, detail.cwd);
                            return;
                          }
                          const value =
                            detail?.key ??
                            (event.target as (HTMLElement & { value?: string }) | null)?.value ??
                            '';
                          this.chooseLaunch(value);
                        }}
                      >
                        ${this.renderLaunchSummaryText()}
                      </native-workspace-picker></label
                    >
                    ${this.customCwd
                      ? html`<label
                          >Directory on ${this.executionNodeId}<input
                            data-testid="native-cwd"
                            .value=${this.cwd}
                            ?disabled=${this.busy}
                            @input=${(event: Event) => {
                              this.cwd = (event.target as HTMLInputElement).value;
                              this.error = '';
                              this.syncLaunchUrl();
                            }}
                        /></label>`
                      : nothing}
                    <review-dispatch-picker
                      .viewModel=${this.executionPicker}
                      .discover=${false}
                      .disabled=${this.busy}
                      @review-dispatch-change=${() => {
                        this.mode = 'default';
                        this.error = '';
                        this.syncLaunchUrl();
                        this.requestUpdate();
                      }}
                    ></review-dispatch-picker>
                  </div>

                  ${this.renderApprovalMode()}
                  <details class="launch-advanced" data-testid="native-advanced">
                    <summary>Advanced</summary>
                    ${this.catalog?.contexts.some(
                      (context) =>
                        (context.executionNodeId ?? 'local') === this.executionNodeId &&
                        context.supportsProfiles,
                    )
                      ? keyed(
                          this.revision,
                          html`<native-profiles
                            .api=${this.api}
                            .executionNodeId=${this.executionNodeId}
                            .runner=${this.runner}
                            .disabled=${this.busy || !this.connected}
                            @native-profile-change=${(
                              event: CustomEvent<NativeProfileSelection>,
                            ) => {
                              const selected = event.detail;
                              if (selected.executionNodeId !== this.executionNodeId) return;
                              this.error = '';
                              this.profile = selected.profile;
                              this.profileReady = selected.ready;
                              this.profileNodeId = selected.executionNodeId;
                              if (selected.profile && selected.profile.runner !== this.runner) {
                                this.runner = selected.profile.runner;
                                this.model =
                                  this.catalog?.runners.find(
                                    (option) => option.runner === this.runner,
                                  )?.defaultModel ?? '';
                                this.mode = 'default';
                              }
                            }}
                          ></native-profiles>`,
                        )
                      : nothing}
                    <label
                      >Interaction mode<sleek-select
                        block
                        mode="modal"
                        heading="Interaction mode"
                        description="Choose whether the runner starts in default execution or planning mode."
                        data-testid="native-mode"
                        .value=${this.mode}
                        ?disabled=${this.busy}
                        @change=${(e: Event) => {
                          this.mode =
                            (e.target as HTMLElement & { value: string }).value === 'plan'
                              ? 'plan'
                              : 'default';
                          this.error = '';
                          this.syncLaunchUrl();
                        }}
                      >
                        ${(
                          this.catalog?.runners.find((option) => option.runner === this.runner)
                            ?.modes ?? []
                        ).map(
                          (mode) =>
                            html`<option
                              value=${mode}
                              data-subtitle=${mode === 'plan'
                                ? 'Draft an implementation plan before editing files'
                                : 'Standard interactive coding session'}
                              .selected=${mode === 'plan'
                                ? this.mode === 'plan'
                                : this.mode === 'default'}
                            >
                              ${mode === 'plan' ? 'Plan' : 'Default'}
                            </option>`,
                        )}
                      </sleek-select></label
                    >
                  </details>`}
            <div class="actions">
              <button
                class="primary"
                data-testid="native-create"
                ?disabled=${this.fixedTarget
                  ? !this.connected ||
                    this.busy ||
                    (!this.prompt.trim() && !(this.newSessionAttachments?.length ?? 0)) ||
                    !this.ensureSession
                  : Boolean(
                      this.catalog?.executionNodes?.find(
                        (node) => node.executionNodeId === this.executionNodeId,
                      )?.unavailableReason,
                    ) ||
                    !this.connected ||
                    (!this.fixture && !this.catalogCurrent) ||
                    this.busy ||
                    !this.launchReady ||
                    (!this.prompt.trim() && !(this.newSessionAttachments?.length ?? 0)) ||
                    !this.cwd.trim() ||
                    !this.runner ||
                    !this.profileReady}
                @click=${() => this.create()}
              >
                ${this.busy ? 'Starting…' : this.fixedTarget ? 'Send to Co-Pilot' : 'Start session'}
              </button>
              ${renderAttachButton({
                capabilities: this.currentMultimodalCapabilities(),
                disabled: this.busy || !this.connected,
                count: this.newSessionAttachments?.length ?? 0,
                inputTestId: 'native-new-attachment-input',
                onTrigger: () =>
                  this.triggerFilePicker('[data-testid="native-new-attachment-input"]'),
                onFiles: (files) => this.addDraftFiles(files, true),
              })}
              ${renderVoiceDictationButton({
                supported: isBrowserVoiceDictationSupported(this.voiceSttCapability),
                controller: this.voiceDictation,
                target: 'new-prompt',
                disabled: this.busy || !this.connected,
                testId: 'native-new-voice-dictate',
                onStart: () => this.startVoiceDictation('new-prompt'),
              })}
            </div>
          </section>`
        : session
          ? html`
              ${this.compact
                ? nothing
                : html`<div class="identity">
                    <strong
                      >${session.name ? `${session.name} · ` : ''}${session.runner} ·
                      ${session.model ?? 'Runner default'} · ${session.mode}</strong
                    ><span class="meta"
                      >${session.cwd}${session.profileId
                        ? ` · Profile ${session.profileId}`
                        : ''}</span
                    >
                    ${this.renderApprovalMode(session)}
                    <details>
                      <summary>Session details</summary>
                      <div class="meta">
                        Session ${session.id}<br />Conversation ${session.nativeSessionId}<br />Version
                        ${session.version}<br />${session.executionNodeId} ·
                        ${session.accountContextId}
                      </div>
                    </details>
                  </div>`}
              <div
                class="layout ${this.workspace && this.workspaceAllowed
                  ? 'workspace-visible'
                  : 'conversation-only'}"
              >
                <section class="conversation">
                  <div
                    class="timeline"
                    aria-label="Agent conversation"
                    @scroll=${this.timelineScrolled}
                  >
                    ${keyed(
                      `${this.selectedNodeId}:${this.selectedId}`,
                      repeat(
                        displayRows,
                        (item) =>
                          item.kind === 'work'
                            ? `work:${item.key}`
                            : item.kind === 'activity-group'
                              ? `activity:${item.key}`
                              : item.kind === 'quiet-turn'
                                ? item.turnKey
                                : item.key,
                        (item) =>
                          item.kind === 'quiet-turn'
                            ? renderQuietTurnPill({
                                item,
                                expanded: this.expandedQuietTurns.has(item.turnKey),
                                onToggle: (turnKey) => this.toggleQuietTurn(turnKey),
                                renderHiddenEntry: ({ row, rowIndex }) =>
                                  this.renderEntry(
                                    row.entry,
                                    session,
                                    false,
                                    nativePlanOpen(row, this.watchedTools),
                                    {
                                      thinkingStreaming: isThinkingRowStreaming(rows, rowIndex),
                                      toolLive: isToolRowLive(rows, rowIndex, session.state),
                                      turnUsage: turnUsageByEntryKey.get(row.key),
                                      supersededCard: supersededCardKeys.has(row.key),
                                    },
                                  ),
                              })
                            : item.kind === 'work'
                              ? html`<article class="work">
                                  <button
                                    class="work-toggle"
                                    data-testid="native-work-fold"
                                    aria-expanded=${this.foldIsOpen(item.key) ? 'true' : 'false'}
                                    @click=${(event: Event) => {
                                      const open = this.foldIsOpen(item.key);
                                      const toggle = () => {
                                        this.foldOpen = new Map(this.foldOpen).set(item.key, !open);
                                      };
                                      void this.toggleInPlace(event.currentTarget, open, toggle);
                                    }}
                                  >
                                    ${item.label}
                                  </button>
                                </article>`
                              : item.kind === 'activity-group'
                                ? html`<article
                                    class="activity-group-row"
                                    data-sequence=${item.key}
                                    ?hidden=${item.fold !== undefined &&
                                    !this.foldIsOpen(item.fold)}
                                  >
                                    <details
                                      class="activity-group"
                                      data-testid="native-activity-group"
                                      .open=${this.expandedActivityGroups.has(item.key)}
                                      @toggle=${(event: Event) => {
                                        const details = event.currentTarget as HTMLDetailsElement;
                                        if (
                                          details.open === this.expandedActivityGroups.has(item.key)
                                        )
                                          return;
                                        const next = new Set(this.expandedActivityGroups);
                                        if (details.open) next.add(item.key);
                                        else next.delete(item.key);
                                        this.expandedActivityGroups = next;
                                      }}
                                    >
                                      <summary>${item.summary}</summary>
                                      <div class="activity-group-items">
                                        ${this.expandedActivityGroups.has(item.key)
                                          ? item.entries.map(({ row }) =>
                                              this.renderEntry(
                                                row.entry,
                                                session,
                                                false,
                                                nativePlanOpen(row, this.watchedTools),
                                              ),
                                            )
                                          : nothing}
                                      </div>
                                    </details>
                                  </article>`
                                : this.renderEntry(
                                    item.row.entry,
                                    session,
                                    item.row.fold !== undefined && !this.foldIsOpen(item.row.fold),
                                    nativePlanOpen(item.row, this.watchedTools),
                                    {
                                      thinkingStreaming: isThinkingRowStreaming(
                                        rows,
                                        item.rowIndex,
                                      ),
                                      toolLive: isToolRowLive(rows, item.rowIndex, session.state),
                                      turnUsage: turnUsageByEntryKey.get(item.row.key),
                                      supersededCard: supersededCardKeys.has(item.row.key),
                                    },
                                  ),
                      ),
                    )}
                    ${this.localCommand &&
                    !nativeMessageShown(this.transcript.events, this.localCommand.commandId)
                      ? html`<article class="user">
                          <span class="meta">You · ${nativeDeliveryLabel(lastReceipt)}</span>
                          <div class="text">
                            ${renderMessageAttachments(
                              this.localCommand.attachments,
                              this.sentAttachmentPreviews,
                            )}
                            ${this.localCommand.text
                              ? this.renderMessageBody(
                                  this.localCommand.text,
                                  nativeMessagePreview(this.localCommand.text),
                                  this.localCommand.commandId,
                                )
                              : nothing}
                          </div>
                          ${nativeMessageCancelable(session, lastReceipt)
                            ? html`<button
                                class="message-toggle"
                                data-testid="native-edit"
                                ?disabled=${!this.connected || !this.inputAllowed || this.busy}
                                @click=${() => this.editQueued()}
                              >
                                Edit
                              </button>`
                            : nothing}
                        </article>`
                      : nothing}
                    ${!this.transcript.events.length
                      ? html`<p class="empty">
                          ${this.caughtUp ? 'Send a task to begin.' : 'Loading conversation…'}
                        </p>`
                      : nothing}
                    <div class="jump-anchor">${this.renderJumpLatest()}</div>
                  </div>
                  <div
                    class="composer ${this.dragOver ? 'drag-over' : ''}"
                    @dragover=${(e: DragEvent) => this.handleComposerDragOver(e)}
                    @dragleave=${(e: DragEvent) => this.handleComposerDragLeave(e)}
                    @drop=${(e: DragEvent) => this.handleComposerDrop(e, false)}
                  >
                    ${this.receipts.some(
                      (receipt) =>
                        receipt.generation !== session.generation &&
                        ['pending', 'unknown', 'accepted'].includes(receipt.state),
                    )
                      ? html`<p class="meta">
                          An earlier generation has an unconfirmed outcome. It was not replayed on
                          resume.
                        </p>`
                      : nothing}
                    <div class="requests" role="region" aria-label="Pending runner requests">
                      <span class="sr-only" role="status" aria-live="polite"
                        >${this.requests.length
                          ? `${this.requests.length} runner request${this.requests.length === 1 ? '' : 's'} awaiting your response`
                          : ''}</span
                      >
                      ${repeat(
                        this.requests,
                        (event) => event.request?.id,
                        (event) => this.renderRequest(event),
                      )}
                    </div>
                    ${session.capabilities.resumeUnavailableReason
                      ? html`<p class="meta">${session.capabilities.resumeUnavailableReason}</p>`
                      : session.recovery
                        ? html`<p class="meta">${session.recovery}</p>`
                        : nothing}
                    ${renderQueuedFollowUpsStrip({
                      items: queuedFollowUps,
                      disabled: !this.connected || !this.inputAllowed || this.busy,
                      onCancel: (item) => {
                        void this.cancelQueuedFollowUp(item);
                      },
                      onSteer: canStop
                        ? () => {
                            void this.sessionAction(Methods.NATIVE_SESSION_INTERRUPT);
                          }
                        : undefined,
                    })}
                    ${composerState.showInterruptUnavailableNote
                      ? html`<p class="composer-note" data-testid="native-interrupt-unavailable">
                          Interruption unavailable for this session.
                        </p>`
                      : nothing}
                    ${renderComposerAttachmentStrip(
                      this.draftAttachments ?? [],
                      (id) => this.removeDraftAttachment(id, false),
                      (id) => {
                        void this.uploadDraftAttachment(id);
                      },
                    )}
                    ${renderSlashCommandMenu({
                      matches: slashMatches,
                      activeIndex: this.slashActiveIndex,
                      currentMode: this.displayMode,
                      onSelect: (spec) => this.handleSelectSlashCommand(spec),
                    })}
                    ${this.slashNotice
                      ? html`<p
                          class="slash-notice"
                          role="status"
                          data-testid="native-slash-notice"
                        >
                          ${this.slashNotice}
                        </p>`
                      : nothing}
                    ${renderVoiceDictationBar({
                      controller: this.voiceDictation,
                      target: 'draft',
                    })}
                    ${(() => {
                      if (this.hideQuickAsks) return nothing;
                      const resolvedQuickAsks = resolveQuickAsksForContext(
                        this.resolveEffectiveQuickAskContext(),
                        this.quickAskConfig,
                      );
                      const steerChips = buildNativeSessionSteerChips({
                        busy: session.state === 'running',
                        hasDraft: this.draft.trim().length > 0,
                        contextFillPercent: contextFill?.fillPercent ?? null,
                        disabled: !this.inputAllowed || !this.connected || this.busy,
                        voiceActive: this.voiceDictation.active,
                        quickAsks: resolvedQuickAsks,
                      });
                      const showBar =
                        steerChips.length > 0 ||
                        (!this.draft.trim() &&
                          !this.voiceDictation.active &&
                          this.inputAllowed &&
                          this.connected &&
                          !this.busy);
                      if (!showBar) return nothing;
                      return html`<div
                        class="quick-steer-bar"
                        role="toolbar"
                        aria-label="Quick Asks and steer prompts"
                        data-testid="native-quick-steer-bar"
                      >
                        ${steerChips.map(
                          (chip) =>
                            html`<button
                              type="button"
                              class="quick-steer-chip"
                              data-tone=${chip.tone}
                              data-quick-ask=${chip.quickAsk ? 'true' : 'false'}
                              data-testid=${`native-quick-steer-chip-${chip.id}`}
                              aria-label=${chip.ariaLabel}
                              title=${chip.prompt}
                              @click=${() => this.applyQuickSteerChip(chip)}
                            >
                              ${chip.quickAsk
                                ? html`<span class="quick-steer-chip-glyph" aria-hidden="true"
                                    >✦</span
                                  >`
                                : nothing}
                              <span>${chip.label}</span>
                            </button>`,
                        )}
                        <button
                          type="button"
                          class="quick-steer-chip quick-steer-chip--config"
                          data-testid="native-quick-asks-config"
                          aria-label="Configure Quick Asks"
                          title="Configure Quick Asks in Settings"
                          @click=${() => this.openQuickAsksSettings()}
                        >
                          <span aria-hidden="true">⚙</span>
                        </button>
                      </div>`;
                    })()}
                    <label
                      >Message<textarea
                        data-testid="native-message"
                        ?disabled=${!this.inputAllowed}
                        placeholder=${composerState.placeholder}
                        .value=${this.draft}
                        @paste=${(e: ClipboardEvent) => this.handleComposerPaste(e, false)}
                        @input=${(e: Event) => {
                          this.draft = (e.target as HTMLTextAreaElement).value;
                          this.slashActiveIndex = 0;
                          if (this.draft !== this.slashDismissedDraft) {
                            this.slashDismissedDraft = '';
                          }
                          if (this.slashNotice) this.slashNotice = '';
                          safeLsSet(this.sessionKey(`draft:${this.selectedId}`), this.draft);
                        }}
                        @keydown=${(e: KeyboardEvent) => {
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            void this.send(composerState.primaryAction?.delivery);
                            return;
                          }
                          if (slashMatches.length > 0) {
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              this.slashActiveIndex =
                                (this.slashActiveIndex + 1) % slashMatches.length;
                              return;
                            }
                            if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              this.slashActiveIndex =
                                (this.slashActiveIndex - 1 + slashMatches.length) %
                                slashMatches.length;
                              return;
                            }
                            if (e.key === 'Escape') {
                              e.preventDefault();
                              this.slashDismissedDraft = this.draft;
                              return;
                            }
                            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                              e.preventDefault();
                              const selected =
                                slashMatches[
                                  Math.max(
                                    0,
                                    Math.min(this.slashActiveIndex, slashMatches.length - 1),
                                  )
                                ];
                              if (selected) this.handleSelectSlashCommand(selected);
                              return;
                            }
                          }
                        }}
                      ></textarea>
                    </label>
                    <div class="actions">
                      ${composerState.primaryAction
                        ? renderComposerActionButton(composerState.primaryAction, {
                            primary: true,
                            onSend: (delivery) => {
                              void this.send(delivery);
                            },
                          })
                        : nothing}
                      ${composerState.secondaryAction
                        ? renderComposerActionButton(composerState.secondaryAction, {
                            primary: false,
                            onSend: (delivery) => {
                              void this.send(delivery);
                            },
                          })
                        : nothing}
                      ${composerState.stopAction
                        ? renderComposerStopButton(composerState.stopAction, () => {
                            void this.sessionAction(Methods.NATIVE_SESSION_INTERRUPT);
                          })
                        : nothing}
                      ${renderAttachButton({
                        capabilities: this.currentMultimodalCapabilities(),
                        disabled: !this.inputAllowed || !this.connected || this.busy,
                        count: this.draftAttachments?.length ?? 0,
                        inputTestId: 'native-attachment-input',
                        onTrigger: () =>
                          this.triggerFilePicker('[data-testid="native-attachment-input"]'),
                        onFiles: (files) => this.addDraftFiles(files, false),
                      })}
                      ${renderVoiceDictationButton({
                        supported: isBrowserVoiceDictationSupported(this.voiceSttCapability),
                        controller: this.voiceDictation,
                        target: 'draft',
                        disabled: !this.inputAllowed || !this.connected || this.busy,
                        testId: 'native-voice-dictate',
                        onStart: () => this.startVoiceDictation('draft'),
                      })}
                      ${!['closed', 'failed'].includes(session.state)
                        ? html`<button
                            data-testid="native-close"
                            ?disabled=${!this.connected || this.busy || !this.inputAllowed}
                            @click=${() => this.sessionAction(Methods.NATIVE_SESSION_CLOSE)}
                          >
                            Close session
                          </button>`
                        : nothing}
                      ${canResume
                        ? html`<button
                            data-testid="native-resume"
                            ?disabled=${!this.connected || !this.historyCurrent || this.busy}
                            @click=${() => this.create(session)}
                          >
                            Resume conversation
                          </button>`
                        : nothing}
                      <span class="meta" data-testid="native-delivery"
                        >${lastReceipt || this.localCommand
                          ? nativeDeliveryLabel(lastReceipt)
                          : composerState.shortcutHint}</span
                      >
                      ${(lastReceipt || this.localCommand) &&
                      composerState.turnActive &&
                      composerState.primaryAction
                        ? html`<span class="meta" data-testid="native-shortcut-hint"
                            >· ${composerState.shortcutHint}</span
                          >`
                        : nothing}
                    </div>
                  </div>
                </section>
                ${this.workspace && this.workspaceAllowed
                  ? this.compact
                    ? html`<div class="compact-workspace-pane">
                        <div class="compact-workspace-bar">
                          <span>Files / Changes</span>
                          <button
                            type="button"
                            data-testid="native-compact-workspace-close"
                            @click=${() => {
                              this.workspace = false;
                            }}
                          >
                            Close workspace
                          </button>
                        </div>
                        <native-workspace
                          disableUrlSync
                          .sessionId=${session.id}
                          .executionNodeId=${session.executionNodeId}
                          .api=${this.api}
                          .worker=${this.worker ? nativeWorkerViewPin(this.worker) : undefined}
                        ></native-workspace>
                      </div>`
                    : html`<native-workspace
                        .sessionId=${session.id}
                        .executionNodeId=${session.executionNodeId}
                        .api=${this.api}
                        .worker=${this.worker ? nativeWorkerViewPin(this.worker) : undefined}
                      ></native-workspace>`
                  : nothing}
              </div>
            `
          : html`<p class="empty">
              ${this.selectedId
                ? 'Loading saved session…'
                : 'Connect to the gateway to choose a runner.'}
            </p>`}
    `;
  }
}
