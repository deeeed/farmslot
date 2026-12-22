import type { TaskProgressResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import {
  parseWorkerRef,
  terminalHasTarget,
  type terminalPriorTargetIdentity,
  terminalTargetParams,
  terminalTargetStateFromIdentity,
} from '../terminal-view-model.js';
import { readTerminalRunSummary } from '../terminal-view-summary.js';

import { stopTmuxPoll } from './tmux-controller.js';
import type { TerminalViewHost } from './types.js';

export function syncProgressQuery(host: TerminalViewHost): void {
  host.progressQuery.setQuery(
    !host.nativeWorker &&
      !host._workerRef() &&
      !host.bareSession &&
      !host._postmortem &&
      host._hasTarget()
      ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, host._targetParams())
      : undefined,
  );
  host._taskMarkdown = host.progressQuery.belongsToWorkspace
    ? (host.progressQuery.state.data?.markdown ?? '')
    : '';
}

export function syncRunSummary(host: TerminalViewHost): void {
  const summary = readTerminalRunSummary({
    slotId: host.slotId,
    runId: host.runId,
    worker: host._workerRef(),
    currentTaskId: host._taskId,
  });
  if (!summary) return;
  if (summary.slot) {
    host._taskId = summary.slot.taskId;
    host._lifecycle = summary.slot.lifecycle;
    host._agent = summary.slot.agent;
    host._runner = summary.slot.runner;
    host._model = summary.slot.model;
  }
  host._summary = summary.summary;
}

// Tear down stream subscriptions only — keeps terminal + resize observer alive
export function teardownTerminalStreams(
  host: TerminalViewHost,
  remoteUnsubscribe = true,
  priorTarget?: ReturnType<typeof terminalPriorTargetIdentity>,
  priorPostmortem = false,
): void {
  host._log('teardownStreams');
  host._subscribeSeq++;
  host._ptySizeCommitSeq = 0;
  host._ptySizeCommitPromise = undefined;
  stopTmuxPoll(host);
  if (remoteUnsubscribe && gateway.connectionState === 'connected') {
    const unsubscribeState = priorTarget
      ? terminalTargetStateFromIdentity(priorTarget, {
          postmortem: priorPostmortem,
          worker: parseWorkerRef(priorTarget.workerRefJson),
        })
      : host._targetState();
    if (terminalHasTarget(unsubscribeState)) {
      const worker = unsubscribeState.worker;
      gateway
        .request(
          worker ? Methods.TERMINAL_WORKER_UNSUBSCRIBE : Methods.TERMINAL_UNSUBSCRIBE,
          terminalTargetParams(unsubscribeState),
        )
        .catch((err) => host._warn('terminal unsubscribe', err));
    }
  }
  host._inputCoalescer?.dispose();
  host._inputCoalescer = undefined;
  host._xtermDataDisposable?.dispose();
  host._xtermDataDisposable = undefined;
  host._ptyInputBound = false;
  host._paneDirectedInput = false;
  host._outputFilter.reset();
  host._earlyOutput = [];
  host._attachment = undefined;
  host._wheelScrollController?.reset();
  host._unsubData?.();
  host._unsubSlot?.();
  host._unsubMode?.();
  host._unsubExit?.();
  clearTimeout(host._resizeTimer);
  host._unsubData = undefined;
  host._unsubSlot = undefined;
  host._unsubMode = undefined;
  host._unsubExit = undefined;
  host._activeSubscribeIdentity = null;
  host._activeSubscribePostmortem = false;
}

// Full cleanup — element is being removed from DOM
export function disposeTerminal(
  host: TerminalViewHost,
  onWheelCapture: (event: WheelEvent) => void,
): void {
  host._workerAttachDeferred = false;
  clearTimeout(host._targetChangeTimer);
  host._targetChangeTimer = undefined;
  teardownTerminalStreams(host);
  host._unsubConn?.();
  host._unsubConn = undefined;
  host._xtermSelectionDisposable?.dispose();
  host._hasSelection = false;
  clearTimeout(host._selectionCopyTimer);
  clearTimeout(host._copyToastTimer);
  host._attachmentQueue?.clear();
  if (host._wheelCaptureBound && host._termContainer) {
    host._termContainer.removeEventListener('wheel', onWheelCapture, true);
    host._wheelCaptureBound = false;
  }
  host._wheelScrollController?.dispose();
  host._wheelScrollController = undefined;
  host._resizeObserver?.disconnect();
  host._terminal?.dispose();
  host._terminal = undefined;
  host._fitAddon = undefined;
  host._mode = 'none';
  host._ptyReady = false;
}

export function markWorkerTerminalClosed(host: TerminalViewHost): void {
  // The gateway has already removed this subscription. An unsubscribe by
  // pane could reach a replacement that was adopted in the meantime.
  teardownTerminalStreams(host, false);
  host._terminal?.attachCustomKeyEventHandler(() => true);
  host._ptyReady = false;
  host._retiredTarget = false;
  host._exited = false;
  host._attachPhase = 'idle';
  host._reconnecting = host._connected;
  host._lastSubscribeError = 'Worker terminal connection closed. Retry to reconnect.';
  host._recoveryMessage = host._lastSubscribeError;
}
