import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { repeat } from 'lit/directives/repeat.js';

import { sourceObservationAge } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { getState } from '../../../state.js';
import { hashParams } from '../../../utils/url-state.js';
import { renderSessionsWorkbenchToggleButton } from '../../sessions/workbench-toggle.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import { renderRunnerModelBadge } from '../../shared/runner-model-badge-render.js';
import { resolveSplitViewContextSelection } from '../split-view-context-model.js';
import {
  encodeNativePaneKey,
  encodeWorkerTerminalRef,
  type LayoutMode,
  type NativeSessionPaneRef,
  resolveNativePaneHeaderInfo,
  selectWorkspaceRuns,
  shouldRenderWorkerTerminal,
  type TerminalPane,
} from '../split-view-model.js';

import {
  classifyPaneAttention,
  classifySlotAttention,
  type SessionAttentionStatus,
} from './attention-model.js';
import {
  addSlotSelector,
  closeAllDisplayedPanes,
  closeNativePane,
  handleLayoutChange,
  handlePaneExpand,
  handleSlotChange,
  handleTerminalClose,
  openRunPane,
  openWatchlist,
  removeSlot,
  showActiveRuns,
  showPinnedSlots,
} from './pane-actions-controller.js';
import {
  paneDropHandlers,
  type PaneKeys,
  renderPaneArrangeBar,
  renderPaneMoveControls,
  renderSessionTintPicker,
} from './pane-arrange.js';
import { chatOnlyReorderable, sortByKeys, stableMountOrder } from './pane-order.js';
import { saveSplitViewPreferences } from './persistence-controller.js';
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

function renderNativeGridPane(
  host: TerminalSplitViewHost,
  ref: NativeSessionPaneRef,
  attention: SessionAttentionStatus,
  paneKeys: PaneKeys,
) {
  const info = resolveNativePaneHeaderInfo(ref, host._nativeSessions, host._copilotSession);
  const identity = nativePaneIdentity(
    ref,
    host._nativeSessions,
    host._copilotSession,
    info.isCopilot,
  );
  const paneKey = encodeNativePaneKey(ref);
  const expanded = host._expandedPane === paneKey;
  const showAttentionBadge = attention.kind === 'needs-input' || attention.kind === 'stalled';
  return html`<section
    class="native-grid-pane"
    data-native-grid-pane=${ref.sessionId}
    data-pane-attention=${attention.kind}
  >
    <header class="native-pane-header">
      ${renderPaneMoveControls(host, paneKey, paneKeys, identity.name)}
      <span class="session-kind-badge ${info.isCopilot ? 'copilot' : 'native'}"
        >${info.isCopilot ? nothing : renderChatGlyph(10)}${info.badge}</span
      >
      <span class="native-pane-title" title=${info.title}
        ><span class="session-name" data-testid="pane-session-name">${identity.name}</span></span
      >
      ${renderRunnerModelBadge(identity, '')}
      ${showAttentionBadge
        ? html`<span
            class="pane-attention-badge ${attention.kind}"
            data-testid="native-pane-attention-badge"
            title=${attention.detail ?? attention.label}
          >
            ${attention.label}
          </span>`
        : nothing}
      <span class="native-pane-status" style="--pane-status-color:${info.statusColor}">
        <span class="native-pane-status-dot"></span>${info.statusLabel}
      </span>
      <span class="native-pane-node"
        >${ref.executionNodeId}${identity.folder ? ` · ${identity.folder}` : ''}</span
      >
      <div class="native-pane-actions">
        ${renderSessionTintPicker(host, paneKey, identity.name, 'pane')}
        <workspace-pin
          .nativeSessionId=${ref.sessionId}
          .executionNodeId=${ref.executionNodeId}
          .workspaceScope=${getResourceWorkspaceKey() ?? ''}
          .label=${info.pinLabel}
        ></workspace-pin>
        <button
          type="button"
          class="worker-chip-btn"
          title=${expanded ? 'Restore split layout' : 'Expand pane'}
          @click=${() => {
            host._expandedPane = expanded ? null : paneKey;
          }}
        >
          ${expanded ? '⤡' : '⤢'}
        </button>
        <a class="worker-chip-btn" href=${info.href}>Open full</a>
        <button
          type="button"
          class="worker-chip-btn danger"
          data-remove-native-pane=${ref.sessionId}
          title="Remove pane from grid"
          @click=${() => closeNativePane(host, ref)}
        >
          Remove
        </button>
      </div>
    </header>
    <native-session-view
      compact
      ?fixedTarget=${info.isCopilot}
      navigationRoute=${info.isCopilot ? 'copilot' : 'terminal'}
      .initialSessionId=${ref.sessionId}
      .initialExecutionNodeId=${ref.executionNodeId}
    ></native-session-view>
  </section>`;
}

function renderContextTerminal(host: TerminalSplitViewHost, runId: string, slotId = '') {
  const key = `${slotId}/${runId}`;
  const sel = resolveSplitViewContextSelection({
    contexts: host._runs.find((c) => c.id === runId)?.agentContexts ?? [],
    slots: getState().fleet?.slots,
    runId,
    slotId: slotId || undefined,
    selectedContextId: host._selectedContexts[key],
    hashContextId: hashParams().get('run') === runId ? (hashParams().get('contextId') ?? '') : '',
  });
  return html`<terminal-view
    .slotId=${slotId}
    .runId=${runId}
    .contextId=${sel.contextId}
    .role=${sel.role}
    .nativeWorkers=${sel.tabs}
    .nativeWorker=${sel.nativeWorker}
    .bareSession=${sel.bareSession}
    @native-context-selected=${(event: CustomEvent<{ contextId: string | null }>) => {
      host._selectedContexts = { ...host._selectedContexts, [key]: event.detail.contextId ?? '' };
    }}
    @terminal-expand=${(e: CustomEvent<{ slotId?: string; runId?: string }>) =>
      handlePaneExpand(host, e)}
    @terminal-close=${(e: CustomEvent) => handleTerminalClose(host, e)}
  ></terminal-view>`;
}

export function renderSplitViewToolbar(
  host: TerminalSplitViewHost,
  slotsToShow: string[],
  allPanesCount: number,
  max: number,
) {
  const attentionCtx = buildAttentionLookupContext(host);
  const displayedCount = Math.min(allPanesCount, max);
  return html`
    <div class="toolbar">
      <span class="toolbar-label">Sessions</span>
      <a class="layout-btn" data-testid="terminal-new" href="#terminal?view=new&transport=native"
        >New session</a
      >
      <a class="layout-btn" data-testid="sessions-run-list-link" href="#sessions?kind=run"
        >Run list</a
      >
      ${repeat(
        slotsToShow.map((_, i) => i),
        (i) => i,
        (i) => {
          const slotId = host._selectedSlots[i] || '';
          const slotStatus = slotId
            ? attentionCtx.slots.find((candidate) => candidate.slot === slotId)
            : undefined;
          const attention = slotId
            ? classifySlotAttention(slotStatus, attentionCtx.runs, {
                nativeSessions: attentionCtx.nativeSessions,
                nativeActivity: attentionCtx.nativeActivity,
                nowMs: attentionCtx.nowMs,
              })
            : null;
          const dotTitle = attention
            ? `${slotId}: ${attention.label}${attention.detail ? ` — ${attention.detail}` : ''}`
            : '';
          return html`
            <div class="slot-selector-group">
              ${attention
                ? html`<span
                    class="pane-attention-dot ${attention.kind}"
                    data-pane-attention-dot=${attention.kind}
                    role="img"
                    title=${dotTitle}
                    aria-label=${dotTitle}
                  ></span>`
                : nothing}
              <select
                class="slot-select"
                .value=${slotId}
                @change=${(e: Event) => handleSlotChange(host, i, e)}
              >
                <option value="">-- select slot --</option>
                ${host._availableSlots.map(
                  (s) => html`<option value=${s} ?selected=${slotId === s}>${s}</option>`,
                )}
              </select>
              <button
                class="close-slot-btn"
                title="Remove terminal"
                @click=${() => removeSlot(host, i)}
              >
                x
              </button>
            </div>
          `;
        },
      )}
      ${!host._expandedPane && allPanesCount < max
        ? html` <button class="layout-btn" @click=${() => addSlotSelector(host)}>+</button> `
        : ''}
      <button class="layout-btn" @click=${() => showActiveRuns(host)}>Active Runs</button>
      <button class="layout-btn" @click=${() => showPinnedSlots(host)}>Pinned</button>
      <button class="layout-btn" @click=${() => openWatchlist(host)}>Watchlist</button>
      ${renderSessionsWorkbenchToggleButton()}
      ${displayedCount > 0
        ? html`<button
            type="button"
            class="layout-btn danger"
            data-testid="sessions-close-all"
            title="Close all displayed session panes (Alt+Shift+W)"
            @click=${() => closeAllDisplayedPanes(host)}
          >
            Close all (${displayedCount})
          </button>`
        : nothing}
      <div class="layout-btns">
        ${(['auto', '1x1', '2x1', '2x2', '3x2', '4x2'] as LayoutMode[]).map(
          (l) => html`
            <button
              class="layout-btn ${host._layout === l ? 'active' : ''}"
              @click=${() => handleLayoutChange(host, l)}
            >
              ${l}
            </button>
          `,
        )}
      </div>
    </div>
  `;
}

export function renderWorktreeReviewsPanel(host: TerminalSplitViewHost) {
  const workspaceRuns = selectWorkspaceRuns(host._runs, host._globalFilters);
  return html`
    ${host.activeRunsQuery.state.error
      ? html`<div class="worker-error">
          Could not load worktree reviews: ${host.activeRunsQuery.state.error.message}
        </div>`
      : nothing}
    ${heldDataIsSaved(host.activeRunsQuery.state)
      ? html`<div>
          Saved worktree reviews, ${sourceObservationAge(host.activeRunsQuery.state.observedAt)}.
        </div>`
      : nothing}
    ${workspaceRuns.length
      ? html`<div class="worker-panel" data-testid="workspace-terminals">
          <div class="worker-panel-title">Worktree reviews</div>
          <div class="worker-list">
            ${workspaceRuns.map(
              (run) =>
                html`<div class="worker-chip live">
                  <workspace-pin .runId=${run.id} .label=${run.ticketOrPr}></workspace-pin>
                  <div class="worker-chip-title">${run.ticketOrPr}</div>
                  <div class="worker-chip-actions">
                    <button
                      class="worker-chip-btn"
                      data-run-id=${run.id}
                      @click=${() => openRunPane(host, run.id)}
                    >
                      Open terminal
                    </button>
                    <a class="worker-chip-btn" href=${`#run/${encodeURIComponent(run.id)}`}
                      >Workspace</a
                    >
                  </div>
                  <div class="worker-chip-meta">
                    ${run.reviewWorkspace!.machine} · ${run.status}
                  </div>
                </div>`,
            )}
          </div>
        </div>`
      : ''}
  `;
}

function renderRunPaneContent(host: TerminalSplitViewHost, runId: string) {
  const hasActiveWorkspace = host._runs.some(
    (run) => run.id === runId && run.reviewWorkspace && !run.reviewWorkspace.cleanedAt,
  );
  if (hasActiveWorkspace) {
    return renderContextTerminal(host, runId);
  }
  const cleaned = host._runs.find((run) => run.id === runId)?.reviewWorkspace?.cleanedAt;
  return html`<div class="empty-slot">
    ${cleaned ? 'This worktree has been cleaned up.' : 'Worktree unavailable.'}
    <a href=${`#run/${encodeURIComponent(runId)}`}>Open run and saved review</a
    ><button
      @click=${() => {
        host._selectedRuns = host._selectedRuns.filter((id) => id !== runId);
        host._expandedPane = null;
        saveSplitViewPreferences(host);
      }}
    >
      Close
    </button>
  </div>`;
}

function renderWorkerPaneContent(
  host: TerminalSplitViewHost,
  pane: Extract<TerminalPane, { type: 'worker' }>,
  workerScope: string,
  mountedWorkers: Set<string> | undefined,
) {
  const encodedRef = encodeWorkerTerminalRef(pane.ref);
  const canRender = shouldRenderWorkerTerminal({
    ready: host.workerQuery.ready,
    status: host._workerObservation.status,
    targetPresent: host._workerSessions.has(encodedRef),
    mountedOnCurrentConnection: mountedWorkers?.has(encodedRef) ?? false,
  });
  if (!canRender) {
    return html`<div class="empty-slot">
      Saved terminal selection. Wait for current worker inventory before connecting.
    </div>`;
  }
  return keyed(
    workerScope,
    html`<terminal-view
      .canAttachWorker=${host._hasCurrentWorkerSession(pane.ref)
        ? host._hasCurrentWorkerSession
        : waitForCurrentWorkerInventory}
      .workerRefJson=${encodedRef}
      @terminal-close=${(e: CustomEvent) => handleTerminalClose(host, e)}
    ></terminal-view>`,
  );
}

function renderPaneContent(
  host: TerminalSplitViewHost,
  pane: TerminalPane,
  attention: SessionAttentionStatus,
  workerScope: string,
  mountedWorkers: Set<string> | undefined,
  paneKeys: PaneKeys,
) {
  if (pane.type === 'native') return renderNativeGridPane(host, pane.ref, attention, paneKeys);
  if (pane.type === 'run') return renderRunPaneContent(host, pane.runId);
  if (pane.type === 'worker') {
    return renderWorkerPaneContent(host, pane, workerScope, mountedWorkers);
  }
  if (pane.slotId) {
    return renderContextTerminal(host, currentRunIdForSlot(pane.slotId), pane.slotId);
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
      return html`<div
        class="pane-slot split-pane"
        data-pane-key=${key}
        data-pane-drag=${paneDragState(host, key)}
        data-pane-attention=${attention.kind}
        data-session-tint=${tint ?? nothing}
        style=${`order:${paneKeys.visible.indexOf(key)};${sessionTintStyle(tint)}`}
        ?hidden=${Boolean(activeExpandedPane && key !== activeExpandedPane)}
        @dragover=${drop.dragover}
        @drop=${drop.drop}
      >
        ${pane.type === 'native'
          ? nothing
          : renderPaneArrangeBar(host, key, tintKey, terminalPaneName(pane, host._runs))}
        ${renderPaneContent(host, pane, attention, workerScope, mountedWorkers, paneKeys)}
      </div>`;
    })}
  </div>`;
}

function paneDragState(host: TerminalSplitViewHost, key: string) {
  if (!host._draggingPane) return nothing;
  return host._draggingPane === key ? 'source' : 'target';
}
