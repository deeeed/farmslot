import { html, nothing, type ReactiveController, type ReactiveControllerHost } from 'lit';

import type {
  WorkGraphArchiveResult,
  WorkGraphCloneResult,
  WorkGraphDeleteResult,
  WorkGraphDismissRun,
  WorkGraphProjection,
} from '@farmslot/protocol';
import {
  CLONEABLE_WORK_GRAPH_STATUSES,
  Methods,
  workGraphDeleteConfirmText,
  workGraphExecutingRunCount,
  workGraphsToClear,
} from '@farmslot/protocol';

import type { WorkGraphRpcClient } from './work-graph-mutations.js';

export type WorkGraphDismissAction = 'archive' | 'delete';

interface DismissFailure {
  graphId: string;
  action: WorkGraphDismissAction | 'clone';
  message: string;
  /** False when the failed call already used `force`; no second Force is offered. */
  canForce: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Notice for one finished dismissal; pure so the copy is testable. */
export function workGraphDismissNotice(
  title: string,
  result: Pick<WorkGraphArchiveResult | WorkGraphDeleteResult, 'status' | 'cancelledQueueItems'>,
): string {
  const verb = result.status === 'archived' ? 'Dismissed' : 'Deleted';
  const queue = result.cancelledQueueItems
    ? `; cancelled ${result.cancelledQueueItems} queued dispatch(es)`
    : '';
  return `${verb} "${title}"${queue}.`;
}

/** Notice for a finished clone; steps the gateway skipped or changed are named. */
export function workGraphCloneNotice(result: WorkGraphCloneResult): string {
  const { graph, nodes } = result.graph;
  const base = `Cloned into draft "${graph.title}" with ${nodes.length} step(s).`;
  const changes = result.notices.map((entry) => `${entry.title}: ${entry.kind} (${entry.detail})`);
  return changes.length ? `${base} Check ${changes.join('; ')}.` : base;
}

/** Summary notice for "Clear stale/settled"; refusals are listed, never retried with force. */
export function workGraphClearSummary(cleared: number, refused: readonly string[]): string {
  const base = `Cleared ${cleared} plan(s).`;
  return refused.length ? `${base} Skipped ${refused.length}: ${refused.join('; ')}` : base;
}

/**
 * Dismiss (archive), Delete and bulk "Clear stale/settled" for `#plan`. One owner per panel so
 * Overview cards and the focused header share the confirm step, errors and notices. The gateway
 * re-checks executing runs; when it refuses, the operator can retry with an explicit Force.
 */
export class WorkGraphDismissController implements ReactiveController {
  busyKey = '';
  confirmDeleteId = '';
  failure?: DismissFailure;
  notice = '';

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly client: WorkGraphRpcClient,
    private readonly onDismissed: (graphId: string) => void,
    private readonly onCloned?: (graph: WorkGraphProjection) => Promise<void> | void,
  ) {
    host.addController(this);
  }

  hostConnected(): void {}

  /** Copies an archived or settled plan into a new draft and hands it to the panel. */
  async clone(graph: WorkGraphProjection): Promise<void> {
    const graphId = graph.graph.id;
    this.busyKey = `clone:${graphId}`;
    this.failure = undefined;
    this.notice = '';
    this.host.requestUpdate();
    try {
      const result = await this.client.request<WorkGraphCloneResult>(Methods.WORK_GRAPH_CLONE, {
        graphId,
      });
      this.notice = workGraphCloneNotice(result);
      await this.onCloned?.(result.graph);
    } catch (error) {
      this.failure = { graphId, action: 'clone', message: errorMessage(error), canForce: false };
    } finally {
      this.busyKey = '';
      this.host.requestUpdate();
    }
  }

  private async call(
    graph: WorkGraphProjection,
    action: WorkGraphDismissAction,
    force: boolean,
  ): Promise<WorkGraphArchiveResult | WorkGraphDeleteResult> {
    const params = { graphId: graph.graph.id, ...(force ? { force: true } : {}) };
    return action === 'archive'
      ? this.client.request<WorkGraphArchiveResult>(Methods.WORK_GRAPH_ARCHIVE, params)
      : this.client.request<WorkGraphDeleteResult>(Methods.WORK_GRAPH_DELETE, params);
  }

  async dismiss(graph: WorkGraphProjection, action: WorkGraphDismissAction, force = false) {
    const graphId = graph.graph.id;
    this.busyKey = `${action}:${graphId}`;
    this.failure = undefined;
    this.notice = '';
    this.host.requestUpdate();
    try {
      const result = await this.call(graph, action, force);
      this.confirmDeleteId = '';
      this.notice = workGraphDismissNotice(graph.graph.title, result);
      this.onDismissed(graphId);
    } catch (error) {
      // Executing runs, a missing plan or authorization: the gateway message says which.
      this.failure = { graphId, action, message: errorMessage(error), canForce: !force };
    } finally {
      this.busyKey = '';
      this.host.requestUpdate();
    }
  }

  askDelete(graphId: string): void {
    this.confirmDeleteId = graphId;
    this.failure = undefined;
    this.notice = '';
    this.host.requestUpdate();
  }

  cancel(): void {
    this.confirmDeleteId = '';
    this.failure = undefined;
    this.host.requestUpdate();
  }

  async clearSettled(graphs: readonly WorkGraphProjection[], runs: readonly WorkGraphDismissRun[]) {
    const targets = workGraphsToClear(graphs, runs, Date.now());
    this.busyKey = 'clear';
    this.failure = undefined;
    this.notice = '';
    this.host.requestUpdate();
    let cleared = 0;
    const refused: string[] = [];
    for (const graph of targets) {
      try {
        await this.call(graph, 'archive', false);
        cleared += 1;
      } catch (error) {
        // A refusal (runs started since the list was read) is reported, not forced.
        refused.push(`${graph.graph.title}: ${errorMessage(error)}`);
      }
    }
    this.busyKey = '';
    this.notice = workGraphClearSummary(cleared, refused);
    this.host.requestUpdate();
  }
}

/** One-click Clone for archived and settled plans; live plans are edited in place. */
export function renderWorkGraphCloneButton(
  ctrl: WorkGraphDismissController,
  graph: WorkGraphProjection,
  placement: 'overview' | 'header' | 'inventory',
) {
  const { id, status, title } = graph.graph;
  if (!CLONEABLE_WORK_GRAPH_STATUSES.has(status)) return nothing;
  return html`<button
    type="button"
    class="canvas-inventory-toggle accent"
    data-testid=${placement === 'header'
      ? 'work-graph-header-clone'
      : `work-graph-${placement}-clone-${id}`}
    title="Copy this plan into a new draft you can edit; the original stays as it is"
    aria-label=${`Clone ${title}`}
    ?disabled=${Boolean(ctrl.busyKey)}
    @keydown=${(event: Event) => event.stopPropagation()}
    @click=${(event: Event) => {
      event.stopPropagation();
      void ctrl.clone(graph);
    }}
  >
    ${ctrl.busyKey === `clone:${id}` ? 'Cloning...' : 'Clone'}
  </button>`;
}

/** Dismiss/Delete buttons plus the inline delete confirmation for one plan. */
export function renderWorkGraphDismissButtons(
  ctrl: WorkGraphDismissController,
  graph: WorkGraphProjection,
  runs: readonly WorkGraphDismissRun[],
  placement: 'overview' | 'header',
) {
  const id = graph.graph.id;
  const busy = Boolean(ctrl.busyKey);
  const testId = (action: string) =>
    placement === 'overview'
      ? `work-graph-overview-${action}-${id}`
      : `work-graph-header-${action}`;
  const executing = workGraphExecutingRunCount(id, runs);
  return html`${renderWorkGraphCloneButton(ctrl, graph, placement)}
    ${graph.graph.status === 'archived'
      ? nothing
      : html`<button
          type="button"
          class="canvas-inventory-toggle"
          data-testid=${testId('dismiss')}
          title="Archive this plan; it stays reachable from All plans"
          ?disabled=${busy}
          @click=${() => void ctrl.dismiss(graph, 'archive')}
        >
          ${ctrl.busyKey === `archive:${id}` ? 'Dismissing...' : 'Dismiss'}
        </button>`}
    <button
      type="button"
      class="canvas-inventory-toggle"
      data-testid=${testId('delete')}
      ?disabled=${busy}
      @click=${() => ctrl.askDelete(id)}
    >
      Delete
    </button>
    ${ctrl.confirmDeleteId === id
      ? html`<div class="config-error" data-testid="work-graph-delete-confirm-panel">
          <span>${workGraphDeleteConfirmText(graph, executing)}</span>
          <button
            type="button"
            class="canvas-inventory-toggle"
            data-testid="work-graph-delete-confirm"
            ?disabled=${busy}
            @click=${() => void ctrl.dismiss(graph, 'delete')}
          >
            ${ctrl.busyKey === `delete:${id}` ? 'Deleting...' : 'Confirm delete'}
          </button>
          <button type="button" class="canvas-inventory-toggle" @click=${() => ctrl.cancel()}>
            Cancel
          </button>
        </div>`
      : nothing}
    ${renderDismissFailure(ctrl, graph)}`;
}

export function renderDismissFailure(ctrl: WorkGraphDismissController, graph: WorkGraphProjection) {
  const failure = ctrl.failure;
  if (!failure || failure.graphId !== graph.graph.id) return nothing;
  const { action } = failure;
  return html`<div class="config-error" data-testid="work-graph-dismiss-error">
    <span>${failure.message}</span>
    ${failure.canForce && action !== 'clone'
      ? html`<button
          type="button"
          class="canvas-inventory-toggle"
          data-testid=${action === 'delete'
            ? 'work-graph-delete-force'
            : 'work-graph-archive-force'}
          ?disabled=${Boolean(ctrl.busyKey)}
          @click=${() => void ctrl.dismiss(graph, action, true)}
        >
          Force ${action === 'delete' ? 'delete' : 'dismiss'}
        </button>`
      : nothing}
  </div>`;
}

/** Overview toolbar: bulk clear (only when something qualifies) and the last notice. */
export function renderWorkGraphClearBar(
  ctrl: WorkGraphDismissController,
  graphs: readonly WorkGraphProjection[],
  runs: readonly WorkGraphDismissRun[],
) {
  const count = workGraphsToClear(graphs, runs, Date.now()).length;
  return html`${count
    ? html`<button
        type="button"
        class="canvas-inventory-toggle"
        data-testid="work-graph-clear-settled"
        title="Archive every settled or week-old idle plan with no executing runs"
        ?disabled=${Boolean(ctrl.busyKey)}
        @click=${() => void ctrl.clearSettled(graphs, runs)}
      >
        ${ctrl.busyKey === 'clear' ? 'Clearing...' : `Clear stale/settled (${count})`}
      </button>`
    : nothing}
  ${renderWorkGraphDismissNotice(ctrl)}`;
}

export function renderWorkGraphDismissNotice(ctrl: WorkGraphDismissController) {
  return ctrl.notice
    ? html`<div class="config-message" data-testid="work-graph-dismiss-notice">${ctrl.notice}</div>`
    : nothing;
}
