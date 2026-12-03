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
  type EventFrame,
  Events,
  Methods,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionRenameResult,
  type NativeSessionSendResult,
  type NativeSessionSubscribeResult,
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
  copilotEffectiveRunnerModel,
  describeSendReceipt,
  formatCopilotStartError,
  formatInteractiveCardsPlainText,
  isActiveNativeSession,
  isCopilotRuntimeReady,
  matchesCopilotNativeSession,
  projectChatTurns,
  sanitizeTerminalText,
} from '../commands/chat-model.js';
import type { GatewayConnection } from '../gateway-client.js';

import {
  ansi,
  CHAT_EDITOR_THEME,
  CHAT_MARKDOWN_THEME,
  ChatBannerBox,
  ChatPickerListComponent,
  createChatSlashAutocompleteProvider,
} from './chat-pi-tui-components.js';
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
  /** Optional terminal implementation (defaults to `new ProcessTerminal()`). */
  terminal?: Terminal;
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
  'Commands: /quiet /standard /verbose · /steer <msg> · /interrupt · /start · /rename <name|--clear> · /approval-mode ask|bypass · /sessions · /quit';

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

function styleToolLine(name: string, status: string, detail: string): string {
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
  return `  ${coloredTag}${safeDetail ? ansi.dim(safeDetail) : ''}`;
}

/**
 * Start the interactive `@earendil-works/pi-tui` chat client and return a control handle.
 * Callers that only want to wait for detach should use {@link runChatTui}.
 */
export function startChatPiTui(options: ChatPiTuiOptions): ChatPiTuiHandle {
  const { connection, gatewayUrl, executionNodeId, slotFilter, slotBySessionKey, onDetach } =
    options;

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

  // Cache Markdown instances per (turn index, formatted text) so streaming deltas reuse prior turns.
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

  function renderConversationUi(): void {
    syncQuestionState();
    const matching = getMatchingSnapshot();
    const live = getLiveSession();
    const events: readonly NativeSessionEvent[] = matching?.events ?? [];
    const activeRequest = matching?.pendingRequests[0];
    const viewingCopilot = isViewingCopilot();
    const stoppedCopilot = isStoppedCopilotView();
    const effectiveStatus = getEffectiveCopilotDisplayStatus();

    const sessionKey = live ? `${live.executionNodeId}:${live.id}` : '';
    const slotId = sessionKey ? slotBySessionKey?.get(sessionKey) : undefined;
    const retained = retainedContextFill?.key === sessionKey ? retainedContextFill.metrics : null;
    const headerVm = live
      ? buildChatHeaderViewModel(live, events, {
          displayMode,
          slotId,
          retainedContextFill: retained,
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
    if (headerVm?.contextFill) {
      const ctxStyle =
        headerVm.contextFill.tone === 'critical'
          ? ansi.red
          : headerVm.contextFill.tone === 'warn'
            ? ansi.yellow
            : ansi.green;
      headerParts.push(ctxStyle(`ctx:${headerVm.contextFill.compactLabel}`));
    }
    if (headerVm?.costLabel) headerParts.push(ansi.dim(headerVm.costLabel));
    headerParts.push(statusStyle(statusText));
    headerParts.push(ansi.dim(`[${displayMode}]`));
    headerText.setText(headerParts.join(' '));

    // --- Transcript turns ---
    transcriptContainer.clear();
    const turns = projectChatTurns(events);
    const runnerLabel = sanitizeTerminalText(live?.runner ?? 'assistant');
    const usedCacheKeys = new Set<string>();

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
            const running = turn.tools.filter((t) => t.status === 'running').length;
            const summary =
              running > 0
                ? `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · ${running} running]`
                : `[${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'} · done]`;
            transcriptContainer.addChild(new Text(`  ${ansi.yellow(summary)}`, 1, 0));
          } else {
            for (const tool of turn.tools) {
              const detail = tool.title ?? tool.command ?? tool.paths?.[0] ?? '';
              transcriptContainer.addChild(
                new Text(styleToolLine(tool.name, tool.status, detail), 1, 0),
              );
              if (displayMode === 'verbose' && tool.outputPreview) {
                const preview = sanitizeTerminalText(
                  tool.outputPreview.replace(/\s+/g, ' ').slice(0, 160),
                );
                transcriptContainer.addChild(new Text(ansi.dim(`    ↳ ${preview}`), 1, 0));
              }
            }
          }
        }

        if (turn.assistantText.trim()) {
          const formattedMd = sanitizeTerminalText(
            formatInteractiveCardsPlainText(turn.assistantText.trim()),
          );
          transcriptContainer.addChild(new Text(ansi.boldGreen(`${runnerLabel}:`), 1, 0));
          const cacheKey = `${sessionKey}:${turn.commandId ?? i}:${i}`;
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

    // --- Loader ---
    const isRunning = Boolean(live && (live.state === 'running' || live.state === 'starting'));
    const isWaiting = Boolean(live && live.state === 'waiting');
    if (busy && busyLabel) {
      syncLoader(true, sanitizeTerminalText(busyLabel));
    } else if (isRunning && !stoppedCopilot) {
      syncLoader(true, `${runnerLabel} is running… (Esc to interrupt)`);
    } else {
      syncLoader(false, '');
    }

    // --- Composer prompt label ---
    if (activeRequest?.type === 'question.requested') {
      composerPromptText.setText(
        ansi.boldCyan(`answer ${activeQuestionStep + 1}/${Math.max(1, activeQuestions.length)}>`),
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
    const footerLines = [
      ...(notice ? [ansi.magenta(sanitizeTerminalText(notice))] : []),
      ansi.dim(
        'Enter:send · Shift+Enter:newline · Ctrl+O:mode · Esc:interrupt/sessions · Ctrl+C/D:detach',
      ),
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
            `Co-Pilot is ${result.session.status}; no active native session returned`;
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

    switch (action.kind) {
      case 'error':
        notice = action.message;
        syncUi();
        return;
      case 'help':
        notice = HELP_LINE;
        syncUi();
        return;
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

    // Esc: close autocomplete -> clear draft -> interrupt running turn -> switch to picker.
    if (composerFocused && matchesKey(data, Key.escape)) {
      if (editor.isShowingAutocomplete()) {
        return undefined;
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

    // Inline approval hotkeys when composer has focus and is empty (strictly one-off approve/deny).
    const activeRequest = getActiveRequest();
    if (
      composerFocused &&
      activeRequest?.type === 'approval.requested' &&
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
