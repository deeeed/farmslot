import type { TmuxListResult } from '@farmslot/protocol';
import { formatTerminalQuickAskPrompt, Methods } from '@farmslot/protocol';
import {
  listSlotTmuxWindows,
  operatorMessageInput,
  slotTmuxWindowTarget,
} from '@farmslot/review-dispatch';

import { gateway } from '../../../gateway-client.js';
import type { TmuxActionMethod, TmuxWindowSummary } from '../terminal-view-renderers.js';

import { copyToClipboard } from './clipboard-and-attachments.js';
import { type TerminalViewHost, TMUX_LIST_ERROR_BACKOFF_MS, TMUX_LIST_POLL_MS } from './types.js';

export function handleSendInput(host: TerminalViewHost): void {
  if (host._workerRef() || !host._inputText.trim() || !host._hasTarget()) return;
  const message =
    host._pendingOperatorMessage?.text === host._inputText
      ? host._pendingOperatorMessage
      : operatorMessageInput(host._inputText);
  host._pendingOperatorMessage = message;
  gateway
    .request(Methods.TERMINAL_SEND, { ...host._targetParams(), ...message })
    .then(() => {
      if (host._pendingOperatorMessage === message) host._pendingOperatorMessage = null;
    })
    .catch((err) => host._warn('reinit', err));
  host._inputText = '';
}

export function sendQuickAsk(host: TerminalViewHost, prompt: string): void {
  const singleLine = formatTerminalQuickAskPrompt(prompt);
  if (
    !singleLine ||
    !host._hasTarget() ||
    host._retiredTarget ||
    host._exited ||
    !host._connected
  ) {
    return;
  }
  if (!host._workerRef() && host._mode !== 'none') {
    const message = operatorMessageInput(singleLine);
    gateway
      .request(Methods.TERMINAL_SEND, { ...host._targetParams(), ...message })
      .catch((err) => host._warn('quick ask send', err));
    return;
  }
  if (host._mode === 'pty' && host._ptyReady) {
    sendRawKeys(host, `${singleLine}\r`);
  }
}

export function handleInputKeydown(host: TerminalViewHost, e: KeyboardEvent): void {
  if (e.key === 'Enter') {
    e.preventDefault();
    handleSendInput(host);
  }
}

export function emitTerminalEvent(
  host: TerminalViewHost,
  type: 'terminal-expand' | 'terminal-close',
): void {
  host.dispatchEvent(
    new CustomEvent(type, {
      detail: host._targetParams(),
      bubbles: true,
      composed: true,
    }),
  );
}

export async function tmuxAction(
  host: TerminalViewHost,
  method: TmuxActionMethod,
  params: Record<string, unknown> = {},
): Promise<void> {
  // Worker PTYs are bound to exact panes. Let the grid replace the subscription and input
  // target together; tmux.selectWindow alone is slot-scoped and would leave input behind.
  if (host._workerRef()) {
    if (method !== Methods.TMUX_SELECT_WINDOW) return;
    const tab = host.workerWindows?.find(({ index }) => index === params.index);
    if (tab && !tab.active && host.canAttachWorker?.(tab.ref)) {
      host.dispatchEvent(new CustomEvent('worker-window-selected', { detail: tab.ref }));
    }
    return;
  }
  try {
    const target =
      method === Methods.TMUX_SELECT_WINDOW
        ? slotTmuxWindowTarget(host.slotId)
        : host._targetParams();
    await gateway.request(method, { ...target, ...params });
    // Refresh tmux state after action
    void refreshTmuxList(host, { force: true });
  } catch (err) {
    host._log('tmux-action-failed', `method=${method} err=${err}`);
  }
}

/** The parts this view keeps. The reply also has the pane title, which agents change all the time. */
function windowTabs(windows: TmuxWindowSummary[]): string {
  return JSON.stringify(
    windows.map(({ index, name, active, panes }) => [
      index,
      name,
      active,
      panes.map((pane) => [pane.index, pane.active]),
    ]),
  );
}

export async function refreshTmuxList(
  host: TerminalViewHost,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (!host.slotId || (host._mode !== 'pty' && !host.nativeWorker)) return;
  if (!opts.force && document.hidden) return;
  if (host._tmuxListInFlight) return;
  if (!opts.force && Date.now() < host._tmuxListBackoffUntil) return;
  host._tmuxListInFlight = true;
  try {
    const result = await listSlotTmuxWindows(host.slotId, (method, params) =>
      gateway.request<TmuxListResult>(method, params),
    );
    if (windowTabs(result.windows) !== windowTabs(host._tmuxWindows))
      host._tmuxWindows = result.windows;
    host._tmuxListBackoffUntil = 0;
  } catch (err) {
    host._tmuxListBackoffUntil = Date.now() + TMUX_LIST_ERROR_BACKOFF_MS;
    host._warn('tmux list refresh', err);
  } finally {
    host._tmuxListInFlight = false;
  }
}

export function startTmuxPoll(host: TerminalViewHost): void {
  if (!host.slotId && host.runId && !host._workerRef()) return;
  if (host._workerRef()) return;
  stopTmuxPoll(host);
  void refreshTmuxList(host, { force: true });
  host._tmuxPollTimer = setInterval(() => void refreshTmuxList(host), TMUX_LIST_POLL_MS);
}

export function stopTmuxPoll(host: TerminalViewHost): void {
  if (host._tmuxPollTimer) {
    clearInterval(host._tmuxPollTimer);
    host._tmuxPollTimer = undefined;
  }
}

// Send raw data via PTY (for special key sequences)
export function sendRawKeys(host: TerminalViewHost, data: string): void {
  if (host._mode !== 'pty') return;
  if (host._inputCoalescer && host._ptyInputBound) {
    host._inputCoalescer.enqueue(data);
  } else {
    gateway
      .request(host._workerRef() ? Methods.TERMINAL_WORKER_INPUT : Methods.TERMINAL_INPUT, {
        ...host._targetParams(),
        data,
      })
      .catch((err) => host._warn('raw terminal input', err));
  }
  // Re-focus terminal after button click
  host._terminal?.focus();
}

/** Undoes its shrink on the terminal it shrank, also when the view has closed or shows another. */
function bouncePtySize(host: TerminalViewHost, { cols, rows }: { cols: number; rows: number }) {
  const attachment = host._attachment;
  const method = host._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE;
  const target = host._targetParams();
  const restore = () => {
    const shown = JSON.stringify(host._targetParams()) === JSON.stringify(target);
    const size = (shown && host._terminal) || { cols, rows };
    // Either request may fail or cross a layout change, so the next one asks for its size again.
    if (attachment) attachment.cols = undefined;
    gateway
      .request(method, { ...target, cols: size.cols, rows: size.rows })
      .catch((err) => host._warn('resize restore', err));
  };
  gateway
    .request(method, { ...target, cols: cols - 1, rows })
    // It may have reached tmux all the same, so it is undone too.
    .catch((err) => host._warn('resize shrink', err))
    .then(() => setTimeout(restore, 50));
}

export function toggleSelectMode(host: TerminalViewHost): void {
  host._selectMode = !host._selectMode;
  if (!host._terminal) return;

  if (host._selectMode) {
    // Disable mouse reporting — xterm.js stops capturing mouse, native selection works
    host._terminal.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l');
    // Auto-copy when selection changes (debounced — copies after user stops selecting)
    host._xtermSelectionDisposable = host._terminal.onSelectionChange(() => {
      host._hasSelection = host._terminal?.hasSelection() ?? false;
      clearTimeout(host._selectionCopyTimer);
      host._selectionCopyTimer = setTimeout(() => {
        const sel = host._terminal?.getSelection();
        if (sel) copyToClipboard(host, sel);
      }, 300);
    });
  } else {
    host._xtermSelectionDisposable?.dispose();
    host._xtermSelectionDisposable = undefined;
    host._hasSelection = false;
    clearTimeout(host._selectionCopyTimer);
    // Re-enable: bounce the PTY size so tmux does a full redraw and re-sends mouse mode.
    // A same-size resize is a no-op, so shrink by 1 col then restore.
    bouncePtySize(host, host._terminal);
  }
  host._terminal.focus();
}

export function startRename(host: TerminalViewHost): void {
  const activeWin = host._tmuxWindows.find((w) => w.active);
  host._renameValue = activeWin?.name ?? '';
  host._renaming = true;
}

export async function submitRename(host: TerminalViewHost): Promise<void> {
  if (!host._renameValue.trim()) {
    host._renaming = false;
    return;
  }
  try {
    await gateway.request(Methods.TMUX_RENAME_WINDOW, {
      ...host._targetParams(),
      name: host._renameValue,
    });
    host._renaming = false;
    void refreshTmuxList(host, { force: true });
  } catch (err) {
    host._warn('rename window', err);
    host._renaming = false;
  }
  host._terminal?.focus();
}

export function selectNative(host: TerminalViewHost, contextId: string | null): void {
  host.dispatchEvent(
    new CustomEvent('native-context-selected', {
      detail: { contextId },
      bubbles: true,
      composed: true,
    }),
  );
}
