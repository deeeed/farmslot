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

/** What `dispatch.queue.update` can change on a queued item, as the form holds it. */
export interface QueueItemDraft {
  label: string;
  priority: string;
  /** Empty when the item is not pinned to one slot. */
  slotId: string;
  allowedSlots: readonly string[];
  sourceSelections: readonly SourceSelection[];
  freshChain: boolean;
  /** Set once the plan is edited; an untouched plan is never sent. */
  reviews?: { sequence: ReviewSequence; context?: ReviewRequestContext };
}

export type QueueItemPatch = Omit<DispatchQueueUpdateParams, 'itemId'>;

const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
const isRestore = (item: QueueItem) => item.kind === 'restore' || item.queueKind === 'restore';

/** What the operator asked for: after a failed dispatch `slotId` holds the slot that was tried. */
const requestedSlot = (item: QueueItem & { requestedSlotId?: string | null }) =>
  item.requestedSlotId ?? '';

export const draftOfQueueItem = (item: QueueItem): QueueItemDraft => ({
  label: item.label ?? '',
  priority: `${item.priority}`,
  slotId: requestedSlot(item),
  allowedSlots: item.allowedSlots ?? [],
  sourceSelections: item.sourceSelections ?? [],
  freshChain: Boolean(item.reviewContext?.freshChain),
});

function reviewPatch(item: QueueItem, { reviews }: QueueItemDraft): QueueItemPatch {
  if (!reviews) return {};
  const planChanged = differs(reviews.sequence, item.reviewSequence ?? []);
  if (!planChanged && !differs(reviews.context, item.reviewSequenceContext)) return {};
  return {
    ...(planChanged
      ? { reviewSequence: reviews.sequence.length ? reviews.sequence : null }
      : undefined),
    // One entry per review, so a changed plan always carries its own context.
    reviewSequenceContext: reviews.context ?? null,
  };
}

/** Only what differs from the item, sent as one request. */
export function patchOfQueueItem(item: QueueItem, draft: QueueItemDraft): QueueItemPatch {
  const before = draftOfQueueItem(item);
  const label = draft.label.trim();
  const slots = [...draft.allowedSlots].sort();
  return {
    ...(label !== before.label.trim() ? { label } : {}),
    ...(Number(draft.priority) !== item.priority ? { priority: Number(draft.priority) } : {}),
    ...(draft.slotId !== before.slotId ? { slotId: draft.slotId || null } : {}),
    ...(differs(slots, [...before.allowedSlots].sort())
      ? { allowedSlots: slots.length ? slots : null }
      : {}),
    ...(differs(draft.sourceSelections, before.sourceSelections)
      ? { sourceSelections: [...draft.sourceSelections] }
      : {}),
    ...(draft.freshChain !== before.freshChain
      ? { reviewContext: draft.freshChain ? { freshChain: true, reviewLineages: [null] } : null }
      : {}),
    ...reviewPatch(item, draft),
  };
}

/** Changes only when something this form saves changed on the gateway. */
export const queueItemRevision = (item: QueueItem): string =>
  JSON.stringify([
    draftOfQueueItem(item),
    item.reviewSequence,
    item.reviewSequenceContext,
    item.reviewContext,
  ]);

/** Why the item cannot be edited now; empty when it can. */
export function queueItemLock(item: QueueItem | undefined, orphaned: boolean): string {
  if (!item) return 'This item is no longer queued.';
  if (item.status !== 'queued') return `This item is already ${item.status}.`;
  return orphaned ? 'Its backlog item is gone. Remove this item instead of editing it.' : '';
}

/** Why slots do not apply to the item; empty when they do. */
export function queueItemPlacementLock(item: QueueItem): string {
  const machine = item.reviewWorkspaceTarget?.machine;
  if (machine) return `Runs on ${machine}, not on a slot.`;
  if (isRestore(item)) return 'A parked run returns to its own machine.';
  if (item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live')
    return 'A static review runs on a review machine, not on a slot.';
  return item.prWork ? 'PR automation picks the slot from its own settings on every dispatch.' : '';
}

/** A comparison review that continues nothing is always started fresh by the gateway. */
function mustStartFresh(item: QueueItem): boolean {
  if (item.flowType !== 'review-pr' || item.reviewValidationDepth === 'full-live') return false;
  const comparison = item.lane === 'comparison' && Boolean(item.variant?.trim());
  return comparison && !item.reviewContext?.reviewLineages.some(Boolean);
}

export function queueItemSections(item: QueueItem) {
  return {
    sources: !isRestore(item),
    // A WARM review continues its lineage, so only a COLD one can start a fresh chain.
    freshChain:
      item.flowType === 'review-pr' && item.reviewMode !== 'warm' && !mustStartFresh(item),
    reviews:
      Boolean(item.reviewSequence?.length) ||
      item.flowType === 'fix-bug' ||
      (item.flowType === 'dev' && Boolean(item.mode) && item.mode !== 'interactive'),
  };
}

export function queueItemDraftProblem(item: QueueItem, draft: QueueItemDraft): string {
  const least = isRestore(item) ? 0 : 1; // Parked runs may sit ahead of everything, at 0.
  if (!/^\s*\d{1,9}\s*$/.test(draft.priority) || Number(draft.priority) < least)
    return `Priority must be a whole number of ${least} or more.`;
  const outside = draft.allowedSlots.length > 0 && !draft.allowedSlots.includes(draft.slotId);
  return draft.slotId && outside && !queueItemPlacementLock(item)
    ? `${draft.slotId} is pinned but is not an allowed slot.`
    : '';
}

/**
 * The plan's picker. `continued` names the runner of each row queued COLD on an earlier review;
 * `problem` says why a plan queued by an older version could not be read.
 */
export function queueItemReviewPicker(item: QueueItem) {
  const context = {
    allowedActions: ['configure' as const],
    allowSequence: true,
    allowEmpty: true,
    maxRows: 5,
  };
  try {
    const picker = new ReviewDispatchViewModel({
      context: { ...context, reviewContext: item.reviewSequenceContext },
      sequence: item.reviewSequence ?? [],
    });
    const continued = new Map<number, string>();
    for (const { id, context: lineage, selection } of picker.rows)
      if (lineage && selection.mode === 'cold') continued.set(id, selection.runner);
    return { picker, continued, problem: '' };
  } catch (error) {
    // Expected for a plan saved before static reviews: it is replaced from an empty one.
    const problem = error instanceof Error ? error.message : String(error);
    const picker = new ReviewDispatchViewModel({ context, sequence: [] });
    return { picker, continued: new Map<number, string>(), problem };
  }
}

/** The edited plan; an incomplete one stays empty while the picker's errors block the save. */
export function reviewsOfPicker({
  picker,
  continued,
}: Omit<ReturnType<typeof queueItemReviewPicker>, 'problem'>): NonNullable<
  QueueItemDraft['reviews']
> {
  if (!picker.valid) return { sequence: [] };
  const sequence = picker.toSequence();
  if (picker.freshChain) return { sequence, context: picker.toReviewContext() };
  // `toReviewContext` forgets the lineage of a COLD row; the very row queued with one keeps it.
  const reviewLineages = picker.rows.map((row) => {
    const { mode, runner } = row.selection;
    const kept = mode === 'warm' || continued.get(row.id) === runner;
    return kept ? row.context : null;
  });
  return reviewLineages.some(Boolean) ? { sequence, context: { reviewLineages } } : { sequence };
}

/** Usable slots of the item's project, and every slot it already names. */
export function queueItemSlotIds(item: QueueItem, slots: readonly SlotStatus[]): string[] {
  const usable = slots.filter(
    (slot) =>
      slot.project === item.project && slot.enabled !== false && slot.dispatchable !== false,
  );
  const named = [...(item.allowedSlots ?? []), ...(item.slotId ? [item.slotId] : [])];
  return [...new Set([...usable.map((slot) => slot.slot), ...named])];
}

/** What was fixed when the item was queued. */
export const queueItemFacts = (item: QueueItem): string[] =>
  [
    `${item.project} · ${item.flowType} · ${item.ticketOrPr}`,
    runnerModelEffortParts(item.runner, item.model, item.effort).join(' / '),
    [item.transport, item.mode, item.executionTemplateId ?? item.taskTemplate?.variant]
      .filter(Boolean)
      .join(' · '),
    item.prepareProfile ? `Prepare ${item.prepareProfile}` : '',
    item.branch ? `Branch ${item.branch}` : '',
    mustStartFresh(item) ? 'Starts a fresh review chain' : '',
    item.waitingReason ?? '',
  ].filter(Boolean);
