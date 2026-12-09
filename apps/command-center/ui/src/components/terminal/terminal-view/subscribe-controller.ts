import type {
  TerminalData,
  TerminalExitedPayload,
  TerminalModePayload,
  TerminalWorkerSubscribeResult,
  TmuxWorkerRef,
} from '@farmslot/protocol';
import { Events, Methods } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { TERMINAL_SUBSCRIBE_TIMEOUT_MS } from '../../../gateway-request-timeout.js';
import { subscribe } from '../../../state.js';
import {
  isRetiredTerminalTargetError,
  isRetryableTerminalSubscribeError,
} from '../terminal-errors.js';
import {
  parseWorkerRef,
  terminalRoleExitDecision,
  terminalTargetParams,
  terminalTargetStateFromIdentity,
} from '../terminal-view-model.js';
import type { TerminalMode } from '../terminal-view-renderers.js';

import { interceptOsc52 } from './clipboard-and-attachments.js';
import { commitInitialPtySize, setPaneDirectedInput, setupPtyMode } from './pty-controller.js';
import {
  markWorkerTerminalClosed,
  syncRunSummary,
  teardownTerminalStreams,
} from './stream-teardown.js';
import { startTmuxPoll } from './tmux-controller.js';
import { ROLE_PANE_FAST_FAIL_MS, type TerminalViewHost } from './types.js';

interface WorkerExitTracking {
  // Undefined while waiting for subscribe; null after an older gateway accepts it.
  workerSubscriptionSeq: number | null | undefined;
  pendingWorkerExits: Set<number>;
}

function attachSlotModeSubscription(
  host: TerminalViewHost,
  subscribeSeq: number,
  isCurrent: () => boolean,
): void {
  // Slot terminals can fall back to polling. Worker subscriptions always use a PTY.
  host._unsubMode = gateway.subscribe<TerminalModePayload>(Events.TERMINAL_MODE, (p) => {
    if (!isCurrent()) return;
    if (!host._matchesTarget(p)) return;
    setPaneDirectedInput(host, p.inputDelivery === 'pane' || p.mode === 'poll');
    if (p.mode === host._mode && host._ptyInputBound) return;
    host._log('mode-event', `mode=${p.mode}`);
    host._mode = p.mode as TerminalMode;
    if (host._mode === 'pty') {
      setupPtyMode(host);
      startTmuxPoll(host);
      void commitInitialPtySize(host, subscribeSeq);
    } else if (host._mode === 'poll') {
      host._attachPhase = 'live';
    }
  });
}

function attachWorkerExitSubscription(
  host: TerminalViewHost,
  worker: TmuxWorkerRef,
  isCurrent: () => boolean,
  tracking: WorkerExitTracking,
): void {
  host._unsubExit = gateway.subscribe<TerminalExitedPayload>(Events.TERMINAL_EXITED, (p) => {
    if (!isCurrent()) return;
    if (p.workerSubscriptionSeq === undefined) {
      if (tracking.workerSubscriptionSeq !== null) return;
      // Older gateways broadcast the worker key as slotId and contextId.
      const matches = p.worker
        ? p.worker.session === worker.session && host._matchesTarget(p)
        : /^%\d+$/.test(worker.target) &&
          p.slotId === worker.nodeId &&
          p.contextId === worker.target &&
          p.role === undefined &&
          p.runId === undefined;
      if (matches) markWorkerTerminalClosed(host);
      return;
    }
    if (p.worker?.session !== worker.session || !host._matchesTarget(p)) return;
    if (tracking.workerSubscriptionSeq === undefined) {
      // The PTY can exit while its subscribe reply is still in flight.
      tracking.pendingWorkerExits.add(p.workerSubscriptionSeq);
    } else if (p.workerSubscriptionSeq === tracking.workerSubscriptionSeq) {
      markWorkerTerminalClosed(host);
    }
  });
}

const MAX_SUBSCRIBE_ERROR_REASON_CHARS = 160;
const ANSI_ESCAPE_PATTERN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_CHARS_PATTERN = /[\x00-\x1f\x7f-\x9f]+/g;

export type BareSessionTransitionTrigger = 'role-pane-exit' | 'operator-open';

export function sanitizeTerminalErrorReason(
  raw: string,
  maxChars = MAX_SUBSCRIBE_ERROR_REASON_CHARS,
): string {
  const cleaned = raw
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHARS_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatSubscribeFailureLine(targetLabel: string, rawReason: string): string {
  const reason = sanitizeTerminalErrorReason(rawReason);
  return reason
    ? `[Failed to subscribe to ${targetLabel}: ${reason}]`
    : `[Failed to subscribe to ${targetLabel}]`;
}

export function formatBareSessionBanner(trigger: BareSessionTransitionTrigger): string {
  return trigger === 'role-pane-exit'
    ? '[Role pane closed — attaching to bare session for postmortem]'
    : '[Opening current slot terminal]';
}

function handleSubscribeError(
  host: TerminalViewHost,
  worker: TmuxWorkerRef | null,
  err: unknown,
): void {
  if (worker) teardownTerminalStreams(host, false);
  host._lastSubscribeError = err instanceof Error ? err.message : String(err);
  host._retiredTarget = isRetiredTerminalTargetError(err);
  host._log('subscribe FAILED', String(err));
  host._attachPhase = 'idle';
  host._terminal?.writeln(
    `\x1b[31m${formatSubscribeFailureLine(host._targetLabel(), host._lastSubscribeError)}\x1b[0m`,
  );
  host._reconnecting = !host._retiredTarget && gateway.connectionState === 'connected';
  host._exited = host._retiredTarget;
  host._recoveryMessage = host._retiredTarget
    ? host._lastSubscribeError
    : gateway.connectionState === 'connected'
      ? isRetryableTerminalSubscribeError(err)
        ? host._lastSubscribeError
        : 'Terminal connection failed. Retry to reconnect.'
      : 'Waiting for gateway';
  // Bubble only non-retryable failures so the slot-view tab strip does not
  // permanently disable role windows that are still starting or had a slow attach.
  if (
    !worker &&
    !host._retiredTarget &&
    gateway.connectionState === 'connected' &&
    !isRetryableTerminalSubscribeError(err)
  ) {
    host.dispatchEvent(
      new CustomEvent('terminal-subscribe-failed', {
        detail: { slotId: host.slotId, contextId: host.contextId, role: host.role },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

function attachStreamListeners(
  host: TerminalViewHost,
  worker: TmuxWorkerRef | null,
  subscribeSeq: number,
  isCurrent: () => boolean,
): void {
  host._unsubData = gateway.subscribe(Events.TERMINAL_DATA, (payload: unknown) => {
    if (!isCurrent()) return;
    const data = payload as TerminalData;
    if (host._matchesTarget(data)) {
      // In PTY mode, drop data until first resize settles (prevents garbled initial render)
      if (host._mode === 'pty' && !host._ptyReady) return;
      host._dataCount++;
      if (host._dataCount <= 3) {
        const preview = data.data.substring(0, 80).replace(/\x1b/g, 'ESC');
        host._log('data', `#${host._dataCount} len=${data.data.length} "${preview}"`);
      }
      const sanitized = host._outputFilter.filter(interceptOsc52(host, data.data));
      if (sanitized) host._terminal?.write(sanitized);
    }
  });

  // Slot facts come from the shared fleet observation, never from event payloads.
  if (!worker) {
    host._unsubSlot = subscribe(() => {
      if (subscribeSeq === host._subscribeSeq) syncRunSummary(host);
    });
  }

  host._unsubExit ??= gateway.subscribe<TerminalExitedPayload>(Events.TERMINAL_EXITED, (p) => {
    if (!isCurrent()) return;
    if (!host._matchesTarget(p)) return;
    host._log('exited', `code=${p.exitCode}`);
    // Early non-zero exit while bound to a role pane = role window is gone (e.g. tmux
    // select-window failed). Drop the role binding and re-attach to the bare session.
    const exitDecision = terminalRoleExitDecision({
      exitCode: p.exitCode,
      subscribeOkAt: host._subscribeOkAt,
      nowMs: Date.now(),
      fastFailMs: ROLE_PANE_FAST_FAIL_MS,
      role: host.role,
      contextId: host.contextId,
      postmortem: host._postmortem,
    });
    // Observe the empirical bound: log every non-zero role-bound exit with elapsedMs so we
    // can decide whether ROLE_PANE_FAST_FAIL_MS needs to widen. fastFail=false rows here
    // are the "missed" cases — if their elapsedMs cluster just above 3000 we should raise.
    if (exitDecision.shouldLogRoleExit) {
      host._log(
        'role-exit-elapsed',
        `code=${p.exitCode} role=${host.role} elapsedMs=${exitDecision.elapsedSinceOk} fastFail=${exitDecision.fastFail}`,
      );
    }
    if (exitDecision.shouldEnterPostmortem) {
      void enterTerminalPostmortem(
        host,
        `exit code=${p.exitCode} elapsedMs=${exitDecision.elapsedSinceOk}`,
        'role-pane-exit',
      );
      return;
    }
    host._exited = true;
    // The "Session ended" banner only makes sense for live role attachments. In postmortem
    // we already wrote "[Role pane closed — attaching to bare session for postmortem]"; a
    // second banner just confuses operators reading a still-functional bare session view.
    if (!host._postmortem) {
      host._terminal?.writeln('');
      host._terminal?.writeln('\x1b[33m[Session ended]\x1b[0m');
    }
  });
}

function scheduleInitialPollSnapshot(
  host: TerminalViewHost,
  worker: TmuxWorkerRef | null,
  isCurrent: () => boolean,
): void {
  // In poll mode, get initial snapshot (PTY gives full screen immediately)
  setTimeout(async () => {
    if (!isCurrent()) return;
    if (host._mode === 'poll') {
      try {
        const snap = await gateway.request<{
          lines: string[];
          timestamp: number;
        }>(worker ? Methods.TERMINAL_WORKER_SNAPSHOT : Methods.TERMINAL_SNAPSHOT, {
          ...host._targetParams(),
          lines: 200,
        });
        if (snap.lines.length) {
          host._terminal?.write(snap.lines.join('\n'));
        }
      } catch (err) {
        host._warn('initial snapshot', err);
      }
    }
  }, 100);
}

function applyWorkerSubscribeResult(
  host: TerminalViewHost,
  result: TerminalWorkerSubscribeResult,
  tracking: WorkerExitTracking,
): boolean {
  if (!result.subscribed) {
    markWorkerTerminalClosed(host);
    return false;
  }
  tracking.workerSubscriptionSeq = result.workerSubscriptionSeq ?? null;
  if (
    tracking.workerSubscriptionSeq !== null &&
    tracking.pendingWorkerExits.has(tracking.workerSubscriptionSeq)
  ) {
    markWorkerTerminalClosed(host);
    return false;
  }
  tracking.pendingWorkerExits.clear();
  setPaneDirectedInput(host, result.inputDelivery === 'pane');
  host._mode = 'pty';
  setupPtyMode(host);
  startTmuxPoll(host);
  return true;
}

export async function subscribeTerminal(host: TerminalViewHost): Promise<void> {
  if (!host._hasTarget() || gateway.connectionState !== 'connected') return;
  const workerRefJson = host.workerRefJson;
  const worker = parseWorkerRef(workerRefJson);
  host._workerAttachDeferred = Boolean(worker && host.canAttachWorker?.(worker) === false);
  if (host._workerAttachDeferred) return;
  host._retryWaitingForInventory = false;

  // Bump seq first so any in-flight request from a prior call short-circuits
  // when its response lands. Duplicate work is absorbed by the gateway's
  // pty-detach linger window — we don't need a UI-side guard, which has
  // historically wedged the terminal on "Connecting…" when a request hung.
  teardownTerminalStreams(host, false);
  const subscribeSeq = ++host._subscribeSeq;
  // A watched alias can replace the worker before the debounced teardown bumps the sequence.
  const isCurrent = () =>
    subscribeSeq === host._subscribeSeq && workerRefJson === host.workerRefJson;

  syncRunSummary(host);
  host._dataCount = 0;
  host._ptyReady = false;
  host._attachPhase = 'connecting';
  // Reset the OK timestamp on every (re)subscribe — including reconnect-without-prop-change
  // — so the fast-fail-on-exit window measures THIS attach, not a stale prior one.
  host._subscribeOkAt = 0;
  host._log('subscribe', `cols=${host._terminal?.cols} rows=${host._terminal?.rows}`);

  const workerExitTracking: WorkerExitTracking = {
    workerSubscriptionSeq: undefined,
    pendingWorkerExits: new Set<number>(),
  };
  if (!worker) {
    attachSlotModeSubscription(host, subscribeSeq, isCurrent);
  } else {
    attachWorkerExitSubscription(host, worker, isCurrent, workerExitTracking);
  }

  try {
    // gateway-client owns the request timeout (TERMINAL_SUBSCRIBE_TIMEOUT_MS,
    // aligned above the gateway's 15s remote PTY attach budget). Wrapping a
    // shorter UI-side race here would discard a slow-but-successful subscribe
    // without cancelling it, leaving the gateway with an orphan pty handler
    // and the UI stuck on the failure banner.
    const subscribeIdentity = {
      slotId: host.slotId,
      runId: host.runId,
      role: host.role,
      contextId: host.contextId,
      workerRefJson,
    };
    const subscribePostmortem = host._postmortem || host.bareSession;
    const params = {
      ...terminalTargetParams(
        terminalTargetStateFromIdentity(subscribeIdentity, {
          postmortem: subscribePostmortem,
          worker,
        }),
      ),
      cols: host._terminal?.cols,
      rows: host._terminal?.rows,
    };
    let result: TerminalWorkerSubscribeResult | undefined;
    if (worker) {
      result = await gateway.request<TerminalWorkerSubscribeResult>(
        Methods.TERMINAL_WORKER_SUBSCRIBE,
        { ...params, worker },
        TERMINAL_SUBSCRIBE_TIMEOUT_MS,
      );
    } else {
      await gateway.request(
        Methods.TERMINAL_SUBSCRIBE,
        { ...params, interactive: true },
        TERMINAL_SUBSCRIBE_TIMEOUT_MS,
      );
    }
    host._log('subscribed OK');
    if (!isCurrent()) return;
    if (result && !applyWorkerSubscribeResult(host, result, workerExitTracking)) {
      return;
    }
    host._activeSubscribeIdentity = subscribeIdentity;
    host._activeSubscribePostmortem = subscribePostmortem;
    host._lastSubscribeError = '';
    host._retiredTarget = false;
    host._subscribeOkAt = Date.now();
    host._reconnecting = false;
    host._recoveryMessage = '';
    if (host._mode === 'poll' || host._ptyReady) {
      host._attachPhase = 'live';
    } else if (host._mode === 'pty') {
      host._attachPhase = 'sizing';
      void commitInitialPtySize(host, subscribeSeq);
    }
  } catch (err) {
    if (!isCurrent()) return;
    handleSubscribeError(host, worker, err);
    return;
  }

  attachStreamListeners(host, worker, subscribeSeq, isCurrent);
  scheduleInitialPollSnapshot(host, worker, isCurrent);
}

// Explicit slot-terminal actions and an immediately closed role attachment share the same
// bare-session routing. A pending worker's retry must keep its original context binding.
export async function enterTerminalPostmortem(
  host: TerminalViewHost,
  reason: string,
  trigger: BareSessionTransitionTrigger = 'role-pane-exit',
): Promise<void> {
  host._postmortem = true;
  host._retiredTarget = false;
  host._exited = false;
  host._reconnecting = gateway.connectionState !== 'connected';
  host._recoveryMessage = host._reconnecting
    ? 'Waiting for gateway'
    : 'Opening current slot terminal';
  host._log('bare-session', `${trigger}: ${reason}`);
  host._terminal?.writeln(`\x1b[2m${formatBareSessionBanner(trigger)}\x1b[0m`);
  teardownTerminalStreams(host);
  host._mode = 'none';
  await subscribeTerminal(host);
}
