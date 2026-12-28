import { html, nothing, render, type TemplateResult } from 'lit';

import { checklistProgressView } from '@farmslot/review-dispatch';

import '../chat/native-workspace/workspace-drop-preview.js';

import { canReplayRunSteps } from '../runs/run-detail-model.js';
import { runDetailStepHash } from '../runs/run-detail-url-state.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';
import type { RecipeCompleteDetail } from '../workspace/recipe-output-panel.js';

import type { SlotView } from './slot-view.js';
import { renderSlotViewDraftStrip, renderSlotViewEditStrip } from './slot-view-edit-renderers.js';
import { renderSlotViewExternalFile } from './slot-view-external-file.js';
import { renderSlotViewAgentContexts } from './slot-view-panel-renderers.js';
import { slotViewSession, slotViewSessionRunId } from './slot-view-session-model.js';
import { renderEditor, renderEditorHeader } from './slot-view-source-renderers.js';
import { isFileTab, isSlotTool, type SlotTool } from './slot-view-tabs.js';

/** What one workbench tab of a slot shows. */
export function renderSlotViewTab(view: SlotView, tab: WorkbenchTab): unknown {
  if (isFileTab(tab)) return renderFileTab(view, tab);
  if (tab.kind === 'external-file') return renderSlotViewExternalFile(view, tab.ref);
  if (tab.kind === 'device') return renderDeviceTab(view, tab);
  if (tab.kind === 'drop')
    return html`<workspace-drop-preview
      class="sv-tab-fill"
      .dropKey=${tab.ref}
      @drop-preview-close=${() => view._workbench.close(tab)}
    ></workspace-drop-preview>`;
  if (tab.kind === 'run-step') return renderRunStepTab(view, tab);
  return isSlotTool(tab.kind) ? renderTool(view, tab.kind) : nothing;
}

function renderFileTab(view: SlotView, tab: WorkbenchTab) {
  const file = { path: tab.ref, type: tab.kind === 'diff' ? 'diff' : 'file' } as const;
  return html`<div class="sv-editor">
    ${renderEditorHeader(view, file)} ${renderSlotViewEditStrip(view, tab.ref)}
    <div class="sv-editor-content">${renderEditor(view, file)}</div>
  </div>`;
}

function renderDeviceTab(view: SlotView, tab: WorkbenchTab) {
  // One device has its own tab; the tab without one lists them all.
  const resources = tab.ref
    ? view._resources.filter((resource) => resource.id === tab.ref)
    : view._resources;
  if (tab.ref && !resources.length)
    return html`<p class="sv-tab-note" role="status">
      ${view._resourcesQuery.state.data ? 'This slot has no such device.' : 'Loading the device…'}
    </p>`;
  return html`<resource-panel
    class="sv-tab-fill"
    .slotId=${view.slotId}
    .resources=${resources}
    .actions=${view._resourcePanelActions()}
    .runningActionIds=${view._runningSlotActionIds}
    .openResourceId=${tab.ref}
    @slot-action-run=${(e: CustomEvent<{ actionId: string }>) =>
      view._runConfiguredSlotAction(e.detail.actionId)}
    @panel-close=${() => view._workbench.close(tab)}
  ></resource-panel>`;
}

function renderRunStepTab(view: SlotView, tab: WorkbenchTab) {
  const run = view._linkedRun;
  const step = run?.steps.find(({ name }) => name === tab.ref);
  if (!run || !step)
    return html`<p class="sv-tab-note" role="status">
      ${run ? `This run has no step named ${tab.ref}.` : 'Loading the run…'}
    </p>`;
  return html`<div class="sv-tab-scroll" data-testid="slot-run-step">
    <div class="sv-tab-actions">
      <a
        class="sv-run-action"
        data-testid="slot-run-step-evidence"
        href=${runDetailStepHash(run.id, step.name, `#run/${run.id}?tab=evidence`)}
        >Open run evidence</a
      >
    </div>
    <step-inspector
      .step=${step}
      .run=${run}
      .allowReplay=${canReplayRunSteps(run, view._isMutationBlocked)}
      @inspector-close=${() => view._workbench.close(tab)}
      @step-replay=${(e: CustomEvent) =>
        view._onRunStepReplay(e.detail.stepName, e.detail.skipPrepare, e.detail.prepareProfile)}
    ></step-inspector>
  </div>`;
}

function renderTool(view: SlotView, tool: SlotTool): unknown {
  const list = (content: unknown, layout = '') =>
    html`<div class="sv-sidebar-content ${layout}" ?inert=${view._isRecoveryBlocked}>
      ${content}
    </div>`;
  switch (tool) {
    case 'files':
      return html`${renderSlotViewDraftStrip(view)}${list(view._renderExplorerPanel())}`;
    case 'search':
      return list(view._renderSearchPanel());
    case 'changes':
      return html`${renderSlotViewDraftStrip(view)}${list(
        view._renderSourcePanel(),
        'sv-source-layout',
      )}`;
    case 'branch':
      return list(view._renderChangesPanel());
    case 'info':
      return list(view._renderInfoPanel());
    case 'task':
      return renderTaskTab(view);
    case 'history':
      return renderHistoryTab(view);
    case 'problems':
      return html`<problems-panel
        class="sv-tab-fill"
        .diagnostics=${view._diagnostics}
        .loading=${view._diagnosticsLoading}
        .truncated=${view._diagnosticsTruncated}
        @diagnostic-navigate=${(e: CustomEvent) => view._handleDiagnosticNavigate(e.detail)}
        @diagnostics-refresh=${() => view._runDiagnostics()}
      ></problems-panel>`;
    case 'comments':
      // Text typed for one pull request must not be sent to another.
      return keptPrPanel(
        view,
        `${view._prRepo}#${view._prNumber}`,
        html`<pr-comments-panel
          class="sv-tab-fill"
          .threads=${view._prThreads}
          .pr=${view._prNumber ?? 0}
          .repo=${view._prRepo ?? ''}
          .currentUser=${view._prCurrentUser}
          .loading=${view._prCommentsLoading}
          @comment-navigate=${(e: CustomEvent) => view._handleCommentNavigate(e.detail)}
          @thread-resolved=${() => view._loadPRComments()}
        ></pr-comments-panel>`,
      );
    case 'gate':
      return renderGateTab(view);
    case 'host-terminal':
      return renderHostTerminalTab(view);
  }
}

function renderTaskTab(view: SlotView) {
  const context = view._taskAgentContext();
  const progress = checklistProgressView(view._structuredProgress, { steps: view._taskSteps });
  return html`<div class="sv-tab-scroll" data-testid="slot-task">
    <div class="sv-task-panel-header" title=${context?.taskFile ?? ''}>
      <span>TASK</span>
      ${context
        ? html`<span class="sv-task-panel-role">${context.label || context.role}</span>`
        : nothing}
      ${progress?.totalSteps
        ? html`<span class="sv-task-count">${progress.completedSteps}/${progress.totalSteps}</span>`
        : nothing}
    </div>
    ${view._hasActiveTask()
      ? view._renderSidebarTask()
      : html`<p class="sv-tab-note">No active task</p>`}
  </div>`;
}

function renderHistoryTab(view: SlotView) {
  const { role, contextId, terminalRunId } = slotViewSession(view);
  return html`${renderSlotViewAgentContexts(view)}
    <worker-session-history
      class="sv-tab-fill"
      .slotId=${view.slotId}
      .runId=${terminalRunId}
      .role=${role}
      .contextId=${contextId}
    ></worker-session-history>`;
}

const prPanels = new WeakMap<SlotView, { pr: string; place: HTMLElement }>();

/** One panel for each pull request: changing the layout moves it, with a reply half typed in it. */
function keptPrPanel(view: SlotView, pr: string, panel: TemplateResult): HTMLElement {
  let held = prPanels.get(view);
  if (held?.pr !== pr) {
    const place = document.createElement('div');
    place.style.display = 'contents';
    held = { pr, place };
    prPanels.set(view, held);
  }
  render(panel, held.place, { host: view });
  return held.place;
}

/** The slot's own tmux session, whatever worker the main column shows. */
function renderHostTerminalTab(view: SlotView) {
  return html`<terminal-view
    data-testid="slot-host-terminal"
    .slotId=${view.slotId}
    .runId=${slotViewSessionRunId(view)}
    .bareSession=${true}
    .fileLinks=${true}
  ></terminal-view>`;
}

/** The ready or review decision, in the components Run Detail uses. */
function renderGateTab(view: SlotView) {
  const run = view._linkedRun;
  const ready = view._readyGateDecision();
  const review = view._reviewGateDecision();
  if (!run || (!ready && !review))
    return html`<p class="sv-tab-note" role="status">
      ${run ? 'No gate is waiting on this run.' : 'Loading the run…'}
    </p>`;
  const recipeChanged = (event: CustomEvent<RecipeCompleteDetail>) =>
    view._runQueries.showReplayedRecipe(event.detail);
  const recipes = view._runQueries.gateRecipes;
  // A review waiting now comes before a ready gate that was already decided.
  const showReview = review && (!ready || ready.resolvedAt);
  return html`<div class="sv-tab-scroll" data-testid="slot-gate">
    ${showReview
      ? html`<review-workspace
          .run=${run}
          .runId=${run.id}
          .decision=${review}
          slotId=${view._isLive ? view.slotId : ''}
          sharedAddress
          branch=${run.branch ?? ''}
          slotBranch=${view._liveGitData?.branch ?? ''}
          @recipe-complete=${recipeChanged}
          @recipe-artifacts-request=${recipeChanged}
        ></review-workspace>`
      : html`<ready-workspace
          .runId=${run.id}
          .decision=${ready}
          .run=${run}
          .recipeRuns=${recipes.runs}
          selectedRecipeRunId=${recipes.selectedId}
          slotId=${view._isLive ? view.slotId : ''}
          sharedAddress
          branch=${run.branch ?? ''}
          runner=${run.metrics.runner ?? ''}
          @recipe-complete=${recipeChanged}
          @recipe-artifacts-request=${recipeChanged}
        ></ready-workspace>`}
  </div>`;
}
