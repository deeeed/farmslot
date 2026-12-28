import { html } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import type { TmuxWorkerRef } from '@farmslot/protocol';
import { resolveQuickAsksForContext } from '@farmslot/protocol';
import { nativeWorkerAttemptKey } from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import { getState } from '../../../state.js';
import { progressReadNotice } from '../../../utils/progress-read-status.js';
import { navigateHash } from '../../../utils/url-state.js';
import { queueNativeChatContext, terminalChatContext } from '../../chat/native-chat-context.js';
import {
  renderTerminalAttachmentTray,
  renderTerminalDropOverlay,
} from '../terminal-attachment-renderers.js';
import { renderTerminalChrome, renderTmuxToolbar } from '../terminal-view-renderers.js';

import {
  attachmentsSupported,
  handleDragEnter,
  handleDragLeave,
  handleDragOver,
  handleDrop,
} from './clipboard-and-attachments.js';
import { handleTerminalReconnect } from './lifecycle-controller.js';
import {
  emitTerminalEvent,
  handleInputKeydown,
  handleSendInput,
  selectNative,
  sendQuickAsk,
  sendRawKeys,
  startRename,
  submitRename,
  tmuxAction,
  toggleSelectMode,
} from './tmux-controller.js';
import type { TerminalViewHost } from './types.js';

export function renderProgressStatus(host: TerminalViewHost) {
  const active =
    host.progressQuery.belongsToWorkspace &&
    !host.nativeWorker &&
    !host._workerRef() &&
    !host.bareSession &&
    !host._postmortem;
  return html`<progress-read-status
    .notice=${active
      ? progressReadNotice(host.progressObservation, gateway.connectionState === 'connected')
      : undefined}
    .retry=${() => void host.progressQuery.retry()}
    .connected=${gateway.connectionState === 'connected'}
  ></progress-read-status>`;
}

export function renderTerminalTmuxToolbar(host: TerminalViewHost) {
  const worker = host._workerRef();
  if (!host.slotId && host.runId && !worker) return null;
  return renderTmuxToolbar({
    isWorkerTarget: Boolean(worker),
    workerWindowsDisabled: Boolean(worker && !host.canAttachWorker?.(worker)),
    mode: host._mode,
    selectMode: host._selectMode,
    windows: worker ? (host.workerWindows ?? []) : host._tmuxWindows,
    nativeWorkers: host.nativeWorkers,
    selectedNativeKey: host.nativeWorker ? nativeWorkerAttemptKey(host.nativeWorker) : '',
    selectNative: (contextId) => selectNative(host, contextId),
    hasSelection: host._hasSelection,
    addToChat: (tab) => {
      const context = terminalChatContext(host._terminal?.getSelection() ?? '');
      if (!context) return;
      queueNativeChatContext(tab.key, context);
      selectNative(host, tab.target.contextId);
    },
    renaming: host._renaming,
    renameValue: host._renameValue,
    setRenameValue: (value) => {
      host._renameValue = value;
    },
    startRename: () => startRename(host),
    submitRename: () => submitRename(host),
    cancelRename: () => {
      host._renaming = false;
      host._terminal?.focus();
    },
    toggleSelectMode: () => toggleSelectMode(host),
    sendRawKeys: (data) => sendRawKeys(host, data),
    tmuxAction: (method, params) => tmuxAction(host, method, params),
  });
}

function computeTerminalRenderFlags(host: TerminalViewHost, worker: TmuxWorkerRef | null) {
  const showInputBar =
    !worker && !host.nativeWorker && !host._retiredTarget && !host.compact && host._mode !== 'pty';
  const isAgentPane =
    Boolean(worker) || Boolean(host.runId) || (Boolean(host._agent) && host._agent !== 'idle');
  const modeInteractive =
    (host._mode === 'pty' && host._ptyReady) || (!worker && host._mode !== 'none');
  const quickAsksInteractive =
    isAgentPane &&
    !host._retiredTarget &&
    !host._exited &&
    host._connected &&
    host._hasTarget() &&
    !host.nativeWorker &&
    modeInteractive;
  const retryAvailable =
    !host._retiredTarget &&
    host._connected &&
    host._attachPhase === 'idle' &&
    Boolean(host._lastSubscribeError);
  return { showInputBar, isAgentPane, quickAsksInteractive, retryAvailable };
}

function resolveTerminalHeaderMeta(host: TerminalViewHost, worker: TmuxWorkerRef | null) {
  const workspaceRun =
    !worker && !host.slotId && host.runId
      ? getState().runs.find((run) => run.id === host.runId)
      : undefined;
  return {
    agent: workspaceRun?.status ?? host._agent,
    runner: workspaceRun?.metrics.runner ?? host._runner,
    model: workspaceRun?.metrics.model ?? host._model,
    summary: host._postmortem ? 'Current slot terminal' : (workspaceRun?.summary ?? host._summary),
    targetLabel: workspaceRun?.ticketOrPr || host._targetLabel(),
  };
}

export function renderTerminalViewContent(host: TerminalViewHost) {
  const worker = host._workerRef();
  const flags = computeTerminalRenderFlags(host, worker);
  const meta = resolveTerminalHeaderMeta(host, worker);
  const terminalQuickAsks = resolveQuickAsksForContext('terminal', host._quickAskConfig);

  const terminal = renderTerminalChrome({
    showInputBar: flags.showInputBar,
    showQuickAsksBar:
      !host.quietChrome &&
      !host.nativeWorker &&
      !host.compact &&
      host._hasTarget() &&
      flags.isAgentPane,
    quickAsksOpen: host._quickAsksOpen,
    quickAsksInteractive: flags.quickAsksInteractive,
    quickAsks: terminalQuickAsks,
    onToggleQuickAsks: () => {
      host._quickAsksOpen = !host._quickAsksOpen;
    },
    onSendQuickAsk: (prompt) => sendQuickAsk(host, prompt),
    onConfigureQuickAsks: () => {
      navigateHash('#config/settings?section=quick-asks');
    },
    retiredTarget: host._retiredTarget,
    retryAvailable: flags.retryAvailable,
    slotTerminal: host._postmortem,
    isWorkerTarget: Boolean(worker),
    lifecycle: host._lifecycle,
    mode: host._mode,
    attachPhase: host._attachPhase,
    agent: meta.agent,
    runner: meta.runner,
    model: meta.model,
    summary: meta.summary,
    slotId: host.slotId,
    runId: host._postmortem ? '' : host.runId,
    targetLabel: meta.targetLabel,
    hasTarget: host._hasTarget() || Boolean(host.nativeWorker),
    taskMarkdown: host._taskMarkdown,
    toolbar: host.quietChrome ? null : renderTerminalTmuxToolbar(host),
    nativeContent: host.nativeWorker
      ? keyed(
          nativeWorkerAttemptKey(host.nativeWorker),
          html`<native-session-view
            compact
            ?hideQuickAsks=${host.quietChrome}
            ?externalWorkspace=${host.fileLinks}
            .worker=${host.nativeWorker}
            style="display:flex;flex:1;min-height:0;overflow:hidden"
          ></native-session-view>`,
        )
      : undefined,
    reconnecting: host._reconnecting,
    recoveryMessage: host._retryWaitingForInventory
      ? 'Wait for current worker inventory before retrying.'
      : host._recoveryMessage,
    copyToast: host._copyToast,
    exited: host._exited,
    inputText: host._inputText,
    setInputText: (value) => {
      host._inputText = value;
    },
    onHeaderClick: () => emitTerminalEvent(host, 'terminal-expand'),
    onCloseClick: (event) => {
      event.stopPropagation();
      emitTerminalEvent(host, 'terminal-close');
    },
    onReconnect: () => void handleTerminalReconnect(host),
    onInputKeydown: (event) => handleInputKeydown(host, event),
    onSend: () => handleSendInput(host),
    dropOverlay: renderTerminalDropOverlay(host._dragActive && attachmentsSupported(host)),
    attachmentTray: renderTerminalAttachmentTray({
      attachments: host._attachments,
      dragActive: host._dragActive,
      onRetry: (id) => {
        void host._attachmentQueue?.send(id);
      },
      onRemove: (id) => host._attachmentQueue?.remove(id),
    }),
    onDragEnter: (event) => handleDragEnter(host, event),
    onDragOver: (event) => handleDragOver(host, event),
    onDragLeave: () => handleDragLeave(host),
    onDrop: (event) => handleDrop(host, event),
  });
  return html`${renderProgressStatus(host)}${terminal}`;
}
