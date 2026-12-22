import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { hashParams } from '../../../utils/url-state.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import { renderRunnerModelBadge } from '../../shared/runner-model-badge-render.js';
import { resolveSplitViewContextSelection } from '../split-view-context-model.js';
import {
  encodeNativePaneKey,
  encodeWorkerTerminalRef,
  type NativeSessionPaneRef,
  resolveNativePaneHeaderInfo,
  shouldRenderWorkerTerminal,
  type TerminalPane,
} from '../split-view-model.js';

import { classifyPaneAttention, type SessionAttentionStatus } from './attention-model.js';
import {
  closeNativePane,
  closeUnmountedPane,
  handlePaneExpand,
  handleTerminalClose,
} from './pane-actions-controller.js';
import {
  paneDropHandlers,
  type PaneKeys,
  renderPaneArrangeBar,
  renderPaneMoveControls,
  renderSessionTintPicker,
} from './pane-arrange.js';
import {
  chatOnlyReorderable,
  resolveFocusedPane,
  sortByKeys,
  stableMountOrder,
} from './pane-order.js';
import {
  buildAttentionLookupContext,
  currentRunIdForSlot,
  maxSplitSlots,
  splitGridStyle,
} from './selectors.js';
import {
  nativePaneIdentity,
  paneTintKey,
  splitPaneKey,
  terminalPaneName,
} from './session-identity.js';
import { sessionTintStyle } from './session-tint.js';
import { type TerminalSplitViewHost, waitForCurrentWorkerInventory } from './types.js';

function renderNativePaneActions(
  host: TerminalSplitViewHost,
  ref: NativeSessionPaneRef,
  paneKey: string,
  name: string,
  info: ReturnType<typeof resolveNativePaneHeaderInfo>,
) {
  const expanded = host._expandedPane === paneKey;
  return html`<div class="native-pane-actions">
    ${renderSessionTintPicker(host, paneKey, name, 'pane')}
    <workspace-pin
      compact
      tooltipPos="bottom-end"
      .nativeSessionId=${ref.sessionId}
      .executionNodeId=${ref.executionNodeId}
      .workspaceScope=${getResourceWorkspaceKey() ?? ''}
      .label=${info.pinLabel}
    ></workspace-pin>
    <button
      type="button"
      class="worker-chip-btn pane-icon-btn"
      aria-label=${expanded ? 'Restore split layout' : 'Expand pane'}
      data-tooltip=${expanded ? 'Restore split layout' : 'Expand pane'}
      data-tooltip-pos="bottom-end"
      @click=${() => {
        host._expandedPane = expanded ? null : paneKey;
      }}
    >
      ${expanded ? '⤡' : '⤢'}
    </button>
    <a
      class="worker-chip-btn pane-icon-btn"
      href=${info.href}
      aria-label="Open full conversation"
      data-tooltip="Open full conversation"
      data-tooltip-pos="bottom-end"
      >↗</a
    >
    <button
      type="button"
      class="worker-chip-btn pane-icon-btn"
      data-remove-native-pane=${ref.sessionId}
      aria-label="Hide pane from grid (keeps session running)"
      data-tooltip="Hide pane from grid (keeps session running)"
      data-tooltip-pos="bottom-end"
      @click=${() => closeNativePane(host, ref)}
    >
      ×
    </button>
  </div>`;
}

function renderNativeGridPane(
  host: TerminalSplitViewHost,
  ref: NativeSessionPaneRef,
  attention: SessionAttentionStatus,
  paneKeys: PaneKeys,
  focused: boolean,
) {
  const info = resolveNativePaneHeaderInfo(ref, host._nativeSessions, host._copilotSession);
  const identity = nativePaneIdentity(
    ref,
    host._nativeSessions,
    host._copilotSession,
    info.isCopilot,
  );
  const paneKey = encodeNativePaneKey(ref);
  const showAttentionBadge = attention.kind === 'needs-input' || attention.kind === 'stalled';
  const nodeLabel = `${ref.executionNodeId}${identity.folder ? ` · ${identity.folder}` : ''}`;
  return html`<section
    class="native-grid-pane"
    data-native-grid-pane=${ref.sessionId}
    data-pane-attention=${attention.kind}
  >
    <header class="native-pane-header">
      ${renderPaneMoveControls(host, paneKey, paneKeys, identity.name)}
      ${info.isCopilot
        ? html`<span
            class="session-kind-badge copilot"
            data-tooltip="Co-Pilot session"
            data-tooltip-pos="bottom-start"
            >${info.badge}</span
          >`
        : html`<span
            class="session-kind-badge native icon-only"
            role="img"
            aria-label="Native chat session"
            data-tooltip="Native chat session"
            data-tooltip-pos="bottom-start"
            >${renderChatGlyph(12)}</span
          >`}
      <span class="native-pane-title" title=${info.title}
        ><span class="session-name" data-testid="pane-session-name">${identity.name}</span></span
      >
      ${renderRunnerModelBadge(identity, '')}
      ${showAttentionBadge
        ? html`<span
            class="pane-attention-badge ${attention.kind}"
            data-testid="native-pane-attention-badge"
            aria-label=${attention.detail ?? attention.label}
            data-tooltip=${attention.detail ?? attention.label}
            data-tooltip-pos="bottom"
          >
            ${attention.label}
          </span>`
        : nothing}
      <span
        class="native-pane-status"
        style="--pane-status-color:${info.statusColor}"
        data-tooltip=${`Status: ${info.statusLabel}`}
        data-tooltip-pos="bottom"
      >
        <span class="native-pane-status-dot"></span
        ><span class="native-pane-status-label">${info.statusLabel}</span>
      </span>
      <span class="native-pane-node" data-tooltip=${nodeLabel} data-tooltip-pos="bottom-end"
        ><span class="native-pane-node-text">${nodeLabel}</span></span
      >
      ${renderNativePaneActions(host, ref, paneKey, identity.name, info)}
    </header>
    <native-session-view
      compact
      ?hideQuickAsks=${!focused}
      ?fixedTarget=${info.isCopilot}
      navigationRoute=${info.isCopilot ? 'copilot' : 'terminal'}
      .initialSessionId=${ref.sessionId}
      .initialExecutionNodeId=${ref.executionNodeId}
    ></native-session-view>
  </section>`;
}

type ResolvedContextSelection = ReturnType<typeof resolveSplitViewContextSelection>;

function resolveContextForPane(
  host: TerminalSplitViewHost,
  runId: string,
  slotId = '',
): ResolvedContextSelection {
  const key = `${slotId}/${runId}`;
  return resolveSplitViewContextSelection({
    contexts: host._runs.find((c) => c.id === runId)?.agentContexts ?? [],
    slots: getState().fleet?.slots,
    runId,
    slotId: slotId || undefined,
    selectedContextId: host._selectedContexts[key],
    hashContextId: hashParams().get('run') === runId ? (hashParams().get('contextId') ?? '') : '',
  });
}

function renderContextTerminal(
  host: TerminalSplitViewHost,
  runId: string,
  focused: boolean,
  slotId = '',
  resolved?: ResolvedContextSelection,
) {
  const key = `${slotId}/${runId}`;
  const sel = resolved ?? resolveContextForPane(host, runId, slotId);
  return html`<terminal-view
    .slotId=${slotId}
    .runId=${runId}
    .contextId=${sel.contextId}
    .role=${sel.role}
    .nativeWorkers=${sel.tabs}
    .nativeWorker=${sel.nativeWorker}
    .bareSession=${sel.bareSession}
    .quietChrome=${!focused}
    @native-context-selected=${(event: CustomEvent<{ contextId: string | null }>) => {
      host._selectedContexts = { ...host._selectedContexts, [key]: event.detail.contextId ?? '' };
    }}
    @terminal-expand=${(e: CustomEvent<{ slotId?: string; runId?: string }>) =>
      handlePaneExpand(host, e)}
    @terminal-close=${(e: CustomEvent) => handleTerminalClose(host, e)}
  ></terminal-view>`;
}

function runHasActiveWorkspace(host: TerminalSplitViewHost, runId: string): boolean {
  return host._runs.some(
    (run) => run.id === runId && run.reviewWorkspace && !run.reviewWorkspace.cleanedAt,
  );
}

function canRenderWorker(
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

/** Whether the pane shows a `<terminal-view>`, whose header has its own close button. */
function mountsTerminalView(
  host: TerminalSplitViewHost,
  pane: Exclude<TerminalPane, { type: 'native' }>,
  mountedWorkers: Set<string> | undefined,
): boolean {
  if (pane.type === 'run') return runHasActiveWorkspace(host, pane.runId);
  if (pane.type === 'slot') return Boolean(pane.slotId);
  return canRenderWorker(host, encodeWorkerTerminalRef(pane.ref), mountedWorkers);
}

function renderRunPaneContent(
  host: TerminalSplitViewHost,
  pane: Extract<TerminalPane, { type: 'run' }>,
  focused: boolean,
  resolved?: ResolvedContextSelection,
) {
  const { runId } = pane;
  if (runHasActiveWorkspace(host, runId)) {
    return renderContextTerminal(host, runId, focused, '', resolved);
  }
  const cleaned = host._runs.find((run) => run.id === runId)?.reviewWorkspace?.cleanedAt;
  return html`<div class="empty-slot">
    ${cleaned ? 'This worktree has been cleaned up.' : 'Worktree unavailable.'}
    <a href=${`#run/${encodeURIComponent(runId)}`}>Open run and saved review</a
    ><button @click=${() => closeUnmountedPane(host, pane)}>Close</button>
  </div>`;
}

function renderWorkerPaneContent(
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
      .quietChrome=${!focused}
      @terminal-close=${(e: CustomEvent) => handleTerminalClose(host, e)}
    ></terminal-view>`,
  );
}

interface PaneRenderContext {
  attention: SessionAttentionStatus;
  workerScope: string;
  mountedWorkers: Set<string> | undefined;
  paneKeys: PaneKeys;
  focused: boolean;
  resolvedContext?: ResolvedContextSelection;
}

function renderPaneContent(
  host: TerminalSplitViewHost,
  pane: TerminalPane,
  ctx: PaneRenderContext,
) {
  const { focused } = ctx;
  if (pane.type === 'native') {
    return renderNativeGridPane(host, pane.ref, ctx.attention, ctx.paneKeys, focused);
  }
  if (pane.type === 'run') return renderRunPaneContent(host, pane, focused, ctx.resolvedContext);
  if (pane.type === 'worker') {
    return renderWorkerPaneContent(host, pane, ctx.workerScope, ctx.mountedWorkers, focused);
  }
  if (pane.slotId) {
    return renderContextTerminal(
      host,
      currentRunIdForSlot(pane.slotId),
      focused,
      pane.slotId,
      ctx.resolvedContext,
    );
  }
  return html`<div class="empty-slot">Select a slot</div>`;
}

export function buildSplitViewPanes(host: TerminalSplitViewHost) {
  const max = maxSplitSlots(host);
  const slotsToShow = host._selectedSlots.slice(0, max);
  // Chat panes first in canonical URL order; only chat-only grids reorder (see pane-arrange).
  const naturalPanes: TerminalPane[] = [
    ...host._selectedNativeSessions.map((ref) => ({ type: 'native' as const, ref })),
    ...host._selectedRuns.map((runId) => ({ type: 'run' as const, runId })),
    ...host._selectedWorkers.map((ref) => ({ type: 'worker' as const, ref })),
    ...slotsToShow.map((slotId, index) => ({ type: 'slot' as const, slotId, index })),
  ];
  return { max, slotsToShow, allPanes: naturalPanes, panes: naturalPanes.slice(0, max) };
}

export function renderSplitViewGrid(
  host: TerminalSplitViewHost,
  { panes }: Pick<ReturnType<typeof buildSplitViewPanes>, 'panes'>,
) {
  const activeExpandedPane =
    host._expandedPane && panes.some((pane) => splitPaneKey(pane) === host._expandedPane)
      ? host._expandedPane
      : null;
  const paneCount = activeExpandedPane ? 1 : panes.length || 1;
  const workerScope = JSON.stringify([getResourceWorkspaceKey(), gateway.resourceConnectionId]);
  // Keep the current view during a routine reread of held inventory. A
  // missing exact session or a failed observation cannot retain the PTY.
  const mountedWorkers =
    host._workerObservation.status === 'stale' &&
    !heldDataIsSaved(host._workerObservation) &&
    gateway.connectionState === 'connected' &&
    host.workerQuery.belongsToWorkspace &&
    host._renderedWorkerScope === workerScope
      ? new Set(
          Array.from(
            host.renderRoot.querySelectorAll('terminal-view'),
            (view) => view.workerRefJson,
          ),
        )
      : undefined;
  host._renderedWorkerScope = workerScope;

  const isEmptyAndHydrating =
    host._availableSlots.length === 0 &&
    host._selectedSlots.filter(Boolean).length === 0 &&
    host._selectedWorkers.length === 0 &&
    host._selectedRuns.length === 0 &&
    host._selectedNativeSessions.length === 0 &&
    host._hydrating;
  if (isEmptyAndHydrating) {
    return html`<farm-hydrating message="Loading fleet data…"></farm-hydrating>`;
  }

  const attentionCtx = buildAttentionLookupContext(host);
  const paneKeys: PaneKeys = {
    visible: panes.map(splitPaneKey),
    reorderable: chatOnlyReorderable(panes.map((pane) => pane.type)),
  };
  host._paneMountOrder = stableMountOrder(host._paneMountOrder, paneKeys.visible);
  const focusedKey = resolveFocusedPane(paneKeys.visible, host._focusedPane, activeExpandedPane);
  const focusPane = (key: string) => {
    if (host._focusedPane !== key) host._focusedPane = key;
  };

  return html`<div
    class="grid ${activeExpandedPane ? 'expanded' : ''}"
    style="${activeExpandedPane ? '' : splitGridStyle(host, paneCount)}"
  >
    ${repeat(sortByKeys(panes, host._paneMountOrder, splitPaneKey), splitPaneKey, (pane) => {
      const attention = classifyPaneAttention(pane, attentionCtx);
      const key = splitPaneKey(pane);
      const drop = paneDropHandlers(host, key, paneKeys);
      const tintKey = paneTintKey(
        pane,
        pane.type === 'slot'
          ? attentionCtx.slots.find((slot) => slot.slot === pane.slotId)
          : undefined,
      );
      const tint = tintKey ? host._sessionTints[tintKey] : undefined;
      const focused = key === focusedKey;
      const resolvedContext =
        pane.type === 'run'
          ? resolveContextForPane(host, pane.runId)
          : pane.type === 'slot' && pane.slotId
            ? resolveContextForPane(host, currentRunIdForSlot(pane.slotId), pane.slotId)
            : undefined;
      return html`<div
        class="pane-slot split-pane"
        data-pane-key=${key}
        data-pane-focused=${focused ? 'true' : 'false'}
        data-pane-drag=${paneDragState(host, key)}
        data-pane-attention=${attention.kind}
        data-session-tint=${tint ?? nothing}
        style=${`order:${paneKeys.visible.indexOf(key)};${sessionTintStyle(tint)}`}
        ?hidden=${Boolean(activeExpandedPane && key !== activeExpandedPane)}
        @dragover=${drop.dragover}
        @drop=${drop.drop}
        @pointerdown=${() => focusPane(key)}
        @focusin=${() => focusPane(key)}
      >
        ${pane.type === 'native'
          ? nothing
          : renderPaneArrangeBar(
              host,
              key,
              tintKey,
              terminalPaneName(pane, host._runs),
              resolvedContext?.nativeWorker ? 'chat' : 'tmux',
              mountsTerminalView(host, pane, mountedWorkers)
                ? undefined
                : () => closeUnmountedPane(host, pane),
            )}
        ${renderPaneContent(host, pane, {
          attention,
          workerScope,
          mountedWorkers,
          paneKeys,
          focused,
          resolvedContext,
        })}
      </div>`;
    })}
  </div>`;
}

function paneDragState(host: TerminalSplitViewHost, key: string) {
  if (!host._draggingPane) return nothing;
  return host._draggingPane === key ? 'source' : 'target';
}
