import { html, nothing } from 'lit';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  RunListRow,
  TmuxWorkerRef,
  TmuxWorkerSummary,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';
import { tmuxWorkerRefsMatch } from '@farmslot/protocol';

import '../../shared/runner-model-badge.js';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { defaultNativeSessionPinLabel } from '../../../utils/pinned-slots.js';
import { resolveRunEngine } from '../../runs/run-utils.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import {
  encodeNativePaneKey,
  nativeSessionHref,
  type NativeSessionPaneRef,
  nativeSessionTitle,
  sameNativeSessionPane,
  watchEntryDescription,
  watchEntryTitle,
  workerDescription,
  workerTitle,
} from '../split-view-model.js';

import { classifyTmuxWorkerAttention, type SessionAttentionStatus } from './attention-model.js';
import {
  closeWorkerPane,
  endWorkerSession,
  openRunPane,
  openSlotPane,
  openWorkerPane,
  removeWatchEntry,
  toggleNativePane,
  toggleWorkerWatch,
} from './pane-actions-controller.js';
import { renderSessionTintPicker } from './pane-arrange.js';
import { splitPaneKey } from './selectors.js';
import { cwdFolder, nativeSessionIdentity } from './session-identity.js';
import { type SessionTintId, sessionTintStyle } from './session-tint.js';
import type { TerminalSplitViewHost } from './types.js';

function cardAttentionClass(attention?: SessionAttentionStatus): string {
  if (!attention) return '';
  if (attention.kind === 'needs-input') return 'needs-attention';
  if (attention.kind === 'stalled') return 'attention-stalled';
  return '';
}

/** Tint attributes shared by every session card; the same key tints the tiled pane. */
function cardTint(host: TerminalSplitViewHost, key: string) {
  const tint: SessionTintId | undefined = host._sessionTints[key];
  return { attr: tint ?? nothing, style: sessionTintStyle(tint) };
}

function renderCardAttentionBadge(attention?: SessionAttentionStatus) {
  if (!attention || (attention.kind !== 'needs-input' && attention.kind !== 'stalled')) {
    return nothing;
  }
  return html`<span
    class="card-attention-badge ${attention.kind}"
    title=${attention.detail ?? attention.label}
  >
    ${attention.label}
  </span>`;
}

export function renderPinnedCopilotCard(
  host: TerminalSplitViewHost,
  copilot: CopilotRuntimeSession,
  attention?: SessionAttentionStatus,
) {
  const target = copilot.nativeSession?.sessionId
    ? {
        sessionId: copilot.nativeSession.sessionId,
        executionNodeId: copilot.nativeSession.executionNodeId ?? 'local',
        label: 'Co-Pilot',
        copilot: true,
      }
    : null;
  const tiled = Boolean(
    target && host._selectedNativeSessions.some((item) => sameNativeSessionPane(item, target)),
  );
  const tint = target ? cardTint(host, encodeNativePaneKey(target)) : undefined;
  return html`<div
    class="worker-chip live copilot-pinned ${cardAttentionClass(attention)}"
    data-testid="sessions-pinned-copilot"
    data-session-tint=${tint?.attr ?? nothing}
    style=${tint?.style ?? ''}
  >
    <span class="session-kind-badge copilot">Co-Pilot</span>
    <div class="worker-chip-title">
      <span class="session-name">Co-Pilot</span> ${renderCardAttentionBadge(attention)}
    </div>
    <div class="session-identity">
      <runner-model-badge
        .runner=${copilot.runner ?? ''}
        .model=${copilot.model ?? ''}
        .effort=${copilot.effort ?? ''}
      ></runner-model-badge>
      <span class="session-state">${copilot.status}</span>
    </div>
    <div class="worker-chip-actions">
      ${target
        ? html`<button
              type="button"
              class="worker-chip-btn ${tiled ? 'active' : ''}"
              data-testid="sessions-watch-copilot"
              @click=${() => toggleNativePane(host, target)}
            >
              ${tiled ? 'Hide pane' : 'Tile inline'}
            </button>
            <workspace-pin
              .nativeSessionId=${target.sessionId}
              .executionNodeId=${target.executionNodeId}
              .workspaceScope=${getResourceWorkspaceKey() ?? ''}
              .label=${'Co-Pilot'}
            ></workspace-pin>`
        : nothing}
      <a class="worker-chip-btn ${target ? '' : 'active'}" href="#copilot">Open full</a>
      ${target
        ? renderSessionTintPicker(host, encodeNativePaneKey(target), 'Co-Pilot', 'card')
        : nothing}
    </div>
  </div>`;
}

export function renderNativeSessionCard(
  host: TerminalSplitViewHost,
  session: NativeSessionInfo,
  attention?: SessionAttentionStatus,
) {
  const title = nativeSessionTitle(session);
  const live = ['starting', 'running', 'idle', 'waiting'].includes(session.state);
  const pinLabel = defaultNativeSessionPinLabel(session);
  const paneRef: NativeSessionPaneRef = {
    sessionId: session.id,
    executionNodeId: session.executionNodeId,
    label: pinLabel,
  };
  const tiled = host._selectedNativeSessions.some((item) => sameNativeSessionPane(item, paneRef));
  const identity = nativeSessionIdentity(session);
  const tintKey = encodeNativePaneKey(paneRef);
  const tint = cardTint(host, tintKey);
  return html`<div
    class="worker-chip ${live ? 'live' : 'stale'} ${cardAttentionClass(attention)}"
    data-native-session=${session.id}
    data-session-tint=${tint.attr}
    style=${tint.style}
  >
    <span class="session-kind-badge native">${renderChatGlyph(10)}Chat</span>
    <div class="worker-chip-title" title=${title}>
      <span class="session-name" data-testid="session-card-name">${identity.name}</span>
      ${renderCardAttentionBadge(attention)}
    </div>
    <div class="session-identity">
      <runner-model-badge .runner=${identity.runner} .model=${identity.model}></runner-model-badge>
      <span class="session-state">${session.state}</span>
    </div>
    <div class="worker-chip-meta" title=${session.cwd}>
      ${session.executionNodeId} · ${session.cwd}
    </div>
    <div class="worker-chip-actions">
      <button
        type="button"
        class="worker-chip-btn ${tiled ? 'active' : ''}"
        data-watch-native=${session.id}
        @click=${() => toggleNativePane(host, paneRef)}
      >
        ${tiled ? 'Hide pane' : 'Tile inline'}
      </button>
      <workspace-pin
        .nativeSessionId=${session.id}
        .executionNodeId=${session.executionNodeId}
        .workspaceScope=${getResourceWorkspaceKey() ?? ''}
        .label=${pinLabel}
      ></workspace-pin>
      <a class="worker-chip-btn" href=${nativeSessionHref(session)}>Open full</a>
      ${renderSessionTintPicker(host, tintKey, identity.name, 'card')}
    </div>
  </div>`;
}

export function renderAttentionRunCard(
  host: TerminalSplitViewHost,
  run: RunListRow,
  attention: SessionAttentionStatus,
) {
  const hasReviewWorkspace = Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt);
  const canOpen = Boolean(run.slotId || hasReviewWorkspace);
  const tiled =
    host._selectedRuns.includes(run.id) ||
    Boolean(run.slotId && host._selectedSlots.includes(run.slotId));
  const title = run.slotId ? `${run.slotId} · ${run.ticketOrPr}` : run.ticketOrPr;
  const engine = resolveRunEngine(run);
  const tintKey = splitPaneKey(
    hasReviewWorkspace || !run.slotId
      ? { type: 'run', runId: run.id }
      : { type: 'slot', slotId: run.slotId, index: 0 },
  );
  const tint = cardTint(host, tintKey);
  return html`<div
    class="worker-chip live ${cardAttentionClass(attention)}"
    data-attention-run=${run.id}
    data-session-tint=${tint.attr}
    style=${tint.style}
  >
    <span class="session-kind-badge run">Run</span>
    <div class="worker-chip-title" title=${title}>
      <span class="session-name">${title}</span> ${renderCardAttentionBadge(attention)}
    </div>
    <div class="session-identity">
      <runner-model-badge
        .runner=${engine.runner ?? ''}
        .model=${engine.model ?? ''}
      ></runner-model-badge>
    </div>
    <div class="worker-chip-meta" title=${attention.detail ?? run.status}>
      ${run.project} · ${run.status}${attention.detail ? ` · ${attention.detail}` : ''}
    </div>
    <div class="worker-chip-actions">
      ${canOpen
        ? html`<button
            type="button"
            class="worker-chip-btn ${tiled ? 'active' : ''}"
            @click=${() =>
              hasReviewWorkspace
                ? openRunPane(host, run.id)
                : run.slotId && openSlotPane(host, run.slotId)}
          >
            ${tiled ? 'Focus pane' : 'Open terminal'}
          </button>`
        : nothing}
      <a class="worker-chip-btn" href=${`#run/${encodeURIComponent(run.id)}`}>Open run</a>
      ${renderSessionTintPicker(host, tintKey, title, 'card')}
    </div>
  </div>`;
}

function renderSessionCard(
  host: TerminalSplitViewHost,
  ref: TmuxWorkerRef,
  title: string,
  description: string,
  worker: TmuxWorkerSummary | undefined,
  watched: boolean,
  toggleWatch: () => void,
) {
  const open = host._selectedWorkers.some((selected) => tmuxWorkerRefsMatch(selected, ref));
  const ending = host._endingSession === `${ref.nodeId}:${ref.session}`;
  const cannotEnd =
    !gateway.isGlobalAdmin || !worker?.canEndSession || !worker.pid || Boolean(host._endingSession);
  // A paced reread still blocks the action, but native disabling would drop focus.
  const endDisabled = cannotEnd || !host._workerInventoryVerified || !host.workerQuery.actable;
  const attention = classifyTmuxWorkerAttention(worker);
  const tintKey = splitPaneKey({ type: 'worker', ref });
  const tint = cardTint(host, tintKey);
  return html`<div
    data-session=${ref.session}
    class="worker-chip ${worker ? 'live' : 'stale'} ${cardAttentionClass(attention)}"
    data-session-tint=${tint.attr}
    style=${tint.style}
  >
    <button
      class="worker-chip-btn ${watched ? 'pinned' : ''}"
      title=${watched ? 'Remove from watchlist' : 'Add to watchlist'}
      @click=${toggleWatch}
    >
      ${watched ? '★' : '☆'}
    </button>
    <div class="worker-chip-title" title=${title}>
      <span class="session-name">${title}</span> ${renderCardAttentionBadge(attention)}
    </div>
    <div class="session-identity">
      ${worker?.linkedRunner
        ? html`<runner-model-badge .runner=${worker.linkedRunner}></runner-model-badge>`
        : nothing}
      <span class="session-state">${worker?.status.label ?? 'Unavailable'}</span>
    </div>
    <div class="worker-chip-meta" title=${description}>
      ${ref.nodeId}${worker?.cwd ? ` · ${cwdFolder(worker.cwd)}` : ''}
    </div>
    <div class="worker-chip-actions">
      <button
        class="worker-chip-btn ${open ? 'active' : ''}"
        @click=${() => (open ? closeWorkerPane(host, ref) : openWorkerPane(host, ref))}
      >
        ${open ? 'Hide terminal' : 'Open terminal'}
      </button>
      ${worker?.linkedSlotId
        ? html`<workspace-pin .slotId=${worker.linkedSlotId}></workspace-pin
            ><a class="worker-chip-btn" href=${`#slot/${worker.linkedSlotId}`}>Workspace</a>`
        : worker?.linkedRunId
          ? html`<workspace-pin
                .runId=${worker.linkedRunId}
                .label=${host._runs.find((run) => run.id === worker.linkedRunId)?.ticketOrPr ?? ''}
              ></workspace-pin
              ><a class="worker-chip-btn" href=${`#run/${worker.linkedRunId}`}>Workspace</a>`
          : html`<button
              class="worker-chip-btn danger"
              data-end-session=${ref.session}
              ?disabled=${endDisabled}
              aria-disabled=${endDisabled || !host._hasCurrentWorkerSession(ref)}
              title=${!gateway.isGlobalAdmin
                ? 'Only a farm administrator can end sessions'
                : worker?.canEndSession
                  ? 'Stop every pane in this session'
                  : 'Session termination requires current inventory from an updated gateway'}
              @click=${() => worker && endWorkerSession(host, worker)}
            >
              ${ending ? 'Ending…' : 'End session'}
            </button>`}
      ${renderSessionTintPicker(host, tintKey, title, 'card')}
    </div>
  </div>`;
}

export function renderWatchEntry(host: TerminalSplitViewHost, entry: TmuxWorkerWatchEntry) {
  return renderSessionCard(
    host,
    entry.ref,
    watchEntryTitle(entry),
    watchEntryDescription(entry),
    entry.worker,
    true,
    () => removeWatchEntry(host, entry),
  );
}

export function renderLiveWorker(host: TerminalSplitViewHost, worker: TmuxWorkerSummary) {
  return renderSessionCard(
    host,
    worker.ref,
    workerTitle(worker),
    workerDescription(worker),
    worker,
    false,
    () => toggleWorkerWatch(host, worker),
  );
}
