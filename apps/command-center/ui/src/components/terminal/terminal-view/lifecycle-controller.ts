import { Methods } from '@farmslot/protocol';

import { type ConnectionState, gateway } from '../../../gateway-client.js';
import { isRetiredTerminalTargetError } from '../terminal-errors.js';
import {
  terminalPriorTargetIdentity,
  terminalTargetChanged,
  terminalTeardownTarget,
} from '../terminal-view-model.js';
import { syncTerminalRunnerAccent } from '../terminal-view-styles.js';

import { initTerminalRuntime, noteDroppedTerminal } from './pty-controller.js';
import { disposeTerminal, teardownTerminalStreams } from './stream-teardown.js';
import { enterTerminalPostmortem, subscribeTerminal } from './subscribe-controller.js';
import { refreshTmuxList } from './tmux-controller.js';
import { TARGET_CHANGE_DEBOUNCE_MS, type TerminalViewHost } from './types.js';

function isAttachedToTarget(host: TerminalViewHost): boolean {
  const attached = host._attachment?.identity;
  return (
    !host._postmortem &&
    attached !== undefined &&
    attached.slotId === host.slotId &&
    attached.runId === host.runId &&
    attached.role === host.role &&
    attached.contextId === host.contextId &&
    attached.workerRefJson === host.workerRefJson
  );
}

export function applyTargetChange(
  host: TerminalViewHost,
  priorTarget: ReturnType<typeof terminalPriorTargetIdentity>,
  priorPostmortem: boolean,
): void {
  // The first render reports every property as changed, after it attached to this target.
  if (!host._terminal || isAttachedToTarget(host)) return;
  host._log(
    'updated → target changed',
    `target=${host._targetLabel()} run=${host.runId || '-'} role=${host.role || '-'} context=${host.contextId || '-'}`,
  );
  host._postmortem = false;
  host._retiredTarget = false;
  host._lastSubscribeError = '';
  host._subscribeOkAt = 0;
  host._attachPhase = 'idle';
  const { target: teardownTarget, postmortem: teardownPostmortem } = terminalTeardownTarget(
    host._activeSubscribeIdentity,
    host._activeSubscribePostmortem,
    priorTarget,
    priorPostmortem,
  );
  teardownTerminalStreams(host, true, teardownTarget, teardownPostmortem);
  // Cards describe work bound to the pane we are leaving; keeping them on screen would
  // suggest the new target has attachments it never received.
  host._attachmentQueue?.clear();
  host._terminal.clear();
  host._mode = 'none';
  host._exited = false;
  host._recoveryMessage = gateway.connectionState === 'connected' ? '' : 'Waiting for gateway';
  host._reconnecting = gateway.connectionState !== 'connected';
  if (gateway.connectionState === 'connected') {
    void subscribeTerminal(host);
  }
}

export function handleTerminalUpdated(
  host: TerminalViewHost & HTMLElement,
  changed: Map<string, unknown>,
  onWheelCapture: (event: WheelEvent) => void,
): void {
  if (changed.has('canAttachWorker')) {
    const worker = host._workerRef();
    if (worker && host.canAttachWorker?.(worker) !== false) {
      host._retryWaitingForInventory = false;
      if (host._workerAttachDeferred) void subscribeTerminal(host);
    }
  }
  if (changed.has('_runner')) {
    syncTerminalRunnerAccent(host, host._runner);
  }
  if (changed.has('nativeWorker') && host.nativeWorker) {
    const prior = host._activeSubscribeIdentity ?? undefined;
    teardownTerminalStreams(host, Boolean(prior), prior, host._activeSubscribePostmortem);
    host._mode = 'none';
    void refreshTmuxList(host, { force: true });
    return;
  }
  if (changed.has('nativeWorker') && !host.nativeWorker && changed.get('nativeWorker')) {
    host._fitAddon?.fit();
    if (host._hasTarget() && host._connected) void subscribeTerminal(host);
    return;
  }
  if (changed.has('bareSession') && changed.get('bareSession') !== undefined) {
    teardownTerminalStreams(
      host,
      true,
      host._activeSubscribeIdentity ?? undefined,
      host._activeSubscribePostmortem,
    );
    if (host._hasTarget() && host._connected) void subscribeTerminal(host);
    return;
  }

  // Detect terminal detachment (e.g., after HMR re-render orphans xterm canvas)
  if (host._terminal && host._termContainer && !host._termContainer.querySelector('.xterm')) {
    host._log('terminal detached — re-initializing (HMR recovery)');
    disposeTerminal(host, onWheelCapture);
    initTerminalRuntime(host, onWheelCapture);
    if (host._hasTarget()) void subscribeTerminal(host);
    return;
  }

  const targetChanged = terminalTargetChanged(changed, {
    slotId: host.slotId,
    runId: host.runId,
    role: host.role,
    contextId: host.contextId,
    workerRefJson: host.workerRefJson,
  });
  if (!targetChanged || !host._terminal) return;
  const priorTarget = terminalPriorTargetIdentity(changed, {
    slotId: host.slotId,
    runId: host.runId,
    role: host.role,
    contextId: host.contextId,
    workerRefJson: host.workerRefJson,
  });
  const priorPostmortem = host._postmortem;
  clearTimeout(host._targetChangeTimer);
  host._targetChangeTimer = setTimeout(() => {
    host._targetChangeTimer = undefined;
    applyTargetChange(host, priorTarget, priorPostmortem);
  }, TARGET_CHANGE_DEBOUNCE_MS);
}

export async function handleTerminalReconnect(host: TerminalViewHost): Promise<void> {
  if (!host._hasTarget() || host._attachPhase === 'connecting' || host._attachPhase === 'sizing') {
    return;
  }
  const worker = host._workerRef();
  if (worker && host.canAttachWorker?.(worker) === false) {
    host._retryWaitingForInventory = true;
    return;
  }
  if (host._retiredTarget) {
    await enterTerminalPostmortem(host, 'operator opened current slot terminal', 'operator-open');
    return;
  }
  host._reconnecting = true;
  host._attachPhase = 'connecting';
  host._recoveryMessage = 'Reinitializing terminal…';
  host._exited = false;
  host._lastSubscribeError = '';
  host._log('reconnect');
  host._terminal?.focus();

  // Immediate visual feedback
  host._terminal?.clear();
  host._terminal?.writeln('\x1b[2m[Reconnecting...]\x1b[0m');

  if (!host._workerRef()) {
    try {
      // Reinit the tmux session (creates it if it was killed)
      await gateway.request(Methods.TERMINAL_REINIT, host._targetParams());
    } catch (err) {
      host._log('reinit FAILED', String(err));
      host._terminal?.writeln(`\x1b[31m[Reinit failed: ${err}]\x1b[0m`);
      host._attachPhase = 'idle';
      host._lastSubscribeError = err instanceof Error ? err.message : String(err);
      host._retiredTarget = isRetiredTerminalTargetError(err);
      host._recoveryMessage = host._lastSubscribeError;
      host._reconnecting = false;
      host._exited = true;
      return;
    }
  }

  // Tear down old streams (keep resize observer alive) and re-subscribe
  teardownTerminalStreams(host);
  host._terminal?.clear();
  host._mode = 'none';
  await subscribeTerminal(host);
}

export function handleGatewayConnection(host: TerminalViewHost, state: ConnectionState): void {
  host._connected = state === 'connected';
  if (!host._hasTarget() || !host._terminal) return;

  if (state === 'disconnected') {
    host._log('gateway disconnected');
    if (host._activeSubscribeIdentity) noteDroppedTerminal(host);
    host._reconnecting = true;
    host._attachPhase = 'idle';
    host._recoveryMessage = 'Waiting for gateway';
    host._mode = 'none';
    host._exited = false;
    teardownTerminalStreams(host, false);
    return;
  }

  if (state === 'connecting') {
    host._reconnecting = true;
    host._recoveryMessage = 'Connecting to gateway…';
    return;
  }

  if (host._reconnecting || !host._unsubData) {
    host._log('gateway connected → passive resubscribe');
    host._reconnecting = true;
    host._attachPhase = 'connecting';
    host._recoveryMessage = 'Recovering terminal…';
    host._terminal.clear();
    host._terminal.writeln('\x1b[2m[Recovering terminal from gateway…]\x1b[0m');
    host._mode = 'none';
    void subscribeTerminal(host);
  }
}
