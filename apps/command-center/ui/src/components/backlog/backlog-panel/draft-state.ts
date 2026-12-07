import type {
  BacklogItem,
  BacklogLaunchCandidate,
  BacklogLaunchPlan,
  BacklogLaunchSlotPolicy,
} from '@farmslot/protocol';
import { defaultModelForRunner } from '@farmslot/review-dispatch';

import { visibleReviewDispatchCatalog } from '../../../utils/runner-visible-models.js';
import type { DispatchConfigChangeDetail } from '../../shared/dispatch-config-editor.js';
import type { SlotSelectorChangeDetail } from '../../shared/slot-selector-modal.js';
import { canEditBacklogDispatchForUi } from '../backlog-panel-model.js';

import {
  type BacklogDispatchDraft,
  type BacklogMetadataDraft,
  type BacklogPanelHost,
  defaultLaunchPlanDraft,
  type DraftLaunchCandidate,
  type DraftLaunchPlan,
  metadataDraftFromItem,
  NEW_PLAN_KEY,
  splitSlots,
} from './types.js';

export function createMetadataDraft(host: BacklogPanelHost): BacklogMetadataDraft {
  return {
    project: host._draftProject,
    title: host._draftTitle,
    sourceKind: host._draftSourceKind,
    sourceRef: host._draftSourceRef,
    flowType: host._draftFlow,
    notes: host._draftNotes,
    tags: host._draftTags,
    priority: host._draftPriority,
    autoDispatch: host._draftAutoDispatch,
  };
}

export function metadataDraftForItem(
  host: BacklogPanelHost,
  item: BacklogItem,
): BacklogMetadataDraft {
  const saved = metadataDraftFromItem(item);
  const draft = host._metadataDrafts[item.id];
  if (!draft || canEditBacklogDispatchForUi(item)) return draft ?? saved;
  return {
    ...saved,
    title: draft.title,
    notes: draft.notes,
    tags: draft.tags,
  };
}

export function updateMetadataDraft(
  host: BacklogPanelHost,
  item: BacklogItem,
  patch: Partial<BacklogMetadataDraft>,
): void {
  const current = metadataDraftForItem(host, item);
  const next = { ...current, ...patch };
  host._metadataDrafts = { ...host._metadataDrafts, [item.id]: next };
}

export function metadataDirty(host: BacklogPanelHost, item: BacklogItem): boolean {
  const draft = host._metadataDrafts[item.id];
  if (!draft) return false;
  const saved = metadataDraftFromItem(item);
  const descriptiveMetadataChanged =
    draft.title !== saved.title || draft.notes !== saved.notes || draft.tags !== saved.tags;
  if (!canEditBacklogDispatchForUi(item)) return descriptiveMetadataChanged;
  return (
    descriptiveMetadataChanged ||
    draft.project !== saved.project ||
    draft.sourceKind !== saved.sourceKind ||
    draft.sourceRef !== saved.sourceRef ||
    draft.flowType !== saved.flowType ||
    draft.priority !== saved.priority ||
    draft.autoDispatch !== saved.autoDispatch
  );
}

export function draftTitleForSubmit(host: BacklogPanelHost): string {
  const explicitTitle = host._draftTitle.trim();
  if (explicitTitle) return explicitTitle;
  const sourceRef = host._draftSourceRef.trim();
  if (sourceRef) return sourceRef;
  return (
    host._draftNotes
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean)
      ?.slice(0, 120) ?? ''
  );
}

export function allowedSlotsFromDraft(host: BacklogPanelHost): string[] | undefined {
  return host._draftAllowedSlots.length > 0 ? [...host._draftAllowedSlots] : undefined;
}

export function setAllowedSlots(
  host: BacklogPanelHost,
  event: CustomEvent<SlotSelectorChangeDetail>,
): void {
  host._draftAllowedSlots = [...event.detail.selected];
}

function applyScalarDispatchDraftFields(
  next: BacklogDispatchDraft,
  detail: DispatchConfigChangeDetail,
): void {
  if (detail.runner !== undefined) next.runner = detail.runner ?? '';
  if (detail.model !== undefined) next.model = detail.model ?? '';
  if (detail.effort !== undefined) next.effort = detail.effort ?? '';
  if (detail.taskTemplate !== undefined) next.taskTemplate = detail.taskTemplate;
  if (detail.prepareProfile !== undefined) next.prepareProfile = detail.prepareProfile ?? '';
  if (detail.mode !== undefined) next.mode = detail.mode ?? '';
  if (detail.devInteractiveProfile !== undefined) {
    next.devInteractiveProfile = detail.devInteractiveProfile ?? '';
  }
  if (detail.waitPolicy !== undefined) next.waitPolicy = detail.waitPolicy ?? '';
}

function applyReviewDispatchDraftFields(
  next: BacklogDispatchDraft,
  detail: DispatchConfigChangeDetail,
): void {
  if (detail.reviewPolicy !== undefined) next.reviewPolicy = detail.reviewPolicy ?? undefined;
  if (detail.reviewMode !== undefined) next.reviewMode = detail.reviewMode ?? undefined;
  if (detail.reviewContext !== undefined) next.reviewContext = detail.reviewContext ?? undefined;
  if (detail.reviewSequenceContext !== undefined) {
    next.reviewSequenceContext = detail.reviewSequenceContext ?? undefined;
  }
  if (detail.reviewSequence !== undefined) next.reviewSequence = detail.reviewSequence ?? [];
}

export function updateCreateDispatchConfig(
  host: BacklogPanelHost,
  detail: DispatchConfigChangeDetail,
): void {
  const next: BacklogDispatchDraft = { ...host._draftDispatch };
  applyScalarDispatchDraftFields(next, detail);
  applyReviewDispatchDraftFields(next, detail);
  host._draftDispatch = next;
}

export function draftFromLaunchPlan(plan: BacklogLaunchPlan | undefined): DraftLaunchPlan {
  if (!plan) return defaultLaunchPlanDraft();
  return {
    enabled: true,
    planId: plan.id,
    candidates: plan.candidates.map((candidate) => {
      const slotPolicy = candidate.slotPolicy;
      return {
        id: candidate.id,
        role: candidate.role,
        runner: candidate.runner ?? 'claude',
        model:
          candidate.model ??
          defaultModelForRunner(candidate.runner ?? 'claude', visibleReviewDispatchCatalog()) ??
          '',
        effort: candidate.effort ?? '',
        variant: candidate.variant ?? '',
        slotPolicyKind: slotPolicy.kind,
        slotsText:
          slotPolicy.kind === 'exact'
            ? slotPolicy.slotId
            : (slotPolicy.allowedSlots ?? []).join(', '),
      } satisfies DraftLaunchCandidate;
    }),
  };
}

export function launchDraftForKey(
  host: BacklogPanelHost,
  key: string,
  item?: BacklogItem,
): DraftLaunchPlan {
  const draft = host._launchDrafts[key];
  if (draft) return draft;
  return draftFromLaunchPlan(item?.launchPlan);
}

export function setLaunchDraft(host: BacklogPanelHost, key: string, draft: DraftLaunchPlan): void {
  host._launchDrafts = { ...host._launchDrafts, [key]: draft };
}

function candidateSlotPolicy(candidate: DraftLaunchCandidate): BacklogLaunchSlotPolicy {
  const slots = splitSlots(candidate.slotsText);
  if (candidate.slotPolicyKind === 'exact') {
    return { kind: 'exact', slotId: slots[0] ?? '' };
  }
  if (candidate.slotPolicyKind === 'pool') {
    return { kind: 'pool', allowedSlots: slots };
  }
  return slots.length > 0 ? { kind: 'spread', allowedSlots: slots } : { kind: 'spread' };
}

export function launchPlanFromDraft(
  host: BacklogPanelHost,
  key: string,
  item?: BacklogItem,
): BacklogLaunchPlan | undefined {
  const draft = launchDraftForKey(host, key, item);
  if (!draft.enabled) return undefined;
  return {
    id: draft.planId,
    version: 1,
    candidates: draft.candidates.map(
      (candidate): BacklogLaunchCandidate => ({
        id: candidate.id,
        role: candidate.role,
        runner: candidate.runner || undefined,
        model: candidate.model || undefined,
        effort: candidate.effort || undefined,
        variant: candidate.role === 'comparison' ? candidate.variant : undefined,
        slotPolicy: candidateSlotPolicy(candidate),
      }),
    ),
  };
}

export function updateLaunchCandidate(
  host: BacklogPanelHost,
  key: string,
  index: number,
  patch: Partial<DraftLaunchCandidate>,
  item?: BacklogItem,
): void {
  const draft = launchDraftForKey(host, key, item);
  const candidates = draft.candidates.map((candidate, i) =>
    i === index ? { ...candidate, ...patch } : candidate,
  );
  setLaunchDraft(host, key, { ...draft, candidates });
}

export function itemForLaunchSelector(
  host: BacklogPanelHost,
  key: string,
): BacklogItem | undefined {
  return key === NEW_PLAN_KEY ? undefined : host._items.find((item) => item.id === key);
}

export function launchSelectorProject(host: BacklogPanelHost, key: string): string {
  return key === NEW_PLAN_KEY
    ? host._draftProject
    : (itemForLaunchSelector(host, key)?.project ?? '');
}

export function setLaunchCandidateSlots(
  host: BacklogPanelHost,
  event: CustomEvent<SlotSelectorChangeDetail>,
): void {
  const selector = host._launchSlotSelector;
  if (!selector) return;
  const item = itemForLaunchSelector(host, selector.key);
  const draft = launchDraftForKey(host, selector.key, item);
  const candidate = draft.candidates[selector.index];
  const selected =
    candidate?.slotPolicyKind === 'exact'
      ? event.detail.selected.slice(0, 1)
      : event.detail.selected;
  updateLaunchCandidate(
    host,
    selector.key,
    selector.index,
    { slotsText: selected.join(', ') },
    item,
  );
}

export function launchPlanDirty(host: BacklogPanelHost, item: BacklogItem): boolean {
  if (!host._launchDrafts[item.id]) return false;
  const draftPlan = launchPlanFromDraft(host, item.id, item) ?? null;
  return JSON.stringify(draftPlan) !== JSON.stringify(item.launchPlan ?? null);
}
