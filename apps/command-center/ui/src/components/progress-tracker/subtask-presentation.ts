import { isSettledSubtaskStatus, type TaskStepSubtaskProgress } from '@farmslot/protocol';

/** Status pill text. Unknown statuses print raw rather than being swallowed. */
const SUBTASK_STATUS_LABELS: Record<string, string> = {
  running: 'running',
  stale: 'stale',
  blocked: 'blocked',
  complete: 'complete',
  done: 'done',
  failed: 'failed',
};

export interface SubtaskPresentation {
  /** Source ref basename, or `inline` when the child came from command-line text. */
  title: string;
  /** Full provenance for the title tooltip: kind plus the untruncated ref. */
  titleTooltip: string;
  statusLabel: string;
  /** `stale` explains itself with the last child mark time; others name the source of truth. */
  statusTooltip: string;
  counts: string;
  currentStep: string | null;
  settled: boolean;
  /** Unsettled, but its owner (a stopped or replaced reviewer) has ended: not live work. */
  ownerEnded: boolean;
}

export function subtaskPresentation(subtask: TaskStepSubtaskProgress): SubtaskPresentation {
  const ref = subtask.source.ref?.trim();
  const progress = subtask.progress;
  const ownerEnded = subtask.ownerEnded === true;
  const statusLabel = ownerEnded
    ? 'owner ended'
    : (SUBTASK_STATUS_LABELS[subtask.status] ?? subtask.status);
  return {
    title: ref ? ref.split('/').pop() || ref : 'inline',
    titleTooltip: ref ? `${subtask.source.kind} · ${ref}` : `${subtask.source.kind} text`,
    statusLabel,
    statusTooltip: ownerEnded
      ? `Child unit ${subtask.id} was left ${subtask.status}: the context that owned it has ended`
      : subtask.status === 'stale'
        ? `No child mark since ${subtask.lastEventAt ?? 'the unit started'}`
        : `Child unit ${subtask.id}: ${statusLabel}`,
    counts: `${progress.completedSteps}/${progress.totalSteps}`,
    // An ended owner's unit has no current step: nothing is working it.
    currentStep: ownerEnded ? null : progress.currentStep,
    settled: isSettledSubtaskStatus(subtask.status),
    ownerEnded,
  };
}
