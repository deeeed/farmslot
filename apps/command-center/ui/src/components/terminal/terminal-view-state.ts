import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { LitElement } from 'lit';
import { property, query, state } from 'lit/decorators.js';

import type { AgentRole, TmuxWorkerRef } from '@farmslot/protocol';
import type { nativeWorkerTabs, NativeWorkerViewTarget } from '@farmslot/review-dispatch';

import type { TerminalInputCoalescer } from './terminal-view/input-coalescer.js';
import type { TerminalAttachment, TerminalAttachmentQueue } from './terminal-attachment-model.js';
import type { TerminalAttachPhase } from './terminal-view-attach-model.js';
import {
  parseWorkerRef,
  terminalHasTarget,
  terminalMatchesTarget,
  type TerminalTargetIdentity,
  terminalTargetLabel,
  terminalTargetParams,
  type TerminalTargetPayload,
  type TerminalTargetState,
} from './terminal-view-model.js';
import { createTerminalOutputFilter, type TerminalOutputFilter } from './terminal-view-queries.js';
import type {
  TerminalMode,
  TmuxWindowSummary,
  WorkerWindowTab,
} from './terminal-view-renderers.js';
import type { TerminalWheelScrollController } from './terminal-view-scroll.js';

let terminalInstanceSeq = 0;

export abstract class TerminalViewState extends LitElement {
  @property({ type: String }) slotId = '';
  @property({ type: String }) role: AgentRole | '' = '';
  @property({ type: String }) contextId = '';
  @property({ type: String }) runId = '';
  @property({ type: String }) workerRefJson = '';
  @property({ attribute: false }) workerWindows?: WorkerWindowTab[];
  @property({ type: Boolean }) compact = false;
  /** An unfocused tiled pane: keep the terminal, drop Quick Asks and tmux helper rows. */
  @property({ type: Boolean, reflect: true, attribute: 'quiet-chrome' }) quietChrome = false;
  @property({ attribute: false }) nativeWorkers: ReturnType<typeof nativeWorkerTabs> = [];
  @property({ attribute: false }) nativeWorker?: NativeWorkerViewTarget;
  @property({ type: Boolean }) bareSession = false;
  /** The view around it has the files: paths open there (`chat-open-file`), also from a chat. */
  @property({ attribute: false }) fileLinks = false;

  @state() _lifecycle = '';
  @state() _agent = '';
  @state() _runner = '';
  @state() _model = '';
  @state() _taskId = '';
  @state() _summary = '';
  @state() _inputText = '';
  @state() _connected = false;
  @state() _taskMarkdown = '';
  @state() _mode: TerminalMode = 'none';
  @state() _attachPhase: TerminalAttachPhase = 'idle';
  @state() _exited = false;
  @state() _reconnecting = false;
  @state() _recoveryMessage = '';
  // Drops role/contextId/runId from subscribe so a dead role pane falls back to bare-session postmortem view.
  @state() _postmortem = false;
  @state() _retiredTarget = false;
  _lastSubscribeError = '';
  _subscribeOkAt = 0;
  @state() _tmuxWindows: TmuxWindowSummary[] = [];
  @state() _renaming = false;
  @state() _renameValue = '';
  @state() _selectMode = false;
  /** Select mode has a non-empty selection to offer a native conversation (renders only on change). */
  @state() _hasSelection = false;
  @state() _copyToast = '';
  @state() _attachments: TerminalAttachment[] = [];
  @state() _dragActive = false;

  @query('.terminal-container') _termContainer!: HTMLDivElement;
  @query('.input-field') _inputField!: HTMLInputElement;

  _terminal?: Terminal;
  _fitAddon?: FitAddon;
  _unsubData?: () => void;
  _unsubSlot?: () => void;
  _unsubMode?: () => void;
  _unsubConn?: () => void;
  _unsubExit?: () => void;
  _resizeObserver?: ResizeObserver;
  _xtermDataDisposable?: { dispose(): void };
  _xtermSelectionDisposable?: { dispose(): void };
  _selectionCopyTimer?: ReturnType<typeof setTimeout>;
  _copyToastTimer?: ReturnType<typeof setTimeout>;
  _instanceId = ++terminalInstanceSeq;
  _dataCount = 0;
  _resizeTimer?: ReturnType<typeof setTimeout>;
  _targetChangeTimer?: ReturnType<typeof setTimeout>;
  _tmuxPollTimer?: ReturnType<typeof setInterval>;
  _tmuxListInFlight = false;
  _tmuxListBackoffUntil = 0;
  _ptyReady = false; // true once xterm has the size the PTY draws for
  _earlyOutput: string[] | null = [];
  _attachment?: { identity: TerminalTargetIdentity; cols?: number; rows?: number };
  _paneDirectedInput = false;
  _outputFilter: TerminalOutputFilter = createTerminalOutputFilter(() => this._paneDirectedInput);
  _wheelScrollController?: TerminalWheelScrollController;
  _wheelCaptureBound = false;
  _subscribeSeq = 0;
  _ptySizeCommitSeq = 0;
  _ptySizeCommitPromise?: Promise<void>;
  _ptyInputBound = false;
  _inputCoalescer?: TerminalInputCoalescer;
  _cachedWorkerRefJson = '';
  _cachedWorkerRef: TmuxWorkerRef | null = null;
  _activeSubscribeIdentity: TerminalTargetIdentity | null = null;
  _activeSubscribePostmortem = false;
  _attachmentQueue?: TerminalAttachmentQueue;
  // dragenter/dragleave fire per descendant; count them so the overlay does not flicker.
  _dragDepth = 0;
  _pasteCaptureBound = false;

  _workerRef(): TmuxWorkerRef | null {
    if (this.workerRefJson !== this._cachedWorkerRefJson) {
      this._cachedWorkerRefJson = this.workerRefJson;
      this._cachedWorkerRef = parseWorkerRef(this.workerRefJson);
    }
    return this._cachedWorkerRef;
  }

  _targetState(): TerminalTargetState {
    return {
      slotId: this.slotId,
      runId: this.runId,
      role: this.role,
      contextId: this.contextId,
      worker: this._workerRef(),
      postmortem: this._postmortem || this.bareSession,
    };
  }

  _hasTarget(): boolean {
    return !this.nativeWorker && terminalHasTarget(this._targetState());
  }

  _targetLabel(): string {
    return terminalTargetLabel(this._targetState());
  }

  _targetParams() {
    return terminalTargetParams(this._targetState());
  }

  _matchesTarget(p: TerminalTargetPayload): boolean {
    return terminalMatchesTarget(this._targetState(), p);
  }

  _log(action: string, detail?: string) {
    const parts = [`[terminal #${this._instanceId}] ${action}`];
    const worker = this._workerRef();
    if (worker) parts.push(`worker=${worker.nodeId}:${worker.target}`);
    else if (this.slotId) parts.push(`slot=${this.slotId}`);
    parts.push(`mode=${this._mode}`);
    if (detail) parts.push(detail);
    console.log(parts.join(' '));
  }

  _warn(action: string, err: unknown) {
    console.warn(
      `[terminal #${this._instanceId}] ${action} failed:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}
