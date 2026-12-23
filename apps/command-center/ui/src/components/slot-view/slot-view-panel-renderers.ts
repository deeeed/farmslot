import { html, nothing } from 'lit';

import { Methods } from '@farmslot/protocol';
import { checklistProgressView } from '@farmslot/review-dispatch';

import { colors, fonts, spacing } from '../../styles/theme-tokens.js';
import { isRunWorking } from '../runs/run-detail-model.js';

import type { SlotView } from './slot-view.js';
import { slotViewAgentContextChipLabel } from './slot-view-agent-contexts.js';
import { realPath } from './slot-view-model.js';
import {
  renderSlotFilesSkeleton,
  renderSlotViewSidebarSourceEmpty,
  renderSlotViewSidebarWorkspaceAbsence,
} from './slot-view-workspace-absence.js';

export { renderSlotFilesSkeleton } from './slot-view-workspace-absence.js';

export function renderSlotViewAgentContexts(view: SlotView) {
  const contexts = view._agentContexts();
  if (contexts.length === 0) return nothing;
  const selected = view._selectedAgentContext();
  const progressView = checklistProgressView(view._structuredProgress, { steps: view._taskSteps });
  const totalSteps = progressView?.totalSteps ?? 0;
  const doneSteps = progressView?.completedSteps ?? 0;
  return html`
    <div class="sv-agent-contexts" aria-label="Agent roles">
      ${contexts.map((ctx) => {
        const dead = view._isContextUnavailable(ctx);
        const isActive = selected?.id === ctx.id;
        const showCount = isActive && totalSteps > 0;
        const cls = ['sv-agent-context'];
        if (isActive) cls.push('active');
        if (dead) cls.push('disabled');
        const tooltip = dead
          ? 'tmux window unavailable — terminal not attachable'
          : (ctx.target?.target ?? ctx.signalFile ?? ctx.taskFile ?? ctx.label);
        return html`
          <button
            class="${cls.join(' ')}"
            data-testid=${`agent-context-${ctx.id}`}
            title="${tooltip}"
            ?disabled=${isActive}
            aria-disabled=${dead}
            @click=${() => view._selectAgentContext(ctx)}
          >
            <span class="sv-agent-role">${slotViewAgentContextChipLabel(ctx)}</span>
            <span class="sv-agent-status">${dead ? 'unavailable' : ctx.status}</span>
            ${ctx.model && slotViewAgentContextChipLabel(ctx) !== ctx.model
              ? html`<span class="sv-agent-task">${ctx.model}</span>`
              : nothing}
            ${showCount
              ? html`<span class="sv-agent-count">${doneSteps}/${totalSteps}</span>`
              : nothing}
            ${ctx.taskFile
              ? html`<span class="sv-agent-task">${ctx.taskFile.split('/').pop()}</span>`
              : nothing}
          </button>
        `;
      })}
    </div>
  `;
}

export function renderSlotViewSidebarFiles(view: SlotView) {
  if ((view._wsLoading || view._wsError) && !view._entries.length)
    return renderSlotFilesSkeleton(view._wsError, () => void view._reloadTree());
  if (!view._entries.length) {
    const absence = renderSlotViewSidebarWorkspaceAbsence(view, Methods.FS_LIST);
    if (absence) return absence;
  }
  return html`<file-tree
    .actionsDisabled=${view._isLive && !view._workspaceReads.ready}
    .entries=${view._entries}
    .gitStatus=${view._gitStatusMap}
    .selectedPath=${realPath(view._activeFile)}
    @file-select=${(e: CustomEvent) => view._handleFileSelect(e.detail.path, e.detail.otherPane)}
    @file-pin=${(e: CustomEvent) => {
      view._handleFileSelect(e.detail.path);
      view._pinFile(e.detail.path);
    }}
    @dir-expand=${(e: CustomEvent) => view._handleDirExpand(e.detail.path)}
    @tree-action=${(e: CustomEvent) => view._handleTreeAction(e.detail)}
  ></file-tree>`;
}

export function renderSlotViewSidebarSource(view: SlotView) {
  const git = view._git;
  if (!git || git.repository === false) return renderSlotViewSidebarSourceEmpty(view, git);
  return html`<git-changes
    .actionsDisabled=${view._isLive && !view._workspaceReads.ready}
    .changes=${git.changes}
    .committedFiles=${view._branchDiffFiles}
    .testPatterns=${view._branchDiffTestPatterns}
    .committedError=${view._branchDiffError}
    .committedScope=${'head'}
    .branch=${git.branch}
    .ahead=${git.ahead}
    .behind=${git.behind}
    .branchDiffBase=${view._branchDiffBase}
    .selectedPath=${realPath(view._activeFile)}
    @change-select=${(e: CustomEvent) =>
      view._handleChangeSelect(e.detail.path, e.detail.status, e.detail.otherPane)}
    @committed-select=${(e: CustomEvent) =>
      view._handleBranchDiffSelect(
        e.detail.path,
        e.detail.status,
        e.detail.oldPath,
        e.detail.otherPane,
      )}
    @git-stage=${(e: CustomEvent) => view._gitAction('git.stage', e.detail.path)}
    @git-unstage=${(e: CustomEvent) => view._gitAction('git.unstage', e.detail.path)}
    @git-discard=${(e: CustomEvent) => view._gitAction('git.discard', e.detail.path)}
  ></git-changes>`;
}

export function renderSlotViewSidebarActions(view: SlotView) {
  // Shared <slot-actions-panel> owns built-in lifecycle actions (Prepare,
  // Release, Refresh, Recycle, Cleanup) plus configured slot_actions —
  // including their live output streaming. Same component is used by the
  // fleet-view actions modal so behavior stays consistent.
  return html`<slot-actions-panel
    slot-id=${view.slotId}
    .disabled=${view._isMutationBlocked}
  ></slot-actions-panel>`;
}

export function renderSlotViewSidebarTask(view: SlotView) {
  const slot = view._slot;
  if (
    !slot ||
    !view._shouldShowTaskUI() ||
    (!view._structuredProgress && view._taskSteps.length === 0)
  ) {
    return html`<div
      style="padding: ${spacing.sm}; color: ${colors.textMuted}; font-size: ${fonts.sizeXs}"
    >
      No active task
    </div>`;
  }

  return html`<progress-tracker
    .structured=${view._structuredProgress}
    .steps=${view._taskSteps}
    .runId=${view._linkedRun?.id}
    .run=${view._linkedRun ?? undefined}
    .runActive=${view._linkedRun ? isRunWorking(view._linkedRun) : false}
    .activeTaskBasename=${view._linkedRun?.activeTaskFile?.split('/').pop()}
    .liveSpend=${view._liveSpend}
  ></progress-tracker>`;
}

export function renderSlotViewChangesPanel(view: SlotView) {
  if (view._branchDiffLoading || (view._branchDiffError && !view._branchDiffFiles.length))
    return renderSlotFilesSkeleton(view._branchDiffError ?? '', () => void view._loadBranchDiff());
  return html`<branch-changed-files
    .files=${view._branchDiffFiles}
    .changes=${view._git?.changes ?? []}
    .scope=${'head'}
    .base=${view._branchDiffBase}
    .head=${view._branchDiffHead}
    .totalAdditions=${view._branchDiffTotalAdd}
    .totalDeletions=${view._branchDiffTotalDel}
    .commentCounts=${view._branchDiffCommentCounts}
    .selectedPath=${realPath(view._activeFile)}
    .branches=${view._branchDiffBranches}
    .testPatterns=${view._branchDiffTestPatterns}
    @file-select=${(e: CustomEvent) =>
      view._handleBranchDiffSelect(
        e.detail.path,
        e.detail.status,
        e.detail.oldPath,
        e.detail.otherPane,
      )}
    @base-change=${(e: CustomEvent) => view._handleBranchDiffBaseChange(e.detail.base)}
  ></branch-changed-files>`;
}

export function renderSlotViewExplorerPanel(view: SlotView) {
  return html`
    <div class="sv-explorer-filters">
      <button
        class="sv-filter-btn ${view._showIgnored ? 'active' : ''}"
        title="Show gitignored files"
        @click=${() => {
          view._showIgnored = !view._showIgnored;
          view._reloadTree();
        }}
      >
        ignored
      </button>
      <button
        type="button"
        class="sv-new-file-btn"
        data-testid="slot-new-file"
        title="New file"
        aria-label="New file"
        @click=${() => {
          view._newFilePrompt = true;
          view._newFilePath = '';
        }}
      >
        +
      </button>
    </div>
    ${view._renderSidebarFiles()}
  `;
}
