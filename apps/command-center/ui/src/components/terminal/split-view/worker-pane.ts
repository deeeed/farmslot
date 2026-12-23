import { html } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import { type TmuxWorkerRef, tmuxWorkerRefsMatch } from '@farmslot/protocol';

import {
  encodeWorkerTerminalRef,
  shouldRenderWorkerTerminal,
  type TerminalPane,
} from '../split-view-model.js';

import { closeUnmountedPane, handleTerminalClose } from './pane-actions-controller.js';
import { saveSplitViewPreferences } from './persistence-controller.js';
import { splitPaneKey } from './session-identity.js';
import { type TerminalSplitViewHost, waitForCurrentWorkerInventory } from './types.js';
import { workerWindowTabs } from './worker-window-tabs.js';

export function canRenderWorker(
  host: TerminalSplitViewHost,
  encodedRef: string,
  mountedWorkers: Set<string> | undefined,
): boolean {
  return shouldRenderWorkerTerminal({
    ready: host.workerQuery.ready,
    status: host._workerObservation.status,
    targetPresent: host._workerSessions.has(encodedRef),
    mountedOnCurrentConnection: mountedWorkers?.has(encodedRef) ?? false,
  });
}

/**
 * The saved worker is gone, rather than not observed yet: its own node must have answered the
 * current inventory. A disconnected or failing node says nothing about its sessions.
 */
function workerSessionEnded(
  host: TerminalSplitViewHost,
  nodeId: string,
  encodedRef: string,
): boolean {
  const { status, data } = host._workerObservation;
  return (
    host.workerQuery.ready &&
    status === 'ready' &&
    !host._workerSessions.has(encodedRef) &&
    Boolean(data?.nodes.some((node) => node.nodeId === nodeId && node.connected && node.ok))
  );
}

function selectWorkerWindow(
  host: TerminalSplitViewHost,
  current: TmuxWorkerRef,
  next: TmuxWorkerRef,
): void {
  const key = splitPaneKey({ type: 'worker', ref: next });
  const previous = splitPaneKey({ type: 'worker', ref: current });
  if (!host._selectedWorkers.some((ref) => tmuxWorkerRefsMatch(ref, next))) {
    host._selectedWorkers = host._selectedWorkers.map((ref) =>
      tmuxWorkerRefsMatch(ref, current) ? next : ref,
    );
    saveSplitViewPreferences(host);
  }
  host._focusedPane = key;
  if (host._expandedPane === previous) host._expandedPane = key;
}

export function renderWorkerPaneContent(
  host: TerminalSplitViewHost,
  pane: Extract<TerminalPane, { type: 'worker' }>,
  workerScope: string,
  mountedWorkers: Set<string> | undefined,
  focused: boolean,
) {
  const encodedRef = encodeWorkerTerminalRef(pane.ref);
  if (!canRenderWorker(host, encodedRef, mountedWorkers)) {
    const ended = workerSessionEnded(host, pane.ref.nodeId, encodedRef);
    return html`<div
      class="empty-slot"
      style="gap:8px"
      data-worker-pane-state=${ended ? 'ended' : 'waiting'}
    >
      ${ended
        ? 'Terminal session ended.'
        : 'Saved terminal selection. Waiting for current worker inventory…'}
      <button
        type="button"
        class="worker-chip-btn"
        data-testid="worker-pane-close"
        @click=${() => closeUnmountedPane(host, pane)}
      >
        Close
      </button>
    </div>`;
  }
  return keyed(
    workerScope,
    html`<terminal-view
      .canAttachWorker=${host._hasCurrentWorkerSession(pane.ref)
        ? host._hasCurrentWorkerSession
        : waitForCurrentWorkerInventory}
      .workerRefJson=${encodedRef}
      .workerWindows=${focused ? workerWindowTabs(host._tmuxWorkers, pane.ref) : undefined}
      @worker-window-selected=${(e: CustomEvent<TmuxWorkerRef>) =>
        selectWorkerWindow(host, pane.ref, e.detail)}
      .quietChrome=${!focused}
      @terminal-close=${(e: CustomEvent) => handleTerminalClose(host, e)}
    ></terminal-view>`,
  );
}
