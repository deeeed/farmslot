// What `dispatch.queue.update` can change on a queued item, as a draft and the patch it saves.
import {
  type DispatchQueueUpdateParams,
  type QueueItem,
  type ReviewRequestContext,
  type ReviewSequence,
  runnerModelEffortParts,
  type SlotStatus,
  type SourceSelection,
} from '@farmslot/protocol';
import { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { publicationReviewsEnabled } from '../dispatch/dispatch-wizard-draft.js';
import type { SlotChoiceOption } from '../shared/slot-choice-list.js';

export type QueueItemPatch = Omit<DispatchQueueUpdateParams, 'itemId'>;

export interface QueueItemDraft {
  label: string;
  priority: string;
  /** Empty when the item is not pinned to one slot. */
  slotId: string;
  allowedSlots: string[];
  sourceSelections: SourceSelection[];
  freshChain: boolean;
  /** Set once the operator changes the review plan; an untouched plan is never sent. */
  reviews?: { sequence: ReviewSequence; context?: ReviewRequestContext };
}

export function queueItemDraft(item: QueueItem): QueueItemDraft {
  return {
    label: item.label ?? '',
    priority: String(item.priority),
    slotId: item.slotId ?? '',
    allowedSlots: [...(item.allowedSlots ?? [])],
    sourceSelections: structuredClone(item.sourceSelections ?? []),
    freshChain: item.reviewContext?.freshChain === true,
  };
}

/** Why this item cannot be edited at all, or an empty string. */
export function queueItemLock(item: QueueItem | undefined, orphaned: boolean): string {
  if (!item) return 'This item is no longer queued, so it cannot be edited.';
  if (item.status !== 'queued') return `This item is ${item.status}, so it cannot be edited.`;
  if (orphaned) return 'Its backlog item is gone. Remove this row instead of editing it.';
  return '';
}

/** Why slots do not apply to this item, or an empty string. */
export function queueItemPlacementLock(item: QueueItem): string {
  if (item.reviewWorkspaceTarget)
    return `Runs on ${item.reviewWorkspaceTarget.machine}, not on a slot.`;
  if (item.kind === 'restore' || item.queueKind === 'restore')
    return 'A parked run returns to its own machine.';
  if (item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live')
    return 'A static review runs on a review machine, not on a slot.';
  return '';
}

export function queueItemHasReviewPlan(item: QueueItem): boolean {
  const mode = item.mode === 'validation' ? 'autonomous' : item.mode;
  return Boolean(item.reviewSequence?.length) || publicationReviewsEnabled(item.flowType, mode);
}

/** A WARM review continues its lineage, so only a COLD one can start a fresh chain. */
export const canStartFreshChain = (item: QueueItem): boolean =>
  item.flowType === 'review-pr' && item.reviewMode !== 'warm';

/** The plan's picker, and why a plan queued by an older version could not be read into it. */
export function queueItemReviewPicker(item: QueueItem): {
  picker: ReviewDispatchViewModel;
  problem: string;
} {
  const build = (sequence: ReviewSequence, reviewContext?: ReviewRequestContext) =>
    new ReviewDispatchViewModel({
      context: {
        allowedActions: ['configure'],
        allowSequence: true,
        allowEmpty: true,
        maxRows: 5,
        reviewContext,
      },
      sequence,
    });
  try {
    return { picker: build(item.reviewSequence ?? [], item.reviewSequenceContext), problem: '' };
  } catch (error) {
    // Expected for a plan saved before static reviews: the operator replaces it from an empty one.
    return { picker: build([]), problem: error instanceof Error ? error.message : String(error) };
  }
}

export function queueItemDraftErrors(item: QueueItem, draft: QueueItemDraft): string[] {
  const errors: string[] = [];
  const priority = Number(draft.priority);
  if (!draft.priority.trim() || !Number.isSafeInteger(priority) || priority < 1)
    errors.push('Priority must be a whole number of 1 or more.');
  if (
    !queueItemPlacementLock(item) &&
    draft.slotId &&
    draft.allowedSlots.length &&
    !draft.allowedSlots.includes(draft.slotId)
  )
    errors.push(`${draft.slotId} is pinned but is not an allowed slot.`);
  return errors;
}

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** Only the fields that differ from the item, in one request, so a refusal saves none of them. */
export function queueItemPatch(item: QueueItem, draft: QueueItemDraft): QueueItemPatch {
  const saved = queueItemDraft(item);
  const patch: QueueItemPatch = {};
  if (draft.label.trim() !== saved.label.trim()) patch.label = draft.label.trim();
  if (Number(draft.priority) !== item.priority) patch.priority = Number(draft.priority);
  if (draft.slotId !== saved.slotId) patch.slotId = draft.slotId || null;
  if (!same([...draft.allowedSlots].sort(), [...saved.allowedSlots].sort()))
    patch.allowedSlots = draft.allowedSlots.length ? draft.allowedSlots : null;
  if (!same(draft.sourceSelections, saved.sourceSelections))
    patch.sourceSelections = draft.sourceSelections;
  if (draft.freshChain !== saved.freshChain)
    patch.reviewContext = draft.freshChain ? { freshChain: true, reviewLineages: [null] } : null;
  if (draft.reviews) {
    const { sequence, context } = draft.reviews;
    if (!same(sequence, item.reviewSequence ?? [])) {
      patch.reviewSequence = sequence.length ? sequence : null;
    }
    // The context has one entry per review, so a changed plan always carries its own.
    if (patch.reviewSequence !== undefined || !same(context, item.reviewSequenceContext))
      patch.reviewSequenceContext = context ?? null;
  }
  return patch;
}

/** Changes when anything this editor saves changes on the gateway, and for nothing else. */
export const queueItemRevision = (item: QueueItem): string =>
  JSON.stringify([
    queueItemDraft(item),
    item.reviewContext,
    item.reviewSequence,
    item.reviewSequenceContext,
  ]);

/** This project's slots, and any allowed slot the fleet no longer has so it can be removed. */
export function queueItemSlotOptions(
  item: QueueItem,
  slots: readonly SlotStatus[],
  selected: readonly string[],
): SlotChoiceOption[] {
  const known = slots.filter((slot) => slot.project === item.project);
  const missing = selected.filter((id) => !known.some((slot) => slot.slot === id));
  return [
    ...known.map((slot) => {
      const off = slot.enabled === false || slot.dispatchable === false;
      return {
        slotId: slot.slot,
        branch: slot.branch || 'no branch',
        task: slot.machine,
        lifecycle: slot.lifecycle,
        state: off ? 'unavailable' : (slot.agent ?? 'idle'),
        disabled: off && !selected.includes(slot.slot),
        warning: off,
      };
    }),
    ...missing.map((slotId) => ({
      slotId,
      branch: 'not a slot of this project',
      lifecycle: 'missing',
      warning: true,
    })),
  ];
}

/** What was fixed when the item was queued. Changing any of it needs a new dispatch. */
export function queueItemFacts(item: QueueItem): [label: string, value: string][] {
  const template = item.executionTemplateId ?? item.taskTemplate?.variant;
  const facts: [string, string | null | undefined][] = [
    ['Work', item.ticketOrPr],
    ['Project', item.project],
    ['Flow', item.flowType],
    ['Runner', runnerModelEffortParts(item.runner, item.model, item.effort).join(' / ')],
    ['Transport', item.transport],
    ['Mode', item.mode],
    ['Template', template],
    ['Prepare', item.prepareProfile],
    ['App', item.app],
    ['Domain', item.domain],
    ['Branch', item.branch],
    ['Review', [item.reviewMode, item.reviewValidationDepth].filter(Boolean).join(' / ')],
    ['Tags', item.tags?.join(', ')],
    ['Queued', new Date(item.createdAt).toLocaleString()],
    ['Waiting', item.waitingReason],
  ];
  return facts.flatMap(([label, value]): [string, string][] => (value ? [[label, value]] : []));
}
