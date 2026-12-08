// chat-pi-tui.ts — Interactive `@earendil-works/pi-tui` client for Farmslot Native Sessions (ADR-074).
// Single terminal chat UI shared by `farmslot chat` and `farmslot tui` (zero duplicated chat UI).
// Backed by createNativeConversationCache + native.conversation.subscribe.
// Detaching (`Ctrl+C`, `Ctrl+D`, or `/detach`/`/quit`) closes only this client; the gateway session keeps running.

import { randomUUID } from 'node:crypto';

import {
  Container,
  Editor,
  Input,
  isKeyRelease,
  Key,
  Loader,
  Markdown,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  Spacer,
  type Terminal,
  Text,
  TuiAltScreen,
  VStack,
} from '@earendil-works/pi-tui';

import {
  type CopilotRuntimeSession,
  type CopilotRuntimeUpdatedPayload,
  type CopilotStartResult,
  deriveInteractiveCardPhase,
  type EventFrame,
  Events,
  type InteractiveCardPhase,
  type InteractiveCardReceipt,
  type InteractiveVisualCard,
  Methods,
  type NativeInteractiveCard,
  nativeRunnerModels,
  type NativeSessionCatalogResult,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionRenameResult,
  type NativeSessionSendResult,
  type NativeSessionSubscribeResult,
  parseInteractiveCards,
  reconcileQueuedCardReceipt,
} from '@farmslot/protocol';
import {
  createNativeConversationCache,
  type NativeContextFillMetrics,
  type NativeConversationSnapshot,
  type ResourceCacheConnection,
} from '@farmslot/protocol/client-cache';

import { createChatSession, fetchCopilotRuntime } from '../commands/chat.js';
import {
  canStartCopilotRuntime,
  type ChatTurnSummary,
  copilotEffectiveRunnerModel,
  describeSendReceipt,
  formatCopilotStartError,
  isActiveNativeSession,
  isCopilotRuntimeReady,
  matchesCopilotNativeSession,
  projectChatTurns,
  sanitizeTerminalText,
} from '../commands/chat-model.js';
import type { GatewayConnection } from '../gateway-client.js';

import {
  formatTuiAnalyticsHeaderSegments,
  resolveLocalNoticeAction,
} from './chat-analytics-view.js';
import {
  canSubmitChoiceCard,
  type ChatCardUiAction,
  ChatInteractiveCardComponent,
  createVisualCardExportStore,
  flattenChoiceOptions,
  formatChoiceCardSubmission,
  formatConfirmCardSubmission,
  formatDispatchCardSubmission,
  formatReviewGateCardSubmission,
  hashVisualHtml,
  isActionableReplyCard,
  isInstantChoiceCard,
  launchUrlOrPathInBrowser,
  type OpenExternalFn,
  resolveCardTargetUrl,
  resolveMediaCardScope,
  resolveMediaItemUrl,
  resolveReviewGateShortcutActions,
} from './chat-interactive-cards.js';
import {
  ansi,
  CHAT_EDITOR_THEME,
  CHAT_MARKDOWN_THEME,
  ChatBannerBox,
  ChatPickerListComponent,
  createChatSlashAutocompleteProvider,
} from './chat-pi-tui-components.js';
import {
  ChatTelemetryTracker,
  formatElapsedDuration,
  formatTokensPerSecond,
  formatTtft,
} from './chat-telemetry.js';
import {
  buildChatHeaderViewModel,
  buildChatPickerEntries,
  type ChatDisplayMode,
  type ChatPickerEntry,
  cycleChatDisplayMode,
  parseChatComposerInput,
  parseQuestionAnswerInput,
} from './chat-view-model.js';

export interface ChatPiTuiOptions {
  connection: GatewayConnection;
  gatewayUrl: string;
  initialSession?: NativeSessionInfo;
  sessions?: NativeSessionInfo[];
  /** Gateway Co-Pilot runtime snapshot, when exposed by the gateway. */
  copilot?: CopilotRuntimeSession;
  /** Open directly into the Co-Pilot view even when stopped (e.g. `farmslot chat copilot`). */
  initialFocusCopilot?: boolean;
  /** Open the picker with the inline new-session prompt immediately focused. */
  initialCreateNew?: boolean;
  /** Optional execution node scope preserved across picker refreshes. */
  executionNodeId?: string;
  /** Optional slot filter preserved across picker refreshes when opened from a fleet slot. */
  slotFilter?: string;
  slotBySessionKey?: ReadonlyMap<string, string>;
  /** Optional active task/run/project label per session key (`node:sessionId`). */
  taskBySessionKey?: ReadonlyMap<string, string>;
  /** Optional terminal implementation (defaults to `new ProcessTerminal()`). */
  terminal?: Terminal;
  /** Optional external browser/file opener (defaults to `open` / `xdg-open`). */
  openExternal?: OpenExternalFn;
  /** Optional directory override for exported visual HTML files. */
  visualCardDir?: string;
  /** Optional wall-clock override for deterministic telemetry/timer tests. */
  now?: () => number;
  /** Optional callback invoked once teardown completes. */
  onDetach?: () => void;
}

export type ChatPiTuiExitReason =
  | { reason: 'detach' }
  | { reason: 'signal'; signal: NodeJS.Signals };

export interface ChatPiTuiHandle {
  tui: TuiAltScreen;
  done: Promise<ChatPiTuiExitReason>;
  detach: (exitReason?: ChatPiTuiExitReason) => void;
}

const HELP_LINE =
  'Commands: /quiet /standard /verbose · /stats (/cost) · /card [arg] · /open [n] · /diff · /model · /steer <msg> · /interrupt · /start · /rename <name|--clear> · /approval-mode ask|bypass · /sessions · /quit';

interface TrackedCardRef {
  cardKey: string;
  card: NativeInteractiveCard;
  phase: InteractiveCardPhase;
}

type DraftTarget =
  | { kind: 'chat' }
  | { kind: 'question'; requestId: string; stepIndex: number }
  | null;

type PickerSubMode = 'list' | 'filter' | 'new';

/** Thin `Input` wrapper that emits `onChange` whenever the input text changes. */
class ObservableInput extends Input {
  onChange?: (value: string) => void;

  override handleInput(data: string): void {
    const before = this.getValue();
    super.handleInput(data);
    const after = this.getValue();
    if (after !== before) {
      this.onChange?.(after);
    }
  }
}

function formatThinkingPreview(rawThinking: string): string {
  const sanitized = sanitizeTerminalText(rawThinking.trim());
  const lines = sanitized.replace(/\r\n/g, '\n').split('\n');
  const sliced = lines.length > 8 ? [...lines.slice(0, 8), '…'] : lines;
  return sliced.map((line, idx) => (idx === 0 ? `Thinking: ${line}` : `  ${line}`)).join('\n');
}

function styleToolLine(name: string, status: string, detail: string, elapsedMs?: number): string {
  const safeName = sanitizeTerminalText(name);
  const safeStatus = sanitizeTerminalText(status);
  const safeDetail = detail ? ` ${sanitizeTerminalText(detail)}` : '';
  const tag = `[${safeName}:${safeStatus}]`;
  const coloredTag =
    status === 'running'
      ? ansi.yellow(tag)
      : status === 'failed' || status === 'error'
        ? ansi.red(tag)
        : status === 'completed' || status === 'done'
          ? ansi.green(tag)
          : ansi.dim(tag);
  const timerPart =
    status === 'running' && elapsedMs !== undefined
      ? ` ${ansi.yellow(`⏳ ${formatElapsedDuration(elapsedMs)}`)}`
      : '';
  return `  ${coloredTag}${timerPart}${safeDetail ? ansi.dim(safeDetail) : ''}`;
}

/**
 * Start the interactive `@earendil-works/pi-tui` chat client and return a control handle.
 * Callers that only want to wait for detach should use {@link runChatTui}.
 */
export function startChatPiTui(options: ChatPiTuiOptions): ChatPiTuiHandle {
  const {
    connection,
    gatewayUrl,
    executionNodeId,
    slotFilter,
    slotBySessionKey,
    taskBySessionKey,
    visualCardDir,
    onDetach,
  } = options;
  const now = options.now ?? (() => Date.now());
  const openExternal: OpenExternalFn = options.openExternal ?? launchUrlOrPathInBrowser;

  const terminal = options.terminal ?? new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, true, undefined, {
    mouse: true,
    scrollToEndIndicator: () => ansi.dim(' ↓ latest '),
  });

  let resolveDone!: (exitReason: ChatPiTuiExitReason) => void;
  const done = new Promise<ChatPiTuiExitReason>((resolve) => {
    resolveDone = resolve;
  });

  // --- Core state ---
  let stopped = false;
  let sessions: NativeSessionInfo[] = [...(options.sessions ?? [])];
  let copilotState: CopilotRuntimeSession | undefined = options.copilot;
  let selectedSession: NativeSessionInfo | undefined = options.initialSession;
  let focusedStoppedCopilot = Boolean(options.initialFocusCopilot && options.copilot);
  let snapshot: NativeConversationSnapshot | undefined;
  let displayMode: ChatDisplayMode = 'standard';
  let notice = '';
  let busy = false;
  let busyLabel = '';
  let sendingInFlight = false;
  let interrupting = false;
  let navEpoch = 0;
  let pickerSubMode: PickerSubMode =
    options.initialCreateNew && !slotFilter && !selectedSession && !focusedStoppedCopilot
      ? 'new'
      : 'list';
  let retainedContextFill: { key: string; metrics: NativeContextFillMetrics } | null = null;
  let draftTarget: DraftTarget = null;
  let previousDraftTarget: DraftTarget = null;
  let questionState: {
    requestId: string;
    stepIndex: number;
    answers: Record<string, string[]>;
  } | null = null;

  // Subscription cleanup for the currently attached session.
  let activeSubKey = '';
  let stopConversationSub: (() => void) | undefined;

  // Live observability telemetry tracker & active-only lightweight refresh timer.
  const telemetryTracker = new ChatTelemetryTracker(now);
  let telemetryTimer: ReturnType<typeof setInterval> | undefined;
  let lastProjectedTurns: ChatTurnSummary[] = [];
  let liveRunningToolRow:
    | {
        textComponent: Text;
        quiet?: { totalCount: number; runningCount: number };
        toolName: string;
        detail: string;
        startedMs?: number;
      }
    | undefined;

  function syncTelemetryTimer(active: boolean): void {
    if (active && !stopped) {
      if (!telemetryTimer) {
        telemetryTimer = setInterval(() => {
          if (stopped || inPickerMode()) {
            syncTelemetryTimer(false);
            return;
          }
          tickTelemetryUi();
        }, 250);
        telemetryTimer.unref?.();
      }
    } else if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = undefined;
    }
  }

  // Interactive card session state (cleared on session switch).
  const visualExportStore = createVisualCardExportStore(visualCardDir);
  const cardReceipts = new Map<string, InteractiveCardReceipt>();
  const choiceSelections = new Map<string, Map<string, string[]>>();
  const diffExpandedKeys = new Set<string>();
  const exportedVisuals = new Map<
    string,
    { htmlHash: string; filePath: string; fileUrl: string }
  >();
  let activeInteractiveCard: TrackedCardRef | undefined;
  let latestOpenableCard: TrackedCardRef | undefined;
  let latestDiffCard: TrackedCardRef | undefined;
  let cardFocusActive = false;

  function clearSessionCardState(): void {
    cardReceipts.clear();
    choiceSelections.clear();
    diffExpandedKeys.clear();
    exportedVisuals.clear();
    activeInteractiveCard = undefined;
    latestOpenableCard = undefined;
    latestDiffCard = undefined;
    cardFocusActive = false;
    lastProjectedTurns = [];
    liveRunningToolRow = undefined;
  }

  function ensureVisualExport(
    cardKey: string,
    card: InteractiveVisualCard,
  ): { filePath: string; fileUrl: string } | undefined {
    const htmlHash = hashVisualHtml(`${card.id ?? cardKey}:${card.html}`);
    const existing = exportedVisuals.get(cardKey);
    if (existing && existing.htmlHash === htmlHash) {
      return { filePath: existing.filePath, fileUrl: existing.fileUrl };
    }
    try {
      const exported = visualExportStore.exportCard(card, { cardKey });
      exportedVisuals.set(cardKey, {
        htmlHash: exported.htmlHash,
        filePath: exported.filePath,
        fileUrl: exported.fileUrl,
      });
      return { filePath: exported.filePath, fileUrl: exported.fileUrl };
    } catch {
      return undefined;
    }
  }

  async function openVisualCard(cardKey: string, card: InteractiveVisualCard): Promise<void> {
    let exported = ensureVisualExport(cardKey, card);
    if (!exported) {
      try {
        const fresh = visualExportStore.exportCard(card, { cardKey });
        exportedVisuals.set(cardKey, {
          htmlHash: fresh.htmlHash,
          filePath: fresh.filePath,
          fileUrl: fresh.fileUrl,
        });
        exported = { filePath: fresh.filePath, fileUrl: fresh.fileUrl };
      } catch (err) {
        notice = `failed to export visual card HTML: ${err instanceof Error ? err.message : String(err)}`;
        syncUi();
        return;
      }
    }
    const result = await openExternal(exported.filePath);
    if (stopped) return;
    notice = result.ok
      ? `opened visual card in browser: ${exported.filePath}`
      : `visual HTML saved (${result.error}): ${exported.filePath}`;
    syncUi();
  }

  async function openExternalTarget(url: string, label: string): Promise<void> {
    const result = await openExternal(url);
    if (stopped) return;
    notice = result.ok
      ? `opened ${label}: ${url}`
      : `could not open ${label} (${result.error}): ${url}`;
    syncUi();
  }

  async function sendCardReply(cardKey: string, replyText: string, summary: string): Promise<void> {
    if (getActiveRequest()) {
      notice = 'resolve the pending approval or question prompt before replying to a card';
      syncUi();
      return;
    }
    const live = getLiveSession();
    if (isStoppedCopilotView() || !live || busy) {
      if (isStoppedCopilotView() || !live) {
        notice = `Co-Pilot is ${getEffectiveCopilotDisplayStatus()}. Run /start to start Co-Pilot before replying.`;
        syncUi();
      }
      return;
    }
    const reqEpoch = navEpoch;
    const targetId = live.id;
    const targetNode = live.executionNodeId;
    cardFocusActive = false;
    sendingInFlight = true;
    setBusyState(true, 'sending card reply…');
    syncUi();
    try {
      const commandId = randomUUID();
      const receipt = await connection.call<NativeSessionSendResult>(Methods.NATIVE_SESSION_SEND, {
        sessionId: targetId,
        executionNodeId: targetNode,
        commandId,
        text: replyText,
      });
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        cardReceipts.set(
          cardKey,
          receipt.queued
            ? { phase: 'queued', commandId, summary }
            : { phase: 'submitted', summary },
        );
        choiceSelections.delete(cardKey);
        transcriptScrollView.scrollToEnd();
        notice = `${summary} (${describeSendReceipt(receipt)})`;
      }
    } catch (err) {
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = `card reply failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      sendingInFlight = false;
      if (!stopped) {
        setBusyState(false);
        syncUi();
      }
    }
  }

  function handleCardAction(
    cardKey: string,
    card: NativeInteractiveCard,
    action: ChatCardUiAction,
  ): void {
    if (stopped) return;
    const isReplyAction =
      action.type === 'choice-option' ||
      action.type === 'choice-submit' ||
      action.type === 'confirm' ||
      action.type === 'dispatch' ||
      action.type === 'review-gate';
    if (isReplyAction && getActiveRequest()) {
      notice = 'resolve the pending approval or question prompt before acting on interactive cards';
      syncUi();
      return;
    }
    switch (action.type) {
      case 'choice-option': {
        if (card.kind !== 'choice' || busy) return;
        const flattened = flattenChoiceOptions(card);
        const picked = flattened.find((item) => item.index === action.optionIndex);
        if (!picked) return;
        if (isInstantChoiceCard(card)) {
          const { replyText, summary } = formatChoiceCardSubmission(card, {
            [picked.questionId]: [picked.label],
          });
          void sendCardReply(cardKey, replyText, summary);
          return;
        }
        const current = new Map(choiceSelections.get(cardKey) ?? []);
        const prev = [...(current.get(picked.questionId) ?? [])];
        if (picked.multiSelect) {
          const next = prev.includes(picked.label)
            ? prev.filter((item) => item !== picked.label)
            : [...prev, picked.label];
          current.set(picked.questionId, next);
        } else {
          current.set(picked.questionId, [picked.label]);
        }
        choiceSelections.set(cardKey, current);
        notice = canSubmitChoiceCard(card, current)
          ? `selected "${picked.label}" — press y in Card Focus or /card submit to send`
          : `selected "${picked.label}"`;
        syncUi();
        return;
      }
      case 'choice-submit': {
        if (card.kind !== 'choice' || busy) return;
        const current = choiceSelections.get(cardKey) ?? new Map<string, string[]>();
        if (!canSubmitChoiceCard(card, current)) {
          notice = 'select at least one option for each question before submitting';
          syncUi();
          return;
        }
        const { replyText, summary } = formatChoiceCardSubmission(card, current);
        void sendCardReply(cardKey, replyText, summary);
        return;
      }
      case 'confirm': {
        if (card.kind !== 'confirm' || busy) return;
        const { replyText, summary } = formatConfirmCardSubmission(card, action.decision);
        void sendCardReply(cardKey, replyText, summary);
        return;
      }
      case 'dispatch': {
        if (card.kind !== 'dispatch' || busy) return;
        if (action.decision === 'dismiss') {
          cardFocusActive = false;
          cardReceipts.set(cardKey, { phase: 'dismissed' });
          notice = `dismissed dispatch card: ${card.title}`;
          syncUi();
          return;
        }
        const { replyText, summary } = formatDispatchCardSubmission(card);
        void sendCardReply(cardKey, replyText, summary);
        return;
      }
      case 'review-gate': {
        if (card.kind !== 'review-gate' || busy) return;
        const { replyText, summary } = formatReviewGateCardSubmission(
          card,
          action.actionId,
          action.actionLabel,
        );
        void sendCardReply(cardKey, replyText, summary);
        return;
      }
      case 'diff-toggle': {
        if (diffExpandedKeys.has(cardKey)) {
          diffExpandedKeys.delete(cardKey);
          notice = 'collapsed diff hunks';
        } else {
          diffExpandedKeys.add(cardKey);
          notice = 'expanded diff hunks';
        }
        syncUi();
        return;
      }
      case 'visual-open': {
        if (card.kind !== 'visual') return;
        void openVisualCard(cardKey, card);
        return;
      }
      case 'media-open':
      case 'navigate-open': {
        void openExternalTarget(action.url, action.label);
        return;
      }
    }
  }

  // Cache Markdown instances per (turn index, segment index, formatted text) so streaming deltas reuse prior turns.
  const markdownCache = new Map<string, { text: string; component: Markdown }>();

  // --- Components: Picker view ---
  const pickerHeader = new Text('', 1, 0);
  const pickerList = new ChatPickerListComponent();
  const pickerScrollView = new ScrollView(pickerList, {
    follow: 'none',
    primary: true,
    scrollbar: 'auto',
  });
  const filterInput = new ObservableInput({
    prompt: `${ansi.boldCyan('/')} `,
    placeholder: 'fuzzy filter sessions (name, runner, model, node, path)…',
    placeholderStyle: ansi.dim,
  });
  const newSessionInput = new ObservableInput({
    prompt: `${ansi.boldGreen('new session name>')} `,
    placeholder: 'optional name (Enter to create, Esc to cancel)',
    placeholderStyle: ansi.dim,
  });
  const pickerInputContainer = new Container();
  const pickerFooter = new Text('', 1, 0);
  const pickerLayout = new VStack([
    { component: pickerHeader, shrink: 0 },
    { component: new Spacer(1), shrink: 0 },
    { component: pickerScrollView, grow: 1, shrink: 1, minSize: 4 },
    { component: pickerInputContainer, shrink: 0 },
    { component: pickerFooter, shrink: 0 },
  ]);

  // --- Components: Conversation view ---
  const headerText = new Text('', 1, 0);
  const transcriptContainer = new Container();
  const transcriptScrollView = new ScrollView(transcriptContainer, {
    follow: 'end',
    primary: true,
    scrollbar: 'auto',
  });
  const bannersContainer = new Container();
  const bannersScrollView = new ScrollView(bannersContainer, {
    follow: 'none',
    primary: false,
    scrollbar: 'auto',
  });
  const loader = new Loader(tui, ansi.cyan, ansi.dim, 'Working…');
  loader.stop();
  let loaderRunning = false;
  const loaderContainer = new Container();
  const composerPromptText = new Text('', 1, 0);
  const slashAutocompleteProvider = createChatSlashAutocompleteProvider();
  const editorSlot = new Container();

  function createSessionEditor(): Editor {
    const instance = new Editor(tui, CHAT_EDITOR_THEME, { paddingX: 1, autocompleteMaxVisible: 6 });
    instance.setAutocompleteProvider(slashAutocompleteProvider);
    instance.disableSubmit = busy;
    instance.onChange = (text) => {
      if (!text) {
        if (draftTarget) previousDraftTarget = draftTarget;
        draftTarget = null;
        return;
      }
      if (cardFocusActive) {
        cardFocusActive = false;
      }
      previousDraftTarget = null;
      if (!draftTarget) {
        const req = getActiveRequest();
        const reqId = req?.type === 'question.requested' ? req.request?.id : undefined;
        if (reqId) {
          const step =
            questionState && questionState.requestId === reqId ? questionState.stepIndex : 0;
          draftTarget = { kind: 'question', requestId: reqId, stepIndex: step };
        } else {
          draftTarget = { kind: 'chat' };
        }
      }
    };
    instance.onSubmit = (text) => {
      if (busy) return;
      void submitComposer(text);
    };
    return instance;
  }

  let editor = createSessionEditor();
  editorSlot.addChild(editor);

  /** Recreate the editor on session switch so undo history and kill-ring state stay session-scoped. */
  function resetEditor(preserveChatDraft?: string): void {
    editor = createSessionEditor();
    if (preserveChatDraft) {
      editor.setText(preserveChatDraft);
    }
    editorSlot.clear();
    editorSlot.addChild(editor);
    draftTarget = preserveChatDraft ? { kind: 'chat' } : null;
    previousDraftTarget = null;
    if (lastLayoutMode === 'conversation') {
      tui.setFocus(editor);
    }
  }

  const footerText = new Text('', 1, 0);
  const conversationLayout = new VStack([
    { component: headerText, shrink: 0 },
    { component: new Spacer(1), shrink: 0, visible: (vp) => vp.height >= 16 },
    { component: transcriptScrollView, grow: 1, shrink: 1, minSize: 1 },
    { component: bannersScrollView, shrink: 1, minSize: 0 },
    { component: loaderContainer, shrink: 0, visible: (vp) => vp.height >= 14 },
    { component: composerPromptText, shrink: 0, visible: (vp) => vp.height >= 14 },
    { component: editorSlot, shrink: 0, minSize: 3 },
    { component: footerText, shrink: 1, minSize: 1, visible: (vp) => vp.height >= 13 },
  ]);

  // --- Derived view helpers ---
  function getMatchingSnapshot(): NativeConversationSnapshot | undefined {
    if (
      snapshot &&
      selectedSession &&
      snapshot.session.id === selectedSession.id &&
      snapshot.session.executionNodeId === selectedSession.executionNodeId
    ) {
      return snapshot;
    }
    return undefined;
  }

  function getLiveSession(): NativeSessionInfo | undefined {
    return getMatchingSnapshot()?.session ?? selectedSession;
  }

  function isViewingCopilot(): boolean {
    const live = getLiveSession();
    return Boolean(
      copilotState &&
      (focusedStoppedCopilot || (live && matchesCopilotNativeSession(live, copilotState))),
    );
  }

  function isStoppedCopilotView(): boolean {
    const live = getLiveSession();
    return Boolean(
      isViewingCopilot() &&
      copilotState &&
      (!isCopilotRuntimeReady(copilotState) || !live || !isActiveNativeSession(live)),
    );
  }

  function getEffectiveCopilotDisplayStatus(): string {
    const live = getLiveSession();
    if (!copilotState) return 'stopped';
    if (copilotState.status === 'running' && live && !isActiveNativeSession(live)) {
      return 'stopped';
    }
    return copilotState.status;
  }

  function canStartStoppedCopilot(): boolean {
    const live = getLiveSession();
    return Boolean(
      copilotState &&
      (canStartCopilotRuntime(copilotState) || (live && !isActiveNativeSession(live))),
    );
  }

  function inPickerMode(): boolean {
    return !getLiveSession() && !focusedStoppedCopilot;
  }

  function getActiveRequest(): NativeSessionEvent | undefined {
    return getMatchingSnapshot()?.pendingRequests[0];
  }

  function setBusyState(nextBusy: boolean, label = ''): void {
    busy = nextBusy;
    busyLabel = nextBusy ? label : '';
    editor.disableSubmit = nextBusy;
  }

  function syncQuestionState(): void {
    const req = getActiveRequest();
    const reqId = req?.request?.id;
    if (!reqId || req?.type !== 'question.requested') {
      questionState = null;
      return;
    }
    if (!questionState || questionState.requestId !== reqId) {
      questionState = { requestId: reqId, stepIndex: 0, answers: {} };
    }
  }

  function syncLoader(active: boolean, message: string): void {
    loaderContainer.clear();
    if (active) {
      loader.setMessage(message);
      if (!loaderRunning) {
        loader.start();
        loaderRunning = true;
      }
      loaderContainer.addChild(loader);
    } else if (loaderRunning) {
      loader.stop();
      loaderRunning = false;
    }
  }

  // --- Render synchronization ---
  let lastLayoutMode: 'picker' | 'conversation' | null = null;

  function scrollPickerToSelection(): void {
    const contentWidth = Math.max(24, pickerScrollView.getContentWidth(terminal.columns));
    const range = pickerList.getSelectedLineRange(contentWidth);
    if (!range) {
      pickerScrollView.scrollToStart();
      return;
    }
    const viewportHeight = Math.max(
      1,
      pickerScrollView.viewportHeight || Math.max(4, terminal.rows - 6),
    );
    const currentTop = pickerScrollView.scrollTop;
    if (range.start < currentTop) {
      pickerScrollView.scrollTo(range.start);
    } else if (range.end > currentTop + viewportHeight) {
      pickerScrollView.scrollTo(Math.max(0, range.end - viewportHeight));
    }
  }

  function renderPickerUi(): void {
    const entries = buildChatPickerEntries(sessions, {
      executionNodeId,
      slotFilter,
      slotBySessionKey,
      copilot: copilotState,
    });
    pickerList.setEntries(entries);
    scrollPickerToSelection();
    const highlighted = pickerList.getSelectedEntry();

    const newHint = slotFilter ? '' : ' · n:new';
    const hints =
      pickerSubMode === 'filter'
        ? 'type to filter · ↑/↓:select · enter:attach · esc:clear filter'
        : pickerSubMode === 'new'
          ? 'enter:create & attach · esc:cancel'
          : highlighted?.canStartCopilot
            ? `enter:inspect · s:start copilot${newHint} · /:filter · r:refresh · q:detach`
            : `enter:attach${newHint} · /:filter · r:refresh · q:detach`;

    const headerParts = [
      ansi.boldCyan('farmslot chat'),
      ansi.dim(sanitizeTerminalText(gatewayUrl)),
      ...(executionNodeId ? [ansi.blue(`node:${sanitizeTerminalText(executionNodeId)}`)] : []),
      ...(slotFilter ? [ansi.blue(`slot:${sanitizeTerminalText(slotFilter)}`)] : []),
      ansi.dim(hints),
    ];
    pickerHeader.setText(headerParts.join('  '));

    pickerInputContainer.clear();
    if (pickerSubMode === 'filter') {
      pickerInputContainer.addChild(new Spacer(1));
      pickerInputContainer.addChild(filterInput);
    } else if (pickerSubMode === 'new') {
      pickerInputContainer.addChild(new Spacer(1));
      pickerInputContainer.addChild(newSessionInput);
    } else if (pickerList.getFilter()) {
      pickerInputContainer.addChild(
        new Text(ansi.dim(`filter: ${sanitizeTerminalText(pickerList.getFilter())}`), 1, 0),
      );
    }

    const total = pickerList.getFilteredEntries().length;
    const footerParts = [
      total > 0
        ? ansi.dim(`${pickerList.getSelectedIndex() + 1}/${total}`)
        : ansi.dim('0 sessions'),
      ...(busy && busyLabel ? [ansi.cyan(sanitizeTerminalText(busyLabel))] : []),
      ...(notice ? [ansi.magenta(sanitizeTerminalText(notice))] : []),
    ];
    pickerFooter.setText(footerParts.join('  '));

    if (lastLayoutMode !== 'picker') {
      lastLayoutMode = 'picker';
      tui.setLayoutRoot(pickerLayout);
    }
    if (pickerSubMode === 'filter') {
      tui.setFocus(filterInput);
    } else if (pickerSubMode === 'new') {
      tui.setFocus(newSessionInput);
    } else {
      tui.setFocus(pickerList);
    }
  }

  function updateHeaderAndLoader(
    live: NativeSessionInfo | undefined,
    events: readonly NativeSessionEvent[],
    turns: readonly ChatTurnSummary[],
    isRunning: boolean,
    stoppedCopilot: boolean,
    viewingCopilot: boolean,
    effectiveStatus: string,
    sessionKey: string,
    slotId: string | undefined,
    taskLabel: string | undefined,
    runnerLabel: string,
  ): ReturnType<ChatTelemetryTracker['getTelemetry']> {
    const retained = retainedContextFill?.key === sessionKey ? retainedContextFill.metrics : null;
    const telemetry = telemetryTracker.getTelemetry(events, turns, isRunning && !stoppedCopilot);

    const headerVm = live
      ? buildChatHeaderViewModel(live, events, {
          displayMode,
          slotId,
          taskLabel,
          retainedContextFill: retained,
          cumulativeAnalytics: getMatchingSnapshot()?.analytics,
          telemetry,
          isCopilot: viewingCopilot,
          copilotStatus: viewingCopilot ? copilotState?.status : undefined,
        })
      : null;
    if (headerVm?.contextFill && sessionKey) {
      retainedContextFill = { key: sessionKey, metrics: headerVm.contextFill };
    }

    const copilotRunnerModel = copilotState
      ? (() => {
          const eff = copilotEffectiveRunnerModel(copilotState);
          return eff.model ? `${eff.runner}/${eff.model}` : eff.runner;
        })()
      : '';

    const statusStyle = stoppedCopilot
      ? copilotState?.status === 'failed' || copilotState?.status === 'ambiguous'
        ? ansi.red
        : ansi.yellow
      : headerVm?.status === 'idle'
        ? ansi.green
        : headerVm?.status === 'running' || headerVm?.status === 'starting'
          ? ansi.cyan
          : headerVm?.status === 'waiting'
            ? ansi.yellow
            : headerVm?.status === 'failed'
              ? ansi.red
              : ansi.gray;

    const statusText =
      stoppedCopilot && copilotState
        ? `● copilot · ${effectiveStatus}`
        : `● ${headerVm?.status ?? copilotState?.status ?? 'stopped'}`;

    const headerParts: string[] = [];
    if (viewingCopilot) headerParts.push(ansi.boldMagenta('[copilot]'));
    if (!viewingCopilot || (headerVm?.title && headerVm.title.toLowerCase() !== 'copilot')) {
      headerParts.push(ansi.boldCyan(sanitizeTerminalText(headerVm?.title ?? 'copilot')));
    }
    const runnerModelLabel = headerVm?.runnerModel ?? copilotRunnerModel;
    if (runnerModelLabel) headerParts.push(ansi.dim(sanitizeTerminalText(runnerModelLabel)));
    if (headerVm?.slotId) {
      headerParts.push(ansi.blue(`[${sanitizeTerminalText(headerVm.slotId)}]`));
    } else if (headerVm?.executionNodeId) {
      headerParts.push(ansi.dim(`node:${sanitizeTerminalText(headerVm.executionNodeId)}`));
    }
    if (headerVm?.taskBadge) {
      headerParts.push(ansi.magenta(`[${sanitizeTerminalText(headerVm.taskBadge)}]`));
    }
    headerParts.push(
      ...formatTuiAnalyticsHeaderSegments(headerVm?.contextFill, headerVm?.analytics, ansi),
    );
    if (headerVm?.telemetry?.tokensPerSecond !== undefined) {
      const rateLabel = formatTokensPerSecond(headerVm.telemetry.tokensPerSecond);
      if (rateLabel) {
        headerParts.push(
          headerVm.telemetry.isStreaming ? ansi.boldCyan(rateLabel) : ansi.dim(rateLabel),
        );
      }
    }
    if (headerVm?.telemetry?.ttftMs !== undefined) {
      headerParts.push(ansi.dim(formatTtft(headerVm.telemetry.ttftMs)));
    }
    if (headerVm?.telemetry?.activeTool) {
      const { name, elapsedMs } = headerVm.telemetry.activeTool;
      headerParts.push(
        ansi.yellow(`⏳ ${sanitizeTerminalText(name)} ${formatElapsedDuration(elapsedMs)}`),
      );
    }
    headerParts.push(statusStyle(statusText));
    headerParts.push(ansi.dim(`[${displayMode}]`));
    headerText.setText(headerParts.join(' '));

    if (busy && busyLabel) {
      syncLoader(true, sanitizeTerminalText(busyLabel));
    } else if (isRunning && !stoppedCopilot) {
      const loaderSuffixParts: string[] = [];
      if (telemetry.activeTool) {
        loaderSuffixParts.push(
          `⏳ ${sanitizeTerminalText(telemetry.activeTool.name)} ${formatElapsedDuration(telemetry.activeTool.elapsedMs)}`,
        );
      } else if (telemetry.isStreaming && telemetry.tokensPerSecond !== undefined) {
        const rate = formatTokensPerSecond(telemetry.tokensPerSecond);
        if (rate) loaderSuffixParts.push(rate);
      }
      const suffix = loaderSuffixParts.length > 0 ? ` · ${loaderSuffixParts.join(' · ')}` : '';
      syncLoader(true, `${runnerLabel} is running…${suffix} (Esc to interrupt)`);
    } else {
      syncLoader(false, '');
    }

    return telemetry;
  }

  /** Lightweight 250ms tick: updates only header, active running tool text, and loader without rebuilding the transcript. */
  function tickTelemetryUi(): void {
    const matching = getMatchingSnapshot();
    const live = getLiveSession();
    const stoppedCopilot = isStoppedCopilotView();
    const isRunning = Boolean(live && (live.state === 'running' || live.state === 'starting'));
    if (!isRunning || stoppedCopilot) {
      syncTelemetryTimer(false);
      return;
    }
    const events: readonly NativeSessionEvent[] = matching?.events ?? [];
    const viewingCopilot = isViewingCopilot();
    const effectiveStatus = getEffectiveCopilotDisplayStatus();
    const sessionKey = live ? `${live.executionNodeId}:${live.id}` : '';
    const slotId = sessionKey ? slotBySessionKey?.get(sessionKey) : undefined;
    const taskLabel = sessionKey ? taskBySessionKey?.get(sessionKey) : undefined;
    const runnerLabel = sanitizeTerminalText(live?.runner ?? 'assistant');

    const telemetry = updateHeaderAndLoader(
      live,
      events,
      lastProjectedTurns,
      isRunning,
      stoppedCopilot,
      viewingCopilot,
      effectiveStatus,
      sessionKey,
      slotId,
      taskLabel,
      runnerLabel,
    );

    if (liveRunningToolRow) {
      const nowMs = now();
      if (liveRunningToolRow.quiet) {
        const { totalCount, runningCount } = liveRunningToolRow.quiet;
        const runningTimer = telemetry.activeTool
          ? ` · ⏳ ${sanitizeTerminalText(telemetry.activeTool.name)} ${formatElapsedDuration(telemetry.activeTool.elapsedMs)}`
          : '';
        const summary = `[${totalCount} tool${totalCount === 1 ? '' : 's'} · ${runningCount} running${runningTimer}]`;
        liveRunningToolRow.textComponent.setText(`  ${ansi.yellow(summary)}`);
      } else {
        const elapsedMs =
          liveRunningToolRow.startedMs !== undefined
            ? Math.max(0, nowMs - liveRunningToolRow.startedMs)
            : telemetry.activeTool?.elapsedMs;
        liveRunningToolRow.textComponent.setText(
          styleToolLine(
            liveRunningToolRow.toolName,
            'running',
            liveRunningToolRow.detail,
            elapsedMs,
          ),
        );
      }
    }

    tui.requestRender();
  }

  function renderConversationUi(): void {
    syncQuestionState();
    const matching = getMatchingSnapshot();
    const live = getLiveSession();
    const events: readonly NativeSessionEvent[] = matching?.events ?? [];
    const commands = matching?.commands ?? [];
    const activeRequest = matching?.pendingRequests[0];
    const viewingCopilot = isViewingCopilot();
    const stoppedCopilot = isStoppedCopilotView();
    const effectiveStatus = getEffectiveCopilotDisplayStatus();

    const sessionKey = live ? `${live.executionNodeId}:${live.id}` : '';
    const slotId = sessionKey ? slotBySessionKey?.get(sessionKey) : undefined;
    const taskLabel = sessionKey ? taskBySessionKey?.get(sessionKey) : undefined;

    // Reconcile queued card receipts against gateway commands/events.
    for (const [key, receipt] of [...cardReceipts.entries()]) {
      if (receipt.phase === 'queued') {
        const next = reconcileQueuedCardReceipt(receipt, commands, events);
        if (!next) cardReceipts.delete(key);
        else if (next !== receipt) cardReceipts.set(key, next);
      }
    }

    const turns = projectChatTurns(events, commands);
    lastProjectedTurns = turns;
    const isRunning = Boolean(live && (live.state === 'running' || live.state === 'starting'));
    const isWaiting = Boolean(live && live.state === 'waiting');
    const runnerLabel = sanitizeTerminalText(live?.runner ?? 'assistant');

    const telemetry = updateHeaderAndLoader(
      live,
      events,
      turns,
      isRunning,
      stoppedCopilot,
      viewingCopilot,
      effectiveStatus,
      sessionKey,
      slotId,
      taskLabel,
      runnerLabel,
    );

    // --- Transcript turns ---
    transcriptContainer.clear();
    liveRunningToolRow = undefined;
    const usedCacheKeys = new Set<string>();
    activeInteractiveCard = undefined;
    latestOpenableCard = undefined;
    latestDiffCard = undefined;

    // Pre-parse assistant segments so we know which actionable card is active vs superseded.
    const parsedSegmentsByTurn = turns.map((turn) =>
      turn.assistantText.trim() ? parseInteractiveCards(turn.assistantText.trim()) : [],
    );

    const turnKeyFor = (turn: ChatTurnSummary, index: number): string =>
      turn.commandId ? `cmd:${turn.commandId}` : `idx:${index}`;

    const supersededCardKeys = new Set<string>();
    let seenLaterTurnOrActionCard = false;
    let lastOpenActionCardKey: string | undefined;
    let lastOpenAnyCardKey: string | undefined;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i]!;
      const turnKey = turnKeyFor(turn, i);
      const segs = parsedSegmentsByTurn[i]!;
      for (let s = segs.length - 1; s >= 0; s -= 1) {
        const seg = segs[s]!;
        if (seg.type !== 'card') continue;
        const cardKey = `${sessionKey}:${turnKey}:card:${seg.index}:${seg.card.id ?? seg.card.kind}`;
        if (isActionableReplyCard(seg.card)) {
          if (seenLaterTurnOrActionCard) {
            supersededCardKeys.add(cardKey);
          }
          seenLaterTurnOrActionCard = true;
        }
        const phase = deriveInteractiveCardPhase({
          receipt: cardReceipts.get(cardKey),
          superseded: supersededCardKeys.has(cardKey),
        });
        if (phase === 'open') {
          if (isActionableReplyCard(seg.card) && !lastOpenActionCardKey) {
            lastOpenActionCardKey = cardKey;
          }
          if (i === turns.length - 1 && !lastOpenAnyCardKey) {
            lastOpenAnyCardKey = cardKey;
          }
        }
      }
      if (turn.userText) {
        seenLaterTurnOrActionCard = true;
      }
    }
    const lastOpenCardKey = lastOpenActionCardKey ?? lastOpenAnyCardKey;
    if (!lastOpenCardKey || activeRequest || stoppedCopilot || editor.getText().length > 0) {
      cardFocusActive = false;
    }

    const nowMs = now();

    if (turns.length === 0) {
      const emptyMsg =
        stoppedCopilot && !live
          ? 'No prior Co-Pilot transcript recorded yet.'
          : matching
            ? stoppedCopilot
              ? 'No saved turns in previous Co-Pilot session.'
              : 'Session ready. Type a message below and press Enter (Shift+Enter for newline).'
            : live
              ? 'Subscribing…'
              : 'Co-Pilot is not started.';
      transcriptContainer.addChild(new Text(ansi.dim(emptyMsg), 1, 0));
    } else {
      for (let i = 0; i < turns.length; i++) {
        const turn = turns[i]!;
        const turnKey = turnKeyFor(turn, i);
        const isLiveLatestRunningTurn =
          isRunning && !stoppedCopilot && i === turns.length - 1 && turn.status === 'running';
        if (i > 0) transcriptContainer.addChild(new Spacer(1));

        if (turn.userText) {
          const safeUser = sanitizeTerminalText(turn.userText).replace(/\r\n/g, '\n');
          const userLines = safeUser
            .split('\n')
            .map((line, idx) => (idx === 0 ? `${ansi.boldCyan('You:')} ${line}` : `  ${line}`))
            .join('\n');
          transcriptContainer.addChild(new Text(userLines, 1, 0));
        }

        if (turn.thinkingText?.trim()) {
          if (displayMode === 'verbose') {
            transcriptContainer.addChild(
              new Text(ansi.dim(ansi.italic(formatThinkingPreview(turn.thinkingText))), 1, 0),
            );
          } else if (displayMode === 'standard') {
            transcriptContainer.addChild(
              new Text(ansi.dim('  [thinking · Ctrl+O to expand]'), 1, 0),
            );
          }
        }

        if (turn.tools.length > 0) {
          if (displayMode === 'quiet') {
            const runningTools = turn.tools.filter((t) => t.status === 'running');
            const showLiveTimer =
              isLiveLatestRunningTurn && runningTools.length > 0 && Boolean(telemetry.activeTool);
            const runningTimer =
              showLiveTimer && telemetry.activeTool
                ? ` · ⏳ ${sanitizeTerminalText(telemetry.activeTool.name)} ${formatElapsedDuration(telemetry.activeTool.elapsedMs)}`
                : '';
            const summary =
              isLiveLatestRunningTurn && runningTools.length > 0
                ? `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · ${runningTools.length} running${runningTimer}]`
                : `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · done]`;
            const textComponent = new Text(`  ${ansi.yellow(summary)}`, 1, 0);
            if (isLiveLatestRunningTurn && runningTools.length > 0) {
              liveRunningToolRow = {
                textComponent,
                quiet: { totalCount: turn.tools.length, runningCount: runningTools.length },
                toolName: telemetry.activeTool?.name ?? runningTools[runningTools.length - 1]!.name,
                detail: '',
              };
            }
            transcriptContainer.addChild(textComponent);
          } else {
            for (const tool of turn.tools) {
              const detail = tool.title ?? tool.command ?? tool.paths?.[0] ?? '';
              const startedMs = tool.startedAt ? Date.parse(tool.startedAt) : Number.NaN;
              const showLiveToolTimer = isLiveLatestRunningTurn && tool.status === 'running';
              const elapsedMs =
                showLiveToolTimer && Number.isFinite(startedMs)
                  ? Math.max(0, nowMs - startedMs)
                  : undefined;
              const textComponent = new Text(
                styleToolLine(tool.name, tool.status, detail, elapsedMs),
                1,
                0,
              );
              if (showLiveToolTimer) {
                liveRunningToolRow = {
                  textComponent,
                  toolName: tool.name,
                  detail,
                  ...(Number.isFinite(startedMs) ? { startedMs } : {}),
                };
              }
              transcriptContainer.addChild(textComponent);
              if (displayMode === 'verbose' && tool.outputPreview) {
                const preview = sanitizeTerminalText(
                  tool.outputPreview.replace(/\s+/g, ' ').slice(0, 160),
                );
                transcriptContainer.addChild(new Text(ansi.dim(`    ↳ ${preview}`), 1, 0));
              }
            }
          }
        }

        const segments = parsedSegmentsByTurn[i]!;
        if (segments.length > 0) {
          transcriptContainer.addChild(new Text(ansi.boldGreen(`${runnerLabel}:`), 1, 0));
          for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
            const segment = segments[segIdx]!;
            if (segment.type === 'markdown') {
              const formattedMd = sanitizeTerminalText(segment.text);
              if (!formattedMd.trim()) continue;
              const cacheKey = `${sessionKey}:${turnKey}:md:${segIdx}`;
              usedCacheKeys.add(cacheKey);
              const cached = markdownCache.get(cacheKey);
              let mdComponent: Markdown;
              if (cached && cached.text === formattedMd) {
                mdComponent = cached.component;
              } else if (cached) {
                cached.component.setText(formattedMd);
                cached.text = formattedMd;
                mdComponent = cached.component;
              } else {
                mdComponent = new Markdown(formattedMd, 2, 0, CHAT_MARKDOWN_THEME);
                markdownCache.set(cacheKey, { text: formattedMd, component: mdComponent });
              }
              transcriptContainer.addChild(mdComponent);
            } else {
              const card = segment.card;
              const cardKey = `${sessionKey}:${turnKey}:card:${segment.index}:${card.id ?? card.kind}`;
              const receipt = cardReceipts.get(cardKey);
              const phase = deriveInteractiveCardPhase({
                receipt,
                superseded: supersededCardKeys.has(cardKey),
              });
              const isActive = cardKey === lastOpenCardKey && phase === 'open';
              const ref: TrackedCardRef = { cardKey, card, phase };
              if (isActive) activeInteractiveCard = ref;
              if (card.kind === 'visual' || card.kind === 'media' || card.kind === 'navigate') {
                latestOpenableCard = ref;
              }
              if (card.kind === 'diff' && card.files.some((f) => Boolean(f.snippet))) {
                latestDiffCard = ref;
              }
              const visualExport =
                card.kind === 'visual' ? ensureVisualExport(cardKey, card) : undefined;
              const cardComponent = new ChatInteractiveCardComponent({
                card,
                cardKey,
                phase,
                receipt,
                isActive,
                isFocused: isActive && cardFocusActive,
                gatewayUrl,
                selectedOptions: choiceSelections.get(cardKey),
                diffExpanded: diffExpandedKeys.has(cardKey),
                visualExport,
                onAction: (action) => handleCardAction(cardKey, card, action),
              });
              transcriptContainer.addChild(cardComponent);
            }
          }
        }

        if (displayMode === 'verbose' && turn.changes?.files.length) {
          const files = turn.changes.files.map((f) => sanitizeTerminalText(f.path)).join(', ');
          transcriptContainer.addChild(new Text(ansi.dim(`  Changed files: ${files}`), 1, 0));
        }

        for (const err of turn.errors) {
          transcriptContainer.addChild(
            new Text(ansi.red(`  error: ${sanitizeTerminalText(err)}`), 1, 0),
          );
        }
      }
    }

    for (const key of markdownCache.keys()) {
      if (!usedCacheKeys.has(key)) markdownCache.delete(key);
    }

    // --- Banners (stopped Co-Pilot / approval / question) ---
    bannersContainer.clear();

    if (stoppedCopilot && copilotState) {
      const copilotRunnerModel = (() => {
        const eff = copilotEffectiveRunnerModel(copilotState);
        return eff.model ? `${eff.runner}/${eff.model}` : eff.runner;
      })();
      const severe = copilotState.status === 'failed' || copilotState.status === 'ambiguous';
      const borderStyle = severe ? ansi.red : ansi.yellow;
      const titleStyle = severe ? ansi.boldRed : ansi.boldYellow;
      const bannerLines: string[] = [
        titleStyle(
          `Co-Pilot is ${effectiveStatus} · ${sanitizeTerminalText(copilotRunnerModel)} · ${sanitizeTerminalText(copilotState.checkout.path)} (${sanitizeTerminalText(copilotState.checkout.branch)})`,
        ),
      ];
      const reason = copilotState.terminalReason ?? copilotState.providerStatus?.reason;
      if (reason) {
        bannerLines.push(ansi.dim(sanitizeTerminalText(reason)));
      }
      if (canStartStoppedCopilot()) {
        bannerLines.push(ansi.yellow('Run /start to start Co-Pilot (safe) · /sessions · /quit'));
        if (copilotState.autostartSafetyTier === 'dangerous') {
          bannerLines.push(
            ansi.dim(
              'Safe start uses sandboxed mode unless an approved dangerous launch matches; for explicit dangerous start use `farmslot rpc copilot.start` with confirmation.',
            ),
          );
        }
      } else {
        bannerLines.push(
          ansi.red(
            copilotState.status === 'ambiguous'
              ? 'Resolve the legacy Co-Pilot terminal before starting via `copilot.start`.'
              : 'Wait for Co-Pilot to finish stopping before starting again.',
          ),
        );
      }
      bannersContainer.addChild(new ChatBannerBox(bannerLines, borderStyle));
    }

    if (activeRequest?.type === 'approval.requested' && activeRequest.request) {
      const reqLines: string[] = [
        ansi.boldYellow(`Approval required: ${sanitizeTerminalText(activeRequest.request.title)}`),
      ];
      if (activeRequest.request.tool?.command) {
        reqLines.push(ansi.dim(`$ ${sanitizeTerminalText(activeRequest.request.tool.command)}`));
      }
      if (activeRequest.request.detail) {
        reqLines.push(ansi.dim(sanitizeTerminalText(activeRequest.request.detail)));
      }
      reqLines.push(ansi.yellow('[y] Approve · [n] Reject'));
      bannersContainer.addChild(new ChatBannerBox(reqLines, ansi.yellow));
    }

    const activeQuestions =
      activeRequest?.type === 'question.requested' ? (activeRequest.request?.questions ?? []) : [];
    const activeQuestionStep =
      questionState && questionState.requestId === activeRequest?.request?.id
        ? questionState.stepIndex
        : 0;
    const activeQuestion = activeQuestions[activeQuestionStep];

    if (activeRequest?.type === 'question.requested' && activeRequest.request && activeQuestion) {
      const qLines: string[] = [
        ansi.boldCyan(
          `Question (${activeQuestionStep + 1}/${activeQuestions.length}): ${sanitizeTerminalText(activeRequest.request.title)}`,
        ),
        sanitizeTerminalText(activeQuestion.prompt),
      ];
      for (let idx = 0; idx < activeQuestion.options.length; idx++) {
        const opt = activeQuestion.options[idx]!;
        const desc = opt.description ? ` — ${sanitizeTerminalText(opt.description)}` : '';
        qLines.push(ansi.dim(`  [${idx + 1}] ${sanitizeTerminalText(opt.label)}${desc}`));
      }
      qLines.push(
        ansi.cyan(
          activeQuestion.multiSelect
            ? 'Type comma-separated option numbers or answers below and press Enter'
            : 'Type option number or answer below and press Enter',
        ),
      );
      bannersContainer.addChild(new ChatBannerBox(qLines, ansi.cyan));
    }

    // --- Active-Only Telemetry Timer (never ticks while idle/failed/interrupted) ---
    syncTelemetryTimer(Boolean(isRunning && !stoppedCopilot));

    // --- Composer prompt label ---
    if (activeRequest?.type === 'question.requested') {
      composerPromptText.setText(
        ansi.boldCyan(`answer ${activeQuestionStep + 1}/${Math.max(1, activeQuestions.length)}>`),
      );
    } else if (cardFocusActive && activeInteractiveCard) {
      composerPromptText.setText(
        ansi.boldYellow(`[Card Focus: ${activeInteractiveCard.card.kind} · Esc to type]`),
      );
    } else if (isRunning || isWaiting) {
      composerPromptText.setText(ansi.boldYellow('steer/queue>'));
    } else if (stoppedCopilot) {
      composerPromptText.setText(ansi.yellow('stopped (/start to launch)>'));
    } else {
      composerPromptText.setText(ansi.boldGreen('message>'));
    }

    // --- Footer ---
    // Render active notices/errors ahead of keybind hints so short panes never clip errors.
    const cardHint =
      cardFocusActive && activeInteractiveCard
        ? `Card Focus (${activeInteractiveCard.card.kind}) · Esc:return to composer`
        : activeInteractiveCard && !activeRequest && !stoppedCopilot
          ? 'Tab/Ctrl+K:card · Enter:send · Shift+Enter:newline · Ctrl+O:mode · Esc:interrupt/sessions · Ctrl+C/D:detach'
          : 'Enter:send · Shift+Enter:newline · Ctrl+O:mode · Esc:interrupt/sessions · Ctrl+C/D:detach';
    const footerLines = [
      ...(notice ? [ansi.magenta(sanitizeTerminalText(notice))] : []),
      cardFocusActive ? ansi.yellow(cardHint) : ansi.dim(cardHint),
    ];
    footerText.setText(footerLines.join('\n'));

    if (lastLayoutMode !== 'conversation') {
      lastLayoutMode = 'conversation';
      tui.setLayoutRoot(conversationLayout);
      tui.setFocus(editor);
    }
  }

  function syncUi(force = false): void {
    if (stopped) return;
    if (inPickerMode()) {
      syncTelemetryTimer(false);
      syncLoader(false, '');
      renderPickerUi();
    } else {
      renderConversationUi();
    }
    tui.requestRender(force);
  }

  // --- Gateway subscription management ---
  function teardownConversationSub(): void {
    if (stopConversationSub) {
      const cleanup = stopConversationSub;
      stopConversationSub = undefined;
      activeSubKey = '';
      cleanup();
    }
  }

  function syncConversationSubscription(): void {
    const nextKey = selectedSession
      ? `${selectedSession.executionNodeId}:${selectedSession.id}`
      : '';
    if (nextKey === activeSubKey) return;

    teardownConversationSub();
    snapshot = undefined;
    markdownCache.clear();
    clearSessionCardState();
    telemetryTracker.reset();
    syncTelemetryTimer(false);

    if (!selectedSession) return;
    activeSubKey = nextKey;

    const target = {
      sessionId: selectedSession.id,
      executionNodeId: selectedSession.executionNodeId,
    };
    let onDelta: ((payload: NativeSessionDeltaPayload) => void) | undefined;
    let state: ResourceCacheConnection = {
      id: 1,
      connected: true,
      authMode: 'token',
      scope: { gatewayUrl },
      capabilities: {
        httpBearerAuth: true,
        voiceInstructionFormatting: true,
        conversationStreaming: 1,
      },
    };
    const closing = new Set<Promise<unknown>>();
    const controller = createNativeConversationCache(
      {
        subscribe(subTarget) {
          return connection.call<NativeSessionSubscribeResult>(
            Methods.NATIVE_SESSION_SUBSCRIBE,
            subTarget,
          );
        },
        unsubscribe(subscriptionId) {
          if (!state.connected) return Promise.resolve();
          const pending = connection.call(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId });
          closing.add(pending);
          void pending.then(
            () => closing.delete(pending),
            () => closing.delete(pending),
          );
          return pending;
        },
        onDelta(listener) {
          onDelta = listener;
          return () => {
            onDelta = undefined;
          };
        },
      },
      { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
      () => state,
    );

    const stopEvent = connection.onEvent((frame: EventFrame) => {
      if (frame.event !== Events.NATIVE_SESSION_DELTA) return;
      onDelta?.(frame.payload as NativeSessionDeltaPayload);
    });
    const stopClose = connection.onClose(() => {
      state = { ...state, connected: false };
      controller.connectionChanged(false);
      notice = 'gateway connection closed';
      syncUi();
    });
    const stopObserve = controller.api.observe(target, (observation) => {
      if (stopped) return;
      if (observation.data) {
        snapshot = observation.data;
        telemetryTracker.observeEvents(observation.data.events);
        if (selectedSession && selectedSession.id === observation.data.session.id) {
          selectedSession = observation.data.session;
        }
        syncUi();
      } else if (observation.error) {
        notice = `stream error: ${observation.error.message}`;
        syncUi();
      }
    });
    controller.connectionChanged(false);

    stopConversationSub = () => {
      stopObserve();
      stopEvent();
      stopClose();
      void Promise.allSettled([...closing]).finally(() => {
        void controller.dispose(false);
      });
    };
  }

  function isSameSessionTarget(epoch: number, sessionId: string, nodeId: string): boolean {
    return (
      !stopped &&
      navEpoch === epoch &&
      selectedSession?.id === sessionId &&
      selectedSession?.executionNodeId === nodeId
    );
  }

  // --- Navigation & Gateway RPC actions ---
  function openPickerEntry(entry: ChatPickerEntry): void {
    navEpoch += 1;
    pickerSubMode = 'list';
    filterInput.setValue('');
    pickerList.setFilter('');
    resetEditor();
    notice = '';
    if (entry.isCopilot && !entry.isActive) {
      focusedStoppedCopilot = true;
      selectedSession = entry.session;
    } else if (entry.session) {
      focusedStoppedCopilot = false;
      selectedSession = entry.session;
    }
    syncConversationSubscription();
    transcriptScrollView.scrollToEnd();
    syncUi(true);
  }

  function returnToPicker(): void {
    navEpoch += 1;
    selectedSession = undefined;
    focusedStoppedCopilot = false;
    pickerSubMode = 'list';
    pickerList.resetSelection();
    resetEditor();
    teardownConversationSub();
    snapshot = undefined;
    syncUi(true);
    void refreshSessions();
  }

  async function refreshSessions(): Promise<void> {
    try {
      const [result, latestCopilot] = await Promise.all([
        connection.call<NativeSessionListResult>(
          Methods.NATIVE_SESSION_LIST,
          executionNodeId ? { executionNodeId } : {},
        ),
        fetchCopilotRuntime(connection),
      ]);
      if (stopped) return;
      sessions = result.sessions;
      if (latestCopilot !== undefined) {
        copilotState = latestCopilot;
      }
      syncUi();
    } catch (err) {
      if (stopped) return;
      notice = `list failed: ${err instanceof Error ? err.message : String(err)}`;
      syncUi();
    }
  }

  async function startCopilot(): Promise<void> {
    if (busy) return;
    const currentSession = getLiveSession();
    const backingClosed = Boolean(currentSession && !isActiveNativeSession(currentSession));
    if (copilotState && !canStartCopilotRuntime(copilotState) && !backingClosed) {
      notice = copilotState.terminalReason
        ? `cannot start Co-Pilot (${copilotState.status}): ${copilotState.terminalReason}`
        : `Co-Pilot is ${copilotState.status}; cannot start right now`;
      syncUi();
      return;
    }
    const startEpoch = navEpoch;
    setBusyState(true, 'starting Co-Pilot…');
    notice = 'starting Co-Pilot…';
    syncUi();
    try {
      const result = await connection.call<CopilotStartResult>(Methods.COPILOT_START, {});
      if (stopped) return;
      copilotState = result.session;
      if (!result.nativeSession) {
        if (navEpoch === startEpoch) {
          notice =
            result.session.terminalReason ??
            `Co-Pilot is ${result.session.status}; no active Farmslot Chat session returned`;
        }
        return;
      }
      const started = result.nativeSession;
      sessions = [
        started,
        ...sessions.filter(
          (s) => !(s.id === started.id && s.executionNodeId === started.executionNodeId),
        ),
      ];
      // Only auto-attach if the operator did not navigate to another session while starting.
      if (navEpoch === startEpoch) {
        resetEditor();
        focusedStoppedCopilot = false;
        selectedSession = started;
        syncConversationSubscription();
        transcriptScrollView.scrollToEnd();
        const effective = copilotEffectiveRunnerModel(result.session);
        const modelLabel = effective.model
          ? `${effective.runner}/${effective.model}`
          : effective.runner;
        notice = `started Co-Pilot (${modelLabel}, ${result.session.safetyTier})`;
      }
    } catch (err) {
      if (!stopped && navEpoch === startEpoch) {
        const formatted = formatCopilotStartError(err, copilotState);
        const userAction = (formatted as { userAction?: string }).userAction;
        notice = userAction ? `${formatted.message} — ${userAction}` : formatted.message;
      }
    } finally {
      if (!stopped) {
        setBusyState(false);
        syncUi();
      }
    }
  }

  async function createNewSessionFromPicker(rawName: string): Promise<void> {
    if (busy) return;
    if (slotFilter) {
      pickerSubMode = 'list';
      newSessionInput.setValue('');
      notice = `Cannot create sessions inside slot-filtered picker (${slotFilter}); switch to 8:chat or use \`farmslot chat new\`.`;
      syncUi();
      return;
    }
    const trimmed = rawName.trim();
    const createEpoch = navEpoch;
    setBusyState(true, 'creating session…');
    notice = trimmed ? `creating session "${trimmed}"…` : 'creating session…';
    pickerSubMode = 'list';
    newSessionInput.setValue('');
    syncUi();
    try {
      const created = await createChatSession(connection, {
        ...(trimmed ? { name: trimmed } : {}),
        ...(executionNodeId ? { node: executionNodeId } : {}),
      });
      if (stopped) return;
      sessions = [
        created.session,
        ...sessions.filter(
          (s) =>
            !(s.id === created.session.id && s.executionNodeId === created.session.executionNodeId),
        ),
      ];
      if (navEpoch === createEpoch) {
        resetEditor();
        focusedStoppedCopilot = false;
        selectedSession = created.session;
        syncConversationSubscription();
        transcriptScrollView.scrollToEnd();
        notice = `created session ${created.session.name ?? created.session.id.slice(0, 8)}`;
      }
    } catch (err) {
      if (!stopped && navEpoch === createEpoch) {
        notice = `create failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (!stopped) {
        setBusyState(false);
        syncUi();
      }
    }
  }

  async function sendApprovalDecision(
    requestId: string,
    decision: 'approve' | 'deny',
  ): Promise<void> {
    const live = getLiveSession();
    if (!live || busy) return;
    const reqEpoch = navEpoch;
    const targetId = live.id;
    const targetNode = live.executionNodeId;
    setBusyState(true, decision === 'approve' ? 'approving…' : 'rejecting…');
    syncUi();
    try {
      await connection.call(Methods.NATIVE_SESSION_RESPOND, {
        sessionId: targetId,
        executionNodeId: targetNode,
        requestId,
        decision,
      });
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = decision === 'approve' ? 'approved request' : 'rejected request';
      }
    } catch (err) {
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = `respond failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (!stopped) {
        setBusyState(false);
        syncUi();
      }
    }
  }

  async function submitQuestionAnswer(
    requestEvent: NativeSessionEvent,
    answerText: string,
  ): Promise<void> {
    const live = getLiveSession();
    if (!live || !requestEvent.request) return;
    const questions = requestEvent.request.questions ?? [];
    if (questions.length === 0) {
      notice = 'question request has no answerable questions';
      syncUi();
      return;
    }
    const currentState =
      questionState && questionState.requestId === requestEvent.request.id
        ? questionState
        : { requestId: requestEvent.request.id, stepIndex: 0, answers: {} };
    const currentQuestion = questions[currentState.stepIndex];
    if (!currentQuestion) return;

    const parsed = parseQuestionAnswerInput(currentQuestion, answerText);
    if (!parsed.ok) {
      // Editor clears before calling onSubmit: restore the rejected answer so the user can fix it.
      editor.setText(answerText);
      draftTarget = {
        kind: 'question',
        requestId: requestEvent.request.id,
        stepIndex: currentState.stepIndex,
      };
      previousDraftTarget = null;
      notice = parsed.error;
      syncUi();
      return;
    }

    const nextAnswers: Record<string, string[]> = {
      ...currentState.answers,
      [currentQuestion.id]: parsed.values,
    };
    draftTarget = null;
    previousDraftTarget = null;

    const nextStep = currentState.stepIndex + 1;
    if (nextStep < questions.length) {
      questionState = {
        requestId: requestEvent.request.id,
        stepIndex: nextStep,
        answers: nextAnswers,
      };
      notice = `recorded Q${nextStep}/${questions.length}; answer Q${nextStep + 1} next`;
      syncUi();
      return;
    }

    const missing = questions.find((q) => !nextAnswers[q.id]?.length);
    if (missing) {
      notice = `missing answer for question "${missing.prompt}"`;
      syncUi();
      return;
    }

    const reqEpoch = navEpoch;
    const targetId = live.id;
    const targetNode = live.executionNodeId;
    setBusyState(true, 'submitting answer…');
    syncUi();
    try {
      await connection.call(Methods.NATIVE_SESSION_RESPOND, {
        sessionId: targetId,
        executionNodeId: targetNode,
        requestId: requestEvent.request.id,
        answers: nextAnswers,
      });
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        questionState = null;
        notice =
          questions.length > 1
            ? `submitted ${questions.length} answers`
            : `answered: ${parsed.values.join(', ')}`;
      }
    } catch (err) {
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = `answer failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      if (!stopped) {
        setBusyState(false);
        syncUi();
      }
    }
  }

  async function interruptTurn(): Promise<void> {
    const live = getLiveSession();
    if (!live || interrupting) return;
    if (!['running', 'waiting'].includes(live.state) && !sendingInFlight) {
      notice = 'no active turn to stop';
      syncUi();
      return;
    }
    const reqEpoch = navEpoch;
    const targetId = live.id;
    const targetNode = live.executionNodeId;
    interrupting = true;
    notice = 'interrupting…';
    syncUi();
    try {
      await connection.call(Methods.NATIVE_SESSION_INTERRUPT, {
        sessionId: targetId,
        executionNodeId: targetNode,
      });
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = 'interrupt requested';
      }
    } catch (err) {
      if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
        notice = `stop failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      interrupting = false;
      if (!stopped) {
        syncUi();
      }
    }
  }

  async function submitComposer(raw: string): Promise<void> {
    const live = getLiveSession();
    if (!live && !focusedStoppedCopilot) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      notice = 'Enter a message or slash command.';
      syncUi();
      return;
    }

    const isSlash = trimmed.startsWith('/');
    const activeRequest = getActiveRequest();
    const currentQuestionId =
      activeRequest?.type === 'question.requested' ? activeRequest.request?.id : undefined;
    const currentQuestionStep =
      questionState && questionState.requestId === currentQuestionId ? questionState.stepIndex : 0;

    // Preserve the target captured while drafting (`Editor.submitValue` fires `onChange("")` first).
    const submittedTarget = draftTarget ?? previousDraftTarget;
    draftTarget = null;
    previousDraftTarget = null;

    if (!isSlash && submittedTarget) {
      if (
        submittedTarget.kind === 'question' &&
        (currentQuestionId !== submittedTarget.requestId ||
          currentQuestionStep !== submittedTarget.stepIndex)
      ) {
        editor.setText(raw);
        draftTarget = { kind: 'chat' };
        notice =
          'question already changed or resolved; press Esc to clear draft or Enter again to send as chat';
        syncUi();
        return;
      }
      if (submittedTarget.kind === 'chat' && currentQuestionId) {
        editor.setText(raw);
        draftTarget = {
          kind: 'question',
          requestId: currentQuestionId,
          stepIndex: currentQuestionStep,
        };
        notice =
          'a question arrived while drafting; press Esc to clear draft or Enter again to submit as answer';
        syncUi();
        return;
      }
    }

    if (activeRequest?.type === 'question.requested' && !isSlash) {
      await submitQuestionAnswer(activeRequest, raw);
      return;
    }

    const action = parseChatComposerInput(raw);
    editor.addToHistory(trimmed);

    const localNotice = resolveLocalNoticeAction(
      action,
      HELP_LINE,
      live,
      getMatchingSnapshot(),
      retainedContextFill?.metrics,
    );
    if (localNotice !== undefined) return void ((notice = localNotice), syncUi());
    switch (action.kind) {
      case 'detach':
        detach();
        return;
      case 'sessions':
        returnToPicker();
        return;
      case 'display-mode':
        displayMode = action.mode;
        notice = `display mode: ${action.mode}`;
        syncUi();
        return;
      case 'start-copilot':
        if (!isViewingCopilot() || !copilotState) {
          notice = '/start is only available for Co-Pilot sessions';
          syncUi();
          return;
        }
        if (!isStoppedCopilotView()) {
          notice = 'Co-Pilot is already running';
          syncUi();
          return;
        }
        await startCopilot();
        return;
      case 'approval-mode': {
        if (!live || isStoppedCopilotView()) {
          notice = 'start Co-Pilot before changing approval mode';
          syncUi();
          return;
        }
        const pendingCount = getMatchingSnapshot()?.pendingRequests.length ?? 0;
        if (live.state !== 'idle' || pendingCount > 0) {
          notice =
            'wait for an idle session with no pending requests before changing approval mode';
          syncUi();
          return;
        }
        const reqEpoch = navEpoch;
        const targetId = live.id;
        const targetNode = live.executionNodeId;
        setBusyState(true, 'updating approval mode…');
        syncUi();
        try {
          const updated = await connection.call<{ session: NativeSessionInfo }>(
            Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
            {
              sessionId: targetId,
              executionNodeId: targetNode,
              approvalMode: action.approvalMode,
            },
          );
          if (!stopped) {
            sessions = sessions.map((s) =>
              s.id === updated.session.id && s.executionNodeId === updated.session.executionNodeId
                ? updated.session
                : s,
            );
            if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
              selectedSession = updated.session;
              notice = `session approval mode set to ${action.approvalMode}`;
            }
          }
        } catch (err) {
          if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
            notice = `approval mode failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        } finally {
          if (!stopped) {
            setBusyState(false);
            syncUi();
          }
        }
        return;
      }
      case 'stop':
        await interruptTurn();
        return;
      case 'rename': {
        if (!live) {
          notice = 'start Co-Pilot before renaming its backing session';
          syncUi();
          return;
        }
        const reqEpoch = navEpoch;
        const targetId = live.id;
        const targetNode = live.executionNodeId;
        setBusyState(true, 'renaming session…');
        syncUi();
        try {
          const renamed = await connection.call<NativeSessionRenameResult>(
            Methods.NATIVE_SESSION_RENAME,
            {
              sessionId: targetId,
              executionNodeId: targetNode,
              name: action.name,
            },
          );
          if (!stopped) {
            sessions = sessions.map((s) =>
              s.id === renamed.session.id && s.executionNodeId === renamed.session.executionNodeId
                ? renamed.session
                : s,
            );
            if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
              selectedSession = renamed.session;
              notice = renamed.session.name
                ? `renamed session to ${renamed.session.name}`
                : 'cleared custom session name';
            }
          }
        } catch (err) {
          if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
            notice = `rename failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        } finally {
          if (!stopped) {
            setBusyState(false);
            syncUi();
          }
        }
        return;
      }
      case 'open': {
        if (!latestOpenableCard) {
          notice = 'no visual, media, or navigate card to open';
          syncUi();
          return;
        }
        const { cardKey, card } = latestOpenableCard;
        if (card.kind === 'visual') {
          await openVisualCard(cardKey, card);
          return;
        }
        if (card.kind === 'media') {
          const scope = resolveMediaCardScope(card);
          if (action.index !== undefined) {
            const item = card.items[action.index - 1];
            if (!item) {
              notice = `media item ${action.index} out of range (1-${card.items.length})`;
              syncUi();
              return;
            }
            await openExternalTarget(resolveMediaItemUrl(gatewayUrl, item, scope), item.label);
            return;
          }
          const url = card.openTarget
            ? resolveCardTargetUrl(gatewayUrl, card.openTarget)
            : card.items[0]
              ? resolveMediaItemUrl(gatewayUrl, card.items[0], scope)
              : undefined;
          if (url) {
            await openExternalTarget(url, card.title);
          }
          return;
        }
        if (card.kind === 'navigate') {
          const idx = action.index !== undefined ? action.index - 1 : 0;
          const link = card.links[idx];
          if (!link) {
            notice = `link ${action.index} out of range (1-${card.links.length})`;
            syncUi();
            return;
          }
          await openExternalTarget(resolveCardTargetUrl(gatewayUrl, link.target), link.label);
        }
        return;
      }
      case 'diff': {
        if (!latestDiffCard) {
          notice = 'no diff card with hunk previews in this session';
          syncUi();
          return;
        }
        handleCardAction(latestDiffCard.cardKey, latestDiffCard.card, { type: 'diff-toggle' });
        return;
      }
      case 'card': {
        if (!activeInteractiveCard || activeInteractiveCard.phase !== 'open') {
          notice = 'no active interactive card in this session';
          syncUi();
          return;
        }
        const { cardKey, card } = activeInteractiveCard;
        const arg = action.arg.trim();
        const lower = arg.toLowerCase();
        if (!arg) {
          const hint =
            card.kind === 'choice'
              ? 'use /card <n> or /card 1,2 or /card submit'
              : card.kind === 'confirm'
                ? 'use /card confirm or /card cancel'
                : card.kind === 'dispatch'
                  ? 'use /card confirm or /card cancel'
                  : card.kind === 'review-gate'
                    ? `use /card 1-${card.actions.length} or /card approve`
                    : card.kind === 'diff'
                      ? 'use /diff to toggle hunks'
                      : 'use /open to open in browser';
          notice = `active [${card.kind}] card "${card.title}" — ${hint}`;
          syncUi();
          return;
        }
        if (card.kind === 'choice') {
          if (lower === 'submit' || lower === 'y' || lower === 'confirm') {
            handleCardAction(cardKey, card, { type: 'choice-submit' });
            return;
          }
          const tokens = arg
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);
          const flattened = flattenChoiceOptions(card);
          const indices = tokens.map((tok) => (/^\d+$/.test(tok) ? Number(tok) : Number.NaN));
          if (
            indices.length === 0 ||
            indices.some((n) => !Number.isInteger(n) || n < 1 || n > flattened.length)
          ) {
            notice = `Usage: /card <1-${flattened.length}> (or comma-separated indices / submit)`;
            syncUi();
            return;
          }
          if (indices.length === 1) {
            handleCardAction(cardKey, card, { type: 'choice-option', optionIndex: indices[0]! });
            return;
          }
          const next = new Map(choiceSelections.get(cardKey) ?? []);
          for (const idx of indices) {
            const opt = flattened[idx - 1]!;
            const existing = [...(next.get(opt.questionId) ?? [])];
            if (opt.multiSelect) {
              if (!existing.includes(opt.label)) existing.push(opt.label);
              next.set(opt.questionId, existing);
            } else {
              next.set(opt.questionId, [opt.label]);
            }
          }
          choiceSelections.set(cardKey, next);
          if (canSubmitChoiceCard(card, next)) {
            const { replyText, summary } = formatChoiceCardSubmission(card, next);
            await sendCardReply(cardKey, replyText, summary);
          } else {
            notice = 'updated choice selection — select remaining questions then run /card submit';
            syncUi();
          }
          return;
        }
        if (card.kind === 'confirm') {
          if (lower === 'y' || lower === 'yes' || lower === 'confirm') {
            handleCardAction(cardKey, card, { type: 'confirm', decision: 'confirm' });
          } else if (lower === 'n' || lower === 'no' || lower === 'cancel') {
            handleCardAction(cardKey, card, { type: 'confirm', decision: 'cancel' });
          } else {
            notice = 'Usage: /card confirm | /card cancel';
            syncUi();
          }
          return;
        }
        if (card.kind === 'dispatch') {
          if (lower === 'y' || lower === 'yes' || lower === 'confirm' || lower === 'dispatch') {
            handleCardAction(cardKey, card, { type: 'dispatch', decision: 'dispatch' });
          } else if (lower === 'n' || lower === 'no' || lower === 'cancel' || lower === 'dismiss') {
            handleCardAction(cardKey, card, { type: 'dispatch', decision: 'dismiss' });
          } else {
            notice = 'Usage: /card dispatch | /card dismiss';
            syncUi();
          }
          return;
        }
        if (card.kind === 'review-gate') {
          const { approveAction, rejectAction } = resolveReviewGateShortcutActions(card);
          let chosen =
            /^\d+$/.test(arg) && Number(arg) >= 1 && Number(arg) <= card.actions.length
              ? card.actions[Number(arg) - 1]
              : card.actions.find(
                  (a) => a.id.toLowerCase() === lower || a.label.toLowerCase() === lower,
                );
          if (!chosen && (lower === 'y' || lower === 'approve' || lower === 'accept')) {
            chosen = approveAction;
          } else if (
            !chosen &&
            (lower === 'n' ||
              lower === 'reject' ||
              lower === 'changes' ||
              lower === 'request-changes')
          ) {
            chosen = rejectAction;
          }
          if (!chosen) {
            notice = `Usage: /card 1-${card.actions.length} (${card.actions.map((a) => a.id).join(' | ')})`;
            syncUi();
            return;
          }
          handleCardAction(cardKey, card, {
            type: 'review-gate',
            actionId: chosen.id,
            actionLabel: chosen.label,
          });
          return;
        }
        if (card.kind === 'diff') {
          handleCardAction(cardKey, card, { type: 'diff-toggle' });
          return;
        }
        if (card.kind === 'visual') {
          await openVisualCard(cardKey, card);
          return;
        }
        if (card.kind === 'media' || card.kind === 'navigate') {
          const targetUrl =
            card.kind === 'navigate'
              ? card.links[0]
                ? resolveCardTargetUrl(gatewayUrl, card.links[0].target)
                : undefined
              : card.openTarget
                ? resolveCardTargetUrl(gatewayUrl, card.openTarget)
                : card.items[0]
                  ? resolveMediaItemUrl(gatewayUrl, card.items[0], resolveMediaCardScope(card))
                  : undefined;
          if (targetUrl) {
            await openExternalTarget(targetUrl, card.title);
          }
        }
        return;
      }
      case 'model': {
        if (!live) {
          notice = copilotState
            ? `Co-Pilot model: ${copilotEffectiveRunnerModel(copilotState).runner}/${copilotEffectiveRunnerModel(copilotState).model ?? 'default'} (stopped — /start to launch)`
            : 'no active session attached';
          syncUi();
          return;
        }
        const effectiveModel = live.observedModel ?? live.model ?? 'default';
        const requestedNote =
          live.observedModel && live.model && live.observedModel !== live.model
            ? ` (requested: ${live.model})`
            : '';
        const meta = [
          `${live.runner}/${effectiveModel}${requestedNote}`,
          ...(live.effort ? [`effort:${live.effort}`] : []),
          `mode:${live.mode}`,
          ...(live.approvalMode ? [`approval:${live.approvalMode}`] : []),
        ];
        let availableNote = '';
        try {
          const catalog = await connection.call<NativeSessionCatalogResult>(
            Methods.NATIVE_SESSION_CATALOG,
            {},
          );
          if (stopped) return;
          const runnerOpt = catalog.runners.find((r) => r.runner === live.runner);
          if (runnerOpt) {
            const models = nativeRunnerModels(runnerOpt, live.executionNodeId);
            if (models.length > 0) {
              const preview = models.slice(0, 6).join(', ');
              availableNote = ` · available: ${preview}${models.length > 6 ? `, +${models.length - 6} more` : ''}`;
            }
          }
        } catch {
          // Best-effort catalog lookup; current session model info still displays cleanly.
        }
        notice = `Model: ${meta.join(' · ')}${availableNote} · switch via \`farmslot chat new --runner ${live.runner} --model <id>\``;
        syncUi();
        return;
      }
      case 'steer':
      case 'send': {
        if (isStoppedCopilotView() || !live) {
          notice = `Co-Pilot is ${getEffectiveCopilotDisplayStatus()}. Run /start to start Co-Pilot before sending.`;
          syncUi();
          return;
        }
        const reqEpoch = navEpoch;
        const targetId = live.id;
        const targetNode = live.executionNodeId;
        sendingInFlight = true;
        setBusyState(true, action.kind === 'steer' ? 'steering…' : 'sending…');
        syncUi();
        try {
          const commandId = randomUUID();
          const receipt = await connection.call<NativeSessionSendResult>(
            Methods.NATIVE_SESSION_SEND,
            {
              sessionId: targetId,
              executionNodeId: targetNode,
              commandId,
              text: action.text,
              ...(action.kind === 'steer' ? { delivery: 'steer' } : {}),
            },
          );
          if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
            transcriptScrollView.scrollToEnd();
            notice = describeSendReceipt(receipt);
          }
        } catch (err) {
          if (isSameSessionTarget(reqEpoch, targetId, targetNode)) {
            notice = `send failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        } finally {
          sendingInFlight = false;
          if (!stopped) {
            setBusyState(false);
            syncUi();
          }
        }
      }
    }
  }

  // --- Wire component callbacks ---
  pickerList.onSelect = (entry) => {
    openPickerEntry(entry);
  };
  pickerList.onSelectionChange = () => {
    if (!stopped && inPickerMode()) {
      renderPickerUi();
      tui.requestRender();
    }
  };

  filterInput.onChange = (value) => {
    pickerList.setFilter(value);
    renderPickerUi();
    tui.requestRender();
  };
  filterInput.onSubmit = () => {
    const entry = pickerList.getSelectedEntry();
    if (entry) {
      openPickerEntry(entry);
    } else {
      pickerSubMode = 'list';
      syncUi();
    }
  };
  filterInput.onEscape = () => {
    filterInput.setValue('');
    pickerList.setFilter('');
    pickerSubMode = 'list';
    syncUi();
  };

  newSessionInput.onSubmit = (value) => {
    void createNewSessionFromPicker(value);
  };
  newSessionInput.onEscape = () => {
    newSessionInput.setValue('');
    pickerSubMode = 'list';
    syncUi();
  };

  // --- Global input routing ---
  tui.addInputListener((data) => {
    if (stopped) return { consume: true };
    // Ignore Kitty key-release events so a single press cannot double-trigger shortcuts (e.g. Esc).
    if (isKeyRelease(data)) return undefined;

    // Ctrl+C ALWAYS detaches cleanly without stopping the gateway session.
    if (matchesKey(data, Key.ctrl('c'))) {
      detach();
      return { consume: true };
    }

    // When a TUI overlay (such as alt-screen transcript search) is active, let it own all other keys.
    if (tui.hasOverlay()) {
      return undefined;
    }

    // Picker mode routing
    if (inPickerMode()) {
      if (pickerSubMode === 'filter') {
        if (matchesKey(data, Key.ctrl('d'))) {
          detach();
          return { consume: true };
        }
        if (
          matchesKey(data, Key.up) ||
          matchesKey(data, Key.down) ||
          matchesKey(data, Key.pageUp) ||
          matchesKey(data, Key.pageDown)
        ) {
          pickerList.handleInput(data);
          renderPickerUi();
          tui.requestRender();
          return { consume: true };
        }
        return undefined;
      }

      if (pickerSubMode === 'new') {
        if (matchesKey(data, Key.ctrl('d'))) {
          detach();
          return { consume: true };
        }
        return undefined;
      }

      // Picker list mode
      if (matchesKey(data, Key.ctrl('d')) || matchesKey(data, Key.escape) || data === 'q') {
        detach();
        return { consume: true };
      }
      if (data === '/') {
        pickerSubMode = 'filter';
        syncUi();
        return { consume: true };
      }
      if (data === 'n') {
        if (slotFilter) {
          notice = `Cannot create sessions inside slot-filtered picker (${slotFilter}); switch to 8:chat or use \`farmslot chat new\`.`;
          syncUi();
          return { consume: true };
        }
        pickerSubMode = 'new';
        newSessionInput.setValue('');
        syncUi();
        return { consume: true };
      }
      if (data === 'r') {
        void refreshSessions();
        return { consume: true };
      }
      if (data === 's') {
        const entry = pickerList.getSelectedEntry();
        if (entry?.isCopilot && entry.canStartCopilot && !busy) {
          void startCopilot();
          return { consume: true };
        }
      }
      return undefined;
    }

    // Conversation shortcuts apply only when the composer actually owns keyboard focus
    // (never while typing into an alternate-screen search box or other focused widget).
    const composerFocused = tui.getFocusedComponent() === editor;

    // Conversation mode routing
    if (composerFocused && matchesKey(data, Key.ctrl('d')) && editor.getText().length === 0) {
      detach();
      return { consume: true };
    }

    // Ctrl+O cycles Quiet / Standard / Verbose display mode.
    if (composerFocused && matchesKey(data, Key.ctrl('o'))) {
      displayMode = cycleChatDisplayMode(displayMode);
      notice = `display mode: ${displayMode}`;
      syncUi();
      return { consume: true };
    }

    // Esc: close autocomplete -> exit Card Focus -> clear draft -> interrupt running turn -> switch to picker.
    if (composerFocused && matchesKey(data, Key.escape)) {
      if (editor.isShowingAutocomplete()) {
        return undefined;
      }
      if (cardFocusActive) {
        cardFocusActive = false;
        notice = 'returned to composer';
        syncUi();
        return { consume: true };
      }
      if (editor.getText().length > 0) {
        editor.setText('');
        draftTarget = null;
        previousDraftTarget = null;
        syncUi();
        return { consume: true };
      }
      const live = getLiveSession();
      if (live && (live.state === 'running' || live.state === 'waiting' || sendingInFlight)) {
        void interruptTurn();
        return { consume: true };
      }
      returnToPicker();
      return { consume: true };
    }

    // Priority 1: Native pending requests (approval.requested / question.requested) strictly
    // outrank interactive card focus and single-key shortcuts.
    const activeRequest = getActiveRequest();
    if (activeRequest) {
      if (
        composerFocused &&
        activeRequest.type === 'approval.requested' &&
        activeRequest.request &&
        editor.getText().length === 0 &&
        !busy
      ) {
        if (data === 'y' || data === 'Y') {
          void sendApprovalDecision(activeRequest.request.id, 'approve');
          return { consume: true };
        }
        if (data === 'n' || data === 'N') {
          void sendApprovalDecision(activeRequest.request.id, 'deny');
          return { consume: true };
        }
      }
      return undefined;
    }

    // Explicit Card Focus toggle (Ctrl+K or Tab when composer is empty and autocomplete is closed).
    // Normal typing keys (y, n, d, o, 1-9, Enter) are NEVER intercepted while typing in composer.
    if (
      composerFocused &&
      editor.getText().length === 0 &&
      !editor.isShowingAutocomplete() &&
      !busy &&
      !isStoppedCopilotView() &&
      activeInteractiveCard &&
      activeInteractiveCard.phase === 'open' &&
      (matchesKey(data, Key.ctrl('k')) || matchesKey(data, Key.tab))
    ) {
      cardFocusActive = !cardFocusActive;
      notice = cardFocusActive
        ? `Card Focus (${activeInteractiveCard.card.kind}) — press card hotkey or Esc to type`
        : 'returned to composer';
      syncUi();
      return { consume: true };
    }

    // Priority 2: Active interactive card single-key shortcuts ONLY when the user explicitly
    // entered Card Focus mode (`Ctrl+K` / `Tab`), composer is empty, and no native request is pending.
    if (
      cardFocusActive &&
      composerFocused &&
      editor.getText().length === 0 &&
      !busy &&
      !isStoppedCopilotView() &&
      activeInteractiveCard &&
      activeInteractiveCard.phase === 'open'
    ) {
      const { cardKey, card } = activeInteractiveCard;
      if (card.kind === 'choice') {
        if (/^[1-9]$/.test(data)) {
          const idx = Number(data);
          const flattened = flattenChoiceOptions(card);
          if (idx <= flattened.length) {
            handleCardAction(cardKey, card, { type: 'choice-option', optionIndex: idx });
            return { consume: true };
          }
        }
        if (!isInstantChoiceCard(card) && (data === 'y' || data === 'Y')) {
          const current = choiceSelections.get(cardKey);
          if (current && canSubmitChoiceCard(card, current)) {
            handleCardAction(cardKey, card, { type: 'choice-submit' });
            return { consume: true };
          }
        }
      } else if (card.kind === 'confirm') {
        if (data === 'y' || data === 'Y') {
          handleCardAction(cardKey, card, { type: 'confirm', decision: 'confirm' });
          return { consume: true };
        }
        if (data === 'n' || data === 'N') {
          handleCardAction(cardKey, card, { type: 'confirm', decision: 'cancel' });
          return { consume: true };
        }
      } else if (card.kind === 'dispatch') {
        if (data === 'y' || data === 'Y') {
          handleCardAction(cardKey, card, { type: 'dispatch', decision: 'dispatch' });
          return { consume: true };
        }
        if (data === 'n' || data === 'N') {
          handleCardAction(cardKey, card, { type: 'dispatch', decision: 'dismiss' });
          return { consume: true };
        }
      } else if (card.kind === 'review-gate') {
        const { approveAction, rejectAction } = resolveReviewGateShortcutActions(card);
        if (/^[1-9]$/.test(data)) {
          const action = card.actions[Number(data) - 1];
          if (action) {
            handleCardAction(cardKey, card, {
              type: 'review-gate',
              actionId: action.id,
              actionLabel: action.label,
            });
            return { consume: true };
          }
        }
        if ((data === 'y' || data === 'Y') && approveAction) {
          handleCardAction(cardKey, card, {
            type: 'review-gate',
            actionId: approveAction.id,
            actionLabel: approveAction.label,
          });
          return { consume: true };
        }
        if ((data === 'n' || data === 'N') && rejectAction) {
          handleCardAction(cardKey, card, {
            type: 'review-gate',
            actionId: rejectAction.id,
            actionLabel: rejectAction.label,
          });
          return { consume: true };
        }
      } else if (card.kind === 'diff') {
        if ((data === 'd' || data === 'D') && card.files.some((f) => Boolean(f.snippet))) {
          handleCardAction(cardKey, card, { type: 'diff-toggle' });
          return { consume: true };
        }
      } else if (card.kind === 'visual') {
        if (data === 'o' || data === 'O') {
          handleCardAction(cardKey, card, { type: 'visual-open' });
          return { consume: true };
        }
      } else if (card.kind === 'media') {
        const scope = resolveMediaCardScope(card);
        if (data === 'o' || data === 'O') {
          const url = card.openTarget
            ? resolveCardTargetUrl(gatewayUrl, card.openTarget)
            : card.items[0]
              ? resolveMediaItemUrl(gatewayUrl, card.items[0], scope)
              : undefined;
          if (url) {
            handleCardAction(cardKey, card, { type: 'media-open', url, label: card.title });
            return { consume: true };
          }
        }
        if (/^[1-9]$/.test(data)) {
          const item = card.items[Number(data) - 1];
          if (item) {
            handleCardAction(cardKey, card, {
              type: 'media-open',
              url: resolveMediaItemUrl(gatewayUrl, item, scope),
              label: item.label,
              itemIndex: Number(data) - 1,
            });
            return { consume: true };
          }
        }
      } else if (card.kind === 'navigate') {
        if (data === 'o' || data === 'O') {
          const first = card.links[0];
          if (first) {
            handleCardAction(cardKey, card, {
              type: 'navigate-open',
              url: resolveCardTargetUrl(gatewayUrl, first.target),
              label: first.label,
              linkIndex: 0,
            });
            return { consume: true };
          }
        }
        if (/^[1-9]$/.test(data)) {
          const link = card.links[Number(data) - 1];
          if (link) {
            handleCardAction(cardKey, card, {
              type: 'navigate-open',
              url: resolveCardTargetUrl(gatewayUrl, link.target),
              label: link.label,
              linkIndex: Number(data) - 1,
            });
            return { consume: true };
          }
        }
      }
    }

    return undefined;
  });

  // --- Gateway Co-Pilot lifecycle listener ---
  const stopCopilotEvents = connection.onEvent((frame: EventFrame) => {
    if (stopped || frame.event !== Events.COPILOT_RUNTIME_UPDATED) return;
    const next = (frame.payload as CopilotRuntimeUpdatedPayload | undefined)?.session;
    if (!next) return;

    const wasViewingCopilot = isViewingCopilot();
    const prevSelected = selectedSession;
    const eventEpoch = navEpoch;
    copilotState = next;

    const nextSessionId = next.nativeSession?.sessionId;
    const identityChanged = Boolean(
      nextSessionId && (!prevSelected || prevSelected.id !== nextSessionId),
    );
    if (wasViewingCopilot && !isCopilotRuntimeReady(next)) {
      focusedStoppedCopilot = true;
    }
    syncUi();

    if (!nextSessionId) return;
    if (!identityChanged && isCopilotRuntimeReady(next)) return;

    void (async () => {
      try {
        const result = await connection.call<NativeSessionListResult>(
          Methods.NATIVE_SESSION_LIST,
          executionNodeId ? { executionNodeId } : {},
        );
        if (stopped) return;
        sessions = result.sessions;
        const matched = result.sessions.find((s) => matchesCopilotNativeSession(s, next));
        if (
          wasViewingCopilot &&
          matched &&
          isCopilotRuntimeReady(next) &&
          isActiveNativeSession(matched) &&
          navEpoch === eventEpoch
        ) {
          const unsentDraft =
            draftTarget?.kind !== 'question' && previousDraftTarget?.kind !== 'question'
              ? editor.getText()
              : '';
          resetEditor(unsentDraft.length > 0 ? unsentDraft : undefined);
          focusedStoppedCopilot = false;
          selectedSession = matched;
          syncConversationSubscription();
          transcriptScrollView.scrollToEnd();
          notice =
            unsentDraft.length > 0
              ? 'Co-Pilot rotated to a fresh session (unsent draft preserved)'
              : 'Co-Pilot restarted on a new session';
        }
        syncUi();
      } catch {
        // Best-effort inventory reconciliation; operator can press r or /sessions to retry.
      }
    })();
  });

  // --- Signal handling & safe teardown ---
  const onSigInt = (): void => {
    detach({ reason: 'signal', signal: 'SIGINT' });
  };
  const onSigTerm = (): void => {
    detach({ reason: 'signal', signal: 'SIGTERM' });
  };

  function detach(exitReason: ChatPiTuiExitReason = { reason: 'detach' }): void {
    if (stopped) return;
    stopped = true;
    navEpoch += 1;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    syncTelemetryTimer(false);
    visualExportStore.dispose();
    if (loaderRunning) {
      loader.stop();
      loaderRunning = false;
    }
    stopCopilotEvents();
    teardownConversationSub();
    tui.stop();
    onDetach?.();
    resolveDone(exitReason);
  }

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  // --- Startup ---
  try {
    syncConversationSubscription();
    if (inPickerMode()) {
      renderPickerUi();
      if (sessions.length === 0 && !copilotState) {
        void refreshSessions();
      }
    } else {
      renderConversationUi();
    }
    tui.start();
    tui.renderNow(true);
  } catch (err) {
    detach();
    throw err;
  }

  return { tui, done, detach };
}

/**
 * Run the interactive `@earendil-works/pi-tui` chat client until the operator detaches
 * or the process receives a termination signal.
 */
export function runChatTui(options: ChatPiTuiOptions): Promise<ChatPiTuiExitReason> {
  return startChatPiTui(options).done;
}
