import { html, nothing, type TemplateResult } from 'lit';

import {
  type BacklogItem,
  isRemovableWorkNode,
  runnerModelEffortParts,
  type SlotStatus,
  type WorkGraphProjection,
  type WorkNode,
} from '@farmslot/protocol';

import {
  renderWorkGraphSlotRows,
  workGraphNodeKindLabel,
  workGraphProjectForNode,
  workGraphSpecStatusLabel,
  workGraphTitleForNode,
} from './work-graph-diagram.js';
import type { WorkGraphNodeExecutionView } from './work-graph-execution-overlay.js';
import { renderPlanMonitoredPRNodeLinks } from './work-graph-overview.js';
import { renderWorkGraphSessionLinks } from './work-graph-session-goal.js';
import { renderRemoveStepButton } from './work-graph-step-removal.js';
import { workGraphBacklogHash, workGraphDispatchHash } from './work-graph-url-state.js';

export function renderEmptyWorkGraphNodeDetail(): TemplateResult {
  return html`<div class="detail-card empty-detail">
    <div class="detail-title">No step selected</div>
    <div class="detail-muted">Select a step to see its links, slots and dispatch config.</div>
  </div>`;
}

export interface WorkGraphNodeDetailOptions {
  graph: WorkGraphProjection;
  node: WorkNode;
  view: WorkGraphNodeExecutionView | undefined;
  backlogById: Map<string, BacklogItem>;
  slots: SlotStatus[];
  dispatching: boolean;
  dispatchDisabled: boolean;
  schedulerMessage: string;
  schedulerError: string;
  removePending: boolean;
  removeDisabled: boolean;
  onDispatch: () => void;
  onRemove: () => void;
  dispatchConfig: TemplateResult | typeof nothing;
  links: TemplateResult | typeof nothing;
}

function detailRows(
  options: WorkGraphNodeDetailOptions,
  item: BacklogItem | undefined,
): Array<[string, unknown]> {
  const { graph, node, view, backlogById } = options;
  return [
    ['Execution', view?.executionStatus],
    ['Type', workGraphNodeKindLabel(node)],
    ['Spec status', workGraphSpecStatusLabel(item, node)],
    ['Backlog', node.backlogItemId],
    ['Reference', node.reference?.ref],
    ['Project', workGraphProjectForNode(backlogById, node)],
    ['Flow', item?.flowType],
    ['Mode', item?.mode],
    ['Prepare', item?.prepareProfile],
    ['Priority', item?.priority],
    ['Slots', item?.allowedSlots?.join(', ') || 'Any eligible'],
    ['Runner/model', runnerModelEffortParts(item?.runner, item?.model, item?.effort).join(' / ')],
    ['Queue', view?.queueItem?.id],
    ['Run', view?.run?.id],
    ['External status', node.reference?.status],
    ['Family', node.currentFamilyId],
    ['Latest run', node.latestRunId],
    ['Base ref', node.baseRef],
    ['Failure policy', node.onFailure ?? graph.graph.defaultFailurePolicy],
  ];
}

function renderDispatchActions(options: WorkGraphNodeDetailOptions, item: BacklogItem) {
  return html`<div class="dispatch-actions">
    <button
      class="primary-action"
      type="button"
      ?disabled=${options.dispatchDisabled || options.dispatching}
      title="Starts this step once the steps it waits for are done. A draft plan is started first."
      @click=${options.onDispatch}
    >
      ${options.dispatching ? 'Dispatching...' : 'Dispatch'}
    </button>
    <a class="secondary-link" href=${workGraphBacklogHash(item)}>Open backlog item</a>
    <a class="secondary-link" href=${workGraphDispatchHash(item)}>Open dispatch queue</a>
    <div class="detail-muted">
      Steps on a board are dispatched from the board, so links and run history stay intact.
    </div>
  </div>`;
}

/** Side-panel detail of the selected step: actions, facts, dispatch config and links. */
export function renderWorkGraphNodeDetail(options: WorkGraphNodeDetailOptions): TemplateResult {
  const { node, view, backlogById } = options;
  const item =
    view?.backlogItem ?? (node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined);
  const title = view?.title ?? workGraphTitleForNode(backlogById, node);
  return html`
    <div class="detail-card">
      <div>
        <div class="detail-title">${title}</div>
        <div class="detail-muted">
          ${node.id} · ${workGraphProjectForNode(backlogById, node)} · ${node.status}
        </div>
      </div>
      ${item ? renderDispatchActions(options, item) : nothing}
      ${isRemovableWorkNode(node)
        ? renderRemoveStepButton({
            title,
            pending: options.removePending,
            disabled: options.removeDisabled,
            className: 'config-edit-button',
            testId: 'work-graph-remove-step',
            onPress: options.onRemove,
          })
        : nothing}
      ${options.schedulerMessage
        ? html`<div class="config-message">${options.schedulerMessage}</div>`
        : nothing}
      ${options.schedulerError
        ? html`<div class="config-error">${options.schedulerError}</div>`
        : nothing}
      <linked-run-summary .run=${view?.run} label="Step run" compact></linked-run-summary>
      ${renderPlanMonitoredPRNodeLinks(view)} ${renderWorkGraphSessionLinks(node)}
      <div class="detail-grid">
        ${detailRows(options, item).map(
          ([label, value]) => html`
            <div class="detail-cell">
              <div class="detail-label">${label}</div>
              <div class="detail-value">${value || '—'}</div>
            </div>
          `,
        )}
      </div>
      ${view?.summary ? html`<div class="detail-summary">${view.summary}</div>` : nothing}
      ${view?.blockers.length
        ? html`<ul class="waiting-list">
            ${view.blockers.map((blocker) => html`<li>${blocker.message}</li>`)}
          </ul>`
        : nothing}
      ${view?.visibleCandidateSlots.length
        ? renderWorkGraphSlotRows(view.visibleCandidateSlots, options.slots)
        : nothing}
      ${options.dispatchConfig}
      ${item?.notes ? html`<div class="detail-muted">${item.notes}</div>` : nothing}
      ${node.reference?.evidence
        ? html`<div class="detail-muted">${node.reference.evidence}</div>`
        : nothing}
      ${options.links}
    </div>
  `;
}
