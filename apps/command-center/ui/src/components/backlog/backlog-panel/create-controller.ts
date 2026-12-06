import type { BacklogCreateResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { tagsFromInput } from '../../shared/planning-badges.js';
import { syncedBacklogDraftProject } from '../backlog-panel-model.js';

import { ensureDispatchConfigDataFor } from './dispatch-config-controller.js';
import {
  allowedSlotsFromDraft,
  draftTitleForSubmit,
  launchPlanFromDraft,
  setLaunchDraft,
} from './draft-state.js';
import { getAvailableProjects, slotOptionsForProject } from './query-selectors.js';
import {
  type BacklogMetadataDraft,
  type BacklogPanelHost,
  defaultDispatchDraft,
  defaultLaunchPlanDraft,
  NEW_PLAN_KEY,
  priorityFromInput,
} from './types.js';
import { writeUrlState } from './url-state.js';

export function setSlotSelectorOpen(host: BacklogPanelHost, open: boolean): void {
  host._slotSelectorOpen = open;
  writeUrlState(host);
}

export function setDraftProject(host: BacklogPanelHost, project: string): void {
  if (project === host._draftProject) return;
  host._draftProject = project;
  const projectSlotIds = new Set(slotOptionsForProject(host, project).map((slot) => slot.slot));
  host._draftAllowedSlots = host._draftAllowedSlots.filter((slotId) => projectSlotIds.has(slotId));
  host._draftDispatch = {
    ...host._draftDispatch,
    taskTemplate: null,
    prepareProfile: '',
    mode: '',
    devInteractiveProfile: '',
  };
  if (project && getAvailableProjects(host).includes(project)) {
    void ensureDispatchConfigDataFor(host, project, host._draftFlow);
  }
}

export function setCreatePanelOpen(host: BacklogPanelHost, open: boolean): void {
  if (open && !host._createPanelOpen) {
    const project = syncedBacklogDraftProject({
      currentProject: host._draftProject,
      availableProjects: getAvailableProjects(host),
      globalProjects: host._globalFilters.projects,
    });
    if (project !== host._draftProject) {
      setDraftProject(host, project);
    } else if (project) {
      void ensureDispatchConfigDataFor(host, project, host._draftFlow);
    }
  }
  host._createPanelOpen = open;
  if (!open) {
    host._launchSlotSelector = null;
    if (host._slotSelectorOpen) setSlotSelectorOpen(host, false);
  }
  writeUrlState(host);
}

export function updateCreateMetadata(
  host: BacklogPanelHost,
  patch: Partial<BacklogMetadataDraft>,
): void {
  if (patch.project !== undefined && patch.project !== host._draftProject) {
    setDraftProject(host, patch.project);
  }
  if (patch.title !== undefined) host._draftTitle = patch.title;
  if (patch.sourceKind !== undefined) host._draftSourceKind = patch.sourceKind;
  if (patch.sourceRef !== undefined) host._draftSourceRef = patch.sourceRef;
  if (patch.flowType !== undefined && patch.flowType !== host._draftFlow) {
    host._draftFlow = patch.flowType;
    host._draftDispatch = {
      ...host._draftDispatch,
      taskTemplate: null,
      mode: '',
      devInteractiveProfile: '',
      reviewPolicy: undefined,
      reviewSequence: [],
    };
    if (host._draftProject) {
      void ensureDispatchConfigDataFor(host, host._draftProject, host._draftFlow);
    }
  }
  if (patch.notes !== undefined) host._draftNotes = patch.notes;
  if (patch.tags !== undefined) host._draftTags = patch.tags;
  if (patch.priority !== undefined) host._draftPriority = patch.priority;
  if (patch.autoDispatch !== undefined) host._draftAutoDispatch = patch.autoDispatch;
}

export async function createItem(host: BacklogPanelHost, event: Event): Promise<void> {
  event.preventDefault();
  host._error = '';
  host._message = '';
  const form = event.currentTarget as HTMLFormElement;
  const validationErrors = form.querySelector('dispatch-config-editor')?.validationErrors ?? [];
  if (validationErrors.length) {
    host._error = validationErrors.join(' ');
    return;
  }
  if (!host._draftProject) {
    host._error = 'Select a project before creating a backlog item.';
    return;
  }
  const title = draftTitleForSubmit(host);
  if (!title) {
    host._error = 'Add a Jira/GitHub ref, a title, or notes before creating a backlog item.';
    return;
  }
  host._busy = 'create';
  try {
    host._backlogQuery.requireReady();
    await gateway.request<BacklogCreateResult>(Methods.BACKLOG_CREATE, {
      project: host._draftProject,
      title,
      sourceKind: host._draftSourceKind,
      sourceRef: host._draftSourceRef || undefined,
      flowType: host._draftFlow,
      notes: host._draftNotes || undefined,
      tags: tagsFromInput(host._draftTags),
      priority: priorityFromInput(host._draftPriority),
      allowedSlots: allowedSlotsFromDraft(host),
      autoDispatch: host._draftAutoDispatch,
      runner: host._draftDispatch.runner || undefined,
      model: host._draftDispatch.model || undefined,
      effort: host._draftDispatch.effort || undefined,
      taskTemplate: host._draftDispatch.taskTemplate ?? undefined,
      prepareProfile: host._draftDispatch.prepareProfile || undefined,
      mode: host._draftDispatch.mode || undefined,
      devInteractiveProfile: host._draftDispatch.devInteractiveProfile || undefined,
      reviewPolicy: host._draftDispatch.reviewPolicy,
      reviewSequenceContext: host._draftDispatch.reviewSequenceContext,
      reviewMode: host._draftDispatch.reviewMode,
      reviewContext: host._draftDispatch.reviewContext,
      waitPolicy: host._draftDispatch.waitPolicy || host.defaultWaitPolicy || undefined,
      reviewSequence:
        host._draftDispatch.reviewSequence.length > 0
          ? host._draftDispatch.reviewSequence
          : undefined,
      launchPlan: launchPlanFromDraft(host, NEW_PLAN_KEY),
    });
    host._draftTitle = '';
    host._draftSourceRef = '';
    host._draftNotes = '';
    host._draftTags = '';
    host._draftAllowedSlots = [];
    host._draftDispatch = defaultDispatchDraft();
    setLaunchDraft(host, NEW_PLAN_KEY, defaultLaunchPlanDraft());
    host._message = 'Backlog item created';
    setCreatePanelOpen(host, false);
  } catch (err) {
    host._error = (err as Error).message;
  } finally {
    host._busy = '';
  }
}
