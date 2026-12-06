import type {
  RoadmapItemStage,
  RoadmapPromoteResult,
  RoadmapRefineResult,
  RoadmapSaveResult,
  SafetyTier,
} from '@farmslot/protocol';
import { isConcreteRoadmapProject, Methods, ROADMAP_UNASSIGNED_PROJECT } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { tagsFromInput } from '../../shared/planning-badges.js';
import {
  concretePlanningProjects,
  syncedDraftTargetProjects,
} from '../../shared/planning-projects.js';
import { defaultSpecBody, type PromotionDraft } from '../roadmap-panel-model.js';

import {
  followRoadmapMutation,
  setRunnerPickerOpen,
  syncRoadmapEditor,
} from './selection-controller.js';
import { getSelectedRoadmapItem, newTitleForSubmit } from './selection-model.js';
import type { PromotionDraftModalMode, RoadmapPanelHost } from './types.js';
import {
  closePromotionDraftModal,
  navigateToWorkerTerminal,
  writeRoadmapUrlState,
} from './url-state.js';

export async function createRoadmapItem(host: RoadmapPanelHost, event: Event): Promise<void> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  event.preventDefault();
  const selectionGeneration = host._selectionGeneration;
  host._busy = 'create';
  host._error = '';
  host._message = '';
  try {
    host._listQuery.requireReady();
    const result = await gateway.request<RoadmapSaveResult>(Methods.ROADMAP_SAVE, {
      item: {
        project: host._newProject || ROADMAP_UNASSIGNED_PROJECT,
        targetProjects: host._newTargetProjects,
        title: newTitleForSubmit(host),
        stage: 'rough',
        tags: tagsFromInput(host._newTags),
        source: { kind: 'manual' },
        body: host._newBody || 'Raw idea.\n',
      },
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return;
    host._newTitle = '';
    host._newBody = '';
    host._newTags = '';
    host._newTargetProjects = syncedDraftTargetProjects({
      currentTargets: [],
      concreteGlobalProjects: concretePlanningProjects(host._globalFilters.projects),
      preserveCurrentTargets: false,
    });
    host._newTargetProjectsTouched = false;
    host._message = 'Roadmap item captured';
    followRoadmapMutation(host, result.item, selectionGeneration);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}

export async function saveSelectedRoadmapItem(host: RoadmapPanelHost): Promise<void> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  const selected = getSelectedRoadmapItem(host);
  if (!selected) return;
  const selectionGeneration = host._selectionGeneration;
  host._busy = 'save';
  host._error = '';
  host._message = '';
  try {
    host._listQuery.requireReady();
    const result = await gateway.request<RoadmapSaveResult>(Methods.ROADMAP_SAVE, {
      expectedHash: host._editHash,
      item: {
        id: selected.id,
        project: host._editProject,
        targetProjects: host._editTargetProjects,
        title: host._editTitle,
        stage: host._editStage,
        tags: tagsFromInput(host._editTags),
        source: selected.source,
        body: host._editBody,
        promotion: selected.promotion,
      },
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return;
    host._message = 'Roadmap item saved';
    followRoadmapMutation(host, result.item, selectionGeneration);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}

export async function refineSelectedRoadmapItem(
  host: RoadmapPanelHost,
  launch: boolean,
): Promise<void> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  const selected = getSelectedRoadmapItem(host);
  if (!selected) return;
  const selectionGeneration = host._selectionGeneration;
  host._busy = launch ? 'refine-launch' : 'refine';
  host._error = '';
  host._message = '';
  try {
    host._listQuery.requireReady();
    const selection = host._refinementPicker.toSelection();
    const result = await gateway.request<RoadmapRefineResult>(Methods.ROADMAP_REFINE, {
      itemId: selected.id,
      expectedHash: host._editHash,
      launch,
      runner: selection.runner,
      model: selection.model ?? undefined,
      effort: selection.effort ?? undefined,
      ...(host._refineCommand.trim() ? { runnerCommand: host._refineCommand.trim() } : {}),
      ...(host._refineSafetyTier ? { safetyTier: host._refineSafetyTier as SafetyTier } : {}),
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return;
    const selectedRunner = [result.runner, result.model, result.safetyTier]
      .filter(Boolean)
      .join(' ');
    const runnerSuffix = selectedRunner ? ` (${selectedRunner})` : '';
    host._message = launch
      ? result.launched
        ? `Refinement terminal launched${runnerSuffix}: ${result.attachCommand}`
        : `Refinement terminal reopened${runnerSuffix}: ${result.attachCommand}`
      : `Refinement prompt ready${runnerSuffix}: ${result.promptPath}`;
    if (launch) setRunnerPickerOpen(host, false);
    followRoadmapMutation(host, result.item, selectionGeneration);
    if (launch && result.tmuxWorker) {
      navigateToWorkerTerminal(result.tmuxWorker);
    }
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}

export async function continueExistingRefinementSession(host: RoadmapPanelHost): Promise<void> {
  const session = host._existingRefinementSession;
  if (!session?.exists) return;
  if (session.tmuxWorker) {
    setRunnerPickerOpen(host, false);
    host._message = `Refinement terminal reopened: ${session.attachCommand}`;
    navigateToWorkerTerminal(session.tmuxWorker);
    return;
  }
  await refineSelectedRoadmapItem(host, true);
}

export async function setSelectedStage(
  host: RoadmapPanelHost,
  stage: RoadmapItemStage,
): Promise<void> {
  if (!getSelectedRoadmapItem(host)) return;
  host._editStage = stage;
  await saveSelectedRoadmapItem(host);
}

export async function deleteSelectedRoadmapItem(host: RoadmapPanelHost): Promise<void> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  // Snapshot the target rather than re-reading `_selected`, which falls back to
  // `_items[0]` and so can resolve to a different item than the one named in the
  // prompt. This is defence in depth, not a live bug: `window.confirm` blocks the JS
  // thread, so no state update can land between the prompt and the reads below. It
  // becomes a real swap the moment this is replaced with an async dialog — and
  // `_editHash` moves with the selection, so the hash guard would not catch it.
  const target = getSelectedRoadmapItem(host);
  const expectedHash = host._editHash;
  if (!target) return;
  const ok = window.confirm(
    `Delete roadmap item "${target.title}"? This removes its markdown file.`,
  );
  if (!ok) return;
  host._busy = 'delete';
  host._error = '';
  host._message = '';
  try {
    host._listQuery.requireReady();
    await gateway.request(Methods.ROADMAP_DELETE, {
      itemId: target.id,
      expectedHash,
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return;
    host._message = 'Roadmap item deleted';
    syncRoadmapEditor(host, null);
    writeRoadmapUrlState(host);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}

export function addPromotionSpec(host: RoadmapPanelHost): void {
  const selected = getSelectedRoadmapItem(host);
  const next = [
    ...host._promotionDrafts,
    {
      project:
        host._editTargetProjects[0] ??
        (selected && isConcreteRoadmapProject(selected.project) ? selected.project : ''),
      title: selected?.title ?? '',
      body: defaultSpecBody(selected),
    },
  ];
  host._promotionDrafts = next;
  host._promotionOpen = true;
  openPromotionDraftModal(host, next.length - 1, 'edit');
}

export function updatePromotionSpec(
  host: RoadmapPanelHost,
  index: number,
  patch: Partial<PromotionDraft>,
): void {
  host._promotionDrafts = host._promotionDrafts.map((spec, i) =>
    i === index ? { ...spec, ...patch } : spec,
  );
}

export function removePromotionSpec(host: RoadmapPanelHost, index: number): void {
  host._promotionDrafts = host._promotionDrafts.filter((_, i) => i !== index);
  if (host._promotionDraftModalIndex === index) {
    closePromotionDraftModal(host);
  } else {
    if (host._promotionDraftModalIndex > index) host._promotionDraftModalIndex -= 1;
    writeRoadmapUrlState(host);
  }
}

export function openPromotionDraftModal(
  host: RoadmapPanelHost,
  index: number,
  mode: PromotionDraftModalMode = 'view',
): void {
  host._promotionDraftModalIndex = index;
  host._promotionDraftModalMode = mode;
  host._promotionOpen = true;
  writeRoadmapUrlState(host);
}

export function setPromotionDraftModalMode(
  host: RoadmapPanelHost,
  mode: PromotionDraftModalMode,
): void {
  host._promotionDraftModalMode = mode;
  writeRoadmapUrlState(host);
}

export async function promoteSelectedRoadmapItem(host: RoadmapPanelHost): Promise<void> {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  const selected = getSelectedRoadmapItem(host);
  if (!selected) return;
  const selectionGeneration = host._selectionGeneration;
  host._busy = 'promote';
  host._error = '';
  host._message = '';
  try {
    host._listQuery.requireReady();
    const result = await gateway.request<RoadmapPromoteResult>(Methods.ROADMAP_PROMOTE, {
      itemId: selected.id,
      expectedHash: host._editHash,
      specs: host._promotionDrafts.map((spec) => ({
        project: spec.project || undefined,
        title: spec.title,
        body: spec.body,
        tags: tagsFromInput(host._editTags),
      })),
    });
    if (workspace !== getResourceWorkspaceKey() || epoch !== gateway.connectionEpoch) return;
    host._message = `Promoted ${result.backlogItems.length} backlog spec${result.backlogItems.length === 1 ? '' : 's'}`;
    followRoadmapMutation(host, result.roadmapItem, selectionGeneration);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}
