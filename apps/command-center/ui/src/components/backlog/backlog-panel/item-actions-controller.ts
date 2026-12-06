import type {
  BacklogArchiveResult,
  BacklogAutoDispatchTickResult,
  BacklogDeleteResult,
  BacklogDequeueResult,
  BacklogEnqueueResult,
  BacklogItem,
  BacklogMarkReadyResult,
  BacklogUpdateInput,
  BacklogUpdateResult,
  WorkGraphActivateResult,
  WorkGraphSchedulerTickResult,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { tagsFromInput } from '../../shared/planning-badges.js';
import { canEditBacklogDispatchForUi } from '../backlog-panel-model.js';

import { launchPlanFromDraft, metadataDraftForItem } from './draft-state.js';
import { formatGraphSchedulerMessage } from './graph-scheduler-message.js';
import {
  type BacklogMetadataDraft,
  type BacklogPanelHost,
  metadataDraftFromItem,
} from './types.js';
import { writeUrlState } from './url-state.js';

export function cleanupConfirmId(kind: 'archive' | 'delete', itemId: string): string {
  return `backlog-${kind}:${itemId}`;
}

export function isCleanupConfirming(
  host: BacklogPanelHost,
  kind: 'archive' | 'delete',
  itemId: string,
): boolean {
  return host._pendingConfirm === cleanupConfirmId(kind, itemId);
}

export function confirmCleanupLabel(
  host: BacklogPanelHost,
  kind: 'archive' | 'delete',
  itemId: string,
  normal: string,
  pending: string,
): string {
  return isCleanupConfirming(host, kind, itemId) ? pending : normal;
}

export function confirmCleanupClass(
  host: BacklogPanelHost,
  kind: 'archive' | 'delete',
  itemId: string,
  base: string,
): string {
  return `${base} ${isCleanupConfirming(host, kind, itemId) ? 'confirming' : ''}`.trim();
}

export async function runItemAction(
  host: BacklogPanelHost,
  itemId: string,
  label: string,
  action: () => Promise<unknown>,
): Promise<boolean> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  host._busy = `${label}:${itemId}`;
  host._error = '';
  host._message = '';
  try {
    host._backlogQuery.requireReady();
    const result = await action();
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return false;
    host._message = typeof result === 'string' && result.trim() ? result : `${label} complete`;
    return true;
  } catch (err) {
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return false;
    host._error = (err as Error).message;
    return false;
  } finally {
    host._busy = '';
  }
}

export async function markReady(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  await runItemAction(host, item.id, 'ready', () =>
    gateway.request<BacklogMarkReadyResult>(Methods.BACKLOG_MARK_READY, { itemId: item.id }),
  );
}

async function dispatchViaWorkGraph(host: BacklogPanelHost, item: BacklogItem): Promise<string> {
  const currentItem = host._backlogQuery.requireReady().items.find((row) => row.id === item.id);
  if (currentItem?.status !== 'ready' || currentItem.workGraphId !== item.workGraphId) {
    throw new Error('The backlog dispatch configuration changed. Review the current item.');
  }
  const graphs = host._graphsQuery.requireReady().graphs;
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  const linkedGraph = graphs.find((candidate) => candidate.graph.id === item.workGraphId);
  if (!linkedGraph) throw new Error('The linked work graph is no longer available.');
  if (linkedGraph.graph.status === 'paused') {
    return 'Graph is paused. Resume it in WorkGraph before dispatching this item.';
  }
  let prefix = '';
  if (linkedGraph.graph.status === 'planning') {
    await gateway.request<WorkGraphActivateResult>(Methods.WORK_GRAPH_ACTIVATE, {
      graphId: item.workGraphId,
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) {
      throw new Error('The planning workspace changed.');
    }
    prefix = 'Graph activated. ';
  }
  const tickResult = await gateway.request<WorkGraphSchedulerTickResult>(
    Methods.WORK_GRAPH_SCHEDULER_TICK,
    { graphId: item.workGraphId, forceEnqueue: true },
  );
  return formatGraphSchedulerMessage(item, tickResult, host._workGraphs, prefix);
}

export async function enqueueItem(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  if (item.workGraphId) {
    await runItemAction(host, item.id, 'dispatch via graph', () =>
      dispatchViaWorkGraph(host, item),
    );
    return;
  }
  await runItemAction(host, item.id, 'enqueue', () =>
    gateway.request<BacklogEnqueueResult>(Methods.BACKLOG_ENQUEUE, { itemId: item.id }),
  );
}

export async function dequeueItem(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  await runItemAction(host, item.id, 'dequeue', () =>
    gateway.request<BacklogDequeueResult>(Methods.BACKLOG_DEQUEUE, { itemId: item.id }),
  );
}

export async function archiveItem(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  await runItemAction(host, item.id, 'archive', () =>
    gateway.request<BacklogArchiveResult>(Methods.BACKLOG_ARCHIVE, { itemId: item.id }),
  );
  host._confirmTimer.clear();
}

export async function deleteItem(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  const deleted = await runItemAction(host, item.id, 'delete', () =>
    gateway.request<BacklogDeleteResult>(Methods.BACKLOG_DELETE, { itemId: item.id }),
  );
  if (!deleted) return;
  host._confirmTimer.clear();
  if (host._selectedItemId === item.id) {
    host._selectedItemId = '';
    host._selectedItemMode = 'view';
    writeUrlState(host);
  }
  const { [item.id]: _metadata, ...remainingMetadata } = host._metadataDrafts;
  const { [item.id]: _launchPlan, ...remainingLaunchPlans } = host._launchDrafts;
  host._metadataDrafts = remainingMetadata;
  host._launchDrafts = remainingLaunchPlans;
}

export function requestArchive(host: BacklogPanelHost, item: BacklogItem): void {
  host._confirmTimer.confirm(
    cleanupConfirmId('archive', item.id),
    () => void archiveItem(host, item),
  );
}

export function requestDelete(host: BacklogPanelHost, item: BacklogItem): void {
  host._confirmTimer.confirm(
    cleanupConfirmId('delete', item.id),
    () => void deleteItem(host, item),
  );
}

function buildMetadataUpdatePatch(
  item: BacklogItem,
  draft: BacklogMetadataDraft,
  priority: number,
): BacklogUpdateInput & { itemId: string } {
  const savedDraft = metadataDraftFromItem(item);
  const dispatchEditable = canEditBacklogDispatchForUi(item);
  const update: BacklogUpdateInput & { itemId: string } = { itemId: item.id };
  if (draft.title.trim() !== savedDraft.title) update.title = draft.title.trim();
  if (draft.notes !== savedDraft.notes) update.notes = draft.notes;
  if (draft.tags !== savedDraft.tags) update.tags = tagsFromInput(draft.tags);
  if (!dispatchEditable) return update;
  if (draft.project.trim() !== savedDraft.project) update.project = draft.project.trim();
  if (draft.sourceKind !== savedDraft.sourceKind) update.sourceKind = draft.sourceKind;
  if (draft.sourceRef !== savedDraft.sourceRef) update.sourceRef = draft.sourceRef;
  if (draft.flowType !== savedDraft.flowType) update.flowType = draft.flowType;
  if (priority !== Number(savedDraft.priority)) update.priority = priority;
  if (draft.autoDispatch !== savedDraft.autoDispatch) update.autoDispatch = draft.autoDispatch;
  return update;
}

export async function saveMetadata(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  const draft = metadataDraftForItem(host, item);
  if (!draft.project.trim()) {
    host._error = 'Backlog item project is required.';
    return;
  }
  if (!draft.title.trim()) {
    host._error = 'Backlog item title is required.';
    return;
  }
  const priority = Number(draft.priority);
  if (!Number.isFinite(priority) || priority < 1) {
    host._error = 'Backlog item priority must be at least 1.';
    return;
  }
  const update = buildMetadataUpdatePatch(item, draft, priority);
  const saved = await runItemAction(host, item.id, 'item fields', () =>
    gateway.request<BacklogUpdateResult>(Methods.BACKLOG_UPDATE, update),
  );
  if (!saved) return;
  const { [item.id]: _saved, ...remainingDrafts } = host._metadataDrafts;
  host._metadataDrafts = remainingDrafts;
}

export async function saveLaunchPlan(host: BacklogPanelHost, item: BacklogItem): Promise<void> {
  await runItemAction(host, item.id, 'launch plan', () =>
    gateway.request<BacklogUpdateResult>(Methods.BACKLOG_UPDATE, {
      itemId: item.id,
      launchPlan: launchPlanFromDraft(host, item.id, item) ?? null,
    }),
  );
}

export async function autoDispatch(host: BacklogPanelHost): Promise<void> {
  host._busy = 'auto';
  host._error = '';
  host._message = '';
  try {
    host._backlogQuery.requireReady();
    const result = await gateway.request<BacklogAutoDispatchTickResult>(
      Methods.BACKLOG_AUTO_DISPATCH_TICK,
      host._project === 'all' ? {} : { project: host._project },
    );
    host._message = `Auto-dispatch enqueued ${result.enqueued.length}; blocked ${result.blocked.length}`;
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}
