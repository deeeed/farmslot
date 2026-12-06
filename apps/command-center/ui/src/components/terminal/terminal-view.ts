import { html } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import type {
  QuickAskConfig,
  TaskProgressResult,
  TerminalData,
  TerminalExitedPayload,
  TerminalModePayload,
  TerminalWorkerSubscribeResult,
  TmuxListResult,
  TmuxWorkerRef,
} from '@farmslot/protocol';
import {
  Events,
  formatTerminalQuickAskPrompt,
  Methods,
  resolveQuickAsksForContext,
} from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';
import {
  listSlotTmuxWindows,
  nativeWorkerAttemptKey,
  type OperatorMessageInput,
  operatorMessageInput,
  slotTmuxWindowTarget,
} from '@farmslot/review-dispatch';

import '../shared/progress-read-status.js';
import '../progress-tracker/progress-tracker.js';
import '../chat/native-session-view.js';

import { gateway } from '../../gateway-client.js';
import { getState, subscribe } from '../../state.js';
import { progressReadNotice } from '../../utils/progress-read-status.js';
import {
  getQuickAskConfig,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
} from '../../utils/quick-asks.js';
import { navigateHash } from '../../utils/url-state.js';
import { queueNativeChatContext, terminalChatContext } from '../chat/native-chat-context.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  dropCarriesFiles,
  type ImageCandidate,
  imageCandidatesFromClipboard,
  imageCandidatesFromDrop,
  TerminalAttachmentQueue,
  unsupportedDropFilenames,
} from './terminal-attachment-model.js';
import {
  renderTerminalAttachmentTray,
  renderTerminalDropOverlay,
  terminalAttachmentStyles,
} from './terminal-attachment-renderers.js';
import {
  isRetiredTerminalTargetError,
  isRetryableTerminalSubscribeError,
} from './terminal-errors.js';
import {
  extractOsc52Clipboard,
  parseWorkerRef,
  terminalHasTarget,
  terminalPriorTargetIdentity,
  terminalRoleExitDecision,
  terminalTargetChanged,
  terminalTargetParams,
  terminalTargetStateFromIdentity,
  terminalTeardownTarget,
} from './terminal-view-model.js';
import {
  deliverSanitizedCommandPaste,
  DISABLE_CLIENT_TRACKING_MODES_SEQ,
  filterOutgoingTerminalInput,
  sanitizeClipboardPasteText,
} from './terminal-view-queries.js';
import {
  renderTerminalChrome,
  renderTmuxToolbar,
  type TerminalMode,
  type TmuxActionMethod,
} from './terminal-view-renderers.js';
import {
  createTerminalWheelScrollController,
  resolveBoundScrollTarget,
} from './terminal-view-scroll.js';
import { TerminalViewState } from './terminal-view-state.js';
import { syncTerminalRunnerAccent, terminalViewStyles } from './terminal-view-styles.js';
import { readTerminalRunSummary } from './terminal-view-summary.js';
import { createTerminalRuntime } from './terminal-view-xterm.js';

// Early role-pane failures can fall back to the current slot terminal.
const ROLE_PANE_FAST_FAIL_MS = 3000;
const TMUX_LIST_POLL_MS = 15000;
const TMUX_LIST_ERROR_BACKOFF_MS = 30000;
// Coalesce Lit prop batches (slotId/runId/role) into one subscribe/unsubscribe cycle.
const TARGET_CHANGE_DEBOUNCE_MS = 50;

@customElement('terminal-view')
export class TerminalView extends TerminalViewState {
  /** The split view owns current worker inventory. Check it when attaching a stream. */
  @property({ attribute: false }) canAttachWorker?: (ref: TmuxWorkerRef) => boolean;

  private _workerParent: Node | null = null;
  private _workerAttachDeferred = false;
  @state() private _retryWaitingForInventory = false;
  private _pendingOperatorMessage: OperatorMessageInput | null = null;
  static styles = [terminalViewStyles, terminalAttachmentStyles];
  @state() private progressObservation: ResourceQueryState<TaskProgressResult> = {
    status: 'loading',
  };
  private readonly progressQuery = new ResourceQueryController<TaskProgressResult>(
    this,
    (state) => {
      this.progressObservation = state;

      this._taskMarkdown = state.data?.markdown ?? '';
    },
  );

  protected override willUpdate(changed: Map<string, unknown>) {
    if (
      [
        'slotId',
        'runId',
        'role',
        'contextId',
        'workerRefJson',
        'nativeWorker',
        'bareSession',
        '_postmortem',
      ].some((key) => changed.has(key))
    ) {
      this._syncProgressQuery();
    }
  }

  private _syncProgressQuery(): void {
    this.progressQuery.setQuery(
      !this.nativeWorker &&
        !this._workerRef() &&
        !this.bareSession &&
        !this._postmortem &&
        this._hasTarget()
        ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, this._targetParams())
        : undefined,
    );
    this._taskMarkdown = this.progressQuery.belongsToWorkspace
      ? (this.progressQuery.state.data?.markdown ?? '')
      : '';
  }

  private _renderProgressStatus() {
    const active =
      this.progressQuery.belongsToWorkspace &&
      !this.nativeWorker &&
      !this._workerRef() &&
      !this.bareSession &&
      !this._postmortem;
    return html`<progress-read-status
      .notice=${active
        ? progressReadNotice(this.progressObservation, gateway.connectionState === 'connected')
        : undefined}
      .retry=${() => void this.progressQuery.retry()}
      .connected=${gateway.connectionState === 'connected'}
    ></progress-read-status>`;
  }

  @state() private _quickAskConfig: QuickAskConfig = getQuickAskConfig();
  @state() private _quickAsksOpen = true;

  private _onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    this._quickAskConfig = event.detail?.config ?? getQuickAskConfig();
  };

  connectedCallback() {
    super.connectedCallback();
    if (this.canAttachWorker) {
      if (this._workerParent === this.parentNode && this._unsubConn) return;
      if (this._unsubConn) this._disconnectTerminal();
      this._workerParent = this.parentNode;
    }
    this._quickAskConfig = getQuickAskConfig();
    if (typeof window !== 'undefined') {
      window.addEventListener(QUICK_ASKS_CHANGED, this._onQuickAsksChanged as EventListener);
    }
    // Bound here, not in firstUpdated(): _dispose() unbinds on every disconnect, and
    // firstUpdated cannot fire a second time, so a DOM move that re-connects this element
    // would otherwise leave it live with image paste permanently dead. Lit assigns
    // renderRoot in ReactiveElement.connectedCallback() before this runs.
    this._bindPasteCapture();
    this._initAttachmentQueue();
    this._connected = gateway.connectionState === 'connected';
    this._recoveryMessage = this._connected ? '' : 'Waiting for gateway';
    this._unsubConn = gateway.onConnectionChange((state) => this._handleGatewayConnection(state));
    this._log('connectedCallback');
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    if (this._workerParent) {
      // Lit repeat moves a worker pane within the grid synchronously. Give it
      // the rest of this turn to reconnect before destroying its xterm and stream.
      queueMicrotask(() => {
        if (!this.isConnected && this._workerParent) this._disconnectTerminal();
      });
      return;
    }
    this._disconnectTerminal();
  }

  private _disconnectTerminal() {
    this._workerParent = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener(QUICK_ASKS_CHANGED, this._onQuickAsksChanged as EventListener);
    }
    this._log('disconnectedCallback');
    // Paired with connectedCallback's bind. Deliberately not in _dispose(): the HMR recovery
    // path in updated() disposes the terminal while the element stays connected, and unbinding
    // there would kill image paste for the rest of the element's life.
    this.renderRoot.removeEventListener('paste', this._onPasteCapture, true);
    this._pasteCaptureBound = false;
    this._dispose();
  }

  firstUpdated() {
    this._initTerminal();
    if (this.nativeWorker) {
      void this._refreshTmuxList({ force: true });
      return;
    }
    if (this._hasTarget()) {
      if (gateway.connectionState === 'connected') {
        this._log('firstUpdated → subscribe');
        void this._subscribe();
      } else {
        this._log('firstUpdated → waiting for connection');
        this._reconnecting = true;
        this._recoveryMessage = 'Waiting for gateway';
      }
    }
  }

  updated(changed: Map<string, unknown>) {
    if (changed.has('canAttachWorker')) {
      const worker = this._workerRef();
      if (worker && this.canAttachWorker?.(worker) !== false) {
        this._retryWaitingForInventory = false;
        if (this._workerAttachDeferred) void this._subscribe();
      }
    }
    if (changed.has('_runner')) {
      syncTerminalRunnerAccent(this, this._runner);
    }
    if (changed.has('nativeWorker') && this.nativeWorker) {
      const prior = this._activeSubscribeIdentity ?? undefined;
      this._teardownStreams(Boolean(prior), prior, this._activeSubscribePostmortem);
      this._mode = 'none';
      void this._refreshTmuxList({ force: true });
      return;
    }
    if (changed.has('nativeWorker') && !this.nativeWorker && changed.get('nativeWorker')) {
      this._fitAddon?.fit();
      if (this._hasTarget() && this._connected) void this._subscribe();
      return;
    }
    if (changed.has('bareSession') && changed.get('bareSession') !== undefined) {
      this._teardownStreams(
        true,
        this._activeSubscribeIdentity ?? undefined,
        this._activeSubscribePostmortem,
      );
      if (this._hasTarget() && this._connected) void this._subscribe();
      return;
    }

    // Detect terminal detachment (e.g., after HMR re-render orphans xterm canvas)
    if (this._terminal && this._termContainer && !this._termContainer.querySelector('.xterm')) {
      this._log('terminal detached — re-initializing (HMR recovery)');
      this._dispose();
      this._initTerminal();
      if (this._hasTarget()) this._subscribe();
      return;
    }

    const targetChanged = terminalTargetChanged(changed, {
      slotId: this.slotId,
      runId: this.runId,
      role: this.role,
      contextId: this.contextId,
      workerRefJson: this.workerRefJson,
    });
    if (!targetChanged || !this._terminal) return;
    const priorTarget = terminalPriorTargetIdentity(changed, {
      slotId: this.slotId,
      runId: this.runId,
      role: this.role,
      contextId: this.contextId,
      workerRefJson: this.workerRefJson,
    });
    const priorPostmortem = this._postmortem;
    clearTimeout(this._targetChangeTimer);
    this._targetChangeTimer = setTimeout(() => {
      this._targetChangeTimer = undefined;
      this._applyTargetChange(priorTarget, priorPostmortem);
    }, TARGET_CHANGE_DEBOUNCE_MS);
  }

  private _applyTargetChange(
    priorTarget: ReturnType<typeof terminalPriorTargetIdentity>,
    priorPostmortem: boolean,
  ) {
    if (!this._terminal) return;
    this._log(
      'updated → target changed',
      `target=${this._targetLabel()} run=${this.runId || '-'} role=${this.role || '-'} context=${this.contextId || '-'}`,
    );
    this._postmortem = false;
    this._retiredTarget = false;
    this._lastSubscribeError = '';
    this._subscribeOkAt = 0;
    this._attachPhase = 'idle';
    const { target: teardownTarget, postmortem: teardownPostmortem } = terminalTeardownTarget(
      this._activeSubscribeIdentity,
      this._activeSubscribePostmortem,
      priorTarget,
      priorPostmortem,
    );
    this._teardownStreams(true, teardownTarget, teardownPostmortem);
    // Cards describe work bound to the pane we are leaving; keeping them on screen would
    // suggest the new target has attachments it never received.
    this._attachmentQueue?.clear();
    this._terminal.clear();
    this._mode = 'none';
    this._exited = false;
    this._recoveryMessage = gateway.connectionState === 'connected' ? '' : 'Waiting for gateway';
    this._reconnecting = gateway.connectionState !== 'connected';
    if (gateway.connectionState === 'connected') {
      void this._subscribe();
    }
  }

  // --- Image attachments (paste + drag/drop) ---

  /**
   * Attachments are slot-scoped: the upload/delivery protocol resolves a slot plus an agent
   * context, and a `tmux.worker` terminal has neither. Offering the affordance there would
   * advertise a feature whose every request must fail, so the whole surface is disabled.
   */
  private _attachmentsSupported(): boolean {
    return !this.nativeWorker && !this._retiredTarget && !this._workerRef() && Boolean(this.slotId);
  }

  private _initAttachmentQueue() {
    if (this._attachmentQueue) return;
    this._attachmentQueue = new TerminalAttachmentQueue(
      {
        uploadChunk: ({ target, ...params }) =>
          gateway.request(Methods.TERMINAL_ATTACHMENT_UPLOAD, { ...target, ...params }),
        deliver: ({ target, ...params }) =>
          gateway.request(Methods.TERMINAL_ATTACHMENT_DELIVER, { ...target, ...params }),
        readChunkBase64: (file, start, end) => readBlobBase64(file.slice(start, end)),
        newId: () => crypto.randomUUID(),
        revokePreview: (url) => URL.revokeObjectURL(url),
      },
      () => {
        this._attachments = this._attachmentQueue?.list() ?? [];
      },
    );
  }

  private async _enqueueAttachments(candidates: ImageCandidate[]) {
    this._initAttachmentQueue();
    // Snapshot the terminal identity once. Every chunk and the delivery replay this exact
    // target, so switching run/role/context mid-upload cannot retarget an in-flight image.
    const target = this._targetParams();
    for (const candidate of candidates) {
      this._log('attachment', `${candidate.filename} ${candidate.file.size}B`);
      await this._attachmentQueue!.add(candidate, URL.createObjectURL(candidate.file), target);
    }
  }

  /**
   * Ctrl+V and context-menu paste land on xterm's own textarea, and xterm's paste handler
   * calls stopPropagation() before a bubbling listener could ever run. Listening in the
   * capture phase on the component root is therefore the only way to see the clipboard
   * payload — the terminal only has to have focus, exactly like a native terminal.
   */
  private _bindPasteCapture() {
    if (this._pasteCaptureBound) return;
    this.renderRoot.addEventListener('paste', this._onPasteCapture, true);
    this._pasteCaptureBound = true;
  }

  private readonly _onPasteCapture = (event: Event) => {
    this._handlePaste(event as ClipboardEvent);
  };

  /**
   * Clipboard paste. Images become attachments; plain text with unsafe control characters is
   * sanitized before reaching xterm's paste path so clipboard payloads cannot execute Ctrl+C /
   * Ctrl+U / ESC sequences in the remote pane.
   */
  private _handlePaste(event: ClipboardEvent) {
    if (this._attachmentsSupported()) {
      const candidates = imageCandidatesFromClipboard(event.clipboardData);
      if (candidates.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        void this._enqueueAttachments(candidates);
        return;
      }
    }
    if (this._mode !== 'pty' || !this._terminal) return;
    if (!this._termContainer?.contains(event.target as Node | null)) return;
    const raw = event.clipboardData?.getData('text/plain');
    if (!raw) return;
    const sanitized = sanitizeClipboardPasteText(raw);
    if (sanitized === raw) return;
    event.preventDefault();
    event.stopPropagation();
    if (sanitized) this._terminal.paste(sanitized);
  }

  /**
   * Cmd+V path: the keydown handler consumes the event, so read the clipboard directly.
   * Re-checks `isStillCurrent()` after each async clipboard read so switching workers or slots
   * while clipboard access is pending never pastes into the replacement terminal.
   */
  private async _handleCommandPaste(send: (data: string) => void, isStillCurrent: () => boolean) {
    const images = this._attachmentsSupported() ? await this._readClipboardImagesOrWarn() : [];
    if (!isStillCurrent()) return;
    if (images.length > 0) {
      await this._enqueueAttachments(images);
      return;
    }
    await deliverSanitizedCommandPaste({
      readText: () => navigator.clipboard.readText(),
      isStillCurrent,
      pasteToTerminal: this._terminal ? (text) => this._terminal?.paste(text) : undefined,
      sendRaw: send,
    });
  }

  /**
   * Image reads need the `clipboard-read` permission, which text reads do not. A denied or
   * unsupported read is an expected, recoverable state: report it and let the text path run,
   * rather than turning Cmd+V into a no-op.
   */
  private async _readClipboardImagesOrWarn(): Promise<ImageCandidate[]> {
    try {
      return await readClipboardImages();
    } catch (err) {
      this._warn('clipboard image read (falling back to text paste)', err);
      return [];
    }
  }

  private _handleDragOver(event: DragEvent) {
    if (!this._attachmentsSupported() || !dropCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }

  private _handleDragEnter(event: DragEvent) {
    if (!this._attachmentsSupported() || !dropCarriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    this._dragDepth++;
    this._dragActive = true;
  }

  private _handleDragLeave() {
    this._dragDepth = Math.max(0, this._dragDepth - 1);
    if (this._dragDepth === 0) this._dragActive = false;
  }

  private _handleDrop(event: DragEvent) {
    this._dragDepth = 0;
    this._dragActive = false;
    if (!this._attachmentsSupported() || !dropCarriesFiles(event.dataTransfer)) return;
    // Any file payload must be consumed here. Returning early on an unsupported type lets the
    // browser's default handler open the file and navigate away from Command Center — after we
    // already showed a drop target inviting the drop.
    event.preventDefault();
    const candidates = imageCandidatesFromDrop(event.dataTransfer);
    if (candidates.length === 0) {
      this._initAttachmentQueue();
      this._attachmentQueue!.rejectUnsupported(unsupportedDropFilenames(event.dataTransfer));
      return;
    }
    void this._enqueueAttachments(candidates);
  }

  private readonly _onWheelCapture = (event: WheelEvent) => {
    this._wheelScrollController?.handleWheel(event);
  };

  private _terminalLineHeightPx(): number {
    const row = this._termContainer?.querySelector('.xterm-rows > div');
    if (row) {
      const height = row.getBoundingClientRect().height;
      if (height > 0) return height;
    }
    const viewport = this._termContainer?.querySelector('.xterm-viewport');
    if (viewport && this._terminal && this._terminal.rows > 0) {
      return Math.max(1, viewport.clientHeight / this._terminal.rows);
    }
    return 16;
  }

  private _boundScrollTarget() {
    return resolveBoundScrollTarget({
      activeIdentity: this._activeSubscribeIdentity,
      activePostmortem: this._activeSubscribePostmortem,
      currentIdentity: {
        slotId: this.slotId,
        runId: this.runId,
        role: this.role,
        contextId: this.contextId,
        workerRefJson: this.workerRefJson,
      },
      currentPostmortem: this._postmortem || this.bareSession,
    });
  }

  private _initTerminal() {
    const runtime = createTerminalRuntime(
      this._termContainer,
      () => {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => this._sendResize(), 300);
      },
      () => this._paneDirectedInput,
    );
    this._terminal = runtime.terminal;
    this._fitAddon = runtime.fitAddon;
    this._resizeObserver = runtime.resizeObserver;
    this._wheelScrollController?.dispose();
    this._wheelScrollController = createTerminalWheelScrollController({
      isPaneDirectedInput: () => this._paneDirectedInput,
      getTerminal: () => this._terminal,
      getLineHeight: () => this._terminalLineHeightPx(),
      canSend: () =>
        this._ptyInputBound &&
        this._paneDirectedInput &&
        gateway.connectionState === 'connected' &&
        this._boundScrollTarget() !== null,
      send: async ({ direction, lines }) => {
        if (
          !this._ptyInputBound ||
          !this._paneDirectedInput ||
          gateway.connectionState !== 'connected'
        )
          return;
        const bound = this._boundScrollTarget();
        if (!bound) return;
        await gateway.request(bound.method, { ...bound.params, direction, lines });
      },
      onError: (err) => this._warn('terminal scroll', err),
    });
    if (!this._wheelCaptureBound && this._termContainer) {
      this._termContainer.addEventListener('wheel', this._onWheelCapture, {
        passive: false,
        capture: true,
      });
      this._wheelCaptureBound = true;
    }
  }

  private _setPaneDirectedInput(paneDirected: boolean) {
    this._paneDirectedInput = paneDirected;
    if (paneDirected) this._terminal?.write(DISABLE_CLIENT_TRACKING_MODES_SEQ);
  }

  private _syncRunSummary() {
    const summary = readTerminalRunSummary({
      slotId: this.slotId,
      runId: this.runId,
      worker: this._workerRef(),
      currentTaskId: this._taskId,
    });
    if (!summary) return;
    if (summary.slot) {
      this._taskId = summary.slot.taskId;
      this._lifecycle = summary.slot.lifecycle;
      this._agent = summary.slot.agent;
      this._runner = summary.slot.runner;
      this._model = summary.slot.model;
    }
    this._summary = summary.summary;
  }

  private async _subscribe() {
    if (!this._hasTarget() || gateway.connectionState !== 'connected') return;
    const workerRefJson = this.workerRefJson;
    const worker = parseWorkerRef(workerRefJson);
    this._workerAttachDeferred = Boolean(worker && this.canAttachWorker?.(worker) === false);
    if (this._workerAttachDeferred) return;
    this._retryWaitingForInventory = false;

    // Bump seq first so any in-flight request from a prior call short-circuits
    // when its response lands. Duplicate work is absorbed by the gateway's
    // pty-detach linger window — we don't need a UI-side guard, which has
    // historically wedged the terminal on "Connecting…" when a request hung.
    this._teardownStreams(false);
    const subscribeSeq = ++this._subscribeSeq;
    // A watched alias can replace the worker before the debounced teardown bumps the sequence.
    const isCurrent = () =>
      subscribeSeq === this._subscribeSeq && workerRefJson === this.workerRefJson;

    this._syncRunSummary();
    this._dataCount = 0;
    this._ptyReady = false;
    this._attachPhase = 'connecting';
    // Reset the OK timestamp on every (re)subscribe — including reconnect-without-prop-change
    // — so the fast-fail-on-exit window measures THIS attach, not a stale prior one.
    this._subscribeOkAt = 0;
    this._log('subscribe', `cols=${this._terminal?.cols} rows=${this._terminal?.rows}`);

    if (!worker) {
      // Slot terminals can fall back to polling. Worker subscriptions always use a PTY.
      this._unsubMode = gateway.subscribe<TerminalModePayload>(Events.TERMINAL_MODE, (p) => {
        if (!isCurrent()) return;
        if (!this._matchesTarget(p)) return;
        this._setPaneDirectedInput(p.inputDelivery === 'pane' || p.mode === 'poll');
        if (p.mode === this._mode && this._ptyInputBound) return;
        this._log('mode-event', `mode=${p.mode}`);
        this._mode = p.mode as TerminalMode;
        if (this._mode === 'pty') {
          this._setupPtyMode();
          this._startTmuxPoll();
          void this._commitInitialPtySize(subscribeSeq);
        } else if (this._mode === 'poll') {
          this._attachPhase = 'live';
        }
      });
    }

    // Undefined while waiting for subscribe; null after an older gateway accepts it.
    let workerSubscriptionSeq: number | null | undefined;
    const pendingWorkerExits = new Set<number>();
    if (worker) {
      this._unsubExit = gateway.subscribe<TerminalExitedPayload>(Events.TERMINAL_EXITED, (p) => {
        if (!isCurrent()) return;
        if (p.workerSubscriptionSeq === undefined) {
          if (workerSubscriptionSeq !== null) return;
          // Older gateways broadcast the worker key as slotId and contextId.
          const matches = p.worker
            ? p.worker.session === worker.session && this._matchesTarget(p)
            : /^%\d+$/.test(worker.target) &&
              p.slotId === worker.nodeId &&
              p.contextId === worker.target &&
              p.role === undefined &&
              p.runId === undefined;
          if (matches) this._workerTerminalClosed();
          return;
        }
        if (p.worker?.session !== worker.session || !this._matchesTarget(p)) return;
        if (workerSubscriptionSeq === undefined) {
          // The PTY can exit while its subscribe reply is still in flight.
          pendingWorkerExits.add(p.workerSubscriptionSeq);
        } else if (p.workerSubscriptionSeq === workerSubscriptionSeq) {
          this._workerTerminalClosed();
        }
      });
    }

    try {
      // gateway-client owns the request timeout (15s default). Wrapping a
      // shorter UI-side race here would discard a slow-but-successful subscribe
      // without cancelling it, leaving the gateway with an orphan pty handler
      // and the UI stuck on the failure banner.
      const subscribeIdentity = {
        slotId: this.slotId,
        runId: this.runId,
        role: this.role,
        contextId: this.contextId,
        workerRefJson,
      };
      const subscribePostmortem = this._postmortem || this.bareSession;
      const params = {
        ...terminalTargetParams(
          terminalTargetStateFromIdentity(subscribeIdentity, {
            postmortem: subscribePostmortem,
            worker,
          }),
        ),
        cols: this._terminal?.cols,
        rows: this._terminal?.rows,
      };
      let result: TerminalWorkerSubscribeResult | undefined;
      if (worker) {
        result = await gateway.request<TerminalWorkerSubscribeResult>(
          Methods.TERMINAL_WORKER_SUBSCRIBE,
          { ...params, worker },
        );
      } else {
        await gateway.request(Methods.TERMINAL_SUBSCRIBE, { ...params, interactive: true });
      }
      this._log('subscribed OK');
      if (!isCurrent()) return;
      if (result) {
        if (!result.subscribed) {
          this._workerTerminalClosed();
          return;
        }
        workerSubscriptionSeq = result.workerSubscriptionSeq ?? null;
        if (workerSubscriptionSeq !== null && pendingWorkerExits.has(workerSubscriptionSeq)) {
          this._workerTerminalClosed();
          return;
        }
        pendingWorkerExits.clear();
        this._setPaneDirectedInput(result.inputDelivery === 'pane');
        this._mode = 'pty';
        this._setupPtyMode();
        this._startTmuxPoll();
      }
      this._activeSubscribeIdentity = subscribeIdentity;
      this._activeSubscribePostmortem = subscribePostmortem;
      this._lastSubscribeError = '';
      this._retiredTarget = false;
      this._subscribeOkAt = Date.now();
      this._reconnecting = false;
      this._recoveryMessage = '';
      if (this._mode === 'poll') {
        this._attachPhase = 'live';
      } else if (this._ptyReady) {
        this._attachPhase = 'live';
      } else if (this._mode === 'pty') {
        this._attachPhase = 'sizing';
        void this._commitInitialPtySize(subscribeSeq);
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (worker) this._teardownStreams(false);
      this._lastSubscribeError = err instanceof Error ? err.message : String(err);
      this._retiredTarget = isRetiredTerminalTargetError(err);
      this._log('subscribe FAILED', String(err));
      this._attachPhase = 'idle';
      this._terminal?.writeln(`\x1b[31m[Failed to subscribe to ${this._targetLabel()}]\x1b[0m`);
      this._reconnecting = !this._retiredTarget && gateway.connectionState === 'connected';
      this._exited = this._retiredTarget;
      this._recoveryMessage = this._retiredTarget
        ? this._lastSubscribeError
        : gateway.connectionState === 'connected'
          ? isRetryableTerminalSubscribeError(err)
            ? this._lastSubscribeError
            : 'Terminal connection failed. Retry to reconnect.'
          : 'Waiting for gateway';
      // Bubble only non-retryable failures so the slot-view tab strip does not
      // permanently disable role windows that are still starting or had a slow attach.
      if (
        !worker &&
        !this._retiredTarget &&
        gateway.connectionState === 'connected' &&
        !isRetryableTerminalSubscribeError(err)
      ) {
        this.dispatchEvent(
          new CustomEvent('terminal-subscribe-failed', {
            detail: { slotId: this.slotId, contextId: this.contextId, role: this.role },
            bubbles: true,
            composed: true,
          }),
        );
      }
      return;
    }

    this._unsubData = gateway.subscribe(Events.TERMINAL_DATA, (payload: unknown) => {
      if (!isCurrent()) return;
      const data = payload as TerminalData;
      if (this._matchesTarget(data)) {
        // In PTY mode, drop data until first resize settles (prevents garbled initial render)
        if (this._mode === 'pty' && !this._ptyReady) return;
        this._dataCount++;
        if (this._dataCount <= 3) {
          const preview = data.data.substring(0, 80).replace(/\x1b/g, 'ESC');
          this._log('data', `#${this._dataCount} len=${data.data.length} "${preview}"`);
        }
        const sanitized = this._outputFilter.filter(this._interceptOsc52(data.data));
        if (sanitized) this._terminal?.write(sanitized);
      }
    });

    // Slot facts come from the shared fleet observation, never from event payloads.
    if (!worker)
      this._unsubSlot = subscribe(() => {
        if (subscribeSeq === this._subscribeSeq) this._syncRunSummary();
      });

    this._unsubExit ??= gateway.subscribe<TerminalExitedPayload>(Events.TERMINAL_EXITED, (p) => {
      if (!isCurrent()) return;
      if (!this._matchesTarget(p)) return;
      this._log('exited', `code=${p.exitCode}`);
      // Early non-zero exit while bound to a role pane = role window is gone (e.g. tmux
      // select-window failed). Drop the role binding and re-attach to the bare session.
      const exitDecision = terminalRoleExitDecision({
        exitCode: p.exitCode,
        subscribeOkAt: this._subscribeOkAt,
        nowMs: Date.now(),
        fastFailMs: ROLE_PANE_FAST_FAIL_MS,
        role: this.role,
        contextId: this.contextId,
        postmortem: this._postmortem,
      });
      // Observe the empirical bound: log every non-zero role-bound exit with elapsedMs so we
      // can decide whether ROLE_PANE_FAST_FAIL_MS needs to widen. fastFail=false rows here
      // are the "missed" cases — if their elapsedMs cluster just above 3000 we should raise.
      if (exitDecision.shouldLogRoleExit) {
        this._log(
          'role-exit-elapsed',
          `code=${p.exitCode} role=${this.role} elapsedMs=${exitDecision.elapsedSinceOk} fastFail=${exitDecision.fastFail}`,
        );
      }
      if (exitDecision.shouldEnterPostmortem) {
        void this._enterPostmortem(
          `exit code=${p.exitCode} elapsedMs=${exitDecision.elapsedSinceOk}`,
        );
        return;
      }
      this._exited = true;
      // The "Session ended" banner only makes sense for live role attachments. In postmortem
      // we already wrote "[Role pane closed — attaching to bare session for postmortem]"; a
      // second banner just confuses operators reading a still-functional bare session view.
      if (!this._postmortem) {
        this._terminal?.writeln('');
        this._terminal?.writeln('\x1b[33m[Session ended]\x1b[0m');
      }
    });

    // In poll mode, get initial snapshot (PTY gives full screen immediately)
    setTimeout(async () => {
      if (!isCurrent()) return;
      if (this._mode === 'poll') {
        try {
          const snap = await gateway.request<{
            lines: string[];
            timestamp: number;
          }>(worker ? Methods.TERMINAL_WORKER_SNAPSHOT : Methods.TERMINAL_SNAPSHOT, {
            ...this._targetParams(),
            lines: 200,
          });
          if (snap.lines.length) {
            this._terminal?.write(snap.lines.join('\n'));
          }
        } catch (err) {
          this._warn('initial snapshot', err);
        }
      }
    }, 100);
  }

  private _workerTerminalClosed() {
    // The gateway has already removed this subscription. An unsubscribe by
    // pane could reach a replacement that was adopted in the meantime.
    this._teardownStreams(false);
    this._terminal?.attachCustomKeyEventHandler(() => true);
    this._ptyReady = false;
    this._retiredTarget = false;
    this._exited = false;
    this._attachPhase = 'idle';
    this._reconnecting = this._connected;
    this._lastSubscribeError = 'Worker terminal connection closed. Retry to reconnect.';
    this._recoveryMessage = this._lastSubscribeError;
  }

  private _setupPtyMode() {
    if (!this._terminal) return;
    if (this._ptyInputBound) {
      this._log('setupPtyMode skipped', 'input already bound');
      return;
    }
    this._log('setupPtyMode');

    // Disable convertEol in PTY mode — the PTY handles line endings
    this._terminal.options.convertEol = false;

    const subscribeSeq = this._subscribeSeq;
    const workerRefJson = this.workerRefJson;
    const slotId = this.slotId;
    const runId = this.runId;
    const role = this.role;
    const contextId = this.contextId;
    const isStillCurrent = () =>
      this._ptyInputBound &&
      this._subscribeSeq === subscribeSeq &&
      this.workerRefJson === workerRefJson &&
      this.slotId === slotId &&
      this.runId === runId &&
      this.role === role &&
      this.contextId === contextId;
    const send = (data: string) => {
      const worker = this._workerRef();
      // A custom key handler or async paste can outlive the worker subscription.
      if (
        (worker || workerRefJson) &&
        (!this._ptyInputBound ||
          this._subscribeSeq !== subscribeSeq ||
          this.workerRefJson !== workerRefJson)
      )
        return;
      const filtered = filterOutgoingTerminalInput(data, this._paneDirectedInput);
      if (!filtered) return;
      gateway
        .request(worker ? Methods.TERMINAL_WORKER_INPUT : Methods.TERMINAL_INPUT, {
          ...this._targetParams(),
          data: filtered,
        })
        .catch((err) => this._warn('terminal input', err));
    };

    // Intercept key combos that the browser would swallow before xterm.js sees them.
    // Return false = we handled it (prevent browser + xterm default).
    // Return true  = let xterm.js handle it normally.
    this._terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type !== 'keydown') return true;

      // Ctrl+B — tmux prefix. Browsers may intercept this (bold shortcut, bookmarks, etc.)
      // Force it through to the PTY.
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'b') {
        send('\x02');
        e.preventDefault();
        return false;
      }

      // macOS Cmd+key shortcuts → terminal sequences or clipboard ops
      if (e.metaKey) {
        switch (e.key) {
          case 'c': {
            // Cmd+C: copy selection to clipboard if text is selected, else send Ctrl+C
            const sel = this._terminal?.getSelection();
            if (sel) {
              navigator.clipboard.writeText(sel).catch((err) => this._warn('clipboard copy', err));
              e.preventDefault();
              return false;
            }
            // No selection — send Ctrl+C (SIGINT) to the PTY
            send('\x03');
            e.preventDefault();
            return false;
          }
          case 'v': {
            // Cmd+V: images become attachments, everything else keeps the existing
            // read-clipboard-text-and-send-to-PTY behavior.
            this._handleCommandPaste(send, isStillCurrent).catch((err) =>
              this._warn('clipboard paste', err),
            );
            e.preventDefault();
            return false;
          }
          case 'Backspace':
            send('\x15');
            break; // Cmd+Delete → Ctrl+U (kill line)
          case 'ArrowLeft':
            send('\x01');
            break; // Cmd+Left   → Ctrl+A (beginning of line)
          case 'ArrowRight':
            send('\x05');
            break; // Cmd+Right  → Ctrl+E (end of line)
          case 'k':
            send('\x0b');
            break; // Cmd+K      → Ctrl+K (kill to end)
          default:
            return true; // let browser handle other Cmd combos
        }
        e.preventDefault();
        return false;
      }

      return true;
    });

    // Register xterm.js onData — captures all keystrokes, escape sequences, etc.
    this._xtermDataDisposable = this._terminal.onData(send);
    this._ptyInputBound = true;

    // Focus terminal for keyboard capture
    this._terminal.focus();
  }

  private async _commitInitialPtySize(subscribeSeq: number): Promise<void> {
    if (subscribeSeq !== this._subscribeSeq) return;
    if (!this._terminal || this._mode !== 'pty' || this._ptyReady) return;
    if (this._ptySizeCommitSeq === subscribeSeq && this._ptySizeCommitPromise) {
      return this._ptySizeCommitPromise;
    }
    this._ptySizeCommitSeq = subscribeSeq;
    this._ptySizeCommitPromise = this._runCommitInitialPtySize(subscribeSeq);
    try {
      await this._ptySizeCommitPromise;
    } finally {
      if (this._ptySizeCommitSeq === subscribeSeq) {
        this._ptySizeCommitPromise = undefined;
      }
    }
  }

  private async _runCommitInitialPtySize(subscribeSeq: number): Promise<void> {
    if (subscribeSeq !== this._subscribeSeq) return;
    if (!this._terminal || this._mode !== 'pty' || this._ptyReady) return;

    this._attachPhase = 'sizing';
    this._fitAddon?.fit();
    const cols = this._terminal.cols;
    const rows = this._terminal.rows;
    if (cols <= 0 || rows <= 0) {
      this._log('commit-pty-size-deferred', 'waiting for layout');
      return;
    }

    this._log('commit-pty-size', `cols=${cols} rows=${rows}`);
    try {
      await gateway.request(
        this._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE,
        {
          ...this._targetParams(),
          cols,
          rows,
        },
      );
    } catch (err) {
      this._warn('terminal resize', err);
    }
    if (subscribeSeq !== this._subscribeSeq) return;

    // Accept PTY bytes after the single authoritative size commit. Repeated
    // shrink/restore nudges leave stale tmux status rows in xterm.
    this._ptyReady = true;
    await this._seedPtyViewportIfEmpty(subscribeSeq);
    if (subscribeSeq !== this._subscribeSeq) return;

    this._terminal.scrollToBottom();
    this._attachPhase = 'live';
    this._reconnecting = false;
    this._recoveryMessage = '';
  }

  /** When SIGWINCH redraw is dropped during sizing, seed from tmux capture-pane once. */
  private async _seedPtyViewportIfEmpty(subscribeSeq: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (subscribeSeq !== this._subscribeSeq || !this._terminal || this._mode !== 'pty') return;
    const rows = this._terminal.rows;
    const hasVisible = Array.from({ length: rows }, (_, i) =>
      this._terminal!.buffer.active.getLine(i)?.translateToString(true),
    ).some((line) => line?.trim());
    if (hasVisible) return;

    const worker = this._workerRef();
    try {
      const snap = await gateway.request<{ lines: string[] }>(
        worker ? Methods.TERMINAL_WORKER_SNAPSHOT : Methods.TERMINAL_SNAPSHOT,
        { ...this._targetParams(), lines: rows },
      );
      if (subscribeSeq !== this._subscribeSeq || !snap.lines.length) return;
      // convertEol is false in PTY mode — bare \n only advances row, not column.
      this._terminal.write(`${snap.lines.slice(0, rows).join('\r\n')}\r\n`);
      this._terminal.scrollToBottom();
      this._log('seed-snapshot', `lines=${snap.lines.length}`);
    } catch (err) {
      this._warn('pty viewport seed', err);
    }
  }

  private _sendResize() {
    if (this._mode !== 'pty' || !this._terminal || !this._ptyInputBound) return;
    if (!this._ptyReady) {
      void this._commitInitialPtySize(this._subscribeSeq);
      return;
    }
    this._log('resize', `cols=${this._terminal.cols} rows=${this._terminal.rows}`);
    gateway
      .request(this._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE, {
        ...this._targetParams(),
        cols: this._terminal.cols,
        rows: this._terminal.rows,
      })
      .catch((err) => this._warn('terminal resize', err));
  }

  // Tear down stream subscriptions only — keeps terminal + resize observer alive
  private _teardownStreams(
    remoteUnsubscribe = true,
    priorTarget?: ReturnType<typeof terminalPriorTargetIdentity>,
    priorPostmortem = false,
  ) {
    this._log('teardownStreams');
    this._subscribeSeq++;
    this._ptySizeCommitSeq = 0;
    this._ptySizeCommitPromise = undefined;
    this._stopTmuxPoll();
    if (remoteUnsubscribe && gateway.connectionState === 'connected') {
      const unsubscribeState = priorTarget
        ? terminalTargetStateFromIdentity(priorTarget, {
            postmortem: priorPostmortem,
            worker: parseWorkerRef(priorTarget.workerRefJson),
          })
        : this._targetState();
      if (terminalHasTarget(unsubscribeState)) {
        const worker = unsubscribeState.worker;
        gateway
          .request(
            worker ? Methods.TERMINAL_WORKER_UNSUBSCRIBE : Methods.TERMINAL_UNSUBSCRIBE,
            terminalTargetParams(unsubscribeState),
          )
          .catch((err) => this._warn('terminal unsubscribe', err));
      }
    }
    this._xtermDataDisposable?.dispose();
    this._xtermDataDisposable = undefined;
    this._ptyInputBound = false;
    this._paneDirectedInput = false;
    this._outputFilter.reset();
    this._wheelScrollController?.reset();
    this._unsubData?.();
    this._unsubSlot?.();
    this._unsubMode?.();
    this._unsubExit?.();
    clearTimeout(this._resizeTimer);
    this._unsubData = undefined;
    this._unsubSlot = undefined;
    this._unsubMode = undefined;
    this._unsubExit = undefined;
    this._activeSubscribeIdentity = null;
    this._activeSubscribePostmortem = false;
  }

  // Full cleanup — element is being removed from DOM
  private _dispose() {
    this._workerAttachDeferred = false;
    clearTimeout(this._targetChangeTimer);
    this._targetChangeTimer = undefined;
    this._teardownStreams();
    this._unsubConn?.();
    this._unsubConn = undefined;
    this._xtermSelectionDisposable?.dispose();
    this._hasSelection = false;
    clearTimeout(this._selectionCopyTimer);
    clearTimeout(this._copyToastTimer);
    this._attachmentQueue?.clear();
    if (this._wheelCaptureBound && this._termContainer) {
      this._termContainer.removeEventListener('wheel', this._onWheelCapture, true);
      this._wheelCaptureBound = false;
    }
    this._wheelScrollController?.dispose();
    this._wheelScrollController = undefined;
    this._resizeObserver?.disconnect();
    this._terminal?.dispose();
    this._terminal = undefined;
    this._fitAddon = undefined;
    this._mode = 'none';
    this._ptyReady = false;
  }

  private _handleSend() {
    if (this._workerRef() || !this._inputText.trim() || !this._hasTarget()) return;
    const message =
      this._pendingOperatorMessage?.text === this._inputText
        ? this._pendingOperatorMessage
        : operatorMessageInput(this._inputText);
    this._pendingOperatorMessage = message;
    gateway
      .request(Methods.TERMINAL_SEND, { ...this._targetParams(), ...message })
      .then(() => {
        if (this._pendingOperatorMessage === message) this._pendingOperatorMessage = null;
      })
      .catch((err) => this._warn('reinit', err));
    this._inputText = '';
  }

  private _sendQuickAsk(prompt: string) {
    const singleLine = formatTerminalQuickAskPrompt(prompt);
    if (
      !singleLine ||
      !this._hasTarget() ||
      this._retiredTarget ||
      this._exited ||
      !this._connected
    ) {
      return;
    }
    if (!this._workerRef() && this._mode !== 'none') {
      const message = operatorMessageInput(singleLine);
      gateway
        .request(Methods.TERMINAL_SEND, { ...this._targetParams(), ...message })
        .catch((err) => this._warn('quick ask send', err));
      return;
    }
    if (this._mode === 'pty' && this._ptyReady) {
      this._sendRawKeys(`${singleLine}\r`);
    }
  }

  private _handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      this._handleSend();
    }
  }

  private _emitTerminalEvent(type: 'terminal-expand' | 'terminal-close') {
    this.dispatchEvent(
      new CustomEvent(type, {
        detail: this._targetParams(),
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _handleHeaderClick() {
    this._emitTerminalEvent('terminal-expand');
  }

  private _handleCloseClick(event: Event) {
    event.stopPropagation();
    this._emitTerminalEvent('terminal-close');
  }

  private async _handleReconnect() {
    if (!this._hasTarget() || this._attachPhase === 'connecting' || this._attachPhase === 'sizing')
      return;
    const worker = this._workerRef();
    if (worker && this.canAttachWorker?.(worker) === false) {
      this._retryWaitingForInventory = true;
      return;
    }
    if (this._retiredTarget) {
      await this._enterPostmortem('operator opened current slot terminal');
      return;
    }
    this._reconnecting = true;
    this._attachPhase = 'connecting';
    this._recoveryMessage = 'Reinitializing terminal…';
    this._exited = false;
    this._lastSubscribeError = '';
    this._log('reconnect');

    // Immediate visual feedback
    this._terminal?.clear();
    this._terminal?.writeln('\x1b[2m[Reconnecting...]\x1b[0m');

    if (!this._workerRef()) {
      try {
        // Reinit the tmux session (creates it if it was killed)
        await gateway.request(Methods.TERMINAL_REINIT, this._targetParams());
      } catch (err) {
        this._log('reinit FAILED', String(err));
        this._terminal?.writeln(`\x1b[31m[Reinit failed: ${err}]\x1b[0m`);
        this._attachPhase = 'idle';
        this._lastSubscribeError = err instanceof Error ? err.message : String(err);
        this._retiredTarget = isRetiredTerminalTargetError(err);
        this._recoveryMessage = this._lastSubscribeError;
        this._reconnecting = false;
        this._exited = true;
        return;
      }
    }

    // Tear down old streams (keep resize observer alive) and re-subscribe
    this._teardownStreams();
    this._terminal?.clear();
    this._mode = 'none';
    await this._subscribe();
  }

  // Explicit slot-terminal actions and an immediately closed role attachment share the same
  // bare-session routing. A pending worker's retry must keep its original context binding.
  private async _enterPostmortem(_reason: string): Promise<void> {
    this._postmortem = true;
    this._retiredTarget = false;
    this._exited = false;
    this._reconnecting = gateway.connectionState !== 'connected';
    this._recoveryMessage = this._reconnecting
      ? 'Waiting for gateway'
      : 'Opening current slot terminal';
    this._terminal?.writeln(
      '\x1b[2m[Role pane closed — attaching to bare session for postmortem]\x1b[0m',
    );
    this._teardownStreams();
    this._mode = 'none';
    await this._subscribe();
  }

  private _handleGatewayConnection(state: import('../../gateway-client.js').ConnectionState) {
    this._connected = state === 'connected';
    if (!this._hasTarget() || !this._terminal) return;

    if (state === 'disconnected') {
      this._log('gateway disconnected');
      this._reconnecting = true;
      this._attachPhase = 'idle';
      this._recoveryMessage = 'Waiting for gateway';
      this._mode = 'none';
      this._exited = false;
      this._teardownStreams(false);
      return;
    }

    if (state === 'connecting') {
      this._reconnecting = true;
      this._recoveryMessage = 'Connecting to gateway…';
      return;
    }

    if (this._reconnecting || !this._unsubData) {
      this._log('gateway connected → passive resubscribe');
      this._reconnecting = true;
      this._attachPhase = 'connecting';
      this._recoveryMessage = 'Recovering terminal…';
      this._terminal.clear();
      this._terminal.writeln('\x1b[2m[Recovering terminal from gateway…]\x1b[0m');
      this._mode = 'none';
      void this._subscribe();
    }
  }

  // --- Tmux control ---

  private async _tmuxAction(method: TmuxActionMethod, params: Record<string, unknown> = {}) {
    try {
      const target =
        method === Methods.TMUX_SELECT_WINDOW
          ? slotTmuxWindowTarget(this.slotId)
          : this._targetParams();
      await gateway.request(method, { ...target, ...params });
      // Refresh tmux state after action
      this._refreshTmuxList({ force: true });
    } catch (err) {
      this._log('tmux-action-failed', `method=${method} err=${err}`);
    }
  }

  private async _refreshTmuxList(opts: { force?: boolean } = {}) {
    if (!this.slotId || (this._mode !== 'pty' && !this.nativeWorker)) return;
    if (!opts.force && document.hidden) return;
    if (this._tmuxListInFlight) return;
    if (!opts.force && Date.now() < this._tmuxListBackoffUntil) return;
    this._tmuxListInFlight = true;
    try {
      const result = await listSlotTmuxWindows(this.slotId, (method, params) =>
        gateway.request<TmuxListResult>(method, params),
      );
      this._tmuxWindows = result.windows;
      this._tmuxListBackoffUntil = 0;
    } catch (err) {
      this._tmuxListBackoffUntil = Date.now() + TMUX_LIST_ERROR_BACKOFF_MS;
      this._warn('tmux list refresh', err);
    } finally {
      this._tmuxListInFlight = false;
    }
  }

  private _startTmuxPoll() {
    if (!this.slotId && this.runId && !this._workerRef()) return;
    if (this._workerRef()) return;
    this._stopTmuxPoll();
    this._refreshTmuxList({ force: true });
    this._tmuxPollTimer = setInterval(() => this._refreshTmuxList(), TMUX_LIST_POLL_MS);
  }

  private _stopTmuxPoll() {
    if (this._tmuxPollTimer) {
      clearInterval(this._tmuxPollTimer);
      this._tmuxPollTimer = undefined;
    }
  }

  // Send raw data via PTY (for special key sequences)
  private _sendRawKeys(data: string) {
    if (this._mode !== 'pty') return;
    gateway
      .request(this._workerRef() ? Methods.TERMINAL_WORKER_INPUT : Methods.TERMINAL_INPUT, {
        ...this._targetParams(),
        data,
      })
      .catch((err) => this._warn('raw terminal input', err));
    // Re-focus terminal after button click
    this._terminal?.focus();
  }

  // Intercept OSC 52 clipboard sequences from remote tmux and copy to browser clipboard
  // Format: \x1b]52;<selections>;<base64>\x07  or  \x1b]52;<selections>;<base64>\x1b\\
  private _interceptOsc52(data: string): string {
    const result = extractOsc52Clipboard(data, atob);
    for (const text of result.clipboardTexts) {
      this._copyToClipboard(text);
      this._log('osc52', `${text.length} chars`);
    }
    for (const err of result.decodeErrors) {
      this._warn('osc52 clipboard decode', err);
    }
    return result.data;
  }

  private _copyToClipboard(text: string) {
    const showToast = () => {
      this._copyToast = true;
      clearTimeout(this._copyToastTimer);
      this._copyToastTimer = setTimeout(() => {
        this._copyToast = false;
      }, 1500);
    };
    // navigator.clipboard requires document focus — use textarea fallback if it fails
    navigator.clipboard.writeText(text).then(
      () => {
        this._log('auto-copy', `${text.length} chars`);
        showToast();
      },
      () => {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        this._log('auto-copy-fallback', `${text.length} chars`);
        showToast();
      },
    );
  }

  private _toggleSelectMode() {
    this._selectMode = !this._selectMode;
    if (!this._terminal) return;

    if (this._selectMode) {
      // Disable mouse reporting — xterm.js stops capturing mouse, native selection works
      this._terminal.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l');
      // Auto-copy when selection changes (debounced — copies after user stops selecting)
      this._xtermSelectionDisposable = this._terminal.onSelectionChange(() => {
        this._hasSelection = this._terminal?.hasSelection() ?? false;
        clearTimeout(this._selectionCopyTimer);
        this._selectionCopyTimer = setTimeout(() => {
          const sel = this._terminal?.getSelection();
          if (sel) this._copyToClipboard(sel);
        }, 300);
      });
    } else {
      this._xtermSelectionDisposable?.dispose();
      this._xtermSelectionDisposable = undefined;
      this._hasSelection = false;
      clearTimeout(this._selectionCopyTimer);
      // Re-enable: bounce the PTY size so tmux does a full redraw and re-sends mouse mode.
      // A same-size resize is a no-op, so shrink by 1 col then restore.
      const cols = this._terminal.cols;
      const rows = this._terminal.rows;
      gateway
        .request(this._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE, {
          ...this._targetParams(),
          cols: cols - 1,
          rows,
        })
        .then(() => {
          setTimeout(() => {
            gateway
              .request(
                this._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE,
                {
                  ...this._targetParams(),
                  cols,
                  rows,
                },
              )
              .catch((err) => this._warn('resize restore', err));
          }, 50);
        })
        .catch((err) => this._warn('resize shrink', err));
    }
    this._terminal.focus();
  }

  private _startRename() {
    const activeWin = this._tmuxWindows.find((w) => w.active);
    this._renameValue = activeWin?.name ?? '';
    this._renaming = true;
  }

  private async _submitRename() {
    if (!this._renameValue.trim()) {
      this._renaming = false;
      return;
    }
    try {
      await gateway.request(Methods.TMUX_RENAME_WINDOW, {
        ...this._targetParams(),
        name: this._renameValue,
      });
      this._renaming = false;
      this._refreshTmuxList({ force: true });
    } catch (err) {
      this._warn('rename window', err);
      this._renaming = false;
    }
    this._terminal?.focus();
  }

  private _selectNative(contextId: string | null) {
    this.dispatchEvent(
      new CustomEvent('native-context-selected', {
        detail: { contextId },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _renderTmuxToolbar() {
    if (!this.slotId && this.runId && !this._workerRef()) return null;
    return renderTmuxToolbar({
      isWorkerTarget: Boolean(this._workerRef()),
      mode: this._mode,
      selectMode: this._selectMode,
      windows: this._tmuxWindows,
      nativeWorkers: this.nativeWorkers,
      selectedNativeKey: this.nativeWorker ? nativeWorkerAttemptKey(this.nativeWorker) : '',
      selectNative: (contextId) => this._selectNative(contextId),
      hasSelection: this._hasSelection,
      addToChat: (tab) => {
        const context = terminalChatContext(this._terminal?.getSelection() ?? '');
        if (!context) return;
        queueNativeChatContext(tab.key, context);
        this._selectNative(tab.target.contextId);
      },
      renaming: this._renaming,
      renameValue: this._renameValue,
      setRenameValue: (value) => {
        this._renameValue = value;
      },
      startRename: () => this._startRename(),
      submitRename: () => this._submitRename(),
      cancelRename: () => {
        this._renaming = false;
        this._terminal?.focus();
      },
      toggleSelectMode: () => this._toggleSelectMode(),
      sendRawKeys: (data) => this._sendRawKeys(data),
      tmuxAction: (method, params) => this._tmuxAction(method, params),
    });
  }

  render() {
    const worker = this._workerRef();
    const workspaceRun =
      !worker && !this.slotId && this.runId
        ? getState().runs.find((run) => run.id === this.runId)
        : undefined;

    const showInputBar =
      !worker &&
      !this.nativeWorker &&
      !this._retiredTarget &&
      !this.compact &&
      this._mode !== 'pty';
    const isAgentPane =
      Boolean(worker) || Boolean(this.runId) || (Boolean(this._agent) && this._agent !== 'idle');
    const quickAsksInteractive =
      isAgentPane &&
      !this._retiredTarget &&
      !this._exited &&
      this._connected &&
      this._hasTarget() &&
      !this.nativeWorker &&
      ((this._mode === 'pty' && this._ptyReady) || (!worker && this._mode !== 'none'));
    const terminalQuickAsks = resolveQuickAsksForContext('terminal', this._quickAskConfig);

    const terminal = renderTerminalChrome({
      showInputBar,
      showQuickAsksBar: !this.nativeWorker && !this.compact && this._hasTarget() && isAgentPane,
      quickAsksOpen: this._quickAsksOpen,
      quickAsksInteractive,
      quickAsks: terminalQuickAsks,
      onToggleQuickAsks: () => {
        this._quickAsksOpen = !this._quickAsksOpen;
      },
      onSendQuickAsk: (prompt) => this._sendQuickAsk(prompt),
      onConfigureQuickAsks: () => {
        navigateHash('#config/settings?section=quick-asks');
      },
      retiredTarget: this._retiredTarget,
      retryAvailable:
        !this._retiredTarget &&
        this._connected &&
        this._attachPhase === 'idle' &&
        Boolean(this._lastSubscribeError),
      slotTerminal: this._postmortem,
      isWorkerTarget: Boolean(worker),
      lifecycle: this._lifecycle,
      mode: this._mode,
      attachPhase: this._attachPhase,
      agent: workspaceRun?.status ?? this._agent,
      runner: workspaceRun?.metrics.runner ?? this._runner,
      model: workspaceRun?.metrics.model ?? this._model,
      summary: this._postmortem
        ? 'Current slot terminal'
        : (workspaceRun?.summary ?? this._summary),
      slotId: this.slotId,
      runId: this._postmortem ? '' : this.runId,
      targetLabel: workspaceRun?.ticketOrPr || this._targetLabel(),
      hasTarget: this._hasTarget() || Boolean(this.nativeWorker),
      taskMarkdown: this._taskMarkdown,
      toolbar: this._renderTmuxToolbar(),
      nativeContent: this.nativeWorker
        ? keyed(
            nativeWorkerAttemptKey(this.nativeWorker),
            html`<native-session-view
              .worker=${this.nativeWorker}
              style="display:flex;flex:1;min-height:0;overflow:hidden"
            ></native-session-view>`,
          )
        : undefined,
      reconnecting: this._reconnecting,
      recoveryMessage: this._retryWaitingForInventory
        ? 'Wait for current worker inventory before retrying.'
        : this._recoveryMessage,
      copyToast: this._copyToast,
      exited: this._exited,
      inputText: this._inputText,
      setInputText: (value) => {
        this._inputText = value;
      },
      onHeaderClick: () => this._handleHeaderClick(),
      onCloseClick: (event) => this._handleCloseClick(event),
      onReconnect: () => this._handleReconnect(),
      onInputKeydown: (event) => this._handleKeydown(event),
      onSend: () => this._handleSend(),
      dropOverlay: renderTerminalDropOverlay(this._dragActive && this._attachmentsSupported()),
      attachmentTray: renderTerminalAttachmentTray({
        attachments: this._attachments,
        dragActive: this._dragActive,
        onRetry: (id) => {
          void this._attachmentQueue?.send(id);
        },
        onRemove: (id) => this._attachmentQueue?.remove(id),
      }),
      onDragEnter: (event) => this._handleDragEnter(event),
      onDragOver: (event) => this._handleDragOver(event),
      onDragLeave: () => this._handleDragLeave(),
      onDrop: (event) => this._handleDrop(event),
    });
    return html`${this._renderProgressStatus()}${terminal}`;
  }
}

async function readBlobBase64(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (const byte of buffer) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Clipboard images for the Cmd+V path, where no native paste event is delivered. */
async function readClipboardImages(): Promise<ImageCandidate[]> {
  if (!navigator.clipboard.read) return [];
  const candidates: ImageCandidate[] = [];
  for (const item of await navigator.clipboard.read()) {
    const mimeType = item.types.find((type) => type.startsWith('image/'));
    if (!mimeType) continue;
    const blob = await item.getType(mimeType);
    const filename = `pasted-image.${mimeType.split('/')[1]}`;
    candidates.push({
      file: new File([blob], filename, { type: mimeType }),
      filename,
      mimeType,
    });
  }
  return candidates;
}

declare global {
  interface HTMLElementTagNameMap {
    'terminal-view': TerminalView;
  }
}
