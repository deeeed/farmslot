import { useEffect, useMemo, useRef, useState } from 'react';

import { type DispatchQueueUpdateResult, Methods, type QueueItem } from '@farmslot/protocol';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { showToast } from '../../lib/feedback';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useFleetStore } from '../../store/fleet';

import {
  backlogPlanningQuery,
  currentPlanningRead,
  dispatchQueuePlanningQuery,
} from './planning-resources';
import {
  draftOfQueueItem,
  patchOfQueueItem,
  type QueueItemDraft,
  queueItemDraftProblem,
  queueItemLock,
  type QueueItemPatch,
  queueItemReviewPicker,
  queueItemRevision,
  queueItemSlotIds,
  reviewsOfPicker,
} from './queue-item-edit-model';

const formOf = (item: QueueItem) => ({
  base: item,
  draft: draftOfQueueItem(item),
  ...queueItemReviewPicker(item),
});

/** The item as the gateway now holds it, and what stands in the way of editing it. */
function useQueuedItem(opened: QueueItem) {
  const access = useWorkspaceRenderAccess();
  const connected = useConnectionStore((state) => state.status === 'connected');
  const queue = useResourceQuery(access === 'farm' ? dispatchQueuePlanningQuery : undefined);
  const backlog = useResourceQuery(access === 'farm' ? backlogPlanningQuery : undefined);
  const live = queue.data ? queue.data.items.find((item) => item.id === opened.id) : opened;
  const orphaned =
    backlog.status === 'ready' &&
    Boolean(opened.backlogItemId) &&
    !backlog.data?.items.some((item) => item.id === opened.backlogItemId);
  // Whether a linked item lost its backlog item is only known from a current backlog.
  const linked = Boolean(opened.backlogItemId);
  const ready = connected && queue.status === 'ready' && (!linked || backlog.status === 'ready');
  const locked = queueItemLock(live, orphaned);
  return {
    live,
    /** Throws unless what the form was checked against is still current. */
    command() {
      if (linked) currentPlanningRead(backlogPlanningQuery, backlog.data);
      return currentPlanningRead(dispatchQueuePlanningQuery, queue.data);
    },
    editable: ready && !locked,
    lock: locked || (ready ? '' : 'Saved copy. Editing waits for a current read from the farm.'),
  };
}

/** Why the edit cannot be saved as it stands; empty when it can. */
function editProblem(
  { base, draft, picker }: ReturnType<typeof formOf>,
  patch: QueueItemPatch,
  sourceRefusal: string | undefined,
): string {
  return (
    queueItemDraftProblem(base, draft) ||
    (draft.reviews ? (picker.errors[0] ?? '') : '') ||
    // Unchanged selections are not sent, so facts still loading do not hold up the rest.
    (patch.sourceSelections ? (sourceRefusal ?? '') : '')
  );
}

/** The form over one queued item. `opened` is the row as it was pressed. */
export function useQueueItemEditor(opened: QueueItem, onSaved: () => void) {
  const slots = useFleetStore((state) => state.fleet?.slots);
  const { live, command, editable, lock } = useQueuedItem(opened);
  const [form, setForm] = useState(() => formOf(opened));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sourceRefusal, setSourceRefusal] = useState<string>();

  const { base, draft, picker, problem: planProblem } = form;
  const patch = patchOfQueueItem(base, draft);
  const dirty = Object.keys(patch).length > 0;
  const moved = Boolean(live) && queueItemRevision(live!) !== queueItemRevision(base);
  // An unedited form follows the gateway; an edited one keeps its draft and says so.
  if (live && moved && !dirty && !busy) setForm(formOf(live));

  const problem = editProblem(form, patch, sourceRefusal);
  const canSave = editable && dirty && !moved && !busy && !problem;

  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);

  const change = (next: Partial<QueueItemDraft>) => {
    setForm((current) => ({ ...current, draft: { ...current.draft, ...next } }));
    setError('');
  };
  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError('');
    try {
      const result = await command().client.request<DispatchQueueUpdateResult>(
        Methods.DISPATCH_QUEUE_UPDATE,
        { itemId: base.id, ...patch },
      );
      if (result.authorshipNotice) showToast({ title: result.authorshipNotice });
      // Dismissed while saving, the screen may already show another item.
      if (open.current) onSaved();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      if (!open.current) showToast({ title: 'Queued item was not saved', message });
    } finally {
      setBusy(false);
    }
  };
  return {
    state: {
      item: base,
      draft,
      picker,
      planProblem,
      slotIds: useMemo(() => queueItemSlotIds(base, slots ?? []), [base, slots]),
      disabled: !editable || busy,
      canSave,
      busy,
      lock,
      moved: moved && !busy && !lock,
      problem: error || (dirty ? problem : ''),
    },
    actions: {
      change,
      save,
      reload: () => {
        if (live) setForm(formOf(live));
        setError('');
      },
      toggleSlot: (slotId: string) =>
        change({
          allowedSlots: draft.allowedSlots.includes(slotId)
            ? draft.allowedSlots.filter((id) => id !== slotId)
            : [...draft.allowedSlots, slotId],
        }),
      reviewsChanged: () => change({ reviews: reviewsOfPicker(base, picker) }),
      setSourceRefusal,
    },
  };
}
