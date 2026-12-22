import { customElement, property, state } from 'lit/decorators.js';

import type { QuickAskConfig, TaskProgressResult, TmuxWorkerRef } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';
import type { OperatorMessageInput } from '@farmslot/review-dispatch';

import '../shared/progress-read-status.js';
import '../progress-tracker/progress-tracker.js';
import '../chat/native-session-view.js';

import { gateway } from '../../gateway-client.js';
import { isShown } from '../../utils/keyboard-focus.js';
import {
  getQuickAskConfig,
  QUICK_ASKS_CHANGED,
  type QuickAsksChangedDetail,
} from '../../utils/quick-asks.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  handleTerminalPaste,
  initAttachmentQueue,
} from './terminal-view/clipboard-and-attachments.js';
import {
  handleGatewayConnection,
  handleTerminalUpdated,
} from './terminal-view/lifecycle-controller.js';
import { initTerminalRuntime } from './terminal-view/pty-controller.js';
import { renderTerminalViewContent } from './terminal-view/render-helpers.js';
import { disposeTerminal, syncProgressQuery } from './terminal-view/stream-teardown.js';
import { subscribeTerminal } from './terminal-view/subscribe-controller.js';
import { refreshTmuxList } from './terminal-view/tmux-controller.js';
import type { TerminalViewHost } from './terminal-view/types.js';
import { terminalAttachmentStyles } from './terminal-attachment-renderers.js';
import { TerminalViewState } from './terminal-view-state.js';
import { terminalViewStyles } from './terminal-view-styles.js';

const PROGRESS_SYNC_KEYS = [
  'slotId',
  'runId',
  'role',
  'contextId',
  'workerRefJson',
  'nativeWorker',
  'bareSession',
  '_postmortem',
] as const;

@customElement('terminal-view')
export class TerminalView extends TerminalViewState implements TerminalViewHost {
  /** The split view owns current worker inventory. Check it when attaching a stream. */
  @property({ attribute: false }) canAttachWorker?: (ref: TmuxWorkerRef) => boolean;

  _workerParent: Node | null = null;
  _workerAttachDeferred = false;
  @state() _retryWaitingForInventory = false;
  _pendingOperatorMessage: OperatorMessageInput | null = null;
  static styles = [terminalViewStyles, terminalAttachmentStyles];
  @state() progressObservation: ResourceQueryState<TaskProgressResult> = {
    status: 'loading',
  };
  readonly progressQuery = new ResourceQueryController<TaskProgressResult>(this, (state) => {
    this.progressObservation = state;
    this._taskMarkdown = state.data?.markdown ?? '';
  });

  @state() _quickAskConfig: QuickAskConfig = getQuickAskConfig();
  @state() _quickAsksOpen = true;

  private readonly _onQuickAsksChanged = (event: CustomEvent<QuickAsksChangedDetail>) => {
    this._quickAskConfig = event.detail?.config ?? getQuickAskConfig();
  };

  private readonly _onPasteCapture = (event: Event) => {
    handleTerminalPaste(this, event as ClipboardEvent);
  };

  private readonly _onWheelCapture = (event: WheelEvent) => {
    this._wheelScrollController?.handleWheel(event);
  };

  protected override willUpdate(changed: Map<string, unknown>) {
    if (PROGRESS_SYNC_KEYS.some((key) => changed.has(key))) {
      syncProgressQuery(this);
    }
  }

  /** Focuses the terminal. False while it is not mounted, or a native worker's chat covers it. */
  focusTerminal(): boolean {
    if (!this._terminal || !isShown(this._termContainer)) return false;
    // A polled terminal takes no keys itself; its input bar sends them.
    const inputBar =
      this._mode === 'poll' ? this.renderRoot.querySelector<HTMLElement>('.input-field') : null;
    if (inputBar) inputBar.focus();
    else this._terminal.focus();
    return true;
  }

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
    initAttachmentQueue(this);
    this._connected = gateway.connectionState === 'connected';
    this._recoveryMessage = this._connected ? '' : 'Waiting for gateway';
    this._unsubConn = gateway.onConnectionChange((state) => handleGatewayConnection(this, state));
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
    disposeTerminal(this, this._onWheelCapture);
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

  firstUpdated() {
    initTerminalRuntime(this, this._onWheelCapture);
    if (this.nativeWorker) {
      void refreshTmuxList(this, { force: true });
      return;
    }
    if (this._hasTarget()) {
      if (gateway.connectionState === 'connected') {
        this._log('firstUpdated → subscribe');
        void subscribeTerminal(this);
      } else {
        this._log('firstUpdated → waiting for connection');
        this._reconnecting = true;
        this._recoveryMessage = 'Waiting for gateway';
      }
    }
  }

  _attachAgain() {
    void subscribeTerminal(this);
  }

  updated(changed: Map<string, unknown>) {
    handleTerminalUpdated(this, changed, this._onWheelCapture);
  }

  render() {
    return renderTerminalViewContent(this);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'terminal-view': TerminalView;
  }
}
