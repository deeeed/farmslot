import { Methods } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { APPLE_PLATFORM } from '../../../utils/keyboard-chord.js';
import { deepActiveElement, isTyping } from '../../../utils/keyboard-focus.js';
import { liveShortcutBindings } from '../../../utils/keyboard-shortcuts-live.js';
import { isTerminalReleaseKey } from '../../../utils/keyboard-shortcuts-model.js';
import { terminalFileLinks } from '../terminal-file-links.js';
import {
  DISABLE_CLIENT_TRACKING_MODES_SEQ,
  filterOutgoingTerminalInput,
} from '../terminal-view-queries.js';
import {
  createTerminalWheelScrollController,
  resolveBoundScrollTarget,
} from '../terminal-view-scroll.js';
import { createTerminalRuntime } from '../terminal-view-xterm.js';

import { handleCommandPaste } from './clipboard-and-attachments.js';
import { createTerminalInputCoalescer } from './input-coalescer.js';
import { firstPaint, flushEarlyOutput, hasVisibleText } from './pty-output.js';
import type { TerminalViewHost } from './types.js';

function terminalLineHeightPx(host: TerminalViewHost): number {
  const row = host._termContainer?.querySelector('.xterm-rows > div');
  if (row) {
    const height = row.getBoundingClientRect().height;
    if (height > 0) return height;
  }
  const viewport = host._termContainer?.querySelector('.xterm-viewport');
  if (viewport && host._terminal && host._terminal.rows > 0) {
    return Math.max(1, viewport.clientHeight / host._terminal.rows);
  }
  return 16;
}

function boundScrollTarget(host: TerminalViewHost) {
  return resolveBoundScrollTarget({
    activeIdentity: host._activeSubscribeIdentity,
    activePostmortem: host._activeSubscribePostmortem,
    currentIdentity: {
      slotId: host.slotId,
      runId: host.runId,
      role: host.role,
      contextId: host.contextId,
      workerRefJson: host.workerRefJson,
    },
    currentPostmortem: host._postmortem || host.bareSession,
  });
}

export function initTerminalRuntime(
  host: TerminalViewHost,
  onWheelCapture: (event: WheelEvent) => void,
): void {
  const runtime = createTerminalRuntime(
    host._termContainer,
    () => {
      clearTimeout(host._resizeTimer);
      host._resizeTimer = setTimeout(() => sendTerminalResize(host), 300);
    },
    () => host._paneDirectedInput,
  );
  host._terminal = runtime.terminal;
  runtime.terminal.registerLinkProvider(
    terminalFileLinks(runtime.terminal, host._termContainer, () => host.fileLinks),
  );
  host._fitAddon = runtime.fitAddon;
  host._resizeObserver = runtime.resizeObserver;
  host._wheelScrollController?.dispose();
  host._wheelScrollController = createTerminalWheelScrollController({
    isPaneDirectedInput: () => host._paneDirectedInput,
    getTerminal: () => host._terminal,
    getLineHeight: () => terminalLineHeightPx(host),
    canSend: () =>
      host._ptyInputBound &&
      host._paneDirectedInput &&
      gateway.connectionState === 'connected' &&
      boundScrollTarget(host) !== null,
    send: async ({ direction, lines }) => {
      if (
        !host._ptyInputBound ||
        !host._paneDirectedInput ||
        gateway.connectionState !== 'connected'
      ) {
        return;
      }
      const bound = boundScrollTarget(host);
      if (!bound) return;
      await gateway.request(bound.method, { ...bound.params, direction, lines });
    },
    onError: (err) => host._warn('terminal scroll', err),
  });
  if (!host._wheelCaptureBound && host._termContainer) {
    host._termContainer.addEventListener('wheel', onWheelCapture, {
      passive: false,
      capture: true,
    });
    host._wheelCaptureBound = true;
  }
}

export function setPaneDirectedInput(host: TerminalViewHost, paneDirected: boolean): void {
  host._paneDirectedInput = paneDirected;
  if (paneDirected) host._terminal?.write(DISABLE_CLIENT_TRACKING_MODES_SEQ);
}

function handleMetaShortcut(
  host: TerminalViewHost,
  e: KeyboardEvent,
  send: (data: string) => void,
  isStillCurrent: () => boolean,
): boolean {
  switch (e.key) {
    case 'c': {
      // Cmd+C: copy selection to clipboard if text is selected, else send Ctrl+C
      const sel = host._terminal?.getSelection();
      if (sel) {
        navigator.clipboard.writeText(sel).catch((err) => host._warn('clipboard copy', err));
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
      handleCommandPaste(host, send, isStillCurrent).catch((err) =>
        host._warn('clipboard paste', err),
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

/**
 * Terminals that lost the gateway while the keyboard was elsewhere. Kept outside the view, because
 * a tmux pane gets a new one when the connection returns.
 */
const droppedTargets = new Set<string>();
/** What each view attached last. It can attach again to the same target, unasked. */
const attachedTargets = new WeakMap<TerminalViewHost, string>();

function targetKey(host: TerminalViewHost): string {
  return JSON.stringify(host._targetParams());
}

/** Call when an attached terminal loses the gateway connection. */
export function noteDroppedTerminal(host: TerminalViewHost): void {
  const focused = deepActiveElement();
  if (!focused || !host._termContainer?.contains(focused)) droppedTargets.add(targetKey(host));
}

export function setupPtyMode(host: TerminalViewHost): void {
  if (!host._terminal) return;
  if (host._ptyInputBound) {
    host._log('setupPtyMode skipped', 'input already bound');
    return;
  }
  host._log('setupPtyMode');

  // Disable convertEol in PTY mode — the PTY handles line endings
  host._terminal.options.convertEol = false;

  const subscribeSeq = host._subscribeSeq;
  const workerRefJson = host.workerRefJson;
  const slotId = host.slotId;
  const runId = host.runId;
  const role = host.role;
  const contextId = host.contextId;
  const postmortem = host._postmortem || host.bareSession;
  const isStillCurrent = () =>
    host._ptyInputBound &&
    host._subscribeSeq === subscribeSeq &&
    host.workerRefJson === workerRefJson &&
    host.slotId === slotId &&
    host.runId === runId &&
    host.role === role &&
    host.contextId === contextId &&
    (host._postmortem || host.bareSession) === postmortem;
  const boundWorker = host._workerRef();
  const boundMethod = boundWorker ? Methods.TERMINAL_WORKER_INPUT : Methods.TERMINAL_INPUT;
  const boundTargetParams = host._targetParams();
  host._inputCoalescer?.dispose();
  const coalescer = createTerminalInputCoalescer({
    canSend: () => isStillCurrent() && gateway.connectionState === 'connected',
    send: (batch) => gateway.request(boundMethod, { ...boundTargetParams, data: batch }),
    onError: (err) => host._warn('terminal input', err),
  });
  host._inputCoalescer = coalescer;
  const send = (data: string) => {
    // A custom key handler or async paste can outlive the subscription or target binding.
    if (!isStillCurrent()) {
      coalescer.dispose();
      return;
    }
    const filtered = filterOutgoingTerminalInput(data, host._paneDirectedInput);
    if (!filtered) return;
    coalescer.enqueue(filtered);
  };

  // Intercept key combos that the browser would swallow before xterm.js sees them.
  // Return false = we handled it (prevent browser + xterm default).
  // Return true  = let xterm.js handle it normally.
  host._terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
    // The shell moves focus out of the terminal on these; every other key is the PTY's.
    if (isTerminalReleaseKey(e, APPLE_PLATFORM, liveShortcutBindings())) return false;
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
      return handleMetaShortcut(host, e, send, isStillCurrent);
    }
    return true;
  });

  // Register xterm.js onData — captures all keystrokes, escape sequences, etc.
  host._xtermDataDisposable = host._terminal.onData(send);
  host._ptyInputBound = true;

  // A terminal just opened takes the keyboard. One coming back after a dropped connection, or
  // attaching while the operator types elsewhere, does not.
  const target = targetKey(host);
  const comesBack = droppedTargets.delete(target);
  const attachedBefore = attachedTargets.get(host) === target;
  attachedTargets.set(host, target);
  if (!attachedBefore && !comesBack && !isTyping()) host._terminal.focus();
}

export async function commitInitialPtySize(
  host: TerminalViewHost,
  subscribeSeq: number,
): Promise<void> {
  if (subscribeSeq !== host._subscribeSeq) return;
  if (!host._terminal || host._mode !== 'pty' || host._ptyReady) return;
  if (host._ptySizeCommitSeq === subscribeSeq && host._ptySizeCommitPromise) {
    return host._ptySizeCommitPromise;
  }
  host._ptySizeCommitSeq = subscribeSeq;
  host._ptySizeCommitPromise = runCommitInitialPtySize(host, subscribeSeq);
  try {
    await host._ptySizeCommitPromise;
  } finally {
    if (host._ptySizeCommitSeq === subscribeSeq) {
      host._ptySizeCommitPromise = undefined;
    }
  }
}

/** Asks for a PTY size and remembers it, so that the same size is not asked for again. */
export async function requestPtySize(
  host: TerminalViewHost,
  cols: number,
  rows: number,
): Promise<boolean> {
  const attachment = host._attachment;
  if (attachment) Object.assign(attachment, { cols, rows });
  try {
    await gateway.request(
      host._workerRef() ? Methods.TERMINAL_WORKER_RESIZE : Methods.TERMINAL_RESIZE,
      { ...host._targetParams(), cols, rows },
    );
    return true;
  } catch (err) {
    host._warn('terminal resize', err);
    // The PTY may have another size now, so the next layout change asks again.
    if (attachment?.cols === cols && attachment.rows === rows) attachment.cols = undefined;
    return false;
  }
}

async function runCommitInitialPtySize(
  host: TerminalViewHost,
  subscribeSeq: number,
): Promise<void> {
  if (subscribeSeq !== host._subscribeSeq) return;
  if (!host._terminal || host._mode !== 'pty' || host._ptyReady) return;

  host._attachPhase = 'sizing';
  host._fitAddon?.fit();
  const cols = host._terminal.cols;
  const rows = host._terminal.rows;
  if (cols <= 0 || rows <= 0) {
    host._log('commit-pty-size-deferred', 'waiting for layout');
    return;
  }

  host._log('commit-pty-size', `cols=${cols} rows=${rows}`);
  const sizeChanged = cols !== host._attachment?.cols || rows !== host._attachment?.rows;
  const drawnBefore = host._earlyOutput?.length ?? 0;
  // Sent for an unchanged size too: a PTY another viewer opened may have a different one.
  const resized = requestPtySize(host, cols, rows);
  // tmux redraws everything for a new size, so output drawn for the old one is not needed.
  if (sizeChanged && (await resized)) host._earlyOutput?.splice(0, drawnBefore);
  if (subscribeSeq !== host._subscribeSeq || !host._terminal) return;
  if (!host._earlyOutput) {
    // What came later cannot stand alone. The gateway has tmux draw the screen for a new viewer.
    host._log('commit-pty-size', 'output lost while attaching, attaching again');
    host._attachAgain();
    return;
  }

  // Accept PTY bytes after the single authoritative size commit. Repeated
  // shrink/restore nudges leave stale tmux status rows in xterm.
  host._ptyReady = true;
  const painted = firstPaint(host._terminal);
  flushEarlyOutput(host);
  await painted;
  await seedPtyViewportIfEmpty(host, subscribeSeq);
  if (subscribeSeq !== host._subscribeSeq) return;

  host._terminal.scrollToBottom();
  host._attachPhase = 'live';
  host._reconnecting = false;
  host._recoveryMessage = '';
}

/** When no output painted the screen, seed it from tmux capture-pane once. */
async function seedPtyViewportIfEmpty(host: TerminalViewHost, subscribeSeq: number): Promise<void> {
  if (subscribeSeq !== host._subscribeSeq || !host._terminal || host._mode !== 'pty') return;
  if (hasVisibleText(host._terminal)) return;
  const rows = host._terminal.rows;

  const worker = host._workerRef();
  try {
    const snap = await gateway.request<{ lines: string[] }>(
      worker ? Methods.TERMINAL_WORKER_SNAPSHOT : Methods.TERMINAL_SNAPSHOT,
      { ...host._targetParams(), lines: rows },
    );
    if (subscribeSeq !== host._subscribeSeq || !snap.lines.length) return;
    // convertEol is false in PTY mode — bare \n only advances row, not column.
    host._terminal.write(`${snap.lines.slice(0, rows).join('\r\n')}\r\n`);
    host._terminal.scrollToBottom();
    host._log('seed-snapshot', `lines=${snap.lines.length}`);
  } catch (err) {
    host._warn('pty viewport seed', err);
  }
}

export function sendTerminalResize(host: TerminalViewHost): void {
  if (host._mode !== 'pty' || !host._terminal || !host._ptyInputBound) return;
  if (!host._ptyReady) {
    void commitInitialPtySize(host, host._subscribeSeq);
    return;
  }
  const { cols, rows } = host._terminal;
  // The container also changes by less than a text row or column. Asking for the same size again
  // would redraw the screen of every viewer when another one sized the shared PTY differently.
  if (cols === host._attachment?.cols && rows === host._attachment.rows) return;
  host._log('resize', `cols=${cols} rows=${rows}`);
  void requestPtySize(host, cols, rows);
}
