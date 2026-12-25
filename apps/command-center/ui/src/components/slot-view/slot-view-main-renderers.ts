import { html, nothing } from 'lit';

import type { Run, RunStep } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { tintedPill } from '../../styles/control-styles.js';
import { colors } from '../../styles/theme-tokens.js';
import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import { renderContinueWorker } from '../chat/continue-worker.js';
import { buildRerunAlongsideHref } from '../runs/run-detail-model.js';
import { isTerminalRunStatus, routeForRun, runStatusColor } from '../runs/run-utils.js';
import { AVAILABLE_AFTER_REFRESH } from '../shared/read-notice-delay.js';
import { renderRunTitle } from '../shared/run-title.js';

import type { SlotView } from './slot-view.js';
import { setSlotViewRunPanelOpen } from './slot-view-panel-state.js';
import { slotViewSession, terminalFailedKey } from './slot-view-session-model.js';
import { SLOT_TOOLS, slotItem, type SlotTool, slotTool } from './slot-view-tabs.js';
import { requestedRunFromHash } from './slot-view-url-state.js';
import { slotViewGate } from './slot-view-workbench.js';

/** Chat, or the terminal of a slot without one, with the workbench beside or above it. */
export function renderSlotViewChat(view: SlotView) {
  return html`${renderFileNotice(view)}${renderNewFilePrompt(view)}${renderToolbar(view)}
    <div class="sv-body">
      ${view._workbench.render(
        html`${renderRunPanel(view)}${renderGateCard(view)}${renderSession(view)}`,
      )}
      ${renderRecoveryOverlay(view)}
    </div>`;
}

export function renderFileNotice(view: SlotView) {
  const connected = gateway.connectionState === 'connected';
  const error = connected ? view._workspaceReads.error : '';
  const text = connected ? view._workspaceReads.status : 'Showing saved files';
  return html`<progress-read-status
    data-read-status="files"
    .scopeKey=${`${view.slotId}:${view._linkedRun?.id ?? ''}`}
    .delayRefresh=${true}
    .connected=${connected}
    .notice=${view._isLive && view._workspaceReads.status
      ? {
          kind: error ? 'error' : 'saved',
          text: error ? 'Could not refresh files' : text,
          detail: error || undefined,
        }
      : undefined}
    .retry=${() => void view._workspaceReads.retry()}
  ></progress-read-status>`;
}

export interface ToolButton {
  tool: SlotTool;
  count: number;
  hint?: string;
}

/** The tools of this slot, with what each one has waiting. */
export function toolButtons(view: SlotView): ToolButton[] {
  const { chat, chats } = slotViewSession(view);
  const drafts = view._slotDrafts.filter((draft) => draft.state !== 'hidden').length;
  const has = (tool: SlotTool) => view._workbench.has(slotTool(tool));
  return [
    { tool: 'files', count: drafts, hint: shortcutHint('slot.fileSidebar') },
    { tool: 'search', count: 0 },
    { tool: 'changes', count: view._git?.changes.length ?? 0 },
    ...(view._hasBranchChanges || has('branch')
      ? [{ tool: 'branch' as const, count: view._branchDiffFiles.length }]
      : []),
    { tool: 'info', count: 0 },
    { tool: 'task', count: 0 },
    { tool: 'problems', count: view._diagnostics.length },
    ...(view._prNumber
      ? [{ tool: 'comments' as const, count: view._prThreads.filter((t) => !t.resolved).length }]
      : []),
    // A structured chat has its own history, and no terminal of its own.
    ...(view._workerHistoryEnabled && !chat ? [{ tool: 'history' as const, count: 0 }] : []),
    ...(chats.length || has('host-terminal') ? [{ tool: 'host-terminal' as const, count: 0 }] : []),
  ];
}

function renderToolbar(view: SlotView) {
  if (!view.slotId) return nothing;
  const workbench = view._workbench;
  const gate = slotViewGate(view);
  return html`<div class="sv-toolbar" role="toolbar" aria-label="Workbench tools">
    ${toolButtons(view).map(({ tool, count, hint }) => {
      const shown = workbench.isShown(slotTool(tool));
      return html`<button
        type="button"
        class="sv-tool"
        data-testid="slot-tool-${tool}"
        aria-pressed=${shown}
        title="${SLOT_TOOLS[tool]}${hint ? ` (${hint})` : ''}. Alt+click opens the other pane."
        @click=${(event: MouseEvent) => workbench.toggleTab(slotTool(tool), event.altKey)}
      >
        ${SLOT_TOOLS[tool]}${count ? html`<span class="sv-tool-count">${count}</span>` : nothing}
      </button>`;
    })}
    <button
      type="button"
      class="sv-tool sv-workbench-toggle"
      data-testid="slot-workbench-toggle"
      data-workbench-opener
      aria-pressed=${workbench.isOpen}
      title=${workbench.isOpen ? 'Close the workbench; its tabs stay' : 'Open the workbench'}
      @click=${() => workbench.toggle()}
    >
      Workbench${gate
        ? html`<span
            class="sv-review-badge"
            data-testid="slot-gate-badge"
            aria-label="1 gate waiting for you"
            >1</span
          >`
        : nothing}
    </button>
  </div>`;
}

/** A gate asks for a decision here and opens nothing by itself. */
export function renderGateCard(view: SlotView) {
  const gate = slotViewGate(view);
  if (!gate) return nothing;
  const shown = view._workbench.isShown(slotTool('gate'));
  return html`<div class="sv-gate-card" role="status" data-testid="slot-gate-card">
    <span class="sv-gate-card-title">${gate.label}</span>
    <span class="sv-gate-card-text"
      >${gate.kind === 'ready'
        ? 'The worker is done and waits for your decision.'
        : 'A review waits for your decision.'}</span
    >
    <button
      type="button"
      class="sv-run-action"
      data-testid="slot-gate-open"
      ?disabled=${shown}
      @click=${(event: MouseEvent) => view._workbench.open(slotTool('gate'), event.altKey)}
    >
      ${shown ? 'Open in the workbench' : 'Decide'}
    </button>
  </div>`;
}

export function renderSession(view: SlotView) {
  if (!view.slotId) return nothing;
  const session = slotViewSession(view);
  if (session.unavailable)
    return html`<p class="sv-tab-note" role="status" data-testid="native-context-unavailable">
      The selected task context is loading or unavailable.
    </p>`;
  const { chat } = session;
  return html`<terminal-view
    data-testid="slot-session"
    .slotId=${view.slotId}
    .runId=${session.terminalRunId}
    .contextId=${chat ? '' : session.contextId}
    .role=${chat ? '' : session.role}
    .nativeWorker=${chat}
    .nativeWorkers=${session.chats}
    .fileLinks=${true}
    @native-context-selected=${(event: CustomEvent<{ contextId: string | null }>) => {
      if (event.detail.contextId === null) {
        view._workbench.open(slotTool('host-terminal'));
        return;
      }
      const target = view._agentContexts().find(({ id }) => id === event.detail.contextId);
      if (target) view._selectAgentContext(target);
    }}
    @terminal-subscribe-failed=${(e: CustomEvent<{ contextId?: string; role?: string }>) => {
      const key = terminalFailedKey(view, e.detail);
      if (key) view._unavailableContextKeys = new Set([...view._unavailableContextKeys, key]);
    }}
  ></terminal-view>`;
}

export function renderRecoveryOverlay(view: SlotView) {
  return html`${view._isRecoveryBlocked &&
  (view._recoveryPhase === 'error' || view._recoveryNotice.visible)
    ? html`
        <div class="sv-recovery-overlay" role="status" aria-live="polite">
          <div class="sv-recovery-card">
            <div class="sv-recovery-eyebrow ${view._recoveryPhase === 'error' ? 'error' : ''}">
              ${view._recoveryPhase === 'error'
                ? 'Recovery blocked'
                : view._recoveryPhase === 'stale'
                  ? 'Connection lost'
                  : 'Recovering from gateway'}
            </div>
            <div class="sv-recovery-title">
              ${view._recoveryPhase === 'error'
                ? 'Workspace recovery needs a retry'
                : 'Workspace is reconnecting'}
            </div>
            <div class="sv-recovery-copy">
              ${view._recoveryMessage || 'Refreshing slot data from gateway…'}
            </div>
            <div class="sv-recovery-meta">
              Gateway remains the source of truth. Local view state is preserved and the workspace
              will unblock when rehydration completes.
            </div>
            ${view._canRetryRecovery
              ? html`
                  <div class="sv-recovery-actions">
                    <button class="sv-recovery-btn" @click=${() => view._retryRecovery()}>
                      Retry now
                    </button>
                  </div>
                `
              : nothing}
          </div>
        </div>
      `
    : nothing}`;
}

export function renderNewFilePrompt(view: SlotView) {
  return html`${view._newFilePrompt
    ? html`
        <div class="sv-new-file-bar">
          <span class="sv-new-file-label">New file:</span>
          <input
            class="sv-new-file-input"
            type="text"
            placeholder="path/to/file.md (relative to repo root)"
            .value=${view._newFilePath}
            @input=${(e: InputEvent) => {
              view._newFilePath = (e.target as HTMLInputElement).value;
              view._newFileError = '';
            }}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === 'Enter') view._createNewFile();
              if (e.key === 'Escape') {
                view._newFilePrompt = false;
              }
            }}
          />
          <button class="sv-new-file-ok" @click=${() => view._createNewFile()}>Create</button>
          <button
            class="sv-new-file-cancel"
            @click=${() => {
              view._newFilePrompt = false;
            }}
          >
            Cancel
          </button>
        </div>
        ${view._newFileError
          ? html`<div class="sv-new-file-error" role="alert">${view._newFileError}</div>`
          : nothing}
      `
    : nothing}`;
}

/** The run's steps. Choosing one opens its output in the workbench. */
export function renderRunPanel(view: SlotView) {
  const selected = view._selectedAgentContext();
  return html`${view._linkedRun
    ? html`
        <div class="sv-run-panel">
          <div
            class="sv-run-bar"
            @click=${() => {
              setSlotViewRunPanelOpen(view, !view._runPanelOpen);
            }}
          >
            <span style="font-weight:600;color:${colors.textPrimary}">RUN</span>
            <span
              style="padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600;${tintedPill(
                runStatusColor(view._linkedRun.status),
              )}"
              >${view._linkedRun.status}</span
            >
            <span
              style="color:${colors.textMuted};flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
              >${renderRunTitle(view._linkedRun)}</span
            >
            ${view._linkedRun.metrics.durationMs
              ? html`<span style="color:${colors.textMuted}"
                  >${view._formatDuration(view._linkedRun.metrics.durationMs)}</span
                >`
              : nothing}
            ${renderContinueWorker(view._linkedRun, selected, view._isRecoveryBlocked)}
            <a
              class="sv-run-link"
              href=${`#${routeForRun(view._linkedRun)}`}
              @click=${(e: Event) => e.stopPropagation()}
              >open detail</a
            >
            <span style="color:${colors.textMuted};width:12px;text-align:center"
              >${view._runPanelOpen ? '\u25BE' : '\u25B8'}</span
            >
          </div>
          ${view._runPanelOpen ? renderRunBody(view, view._linkedRun) : nothing}
        </div>
      `
    : requestedRunFromHash() || view._slot?.currentRunId
      ? html`<div class="sv-run-panel">
          <div class="sv-run-bar">
            RUN
            <span>${(requestedRunFromHash() || view._slot?.currentRunId)?.slice(0, 8)}</span>
          </div>
        </div>`
      : nothing}`;
}

function renderRunBody(view: SlotView, run: Run) {
  // Whether the click that chose a step held Alt.
  let otherPane = false;
  return html`<div class="sv-run-body">
    <div class="sv-run-actions">
      <a class="sv-run-action" href=${`#${routeForRun(run)}`}> Open full run detail </a>
      <a
        class="sv-run-action muted"
        href=${`#family/${run.familyId}?run=${encodeURIComponent(run.id)}`}
      >
        Retrospective / evidence
      </a>
      ${!isTerminalRunStatus(run.status)
        ? html`
            <button
              class="sv-run-action muted"
              ?disabled=${view._tmuxRestoreRunning || view._runActionsBlocked}
              title=${view._runActionsBlocked ? AVAILABLE_AFTER_REFRESH : ''}
              @click=${() => view._restoreTmuxWorker()}
            >
              ${view._tmuxRestoreRunning ? 'Restoring worker...' : 'Restore worker tmux'}
            </button>
            <button
              class="sv-run-action muted"
              ?disabled=${view._tmuxRestoreRunning || view._runActionsBlocked}
              title=${view._runActionsBlocked ? AVAILABLE_AFTER_REFRESH : ''}
              @click=${() => view._reloadWorkerSession()}
            >
              ${view._tmuxRestoreRunning ? 'Reloading worker...' : 'Reload worker session'}
            </button>
          `
        : nothing}
      ${isTerminalRunStatus(run.status)
        ? html`
            <a
              class="sv-run-action accent"
              href=${buildRerunAlongsideHref(run)}
              title="Fork a new comparison run from this one (own slot + worker) to compare runners/models side by side. Opens the dispatch wizard prefilled; the original run is untouched."
            >
              Re-run alongside →
            </a>
          `
        : nothing}
    </div>
    ${view._tmuxRestoreFeedback
      ? html`<div class="sv-run-action-note">${view._tmuxRestoreFeedback}</div>`
      : nothing}
    ${view._tmuxRestoreError
      ? html`<div class="sv-run-action-error">${view._tmuxRestoreError}</div>`
      : nothing}
    <run-pipeline
      .run=${run}
      @click=${{ capture: true, handleEvent: (e: MouseEvent) => (otherPane = e.altKey) }}
      @step-select=${(e: CustomEvent<{ step: RunStep }>) =>
        view._workbench.open(slotItem('run-step', e.detail.step.name), otherPane)}
    >
    </run-pipeline>
  </div>`;
}
