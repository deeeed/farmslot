// Rail rows pinned above the grouped directory (Co-Pilot, runs matching an attention filter) and
// the tmux row actions every layout shares.
import { html, nothing } from 'lit';

import type {
  CopilotRuntimeSession,
  RunListRow,
  TmuxWorkerRef,
  TmuxWorkerSummary,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { renderLiveSubagents } from '../../shared/live-subagents.js';
import { encodeNativePaneKey, sameNativeSessionPane } from '../split-view-model.js';

import type { SessionAttentionStatus } from './attention-model.js';
import {
  endWorkerSession,
  openRunPane,
  openSlotPane,
  toggleNativePane,
} from './pane-actions-controller.js';
import { renderSessionTintPicker } from './pane-arrange.js';
import { runTintKey } from './session-identity.js';
import { sessionTintStyle } from './session-tint.js';
import type { TerminalSplitViewHost } from './types.js';

export function attentionTone(attention: SessionAttentionStatus | undefined): string {
  if (!attention) return 'running';
  return attention.kind === 'working' ? 'running' : attention.kind;
}

export function renderAttentionBadge(attention: SessionAttentionStatus | undefined) {
  if (!attention || (attention.kind !== 'needs-input' && attention.kind !== 'stalled')) {
    return nothing;
  }
  const detail = attention.detail ?? attention.label;
  return html`<span
    class="dir-badge ${attention.kind}"
    aria-label=${detail}
    data-tooltip=${detail}
    data-tooltip-pos="bottom"
    >${attention.label}</span
  >`;
}

export function renderPinnedCopilotRow(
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
  const session =
    target &&
    host._nativeSessions.find(
      (item) => item.id === target.sessionId && item.executionNodeId === target.executionNodeId,
    );
  const tint = target ? host._sessionTints[encodeNativePaneKey(target)] : undefined;
  return html`<div
    class="dir-row pinned ${tiled ? 'tiled' : ''}"
    data-testid="sessions-pinned-copilot"
    data-session-tint=${tint ?? nothing}
    style=${sessionTintStyle(tint)}
  >
    ${target
      ? html`<button
          type="button"
          class="dir-row-main"
          data-testid="sessions-watch-copilot"
          aria-pressed=${tiled ? 'true' : 'false'}
          title=${tiled ? 'Hide the Co-Pilot pane' : 'Tile the Co-Pilot inline'}
          @click=${() => toggleNativePane(host, target)}
        >
          <span class="dir-dot ${attentionTone(attention)}" aria-hidden="true"></span>
          <span class="dir-row-title"><span class="session-name">Co-Pilot</span></span>
          ${renderAttentionBadge(attention)}
          <span class="dir-kind copilot">co-pilot</span>
          <span class="dir-row-meta">${copilot.status}</span>
        </button>`
      : html`<a class="dir-row-main" href="#copilot">
          <span class="dir-dot ${attentionTone(attention)}" aria-hidden="true"></span>
          <span class="dir-row-title"><span class="session-name">Co-Pilot</span></span>
          <span class="dir-row-meta">${copilot.status}</span>
        </a>`}
    <span class="dir-row-actions">
      ${target
        ? html`<workspace-pin
              compact
              tooltipPos="bottom-end"
              .nativeSessionId=${target.sessionId}
              .executionNodeId=${target.executionNodeId}
              .workspaceScope=${getResourceWorkspaceKey() ?? ''}
              .label=${'Co-Pilot'}
            ></workspace-pin>
            ${renderSessionTintPicker(host, encodeNativePaneKey(target), 'Co-Pilot', 'card')}`
        : nothing}
      <a
        class="dir-action"
        href="#copilot"
        aria-label="Open Co-Pilot"
        data-tooltip="Open Co-Pilot"
        data-tooltip-pos="bottom-end"
        >Open</a
      >
    </span>
    ${session ? renderLiveSubagents(session, 'sessions') : nothing}
  </div>`;
}

export function renderAttentionRunRow(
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
  const tintKey = runTintKey(run.id);
  const tint = host._sessionTints[tintKey];
  const open = () =>
    hasReviewWorkspace ? openRunPane(host, run.id) : run.slotId && openSlotPane(host, run.slotId);
  return html`<div
    class="dir-row pinned ${tiled ? 'tiled' : ''}"
    data-attention-run=${run.id}
    data-session-tint=${tint ?? nothing}
    style=${sessionTintStyle(tint)}
  >
    <button
      type="button"
      class="dir-row-main"
      ?disabled=${!canOpen}
      aria-pressed=${tiled ? 'true' : 'false'}
      title=${`${title} · ${run.project} · ${run.status}${attention.detail ? ` · ${attention.detail}` : ''}`}
      @click=${open}
    >
      <span class="dir-dot ${attentionTone(attention)}" aria-hidden="true"></span>
      <span class="dir-row-title"><span class="session-name">${title}</span></span>
      ${renderAttentionBadge(attention)}
      <span class="dir-kind run">run</span>
      <span class="dir-row-meta">${run.project}</span>
    </button>
    <span class="dir-row-actions">
      <a
        class="dir-action"
        href=${`#run/${encodeURIComponent(run.id)}`}
        aria-label="Open run detail"
        data-tooltip="Open run detail"
        data-tooltip-pos="bottom-end"
        >Run</a
      >
      ${renderSessionTintPicker(host, tintKey, title, 'card')}
    </span>
  </div>`;
}

/** Pin and workspace link for a terminal that belongs to a slot or run. */
export function renderTmuxLinkActions(host: TerminalSplitViewHost, worker: TmuxWorkerSummary) {
  if (worker.linkedSlotId) {
    return html`<workspace-pin
        compact
        tooltipPos="bottom-end"
        .slotId=${worker.linkedSlotId}
      ></workspace-pin
      ><a
        class="dir-action"
        href=${`#slot/${worker.linkedSlotId}`}
        aria-label="Open workspace"
        data-tooltip="Open workspace"
        data-tooltip-pos="bottom-end"
        >Workspace</a
      >`;
  }
  if (!worker.linkedRunId) return nothing;
  return html`<workspace-pin
      compact
      tooltipPos="bottom-end"
      .runId=${worker.linkedRunId}
      .label=${host._runs.find((run) => run.id === worker.linkedRunId)?.ticketOrPr ?? ''}
    ></workspace-pin
    ><a
      class="dir-action"
      href=${`#run/${worker.linkedRunId}`}
      aria-label="Open workspace"
      data-tooltip="Open workspace"
      data-tooltip-pos="bottom-end"
      >Workspace</a
    >`;
}

/** Ends an unmanaged tmux session; admin-only and gated on a current worker inventory. */
export function renderEndSessionButton(
  host: TerminalSplitViewHost,
  ref: TmuxWorkerRef,
  worker: TmuxWorkerSummary | undefined,
) {
  const ending = host._endingSession === `${ref.nodeId}:${ref.session}`;
  const cannotEnd =
    !gateway.isGlobalAdmin || !worker?.canEndSession || !worker.pid || Boolean(host._endingSession);
  // A paced reread still blocks the action, but native disabling would drop focus.
  const endDisabled = cannotEnd || !host._workerInventoryVerified || !host.workerQuery.actable;
  const endTooltip = !gateway.isGlobalAdmin
    ? 'Only a farm administrator can end sessions'
    : worker?.canEndSession
      ? 'Stop every pane in this session'
      : 'Session termination requires current inventory from an updated gateway';
  return html`<button
    type="button"
    class="dir-action danger"
    data-end-session=${ref.session}
    ?disabled=${endDisabled}
    aria-disabled=${endDisabled || !host._hasCurrentWorkerSession(ref)}
    aria-label=${endTooltip}
    data-tooltip=${endTooltip}
    data-tooltip-pos="bottom-end"
    @click=${() => worker && endWorkerSession(host, worker)}
  >
    ${ending ? 'Ending…' : 'End'}
  </button>`;
}
